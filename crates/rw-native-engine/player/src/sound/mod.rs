//! Sound playback for FastWarp Native Player.
//!
//! Scripts send commands through a lock-free fixed ring to the mixer callback; the callback never
//! allocates or frees (used buffers go back through a recycle ring). Sounds decode on a background
//! thread into 16-bit PCM, or stream in chunks when longer than ~10 seconds.

pub mod decode;
pub mod mixer;
pub mod music;
mod output;
pub mod ring;

#[cfg(test)]
mod tests;

use decode::{Pcm, STREAM_THRESHOLD_SECS, StreamDecoder, decode_whole_arc, probe_info};
use mixer::{
    Command, Mixer, MixerEndpoints, PcmChunk, ReadyMsg, Recycle, STREAM_ACTIVE,
    STREAM_CHUNK_FRAMES, STREAM_IDLE, STREAM_RING_CAP, STREAM_STOPPING, SharedControl, SoundData,
    SoundKey, StreamSlot, StreamSpec,
};
use music::Pack;
use output::{OutputHandle, OutputWaker};
use rw_native_engine::audio::Speaker;
use rw_native_engine::info::Info;
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

/// Reads compressed bytes for a project asset by its `md5ext`.
pub type AssetReader = Arc<dyn Fn(&str) -> Option<Vec<u8>> + Send + Sync>;

/// Controls exposed to the player's overlay (`ui.rs`).
#[derive(Clone)]
pub struct Control {
    shared: Arc<SharedControl>,
    waker: OutputWaker,
}

impl Control {
    pub fn set_paused(&self, paused: bool) {
        self.shared.set_paused(paused);
        if !paused {
            self.waker.wake();
        }
    }
    pub fn is_paused(&self) -> bool {
        self.shared.is_paused()
    }
    pub fn stop_all(&self) {
        self.shared.bump_stop_all();
    }
    pub fn set_master_volume(&self, volume: f32) {
        self.shared.set_master_volume(volume);
    }
    pub fn master_volume(&self) -> f32 {
        self.shared.master_volume()
    }
    pub fn set_muted(&self, muted: bool) {
        self.shared.set_muted(muted);
    }
    pub fn is_muted(&self) -> bool {
        self.shared.is_muted()
    }
}

/// Metadata for one sound asset in the project.
#[derive(Clone)]
struct SoundMeta {
    md5ext: String,
    format: String,
    bytes: Option<Arc<[u8]>>,
    data: Option<SoundData>,
    duration: Option<f64>,
    failed: bool,
    wanted: bool,
}

enum Job {
    Sound(SoundKey),
    Music(usize),
}

struct WorkerState {
    quit: bool,
    reader: Option<AssetReader>,
    sounds: HashMap<SoundKey, SoundMeta>,
    music_samples: Vec<Option<Arc<Pcm>>>,
    queue: VecDeque<Job>,
}

struct SharedWorker {
    state: Mutex<WorkerState>,
    wake: Condvar,
}

impl SharedWorker {
    fn push_front(&self, job: Job) {
        let mut s = self.state.lock().unwrap_or_else(|e| e.into_inner());
        match &job {
            Job::Sound(k) => s
                .queue
                .retain(|j| !matches!(j, Job::Sound(other) if other == k)),
            Job::Music(id) => s
                .queue
                .retain(|j| !matches!(j, Job::Music(other) if other == id)),
        }
        s.queue.push_front(job);
        self.wake.notify_one();
    }
}

/// Owns the output device monitor and background decode/stream worker.
pub struct SoundSystem {
    worker: Arc<SharedWorker>,
    pack: Arc<Option<Pack>>,
    cmd_tx: Option<ring::Tx<Command>>,
    shared: Arc<SharedControl>,
    output: OutputHandle,
    worker_thread: Option<std::thread::JoinHandle<()>>,
    /// Mirrors `sound` durations published by the decoder so `Speaker::duration` stays lock-free.
    durations: Arc<Mutex<HashMap<SoundKey, f64>>>,
}

impl SoundSystem {
    /// Opens the default audio output device, or falls back silently to headless mode if unavailable.
    pub fn new() -> Self {
        let (mixer, endpoints) = Mixer::new(decode::DEFAULT_SAMPLE_RATE);
        let pack = Arc::new(Pack::load());
        let music_count = pack.as_ref().as_ref().map_or(0, Pack::sample_count);
        let durations = Arc::new(Mutex::new(HashMap::new()));
        let worker = Arc::new(SharedWorker {
            state: Mutex::new(WorkerState {
                quit: false,
                reader: None,
                sounds: HashMap::new(),
                music_samples: vec![None; music_count],
                queue: VecDeque::new(),
            }),
            wake: Condvar::new(),
        });

        let MixerEndpoints {
            cmd_tx,
            ready_tx,
            recycle_rx,
            streams,
            shared,
        } = endpoints;
        let output = OutputHandle::spawn(mixer, shared.clone());

        let (w, p, d) = (worker.clone(), pack.clone(), durations.clone());
        let worker_thread = std::thread::Builder::new()
            .name("audio-decode".into())
            .spawn(move || decode_loop(w, p, d, ready_tx, recycle_rx, streams))
            .ok();

        Self {
            worker,
            pack,
            cmd_tx: Some(cmd_tx),
            shared,
            output,
            worker_thread,
            durations,
        }
    }

    /// Returns the `Control` handle for the player's UI overlay (`ui.rs`).
    pub fn control(&self) -> Control {
        Control {
            shared: self.shared.clone(),
            waker: self.output.waker(),
        }
    }

    /// Takes the `Speaker` to install into `project.store.data_mut().audio.set_speaker(...)`.
    pub fn take_speaker(&mut self) -> Option<Box<dyn Speaker>> {
        let cmd_tx = self.cmd_tx.take()?;
        Some(Box::new(PlayerSpeaker {
            cmd_tx,
            worker: self.worker.clone(),
            pack: self.pack.clone(),
            shared: self.shared.clone(),
            waker: self.output.waker(),
            durations: self.durations.clone(),
        }))
    }

    /// Registers all sounds from the loaded project and queues them for background decoding,
    /// placing `priority` sounds first.
    pub fn load_project(&self, info: &Info, reader: AssetReader, priority: &[SoundKey]) {
        let mut s = self.worker.state.lock().unwrap_or_else(|e| e.into_inner());
        s.reader = Some(reader);
        s.sounds.clear();
        s.queue.retain(|j| matches!(j, Job::Music(_)));
        for (sprite_idx, target) in info.targets.iter().enumerate() {
            for (sound_idx, sound) in target.sounds.iter().enumerate() {
                let key = (sprite_idx as u32, sound_idx as u32);
                let format = sound
                    .md5ext
                    .rsplit('.')
                    .next()
                    .unwrap_or("")
                    .to_ascii_lowercase();
                let meta = SoundMeta {
                    md5ext: sound.md5ext.clone(),
                    format,
                    bytes: None,
                    data: None,
                    duration: None,
                    failed: false,
                    wanted: false,
                };
                s.sounds.insert(key, meta);
            }
        }
        // Queue priority sounds first, then the remaining sounds in project order.
        let mut queued = Vec::new();
        for &key in priority {
            if s.sounds.contains_key(&key) && !queued.contains(&key) {
                s.queue.push_back(Job::Sound(key));
                queued.push(key);
            }
        }
        for (sprite_idx, target) in info.targets.iter().enumerate() {
            for sound_idx in 0..target.sounds.len() {
                let key = (sprite_idx as u32, sound_idx as u32);
                if !queued.contains(&key) {
                    s.queue.push_back(Job::Sound(key));
                }
            }
        }
        self.durations
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        self.worker.wake.notify_one();
    }

    pub fn is_device_active(&self) -> bool {
        self.output.is_device_active()
    }
}

impl Default for SoundSystem {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for SoundSystem {
    fn drop(&mut self) {
        {
            let mut s = self.worker.state.lock().unwrap_or_else(|e| e.into_inner());
            s.quit = true;
            self.worker.wake.notify_one();
        }
        if let Some(t) = self.worker_thread.take() {
            let _ = t.join();
        }
    }
}

struct PlayerSpeaker {
    cmd_tx: ring::Tx<Command>,
    worker: Arc<SharedWorker>,
    pack: Arc<Option<Pack>>,
    shared: Arc<SharedControl>,
    waker: OutputWaker,
    durations: Arc<Mutex<HashMap<SoundKey, f64>>>,
}

impl Speaker for PlayerSpeaker {
    fn play(
        &mut self,
        player: u32,
        target: u32,
        sprite: u32,
        sound: u32,
        pitch: f64,
        pan: f64,
        volume: f64,
    ) {
        let key = (sprite, sound);
        let started_ns = self.shared.now_ns();
        let ready = {
            let s = self.worker.state.lock().unwrap_or_else(|e| e.into_inner());
            s.sounds.get(&key).and_then(|m| m.data.clone())
        };
        let is_ready = ready.is_some();
        let _ = self.cmd_tx.push(Command::Play {
            player,
            target,
            key,
            pitch,
            pan,
            volume,
            started_ns,
            data: ready,
        });
        self.shared.set_idle(false);
        self.waker.wake();
        if !is_ready {
            // Prioritize decoding and mark as wanted; if it finished between our check and now,
            // attach it immediately so there is no missed wakeup.
            let late_ready = {
                let mut s = self.worker.state.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(meta) = s.sounds.get_mut(&key) {
                    if let Some(data) = meta.data.clone() {
                        Some(data)
                    } else {
                        meta.wanted = true;
                        None
                    }
                } else {
                    None
                }
            };
            if let Some(data) = late_ready {
                let _ = self.cmd_tx.push(Command::Attach { player, data });
            } else {
                self.worker.push_front(Job::Sound(key));
            }
        }
    }

    fn effects(&mut self, target: u32, pitch: f64, pan: f64, volume: f64) {
        let _ = self.cmd_tx.push(Command::Effects {
            target,
            pitch,
            pan,
            volume,
        });
    }

    fn stop(&mut self, player: u32) {
        let _ = self.cmd_tx.push(Command::Stop(player));
    }

    fn stop_target(&mut self, target: u32) {
        let _ = self.cmd_tx.push(Command::StopTarget(target));
    }

    fn stop_all(&mut self) {
        let _ = self.cmd_tx.push(Command::StopAll);
    }

    fn drum(&mut self, drum: i32, midi: bool, volume: f64) {
        let Some(pack) = self.pack.as_ref().as_ref() else {
            return;
        };
        let Some(pick) = pack.pick_drum(drum, midi) else {
            return;
        };
        self.send_music(pick.sample, pick.rate, pick.duration, pick.release, volume);
    }

    fn note(&mut self, instrument: u8, note: f64, seconds: f64, volume: f64) {
        let Some(pack) = self.pack.as_ref().as_ref() else {
            return;
        };
        let Some(pick) = pack.pick_note(instrument, note) else {
            return;
        };
        self.send_music(pick.sample, pick.rate, seconds, pick.release, volume);
    }

    fn instrument(&mut self, instrument: u8) {
        let Some(pack) = self.pack.as_ref().as_ref() else {
            return;
        };
        let mut s = self.worker.state.lock().unwrap_or_else(|e| e.into_inner());
        for &sample in pack.instrument_samples(instrument) {
            if s.music_samples.get(sample).is_some_and(Option::is_none)
                && !s
                    .queue
                    .iter()
                    .any(|j| matches!(j, Job::Music(i) if *i == sample))
            {
                s.queue.push_front(Job::Music(sample));
            }
        }
        self.worker.wake.notify_one();
    }

    fn duration(&self, sprite: u32, sound: u32) -> Option<f64> {
        self.durations.lock().ok()?.get(&(sprite, sound)).copied()
    }
}

impl PlayerSpeaker {
    fn send_music(&mut self, sample: usize, rate: f64, duration: f64, release: f64, volume: f64) {
        let started_ns = self.shared.now_ns();
        let pcm = {
            let s = self.worker.state.lock().unwrap_or_else(|e| e.into_inner());
            s.music_samples.get(sample).and_then(Clone::clone)
        };
        let missing = pcm.is_none();
        let _ = self.cmd_tx.push(Command::PlayMusic {
            sample,
            rate,
            duration,
            release,
            volume,
            started_ns,
            pcm,
        });
        self.shared.set_idle(false);
        self.waker.wake();
        if missing {
            self.worker.push_front(Job::Music(sample));
        }
    }
}

struct ActiveStream {
    stream_id: u64,
    decoder: StreamDecoder,
    scratch: Vec<i16>,
    eof: bool,
}

fn decode_loop(
    worker: Arc<SharedWorker>,
    pack: Arc<Option<Pack>>,
    durations: Arc<Mutex<HashMap<SoundKey, f64>>>,
    ready_tx: ring::Tx<ReadyMsg>,
    recycle_rx: ring::Rx<Recycle>,
    streams: Arc<[StreamSlot; mixer::MAX_STREAMS]>,
) {
    let mut active_streams: [Option<ActiveStream>; mixer::MAX_STREAMS] =
        std::array::from_fn(|_| None);
    loop {
        // 1. Drop recycled PCM buffers off the audio thread.
        while let Some(item) = recycle_rx.pop() {
            drop(item);
        }

        // 2. Service all active streaming voices.
        let mut any_streaming = false;
        for (slot_idx, slot) in streams.iter().enumerate() {
            let state = slot.state.load(Ordering::Acquire);
            if state == STREAM_STOPPING {
                active_streams[slot_idx] = None;
                while let Some(chunk) = slot.free_rx.pop() {
                    drop(chunk);
                }
                while let Some(chunk) = slot.ready_rx.pop() {
                    drop(chunk);
                }
                slot.state.store(STREAM_IDLE, Ordering::Release);
                continue;
            }
            if state != STREAM_ACTIVE {
                continue;
            }
            any_streaming = true;
            let sid = slot.stream_id.load(Ordering::Acquire);
            let need_open = active_streams[slot_idx]
                .as_ref()
                .is_none_or(|a| a.stream_id != sid);
            if need_open {
                let key = (
                    slot.sound_sprite.load(Ordering::Acquire),
                    slot.sound_index.load(Ordering::Acquire),
                );
                let start_frame = slot.start_frame.load(Ordering::Acquire);
                let (bytes, fmt) = {
                    let s = worker.state.lock().unwrap_or_else(|e| e.into_inner());
                    match s.sounds.get(&key) {
                        Some(meta) => (meta.bytes.clone(), meta.format.clone()),
                        None => (None, String::new()),
                    }
                };
                match bytes.and_then(|b| {
                    StreamDecoder::open(b, (!fmt.is_empty()).then_some(fmt.as_str())).ok()
                }) {
                    Some(mut decoder) => {
                        if start_frame > 0 {
                            decoder.seek_to_frame(start_frame);
                        }
                        let ch = decoder.channels();
                        active_streams[slot_idx] = Some(ActiveStream {
                            stream_id: sid,
                            decoder,
                            scratch: Vec::with_capacity(STREAM_CHUNK_FRAMES * usize::from(ch)),
                            eof: false,
                        });
                    }
                    None => {
                        slot.eof_seen.store(true, Ordering::Release);
                        active_streams[slot_idx] = None;
                        continue;
                    }
                }
            }

            if let Some(active) = active_streams[slot_idx].as_mut() {
                while !active.eof && slot.ready_tx.len() < STREAM_RING_CAP {
                    let mut chunk = slot
                        .free_rx
                        .pop()
                        .unwrap_or_else(|| PcmChunk::with_capacity(active.decoder.channels()));
                    match active
                        .decoder
                        .read_frames(&mut active.scratch, STREAM_CHUNK_FRAMES)
                    {
                        Ok(frames) => {
                            chunk.data.clear();
                            chunk.data.extend_from_slice(&active.scratch);
                            chunk.frames = frames;
                            chunk.channels = active.decoder.channels();
                            chunk.eof = frames == 0;
                            if frames == 0 {
                                active.eof = true;
                                slot.eof_seen.store(true, Ordering::Release);
                            }
                            if slot.ready_tx.push(chunk).is_err() {
                                break;
                            }
                        }
                        Err(_) => {
                            active.eof = true;
                            slot.eof_seen.store(true, Ordering::Release);
                            break;
                        }
                    }
                }
            }
        }

        // 3. Take the next background decode job.
        let job = {
            let mut s = worker.state.lock().unwrap_or_else(|e| e.into_inner());
            if s.quit {
                break;
            }
            if let Some(job) = s.queue.pop_front() {
                Some(job)
            } else {
                let timeout = if any_streaming {
                    Duration::from_millis(8)
                } else {
                    Duration::from_millis(20)
                };
                let (mut s, _) = worker
                    .wake
                    .wait_timeout(s, timeout)
                    .unwrap_or_else(|e| e.into_inner());
                if s.quit {
                    break;
                }
                s.queue.pop_front()
            }
        };

        let Some(job) = job else { continue };
        match job {
            Job::Sound(key) => {
                let (reader, md5ext, format) = {
                    let s = worker.state.lock().unwrap_or_else(|e| e.into_inner());
                    let Some(meta) = s.sounds.get(&key) else {
                        continue;
                    };
                    if meta.data.is_some() || meta.failed {
                        continue;
                    }
                    (s.reader.clone(), meta.md5ext.clone(), meta.format.clone())
                };
                let Some(bytes) = reader.and_then(|r| r(&md5ext)) else {
                    let mut s = worker.state.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(m) = s.sounds.get_mut(&key) {
                        m.failed = true;
                    }
                    continue;
                };
                let arc_bytes: Arc<[u8]> = Arc::from(bytes);
                let hint = (!format.is_empty()).then_some(format.as_str());
                let info = probe_info(arc_bytes.clone(), hint);
                let should_stream = info
                    .and_then(|i| i.duration_secs())
                    .is_some_and(|d| d > STREAM_THRESHOLD_SECS);
                let (data, duration) = if should_stream && let Some(i) = info {
                    let spec = StreamSpec {
                        sound: key,
                        sample_rate: i.sample_rate,
                        channels: i.channels,
                        total_frames: i.frames,
                    };
                    (Some(SoundData::Stream(spec)), i.duration_secs())
                } else {
                    match decode_whole_arc(arc_bytes.clone(), hint) {
                        Ok(pcm) => {
                            let dur = pcm.duration_secs();
                            (Some(SoundData::Pcm(Arc::new(pcm))), Some(dur))
                        }
                        Err(_) => (None, None),
                    }
                };
                if let Some(dur) = duration {
                    durations
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .insert(key, dur);
                }
                let notify = {
                    let mut s = worker.state.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(meta) = s.sounds.get_mut(&key) {
                        if let Some(d) = &data {
                            if matches!(d, SoundData::Stream(_)) {
                                meta.bytes = Some(arc_bytes);
                            }
                            meta.data = Some(d.clone());
                            meta.duration = duration;
                            meta.wanted.then(|| d.clone())
                        } else {
                            meta.failed = true;
                            None
                        }
                    } else {
                        None
                    }
                };
                if let Some(d) = notify {
                    let _ = ready_tx.push(ReadyMsg::Sound { key, data: d });
                }
            }
            Job::Music(sample) => {
                let already = {
                    let s = worker.state.lock().unwrap_or_else(|e| e.into_inner());
                    s.music_samples.get(sample).is_some_and(Option::is_some)
                };
                if already {
                    continue;
                }
                let Some(pcm) = pack.as_ref().as_ref().and_then(|p| p.decode_sample(sample)) else {
                    continue;
                };
                {
                    let mut s = worker.state.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(slot) = s.music_samples.get_mut(sample) {
                        *slot = Some(pcm.clone());
                    }
                }
                let _ = ready_tx.push(ReadyMsg::Music { sample, pcm });
            }
        }
    }
}
