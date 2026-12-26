//! Lock-free, zero-allocation stereo mixer with 16-bit PCM playback, streaming chunks,
//! linear resampling, scratch-audio volume/pitch/pan curves, and anti-click ramps.

use super::decode::Pcm;
use super::music::MOST_MUSIC_VOICES;
use super::ring;
use std::f64::consts::FRAC_PI_2;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU32, AtomicU64, Ordering};

pub const MAX_VOICES: usize = 64;
pub const MAX_STREAMS: usize = 12;
pub const STREAM_CHUNK_FRAMES: usize = 4096;
pub const STREAM_RING_CAP: usize = 8;
pub const CMD_RING_CAP: usize = 512;
pub const READY_RING_CAP: usize = 256;
pub const RECYCLE_RING_CAP: usize = 1024;

/// Ramp duration for volume, pan, and pitch changes (scratch-audio `DECAY_DURATION_SECS`).
pub const EFFECT_RAMP_SECS: f64 = 0.025;
/// Short fade-in at voice start to avoid clicks.
pub const FADE_IN_SECS: f64 = 0.001;
/// Short fade-out on stop, replace, or pause to avoid clicks.
pub const FADE_OUT_SECS: f64 = 0.003;

/// Stream slot lifecycle shared between the mixer callback and the decoder thread.
pub const STREAM_IDLE: u8 = 0;
pub const STREAM_ACTIVE: u8 = 1;
pub const STREAM_STOPPING: u8 = 2;

/// Compact numeric id for a project sound `(sprite, sound)` or music sample.
pub type SoundKey = (u32, u32);

/// Reusable chunk of interleaved 16-bit PCM produced by the decoder thread for streaming voices.
#[derive(Debug)]
pub struct PcmChunk {
    pub data: Vec<i16>,
    /// Number of valid interleaved frames currently stored in `data`.
    pub frames: usize,
    pub channels: u16,
    /// True if this chunk ends the stream.
    pub eof: bool,
}

impl PcmChunk {
    pub fn with_capacity(channels: u16) -> Self {
        let ch = usize::from(channels.clamp(1, 2));
        Self {
            data: Vec::with_capacity(STREAM_CHUNK_FRAMES * ch),
            frames: 0,
            channels: ch as u16,
            eof: false,
        }
    }
}

/// Metadata for a sound that is streamed instead of fully decoded into memory.
#[derive(Clone, Copy, Debug)]
pub struct StreamSpec {
    pub sound: SoundKey,
    pub sample_rate: u32,
    pub channels: u16,
    pub total_frames: Option<u64>,
}

/// Either a fully decoded 16-bit PCM buffer or metadata to open a stream.
#[derive(Clone, Debug)]
pub enum SoundData {
    Pcm(Arc<Pcm>),
    Stream(StreamSpec),
}

/// Commands from the scripts thread to the mixer (Ring 1, SPSC).
#[derive(Debug)]
pub enum Command {
    Play {
        player: u32,
        target: u32,
        key: SoundKey,
        pitch: f64,
        pan: f64,
        volume: f64,
        started_ns: u64,
        /// `None` if the sound is still decoding on the background thread.
        data: Option<SoundData>,
    },
    PlayMusic {
        sample: usize,
        rate: f64,
        duration: f64,
        release: f64,
        volume: f64,
        started_ns: u64,
        pcm: Option<Arc<Pcm>>,
    },
    /// Supplies decoded data for a `Play` that arrived before decoding finished.
    Attach {
        player: u32,
        data: SoundData,
    },
    Effects {
        target: u32,
        pitch: f64,
        pan: f64,
        volume: f64,
    },
    Stop(u32),
    StopTarget(u32),
    StopAll,
    SetRate(u32),
}

/// Messages from the decoder thread to the mixer (Ring 2, SPSC).
pub enum ReadyMsg {
    Sound { key: SoundKey, data: SoundData },
    Music { sample: usize, pcm: Arc<Pcm> },
}

/// Buffers handed back from the audio callback so they are never freed on the audio thread.
pub enum Recycle {
    Pcm(Arc<Pcm>),
}

/// Per-stream lock-free chunk exchange between the decoder thread and the audio callback.
pub struct StreamSlot {
    pub state: AtomicU8,
    pub stream_id: AtomicU64,
    pub sound_sprite: AtomicU32,
    pub sound_index: AtomicU32,
    pub start_frame: AtomicU64,
    pub eof_seen: AtomicBool,
    pub ready_tx: ring::Tx<PcmChunk>,
    pub ready_rx: ring::Rx<PcmChunk>,
    pub free_tx: ring::Tx<PcmChunk>,
    pub free_rx: ring::Rx<PcmChunk>,
}

impl StreamSlot {
    fn new() -> Self {
        let (ready_tx, ready_rx) = ring::channel(STREAM_RING_CAP);
        let (free_tx, free_rx) = ring::channel(STREAM_RING_CAP + 4);
        Self {
            state: AtomicU8::new(STREAM_IDLE),
            stream_id: AtomicU64::new(0),
            sound_sprite: AtomicU32::new(0),
            sound_index: AtomicU32::new(0),
            start_frame: AtomicU64::new(0),
            eof_seen: AtomicBool::new(false),
            ready_tx,
            ready_rx,
            free_tx,
            free_rx,
        }
    }
}

/// Lock-free control state shared between the UI/scripts threads and the audio callback.
pub struct SharedControl {
    paused: AtomicBool,
    muted: AtomicBool,
    /// `f32::to_bits` of master volume in `0.0..=1.0`.
    master_volume: AtomicU32,
    /// Incremented by UI `stop_all()` so it can stop voices concurrently with scripts.
    stop_epoch: AtomicU64,
    /// Set by the mixer after 1 full second of silence or pause.
    idle: AtomicBool,
    /// Monotonic sample rate currently in use by the output device.
    output_rate: AtomicU32,
    origin: std::time::Instant,
}

impl SharedControl {
    pub fn new(sample_rate: u32) -> Self {
        Self {
            paused: AtomicBool::new(false),
            muted: AtomicBool::new(false),
            master_volume: AtomicU32::new(1.0_f32.to_bits()),
            stop_epoch: AtomicU64::new(0),
            idle: AtomicBool::new(false),
            output_rate: AtomicU32::new(sample_rate.max(1)),
            origin: std::time::Instant::now(),
        }
    }

    #[inline]
    pub fn now_ns(&self) -> u64 {
        self.origin.elapsed().as_nanos() as u64
    }
    #[inline]
    pub fn set_paused(&self, paused: bool) {
        self.paused.store(paused, Ordering::Release);
        if !paused {
            self.idle.store(false, Ordering::Release);
        }
    }
    #[inline]
    pub fn is_paused(&self) -> bool {
        self.paused.load(Ordering::Acquire)
    }
    #[inline]
    pub fn set_muted(&self, muted: bool) {
        self.muted.store(muted, Ordering::Release);
    }
    #[inline]
    pub fn is_muted(&self) -> bool {
        self.muted.load(Ordering::Acquire)
    }
    #[inline]
    pub fn set_master_volume(&self, vol: f32) {
        let clamped = if vol.is_finite() {
            vol.clamp(0.0, 1.0)
        } else {
            0.0
        };
        self.master_volume
            .store(clamped.to_bits(), Ordering::Release);
    }
    #[inline]
    pub fn master_volume(&self) -> f32 {
        f32::from_bits(self.master_volume.load(Ordering::Acquire))
    }
    #[inline]
    pub fn bump_stop_all(&self) {
        self.stop_epoch.fetch_add(1, Ordering::Release);
    }
    #[inline]
    pub fn stop_epoch(&self) -> u64 {
        self.stop_epoch.load(Ordering::Acquire)
    }
    #[inline]
    pub fn is_idle(&self) -> bool {
        self.idle.load(Ordering::Acquire)
    }
    #[inline]
    pub fn set_idle(&self, idle: bool) {
        self.idle.store(idle, Ordering::Release);
    }
    #[inline]
    pub fn output_rate(&self) -> u32 {
        self.output_rate.load(Ordering::Acquire)
    }
    #[inline]
    pub fn set_output_rate(&self, rate: u32) {
        self.output_rate.store(rate.max(1), Ordering::Release);
    }
}

/// Computes Scratch's playback rate multiplier for a pitch effect (`2^(pitch / 120)`).
#[inline]
pub fn pitch_rate(pitch: f64) -> f64 {
    if !pitch.is_finite() {
        return 1.0;
    }
    2.0_f64.powf((pitch / 10.0) / 12.0).max(1e-6)
}

/// Computes the 2x2 stereo gain matrix `[ll, lr, rl, rr]` matching `scratch-audio`:
/// - `pan == 0`: stereo bypass `[1, 0, 0, 1]` (no -3 dB attenuation)
/// - `pan != 0`: mono fold + equal-power `cos`/`sin` panning
#[inline]
pub fn pan_matrix(pan: f64) -> [f32; 4] {
    if !pan.is_finite() || pan == 0.0 {
        return [1.0, 0.0, 0.0, 1.0];
    }
    let p = (pan.clamp(-100.0, 100.0) + 100.0) / 200.0;
    let (l, r) = if p <= 0.0 {
        (1.0_f32, 0.0_f32)
    } else if p >= 1.0 {
        (0.0_f32, 1.0_f32)
    } else {
        let angle = p * FRAC_PI_2;
        (angle.cos() as f32, angle.sin() as f32)
    };
    [0.5 * l, 0.5 * l, 0.5 * r, 0.5 * r]
}

#[inline]
pub fn volume_gain(volume: f64) -> f32 {
    if !volume.is_finite() {
        return 0.0;
    }
    (volume.clamp(0.0, 100.0) / 100.0) as f32
}

#[derive(Clone)]
enum VoiceSource {
    Pending,
    Pcm(Arc<Pcm>),
    Stream {
        slot: u8,
        stream_id: u64,
        sample_rate: u32,
        channels: u16,
        total_frames: Option<u64>,
        chunk_start: u64,
        eof: bool,
    },
}

struct Voice {
    used: bool,
    is_music: bool,
    /// Cleared once a voice begins fading out so a replacement voice with the same key can coexist.
    fading_out: bool,
    player: u32,
    target: u32,
    key: SoundKey,
    music_sample: usize,
    seq: u64,
    started_ns: u64,
    source: VoiceSource,
    /// Active streaming chunk and optional 1-chunk lookahead for seamless boundary interpolation.
    chunk: Option<PcmChunk>,
    next_chunk: Option<PcmChunk>,
    /// Frame position within the sound (or within the current stream chunk relative to `chunk_start`).
    position: f64,
    /// Music note timing in seconds.
    elapsed_secs: f64,
    note_duration: f64,
    note_release: f64,
    /// Smoothly ramped parameters.
    cur_rate: f64,
    target_rate: f64,
    rate_step: f64,
    cur_vol: f32,
    target_vol: f32,
    vol_step: f32,
    cur_pan: [f32; 4],
    target_pan: [f32; 4],
    pan_step: [f32; 4],
    ramp_left: u32,
    /// Anti-click amplitude envelope (`0.0..=1.0`).
    env: f32,
}

impl Default for Voice {
    fn default() -> Self {
        Self {
            used: false,
            is_music: false,
            fading_out: false,
            player: 0,
            target: 0,
            key: (0, 0),
            music_sample: 0,
            seq: 0,
            started_ns: 0,
            source: VoiceSource::Pending,
            chunk: None,
            next_chunk: None,
            position: 0.0,
            elapsed_secs: 0.0,
            note_duration: f64::INFINITY,
            note_release: 0.0,
            cur_rate: 1.0,
            target_rate: 1.0,
            rate_step: 0.0,
            cur_vol: 1.0,
            target_vol: 1.0,
            vol_step: 0.0,
            cur_pan: [1.0, 0.0, 0.0, 1.0],
            target_pan: [1.0, 0.0, 0.0, 1.0],
            pan_step: [0.0; 4],
            ramp_left: 0,
            env: 0.0,
        }
    }
}

/// Real-time mixer state. All memory is pre-allocated in [`Mixer::new`].
pub struct Mixer {
    sample_rate: u32,
    voices: Box<[Voice; MAX_VOICES]>,
    streams: Arc<[StreamSlot; MAX_STREAMS]>,
    cmd_rx: ring::Rx<Command>,
    ready_rx: ring::Rx<ReadyMsg>,
    recycle_tx: ring::Tx<Recycle>,
    shared: Arc<SharedControl>,
    next_seq: u64,
    next_stream_id: u64,
    last_stop_epoch: u64,
    cur_master: f32,
    silent_frames: u64,
    was_paused: bool,
    pause_env: f32,
}

/// Handles kept by the player's control, scripts, and decoder threads.
pub struct MixerEndpoints {
    pub cmd_tx: ring::Tx<Command>,
    pub ready_tx: ring::Tx<ReadyMsg>,
    pub recycle_rx: ring::Rx<Recycle>,
    pub streams: Arc<[StreamSlot; MAX_STREAMS]>,
    pub shared: Arc<SharedControl>,
}

impl Mixer {
    pub fn new(sample_rate: u32) -> (Self, MixerEndpoints) {
        let rate = sample_rate.max(1);
        let (cmd_tx, cmd_rx) = ring::channel(CMD_RING_CAP);
        let (ready_tx, ready_rx) = ring::channel(READY_RING_CAP);
        let (recycle_tx, recycle_rx) = ring::channel(RECYCLE_RING_CAP);
        let streams: Arc<[StreamSlot; MAX_STREAMS]> =
            Arc::new(std::array::from_fn(|_| StreamSlot::new()));
        let shared = Arc::new(SharedControl::new(rate));
        let last_stop_epoch = shared.stop_epoch();
        let voices = Box::new(std::array::from_fn(|_| Voice::default()));
        let mixer = Self {
            sample_rate: rate,
            voices,
            streams: streams.clone(),
            cmd_rx,
            ready_rx,
            recycle_tx,
            shared: shared.clone(),
            next_seq: 0,
            next_stream_id: 1,
            last_stop_epoch,
            cur_master: 1.0,
            silent_frames: 0,
            was_paused: false,
            pause_env: 1.0,
        };
        let endpoints = MixerEndpoints {
            cmd_tx,
            ready_tx,
            recycle_rx,
            streams,
            shared,
        };
        (mixer, endpoints)
    }

    #[inline]
    pub fn sample_rate(&self) -> u32 {
        self.sample_rate
    }

    #[inline]
    pub fn set_sample_rate(&mut self, rate: u32) {
        self.sample_rate = rate.max(1);
        self.shared.set_output_rate(self.sample_rate);
    }

    #[inline]
    pub fn active_voices(&self) -> usize {
        self.voices
            .iter()
            .filter(|v| v.used && !v.fading_out)
            .count()
    }

    #[inline]
    pub fn silent_frames(&self) -> u64 {
        self.silent_frames
    }

    /// Drains pending commands and decoder notifications without allocating, freeing, or locking.
    pub fn drain(&mut self, now_ns: u64) {
        let epoch = self.shared.stop_epoch();
        if epoch != self.last_stop_epoch {
            self.last_stop_epoch = epoch;
            self.fade_out_all();
        }
        while let Some(cmd) = self.cmd_rx.pop() {
            self.apply_command(cmd, now_ns);
        }
        while let Some(msg) = self.ready_rx.pop() {
            self.apply_ready(msg, now_ns);
        }
    }

    fn apply_command(&mut self, cmd: Command, now_ns: u64) {
        match cmd {
            Command::Play {
                player,
                target,
                key,
                pitch,
                pan,
                volume,
                started_ns,
                data,
            } => {
                // Replace any existing voice with the same (sprite, sound); clones share `sprite`.
                for v in self.voices.iter_mut() {
                    if v.used && !v.is_music && !v.fading_out && v.key == key {
                        v.fading_out = true;
                        v.player = 0;
                    }
                }
                let rate = pitch_rate(pitch);
                let vol = volume_gain(volume);
                let mat = pan_matrix(pan);
                let idx = self.alloc_voice(false);
                self.next_seq = self.next_seq.wrapping_add(1);
                let v = &mut self.voices[idx];
                v.used = true;
                v.is_music = false;
                v.fading_out = false;
                v.player = player;
                v.target = target;
                v.key = key;
                v.music_sample = 0;
                v.seq = self.next_seq;
                v.started_ns = started_ns;
                v.source = VoiceSource::Pending;
                v.position = 0.0;
                v.elapsed_secs = 0.0;
                v.note_duration = f64::INFINITY;
                v.note_release = 0.0;
                v.cur_rate = rate;
                v.target_rate = rate;
                v.rate_step = 0.0;
                v.cur_vol = vol;
                v.target_vol = vol;
                v.vol_step = 0.0;
                v.cur_pan = mat;
                v.target_pan = mat;
                v.pan_step = [0.0; 4];
                v.ramp_left = 0;
                v.env = 0.0;
                if let Some(data) = data {
                    self.attach_data(idx, data, now_ns);
                }
                self.silent_frames = 0;
                self.shared.set_idle(false);
            }
            Command::PlayMusic {
                sample,
                rate,
                duration,
                release,
                volume,
                started_ns,
                pcm,
            } => {
                if !rate.is_finite() || rate <= 0.0 {
                    if let Some(pcm) = pcm {
                        self.recycle_pcm(pcm);
                    }
                    return;
                }
                let music_count = self
                    .voices
                    .iter()
                    .filter(|v| v.used && v.is_music && !v.fading_out)
                    .count();
                if music_count >= MOST_MUSIC_VOICES {
                    // Evict oldest music voice with a fade-out? Better to skip if full, matching scratch3_music.
                    if let Some(pcm) = pcm {
                        self.recycle_pcm(pcm);
                    }
                    return;
                }
                let vol = volume_gain(volume);
                let idx = self.alloc_voice(true);
                self.next_seq = self.next_seq.wrapping_add(1);
                let v = &mut self.voices[idx];
                v.used = true;
                v.is_music = true;
                v.fading_out = false;
                v.player = 0;
                v.target = 0;
                v.key = (0, 0);
                v.music_sample = sample;
                v.seq = self.next_seq;
                v.started_ns = started_ns;
                v.source = VoiceSource::Pending;
                v.position = 0.0;
                v.elapsed_secs = 0.0;
                v.note_duration = duration;
                v.note_release = release.max(0.01);
                v.cur_rate = rate;
                v.target_rate = rate;
                v.rate_step = 0.0;
                v.cur_vol = vol;
                v.target_vol = vol;
                v.vol_step = 0.0;
                v.cur_pan = [1.0, 0.0, 0.0, 1.0];
                v.target_pan = [1.0, 0.0, 0.0, 1.0];
                v.pan_step = [0.0; 4];
                v.ramp_left = 0;
                v.env = 0.0;
                if let Some(pcm) = pcm {
                    self.attach_data(idx, SoundData::Pcm(pcm), now_ns);
                }
                self.silent_frames = 0;
                self.shared.set_idle(false);
            }
            Command::Attach { player, data } => {
                let mut attached = false;
                for idx in 0..MAX_VOICES {
                    let v = &self.voices[idx];
                    if v.used
                        && !v.fading_out
                        && !v.is_music
                        && v.player == player
                        && matches!(v.source, VoiceSource::Pending)
                    {
                        self.attach_data(idx, data.clone(), now_ns);
                        attached = true;
                    }
                }
                if let SoundData::Pcm(pcm) = data {
                    // Hand back our extra Arc clone (or the only one if the voice already stopped).
                    let _ = attached;
                    self.recycle_pcm(pcm);
                }
            }
            Command::Effects {
                target,
                pitch,
                pan,
                volume,
            } => {
                let ramp = self.ramp_frames();
                let new_rate = pitch_rate(pitch);
                let new_vol = volume_gain(volume);
                let new_pan = pan_matrix(pan);
                for v in self.voices.iter_mut() {
                    if v.used && !v.is_music && !v.fading_out && v.target == target {
                        v.target_rate = new_rate;
                        v.target_vol = new_vol;
                        v.target_pan = new_pan;
                        if matches!(v.source, VoiceSource::Pending) {
                            v.cur_rate = new_rate;
                            v.cur_vol = new_vol;
                            v.cur_pan = new_pan;
                            v.ramp_left = 0;
                        } else {
                            let inv = 1.0 / ramp as f64;
                            let inv_f = 1.0 / ramp as f32;
                            v.rate_step = (new_rate - v.cur_rate) * inv;
                            v.vol_step = (new_vol - v.cur_vol) * inv_f;
                            for i in 0..4 {
                                v.pan_step[i] = (new_pan[i] - v.cur_pan[i]) * inv_f;
                            }
                            v.ramp_left = ramp;
                        }
                    }
                }
            }
            Command::Stop(player) => {
                for idx in 0..MAX_VOICES {
                    if self.voices[idx].used
                        && !self.voices[idx].is_music
                        && !self.voices[idx].fading_out
                        && self.voices[idx].player == player
                    {
                        if matches!(self.voices[idx].source, VoiceSource::Pending) {
                            self.clear_voice(idx);
                        } else {
                            self.voices[idx].fading_out = true;
                            self.voices[idx].player = 0;
                        }
                    }
                }
            }
            Command::StopTarget(target) => {
                for idx in 0..MAX_VOICES {
                    if self.voices[idx].used
                        && !self.voices[idx].is_music
                        && !self.voices[idx].fading_out
                        && self.voices[idx].target == target
                    {
                        if matches!(self.voices[idx].source, VoiceSource::Pending) {
                            self.clear_voice(idx);
                        } else {
                            self.voices[idx].fading_out = true;
                            self.voices[idx].player = 0;
                        }
                    }
                }
            }
            Command::StopAll => self.fade_out_all(),
            Command::SetRate(rate) => self.set_sample_rate(rate),
        }
    }

    fn apply_ready(&mut self, msg: ReadyMsg, now_ns: u64) {
        match msg {
            ReadyMsg::Sound { key, data } => {
                for idx in 0..MAX_VOICES {
                    let v = &self.voices[idx];
                    if v.used
                        && !v.fading_out
                        && !v.is_music
                        && v.key == key
                        && matches!(v.source, VoiceSource::Pending)
                    {
                        self.attach_data(idx, data.clone(), now_ns);
                    }
                }
                if let SoundData::Pcm(pcm) = data {
                    self.recycle_pcm(pcm);
                }
            }
            ReadyMsg::Music { sample, pcm } => {
                for idx in 0..MAX_VOICES {
                    let v = &self.voices[idx];
                    if v.used
                        && !v.fading_out
                        && v.is_music
                        && v.music_sample == sample
                        && matches!(v.source, VoiceSource::Pending)
                    {
                        self.attach_data(idx, SoundData::Pcm(pcm.clone()), now_ns);
                    }
                }
                self.recycle_pcm(pcm);
            }
        }
    }

    fn attach_data(&mut self, idx: usize, data: SoundData, now_ns: u64) {
        let late_secs = (now_ns.saturating_sub(self.voices[idx].started_ns)) as f64 * 1e-9;
        let rate = self.voices[idx].target_rate;
        match data {
            SoundData::Pcm(pcm) => {
                let frames = pcm.frame_count();
                if frames == 0 {
                    self.recycle_pcm(pcm);
                    self.clear_voice(idx);
                    return;
                }
                let offset = if late_secs > 0.02 {
                    late_secs * rate * pcm.sample_rate as f64
                } else {
                    0.0
                };
                if offset >= frames as f64
                    || (self.voices[idx].is_music
                        && late_secs
                            >= self.voices[idx].note_duration + self.voices[idx].note_release)
                {
                    self.recycle_pcm(pcm);
                    self.clear_voice(idx);
                    return;
                }
                let v = &mut self.voices[idx];
                v.source = VoiceSource::Pcm(pcm);
                v.position = offset;
                v.elapsed_secs = if late_secs > 0.02 { late_secs } else { 0.0 };
                v.env = 0.0;
            }
            SoundData::Stream(spec) => {
                let offset = if late_secs > 0.02 {
                    (late_secs * rate * spec.sample_rate as f64).round() as u64
                } else {
                    0
                };
                if let Some(total) = spec.total_frames
                    && offset >= total
                {
                    self.clear_voice(idx);
                    return;
                }
                let Some(slot_idx) = self.alloc_stream_slot() else {
                    self.clear_voice(idx);
                    return;
                };
                self.next_stream_id = self.next_stream_id.wrapping_add(1).max(1);
                let sid = self.next_stream_id;
                let slot = &self.streams[slot_idx];
                // Recycle any leftover chunks from an earlier stream on this slot.
                while let Some(c) = slot.ready_rx.pop() {
                    let _ = slot.free_tx.push(c);
                }
                slot.stream_id.store(sid, Ordering::Release);
                slot.sound_sprite.store(spec.sound.0, Ordering::Release);
                slot.sound_index.store(spec.sound.1, Ordering::Release);
                slot.start_frame.store(offset, Ordering::Release);
                slot.eof_seen.store(false, Ordering::Release);
                slot.state.store(STREAM_ACTIVE, Ordering::Release);

                let v = &mut self.voices[idx];
                v.source = VoiceSource::Stream {
                    slot: slot_idx as u8,
                    stream_id: sid,
                    sample_rate: spec.sample_rate.max(1),
                    channels: spec.channels.clamp(1, 2),
                    total_frames: spec.total_frames,
                    chunk_start: offset,
                    eof: false,
                };
                v.position = 0.0;
                v.env = 0.0;
            }
        }
    }

    fn alloc_stream_slot(&self) -> Option<usize> {
        self.streams
            .iter()
            .position(|s| s.state.load(Ordering::Acquire) == STREAM_IDLE)
    }

    fn alloc_voice(&mut self, _music: bool) -> usize {
        if let Some(idx) = self.voices.iter().position(|v| !v.used) {
            return idx;
        }
        // Prefer stealing a fading-out voice first, otherwise steal the oldest active voice.
        let mut best = 0;
        let mut best_key = (true, u64::MAX);
        for (i, v) in self.voices.iter().enumerate() {
            let key = (!v.fading_out, v.seq);
            if key < best_key {
                best_key = key;
                best = i;
            }
        }
        self.clear_voice(best);
        best
    }

    fn fade_out_all(&mut self) {
        for idx in 0..MAX_VOICES {
            if self.voices[idx].used {
                if matches!(self.voices[idx].source, VoiceSource::Pending) {
                    self.clear_voice(idx);
                } else {
                    self.voices[idx].fading_out = true;
                    self.voices[idx].player = 0;
                }
            }
        }
    }

    fn clear_voice(&mut self, idx: usize) {
        let (old_source, old_chunk, old_next) = {
            let v = &mut self.voices[idx];
            v.used = false;
            v.fading_out = false;
            v.player = 0;
            v.env = 0.0;
            (
                std::mem::replace(&mut v.source, VoiceSource::Pending),
                v.chunk.take(),
                v.next_chunk.take(),
            )
        };
        match old_source {
            VoiceSource::Pending => {}
            VoiceSource::Pcm(pcm) => {
                self.recycle_pcm(pcm);
            }
            VoiceSource::Stream { slot, .. } => {
                let s = &self.streams[slot as usize];
                if let Some(chunk) = old_chunk {
                    let _ = s.free_tx.push(chunk);
                }
                if let Some(chunk) = old_next {
                    let _ = s.free_tx.push(chunk);
                }
                while let Some(c) = s.ready_rx.pop() {
                    let _ = s.free_tx.push(c);
                }
                s.state.store(STREAM_STOPPING, Ordering::Release);
            }
        }
    }

    #[inline]
    fn recycle_pcm(&self, pcm: Arc<Pcm>) {
        // Push into the recycle ring so refcount drop to zero happens off the audio thread.
        let _ = self.recycle_tx.push(Recycle::Pcm(pcm));
    }

    #[inline]
    fn ramp_frames(&self) -> u32 {
        ((EFFECT_RAMP_SECS * self.sample_rate as f64) as u32).max(1)
    }
    #[inline]
    fn fade_in_step(&self) -> f32 {
        1.0 / ((FADE_IN_SECS * self.sample_rate as f64) as f32).max(1.0)
    }
    #[inline]
    fn fade_out_step(&self) -> f32 {
        1.0 / ((FADE_OUT_SECS * self.sample_rate as f64) as f32).max(1.0)
    }

    /// Renders interleaved stereo `f32` frames (`[L0, R0, L1, R1, ...]`).
    /// Performs zero allocations, zero frees, and zero blocking calls.
    pub fn render_stereo(&mut self, out: &mut [f32], now_ns: u64) {
        self.drain(now_ns);
        out.fill(0.0);
        let frames = out.len() / 2;
        if frames == 0 {
            return;
        }
        let paused = self.shared.is_paused();
        let target_master = if self.shared.is_muted() {
            0.0
        } else {
            self.shared.master_volume()
        };
        let master_step = (target_master - self.cur_master) / self.ramp_frames() as f32;
        let fade_in = self.fade_in_step();
        let fade_out = self.fade_out_step();
        let out_rate = self.sample_rate as f64;
        let dt = 1.0 / out_rate;
        let end_fade_secs = FADE_OUT_SECS;

        let mut any_active = false;
        if !paused {
            self.was_paused = false;
            self.pause_env = (self.pause_env + fade_in).min(1.0);
        } else if !self.was_paused {
            self.was_paused = true;
        }

        for idx in 0..MAX_VOICES {
            if !self.voices[idx].used {
                continue;
            }
            if matches!(self.voices[idx].source, VoiceSource::Pending) {
                any_active = true;
                continue;
            }
            if paused && self.pause_env <= 0.0 {
                // Voices remain suspended at their exact playback positions while paused.
                continue;
            }
            any_active = true;
            let mut finished = false;
            let mut v_master = self.cur_master;
            let mut v_pause = self.pause_env;
            for f in 0..frames {
                if (target_master - v_master).abs() <= master_step.abs() {
                    v_master = target_master;
                } else {
                    v_master += master_step;
                }
                if paused {
                    v_pause = (v_pause - fade_out).max(0.0);
                    if v_pause <= 0.0 {
                        break;
                    }
                } else {
                    v_pause = (v_pause + fade_in).min(1.0);
                }

                let (sample, src_rate, remaining_secs) =
                    match sample_voice(&mut self.voices[idx], &self.streams) {
                        Some(s) => s,
                        None => {
                            finished = true;
                            break;
                        }
                    };

                let v = &mut self.voices[idx];
                if v.ramp_left > 0 {
                    v.cur_rate += v.rate_step;
                    v.cur_vol += v.vol_step;
                    for i in 0..4 {
                        v.cur_pan[i] += v.pan_step[i];
                    }
                    v.ramp_left -= 1;
                    if v.ramp_left == 0 {
                        v.cur_rate = v.target_rate;
                        v.cur_vol = v.target_vol;
                        v.cur_pan = v.target_pan;
                    }
                }

                // Voice start/stop/end envelope.
                if v.fading_out {
                    v.env = (v.env - fade_out).max(0.0);
                    if v.env <= 0.0 {
                        finished = true;
                        break;
                    }
                } else if v.is_music && v.elapsed_secs >= v.note_duration {
                    let over = v.elapsed_secs - v.note_duration;
                    if over >= v.note_release {
                        finished = true;
                        break;
                    }
                    let rel = 1.0 - (over / v.note_release) as f32;
                    v.env = v.env.min(rel);
                } else if let Some(rem) = remaining_secs
                    && rem <= end_fade_secs
                {
                    let tail = (rem / end_fade_secs).clamp(0.0, 1.0) as f32;
                    v.env = (v.env + fade_in).min(1.0).min(tail);
                } else {
                    v.env = (v.env + fade_in).min(1.0);
                }

                let gain = v.cur_vol * v_master * v.env * v_pause;
                let (in_l, in_r) = sample;
                let pan = v.cur_pan;
                let out_l = (in_l * pan[0] + in_r * pan[1]) * gain;
                let out_r = (in_l * pan[2] + in_r * pan[3]) * gain;
                out[f * 2] += out_l;
                out[f * 2 + 1] += out_r;

                v.position += (src_rate as f64 / out_rate) * v.cur_rate;
                v.elapsed_secs += dt;
            }
            if finished {
                self.clear_voice(idx);
            }
        }

        // Advance shared master and pause envelopes by this block.
        let delta_master = master_step * frames as f32;
        if (target_master - self.cur_master).abs() <= delta_master.abs() {
            self.cur_master = target_master;
        } else {
            self.cur_master += delta_master;
        }
        if paused {
            self.pause_env = (self.pause_env - fade_out * frames as f32).max(0.0);
        } else {
            self.pause_env = (self.pause_env + fade_in * frames as f32).min(1.0);
        }

        for s in out.iter_mut() {
            *s = if s.is_finite() {
                s.clamp(-1.0, 1.0)
            } else {
                0.0
            };
        }

        if paused || !any_active {
            self.silent_frames = self.silent_frames.saturating_add(frames as u64);
            if self.silent_frames >= self.sample_rate as u64 {
                self.shared.set_idle(true);
            }
        } else {
            self.silent_frames = 0;
            self.shared.set_idle(false);
        }
    }
}

/// Samples a voice at its current fractional position with linear interpolation.
/// Returns `((left, right), source_rate, optional_remaining_secs)`.
fn sample_voice(
    v: &mut Voice,
    streams: &[StreamSlot; MAX_STREAMS],
) -> Option<((f32, f32), u32, Option<f64>)> {
    const INV_I16: f32 = 1.0 / 32768.0;
    match &mut v.source {
        VoiceSource::Pending => None,
        VoiceSource::Pcm(pcm) => {
            let frames = pcm.frame_count();
            if v.position >= frames as f64 {
                return None;
            }
            let ch = usize::from(pcm.channels);
            let idx0 = v.position as usize;
            let idx1 = (idx0 + 1).min(frames - 1);
            let frac = (v.position - idx0 as f64) as f32;
            let (l, r) = if ch == 1 {
                let s0 = pcm.samples[idx0] as f32 * INV_I16;
                let s1 = pcm.samples[idx1] as f32 * INV_I16;
                let s = s0 + (s1 - s0) * frac;
                (s, s)
            } else {
                let b0 = idx0 * 2;
                let b1 = idx1 * 2;
                let l0 = pcm.samples[b0] as f32 * INV_I16;
                let r0 = pcm.samples[b0 + 1] as f32 * INV_I16;
                let l1 = pcm.samples[b1] as f32 * INV_I16;
                let r1 = pcm.samples[b1 + 1] as f32 * INV_I16;
                (l0 + (l1 - l0) * frac, r0 + (r1 - r0) * frac)
            };
            let rem_frames = (frames as f64 - v.position).max(0.0);
            let rem_secs = rem_frames / (pcm.sample_rate as f64 * v.cur_rate.max(1e-6));
            Some(((l, r), pcm.sample_rate, Some(rem_secs)))
        }
        VoiceSource::Stream {
            slot,
            sample_rate,
            channels,
            total_frames,
            chunk_start,
            eof,
            ..
        } => {
            let s = &streams[*slot as usize];
            let rate = *sample_rate;
            loop {
                if let Some(chunk) = v.chunk.as_ref() {
                    if v.position < chunk.frames as f64 {
                        break;
                    }
                    *chunk_start += chunk.frames as u64;
                    v.position -= chunk.frames as f64;
                    *eof |= chunk.eof;
                    if let Some(old) = v.chunk.take() {
                        let _ = s.free_tx.push(old);
                    }
                    if let Some(lookahead) = v.next_chunk.take() {
                        *channels = lookahead.channels;
                        *eof |= lookahead.eof;
                        if lookahead.frames == 0 {
                            let _ = s.free_tx.push(lookahead);
                        } else {
                            v.chunk = Some(lookahead);
                            continue;
                        }
                    }
                }
                if *eof {
                    return None;
                }
                match s.ready_rx.pop() {
                    Some(next) => {
                        *channels = next.channels;
                        *eof |= next.eof;
                        if next.frames == 0 {
                            let _ = s.free_tx.push(next);
                            if *eof {
                                return None;
                            }
                            continue;
                        }
                        v.chunk = Some(next);
                    }
                    None => {
                        if s.eof_seen.load(Ordering::Acquire) {
                            return None;
                        }
                        // Underrun: hold silence without advancing position until the next chunk arrives.
                        return Some(((0.0, 0.0), 0, None));
                    }
                }
            }
            let idx0 = v.position as usize;
            let frac = (v.position - idx0 as f64) as f32;
            let read_frame = |chunk: &PcmChunk, i: usize| -> (f32, f32) {
                let ch = usize::from(chunk.channels.max(1));
                let b = i * ch;
                if ch == 1 {
                    let val = chunk.data[b] as f32 * INV_I16;
                    (val, val)
                } else {
                    (
                        chunk.data[b] as f32 * INV_I16,
                        chunk.data[b + 1] as f32 * INV_I16,
                    )
                }
            };
            let (l0, r0) = read_frame(v.chunk.as_ref()?, idx0);
            let (l1, r1) = if idx0 + 1 < v.chunk.as_ref()?.frames {
                read_frame(v.chunk.as_ref()?, idx0 + 1)
            } else {
                // Peek the first frame of the next chunk so interpolation across chunk boundaries
                // matches decoding the whole sound in one piece.
                if v.next_chunk.is_none() && !v.chunk.as_ref()?.eof {
                    while let Some(c) = s.ready_rx.pop() {
                        if c.frames > 0 {
                            v.next_chunk = Some(c);
                            break;
                        }
                        *eof |= c.eof;
                        let _ = s.free_tx.push(c);
                        if *eof {
                            break;
                        }
                    }
                }
                match v.next_chunk.as_ref() {
                    Some(next) if next.frames > 0 => read_frame(next, 0),
                    _ => (l0, r0),
                }
            };
            let sample = (l0 + (l1 - l0) * frac, r0 + (r1 - r0) * frac);
            let rem_secs = total_frames.map(|total| {
                let abs_pos = *chunk_start as f64 + v.position;
                (total as f64 - abs_pos).max(0.0) / (rate as f64 * v.cur_rate.max(1e-6))
            });
            Some((sample, rate, rem_secs))
        }
    }
}
