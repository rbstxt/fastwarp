//! Manages the `cpal` output stream: uses the device's own rate and channel count, follows device
//! disconnects/changes (such as headphones), stays silent if no device exists, and drops the
//! stream after one second of pause or silence so the system's audio can sleep.

use super::mixer::{Mixer, SharedControl};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{DeviceId, FromSample, SampleFormat, SizedSample, StreamConfig};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

const CHECK_INTERVAL: Duration = Duration::from_millis(250);
const RETRY_INTERVAL: Duration = Duration::from_secs(2);
const CHUNK_FRAMES: usize = 1024;

#[derive(Clone)]
pub struct OutputWaker {
    flag: Arc<AtomicBool>,
    notify: Arc<(Mutex<()>, Condvar)>,
}

impl OutputWaker {
    pub fn wake(&self) {
        self.flag.store(true, Ordering::Release);
        self.notify.1.notify_one();
    }
}

pub struct OutputHandle {
    quit: Arc<AtomicBool>,
    waker: OutputWaker,
    device_active: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl OutputHandle {
    pub fn spawn(mixer: Mixer, shared: Arc<SharedControl>) -> Self {
        let quit = Arc::new(AtomicBool::new(false));
        let waker = OutputWaker {
            flag: Arc::new(AtomicBool::new(true)),
            notify: Arc::new((Mutex::new(()), Condvar::new())),
        };
        let device_active = Arc::new(AtomicBool::new(false));

        let (q, wf, wk, da) = (
            quit.clone(),
            waker.flag.clone(),
            waker.notify.clone(),
            device_active.clone(),
        );
        let thread = std::thread::Builder::new()
            .name("audio-output".into())
            .spawn(move || monitor(mixer, shared, q, wf, wk, da))
            .ok();

        Self {
            quit,
            waker,
            device_active,
            thread,
        }
    }

    pub fn waker(&self) -> OutputWaker {
        self.waker.clone()
    }

    pub fn is_device_active(&self) -> bool {
        self.device_active.load(Ordering::Acquire)
    }
}

impl Drop for OutputHandle {
    fn drop(&mut self) {
        self.quit.store(true, Ordering::Release);
        self.waker.wake();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

struct LiveStream {
    _stream: cpal::Stream,
    device_id: Option<DeviceId>,
    needs_reopen: Arc<AtomicBool>,
}

fn monitor(
    mixer: Mixer,
    shared: Arc<SharedControl>,
    quit: Arc<AtomicBool>,
    wake_flag: Arc<AtomicBool>,
    wake: Arc<(Mutex<()>, Condvar)>,
    device_active: Arc<AtomicBool>,
) {
    let mixer = Arc::new(Mutex::new(mixer));
    let mut live: Option<LiveStream> = None;

    while !quit.load(Ordering::Acquire) {
        let paused = shared.is_paused();
        let idle = shared.is_idle();
        let woken = wake_flag.swap(false, Ordering::AcqRel);

        // Drop the stream once the mixer has been silent or paused for a full second so system audio can sleep.
        if live.is_some() && idle && !woken {
            live = None;
            device_active.store(false, Ordering::Release);
            continue;
        }

        // Check whether the open stream errored or the default output device changed.
        if let Some(stream) = &live {
            let failed = stream.needs_reopen.load(Ordering::Acquire);
            let changed = default_device_changed(stream.device_id.as_ref());
            if failed || changed {
                live = None;
                device_active.store(false, Ordering::Release);
            }
        }

        // Reopen when audio is needed (or wait silently if idle/paused).
        let want_stream = !idle && (!paused || woken);
        if live.is_none() && want_stream {
            match open_stream(&mixer, &shared) {
                Ok(stream) => {
                    device_active.store(true, Ordering::Release);
                    live = Some(stream);
                }
                Err(err) => {
                    log::debug!("audio output unavailable: {err}");
                    device_active.store(false, Ordering::Release);
                    // Drain commands while headless so rings never stall.
                    if let Ok(mut g) = mixer.try_lock() {
                        g.drain(shared.now_ns());
                    }
                }
            }
        } else if live.is_none()
            && let Ok(mut g) = mixer.try_lock()
        {
            g.drain(shared.now_ns());
        }

        let wait_for = if live.is_some() {
            CHECK_INTERVAL
        } else {
            RETRY_INTERVAL
        };
        let guard = wake.0.lock().unwrap_or_else(|e| e.into_inner());
        if !quit.load(Ordering::Acquire) && !wake_flag.load(Ordering::Acquire) {
            let _ = wake.1.wait_timeout(guard, wait_for);
        }
    }

    drop(live);
    device_active.store(false, Ordering::Release);
}

fn default_device_changed(current: Option<&DeviceId>) -> bool {
    let host = cpal::default_host();
    match host.default_output_device() {
        Some(dev) => match (current, dev.id().ok()) {
            (Some(old), Some(new)) => old != &new,
            _ => false,
        },
        None => true,
    }
}

fn open_stream(
    mixer: &Arc<Mutex<Mixer>>,
    shared: &Arc<SharedControl>,
) -> Result<LiveStream, String> {
    let host = cpal::default_host();
    let device = host
        .default_output_device()
        .ok_or_else(|| "no default output device".to_string())?;
    let device_id = device.id().ok();
    let supported = device
        .default_output_config()
        .map_err(|e| format!("default_output_config failed: {e}"))?;
    let format = supported.sample_format();
    let sample_rate = supported.sample_rate().max(1);
    let channels = supported.channels().max(1);
    let config: StreamConfig = supported.into();

    if let Ok(mut g) = mixer.lock() {
        g.set_sample_rate(sample_rate);
    }

    let needs_reopen = Arc::new(AtomicBool::new(false));
    let stream = match format {
        SampleFormat::F32 => build_stream::<f32>(
            &device,
            config,
            channels,
            mixer.clone(),
            shared.clone(),
            needs_reopen.clone(),
        )?,
        SampleFormat::I16 => build_stream::<i16>(
            &device,
            config,
            channels,
            mixer.clone(),
            shared.clone(),
            needs_reopen.clone(),
        )?,
        SampleFormat::U16 => build_stream::<u16>(
            &device,
            config,
            channels,
            mixer.clone(),
            shared.clone(),
            needs_reopen.clone(),
        )?,
        SampleFormat::I32 => build_stream::<i32>(
            &device,
            config,
            channels,
            mixer.clone(),
            shared.clone(),
            needs_reopen.clone(),
        )?,
        other => return Err(format!("unsupported sample format: {other:?}")),
    };
    stream
        .play()
        .map_err(|e| format!("stream.play failed: {e}"))?;
    Ok(LiveStream {
        _stream: stream,
        device_id,
        needs_reopen,
    })
}

fn build_stream<T>(
    device: &cpal::Device,
    config: StreamConfig,
    channels: u16,
    mixer: Arc<Mutex<Mixer>>,
    shared: Arc<SharedControl>,
    needs_reopen: Arc<AtomicBool>,
) -> Result<cpal::Stream, String>
where
    T: SizedSample + FromSample<f32>,
{
    let ch = usize::from(channels.max(1));
    // Pre-allocated outside the callback so rendering never allocates.
    let mut stereo = vec![0.0_f32; CHUNK_FRAMES * 2];
    let err_flag = needs_reopen.clone();
    device
        .build_output_stream(
            config,
            move |out: &mut [T], _: &cpal::OutputCallbackInfo| {
                let Ok(mut guard) = mixer.try_lock() else {
                    for s in out.iter_mut() {
                        *s = T::EQUILIBRIUM;
                    }
                    return;
                };
                let now_ns = shared.now_ns();
                let total_frames = out.len() / ch;
                let mut done = 0usize;
                while done < total_frames {
                    let n = (total_frames - done).min(CHUNK_FRAMES);
                    let buf = &mut stereo[..n * 2];
                    guard.render_stereo(buf, now_ns);
                    for f in 0..n {
                        let l = buf[f * 2];
                        let r = buf[f * 2 + 1];
                        let base = (done + f) * ch;
                        if ch == 1 {
                            out[base] = T::from_sample(0.5 * (l + r));
                        } else {
                            out[base] = T::from_sample(l);
                            out[base + 1] = T::from_sample(r);
                            for extra in 2..ch {
                                out[base + extra] = T::EQUILIBRIUM;
                            }
                        }
                    }
                    done += n;
                }
            },
            move |err| {
                log::warn!("audio stream error: {err}");
                err_flag.store(true, Ordering::Release);
            },
            None,
        )
        .map_err(|e| format!("build_output_stream failed: {e}"))
}
