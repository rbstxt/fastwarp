//! Decodes WAV (PCM and Scratch IMA ADPCM) and MP3 into 16-bit integer PCM, either all at once
//! or as a stream of chunks for long sounds.
//!
//! The legacy ADPCM fallback is ported from TurboWarp/scratch-audio (`src/ADPCMSoundDecoder.js`,
//! MPL-2.0) by way of `engine/web/host/audio.js`.

use std::fmt;
use std::io::Cursor;
use std::sync::Arc;
use symphonia::core::audio::sample::Sample;
use symphonia::core::codecs::audio::{AudioDecoder, AudioDecoderOptions};
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::{
    FormatOptions, FormatReader, SeekMode, SeekTo, TrackType, probe::Hint,
};
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::units::{Time, TimeBase};

pub const DEFAULT_SAMPLE_RATE: u32 = 44_100;
/// Sounds estimated longer than this are streamed instead of kept fully decoded in memory.
pub const STREAM_THRESHOLD_SECS: f64 = 10.0;

/// Immutable decoded 16-bit PCM shared between the bank and voices.
#[derive(Clone, Debug)]
pub struct Pcm {
    pub sample_rate: u32,
    /// Always `1` (mono) or `2` (stereo). Channels past 2 are folded down to stereo.
    pub channels: u16,
    /// Interleaved signed 16-bit samples.
    pub samples: Arc<[i16]>,
}

impl Pcm {
    pub fn new(sample_rate: u32, channels: u16, samples: Vec<i16>) -> Self {
        Self {
            sample_rate: sample_rate.max(1),
            channels: channels.clamp(1, 2),
            samples: Arc::from(samples.into_boxed_slice()),
        }
    }

    #[inline]
    pub fn frame_count(&self) -> usize {
        self.samples.len() / usize::from(self.channels.max(1))
    }

    #[inline]
    pub fn duration_secs(&self) -> f64 {
        self.frame_count() as f64 / self.sample_rate.max(1) as f64
    }
}

/// Basic metadata discovered without decoding the whole file.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct AudioInfo {
    pub sample_rate: u32,
    pub channels: u16,
    pub frames: Option<u64>,
}

impl AudioInfo {
    pub fn duration_secs(&self) -> Option<f64> {
        let frames = self.frames?;
        (self.sample_rate > 0).then(|| frames as f64 / self.sample_rate as f64)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DecodeError {
    Empty,
    Unsupported(String),
    Failed(String),
}

impl fmt::Display for DecodeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Empty => f.write_str("audio input is empty"),
            Self::Unsupported(m) => write!(f, "unsupported audio format: {m}"),
            Self::Failed(m) => write!(f, "audio decode failed: {m}"),
        }
    }
}

impl std::error::Error for DecodeError {}

/// Quickly probes sample rate, channel count and (when the container knows it) total frame count.
pub fn probe_info(bytes: Arc<[u8]>, format_hint: Option<&str>) -> Option<AudioInfo> {
    if bytes.is_empty() {
        return None;
    }
    if let Ok((format, track_id, time_base, sample_rate, channels, frames)) =
        open_symphonia_format(bytes.clone(), format_hint)
    {
        let _ = (format, track_id, time_base);
        return Some(AudioInfo {
            sample_rate,
            channels: channels.min(2) as u16,
            frames,
        });
    }
    if is_riff_wave(&bytes) {
        if let Ok(header) = ScratchAdpcmHeader::parse(&bytes) {
            return Some(AudioInfo {
                sample_rate: header.sample_rate,
                channels: 1,
                frames: Some(header.total_frames as u64),
            });
        }
        if let Ok(header) = PcmWavHeader::parse(&bytes) {
            return Some(AudioInfo {
                sample_rate: header.sample_rate,
                channels: header.channels.min(2),
                frames: Some(header.total_frames as u64),
            });
        }
    }
    None
}

/// Decodes the entire file into 16-bit PCM.
pub fn decode_whole(bytes: &[u8], format_hint: Option<&str>) -> Result<Pcm, DecodeError> {
    if bytes.is_empty() {
        return Err(DecodeError::Empty);
    }
    let arc: Arc<[u8]> = Arc::from(bytes);
    decode_whole_arc(arc, format_hint)
}

/// Decodes the entire shared byte buffer into 16-bit PCM without copying the input.
pub fn decode_whole_arc(bytes: Arc<[u8]>, format_hint: Option<&str>) -> Result<Pcm, DecodeError> {
    if bytes.is_empty() {
        return Err(DecodeError::Empty);
    }
    let mut decoder = StreamDecoder::open(bytes, format_hint)?;
    let mut samples = Vec::new();
    let mut chunk = Vec::with_capacity(4096 * usize::from(decoder.channels()));
    while decoder.read_frames(&mut chunk, 4096)? > 0 {
        samples.extend_from_slice(&chunk);
    }
    if samples.is_empty() {
        return Err(DecodeError::Failed(
            "decoded stream produced zero samples".into(),
        ));
    }
    Ok(Pcm::new(decoder.sample_rate(), decoder.channels(), samples))
}

/// Incremental decoder yielding identical `i16` samples and frame counts as [`decode_whole`].
pub struct StreamDecoder {
    sample_rate: u32,
    channels: u16,
    total_frames: Option<u64>,
    inner: InnerDecoder,
    /// Leftover interleaved `i16` samples from the previous decoded packet/block.
    pending: Vec<i16>,
    pending_pos: usize,
    /// Leading frames to discard after an inaccurate seek.
    skip_frames: u64,
    eof: bool,
}

enum InnerDecoder {
    Symphonia {
        format: Box<dyn FormatReader>,
        decoder: Box<dyn AudioDecoder>,
        track_id: u32,
        time_base: Option<TimeBase>,
        packet_buf: Vec<i16>,
    },
    ScratchAdpcm {
        bytes: Arc<[u8]>,
        header: ScratchAdpcmHeader,
        block: usize,
    },
    PcmWav {
        bytes: Arc<[u8]>,
        header: PcmWavHeader,
        frame: usize,
    },
}

impl StreamDecoder {
    pub fn open(bytes: Arc<[u8]>, format_hint: Option<&str>) -> Result<Self, DecodeError> {
        if bytes.is_empty() {
            return Err(DecodeError::Empty);
        }
        match open_symphonia(bytes.clone(), format_hint) {
            Ok((format, decoder, track_id, time_base, sample_rate, channels, total_frames)) => {
                Ok(Self {
                    sample_rate,
                    channels,
                    total_frames,
                    inner: InnerDecoder::Symphonia {
                        format,
                        decoder,
                        track_id,
                        time_base,
                        packet_buf: Vec::new(),
                    },
                    pending: Vec::new(),
                    pending_pos: 0,
                    skip_frames: 0,
                    eof: false,
                })
            }
            Err(symphonia_err) => {
                if is_riff_wave(&bytes) {
                    if let Ok(header) = ScratchAdpcmHeader::parse(&bytes) {
                        return Ok(Self {
                            sample_rate: header.sample_rate,
                            channels: 1,
                            total_frames: Some(header.total_frames as u64),
                            inner: InnerDecoder::ScratchAdpcm {
                                bytes,
                                header,
                                block: 0,
                            },
                            pending: Vec::new(),
                            pending_pos: 0,
                            skip_frames: 0,
                            eof: false,
                        });
                    }
                    if let Ok(header) = PcmWavHeader::parse(&bytes) {
                        return Ok(Self {
                            sample_rate: header.sample_rate,
                            channels: header.channels.min(2),
                            total_frames: Some(header.total_frames as u64),
                            inner: InnerDecoder::PcmWav {
                                bytes,
                                header,
                                frame: 0,
                            },
                            pending: Vec::new(),
                            pending_pos: 0,
                            skip_frames: 0,
                            eof: false,
                        });
                    }
                }
                Err(symphonia_err)
            }
        }
    }

    #[inline]
    pub fn sample_rate(&self) -> u32 {
        self.sample_rate
    }
    #[inline]
    pub fn channels(&self) -> u16 {
        self.channels
    }
    #[inline]
    pub fn total_frames(&self) -> Option<u64> {
        self.total_frames
    }

    /// Seeks so the next sample produced is at `target_frame` (best effort for MP3 without index).
    pub fn seek_to_frame(&mut self, target_frame: u64) {
        self.pending.clear();
        self.pending_pos = 0;
        self.skip_frames = 0;
        self.eof = false;
        if target_frame == 0 {
            match &mut self.inner {
                InnerDecoder::Symphonia {
                    format,
                    decoder,
                    track_id,
                    ..
                } => {
                    let _ = format.seek(
                        SeekMode::Accurate,
                        SeekTo::Time {
                            time: Time::ZERO,
                            track_id: Some(*track_id),
                        },
                    );
                    decoder.reset();
                }
                InnerDecoder::ScratchAdpcm { block, .. } => *block = 0,
                InnerDecoder::PcmWav { frame, .. } => *frame = 0,
            }
            return;
        }
        match &mut self.inner {
            InnerDecoder::Symphonia {
                format,
                decoder,
                track_id,
                time_base,
                ..
            } => {
                let secs = target_frame as f64 / self.sample_rate.max(1) as f64;
                if let Some(time) = Time::try_from_secs_f64(secs)
                    && let Ok(seeked) = format.seek(
                        SeekMode::Accurate,
                        SeekTo::Time {
                            time,
                            track_id: Some(*track_id),
                        },
                    )
                {
                    decoder.reset();
                    if let Some(tb) = time_base
                        && let Some(actual_time) = tb.calc_time(seeked.actual_ts)
                    {
                        let actual_frame = (actual_time.as_secs_f64()
                            * self.sample_rate.max(1) as f64)
                            .round() as u64;
                        self.skip_frames = target_frame.saturating_sub(actual_frame);
                    }
                } else {
                    self.skip_frames = target_frame;
                }
            }
            InnerDecoder::ScratchAdpcm { header, block, .. } => {
                let spb = header.samples_per_block as u64;
                *block = (target_frame / spb) as usize;
                self.skip_frames = target_frame % spb;
                if *block >= header.block_count() {
                    self.eof = true;
                }
            }
            InnerDecoder::PcmWav { header, frame, .. } => {
                *frame = (target_frame as usize).min(header.total_frames);
                if *frame >= header.total_frames {
                    self.eof = true;
                }
            }
        }
    }

    /// Reads up to `max_frames` interleaved frames into `out`, replacing its contents.
    /// Returns the number of frames written (`0` at EOF).
    pub fn read_frames(
        &mut self,
        out: &mut Vec<i16>,
        max_frames: usize,
    ) -> Result<usize, DecodeError> {
        out.clear();
        let ch = usize::from(self.channels.max(1));
        let want_samples = max_frames.saturating_mul(ch);
        if want_samples == 0 {
            return Ok(0);
        }
        out.reserve(want_samples);
        while out.len() < want_samples {
            if self.pending_pos < self.pending.len() {
                if self.skip_frames > 0 {
                    let avail_frames = ((self.pending.len() - self.pending_pos) / ch) as u64;
                    let drop_frames = avail_frames.min(self.skip_frames);
                    self.pending_pos += drop_frames as usize * ch;
                    self.skip_frames -= drop_frames;
                    continue;
                }
                let take = (want_samples - out.len()).min(self.pending.len() - self.pending_pos);
                out.extend_from_slice(&self.pending[self.pending_pos..self.pending_pos + take]);
                self.pending_pos += take;
                continue;
            }
            if self.eof {
                break;
            }
            self.pending.clear();
            self.pending_pos = 0;
            if !self.fill_next()? {
                self.eof = true;
                break;
            }
        }
        Ok(out.len() / ch)
    }

    fn fill_next(&mut self) -> Result<bool, DecodeError> {
        match &mut self.inner {
            InnerDecoder::Symphonia {
                format,
                decoder,
                track_id,
                packet_buf,
                ..
            } => loop {
                let packet = match format.next_packet() {
                    Ok(Some(packet)) => packet,
                    Ok(None) => return Ok(false),
                    Err(SymphoniaError::IoError(err))
                        if err.kind() == std::io::ErrorKind::UnexpectedEof =>
                    {
                        return Ok(false);
                    }
                    Err(SymphoniaError::ResetRequired) => return Ok(false),
                    Err(err) => return Err(DecodeError::Failed(err.to_string())),
                };
                if packet.track_id != *track_id {
                    continue;
                }
                match decoder.decode(&packet) {
                    Ok(audio_buf) => {
                        let spec = audio_buf.spec();
                        self.sample_rate = spec.rate().max(1);
                        let src_ch = spec.channels().count().max(1);
                        let count = audio_buf.samples_interleaved();
                        if count == 0 {
                            continue;
                        }
                        packet_buf.resize(count, i16::MID);
                        audio_buf.copy_to_slice_interleaved(&mut *packet_buf);
                        if src_ch <= 2 {
                            self.channels = src_ch as u16;
                            self.pending.extend_from_slice(packet_buf);
                        } else {
                            self.channels = 2;
                            self.pending.reserve((count / src_ch) * 2);
                            for frame in packet_buf.chunks_exact(src_ch) {
                                self.pending.push(frame[0]);
                                self.pending.push(frame[1]);
                            }
                        }
                        return Ok(true);
                    }
                    Err(SymphoniaError::DecodeError(_)) => continue,
                    Err(SymphoniaError::IoError(_)) => return Ok(false),
                    Err(err) => return Err(DecodeError::Failed(err.to_string())),
                }
            },
            InnerDecoder::ScratchAdpcm {
                bytes,
                header,
                block,
            } => {
                if *block >= header.block_count() {
                    return Ok(false);
                }
                header.decode_block(bytes, *block, &mut self.pending);
                *block += 1;
                Ok(!self.pending.is_empty())
            }
            InnerDecoder::PcmWav {
                bytes,
                header,
                frame,
            } => {
                if *frame >= header.total_frames {
                    return Ok(false);
                }
                let take = (header.total_frames - *frame).min(2048);
                header.decode_frames(bytes, *frame, take, &mut self.pending);
                *frame += take;
                Ok(!self.pending.is_empty())
            }
        }
    }
}

#[allow(clippy::type_complexity)]
fn open_symphonia_format(
    bytes: Arc<[u8]>,
    format_hint: Option<&str>,
) -> Result<
    (
        Box<dyn FormatReader>,
        u32,
        Option<TimeBase>,
        u32,
        usize,
        Option<u64>,
    ),
    DecodeError,
> {
    let mss = MediaSourceStream::new(Box::new(Cursor::new(bytes)), Default::default());
    let mut hint = Hint::new();
    if let Some(ext) = format_hint {
        let cleaned = ext.trim_start_matches('.');
        if !cleaned.is_empty() {
            hint.with_extension(cleaned);
        }
    }
    let format = symphonia::default::get_probe()
        .probe(
            &hint,
            mss,
            FormatOptions::default(),
            MetadataOptions::default(),
        )
        .map_err(|e| DecodeError::Unsupported(e.to_string()))?;
    let track = format
        .default_track(TrackType::Audio)
        .ok_or_else(|| DecodeError::Unsupported("no audio track".into()))?;
    let track_id = track.id;
    let time_base = track.time_base;
    let audio_params = track
        .codec_params
        .as_ref()
        .and_then(|p| p.audio())
        .ok_or_else(|| DecodeError::Unsupported("missing audio codec params".into()))?;
    let sample_rate = audio_params
        .sample_rate
        .unwrap_or(DEFAULT_SAMPLE_RATE)
        .max(1);
    let src_ch = audio_params
        .channels
        .as_ref()
        .map(|c| c.count())
        .unwrap_or(1)
        .max(1);
    let frames = track.num_frames.or_else(|| {
        let (tb, dur) = (time_base?, track.duration?);
        let t = tb.calc_duration(dur)?;
        Some((t.as_secs_f64() * sample_rate as f64).round() as u64)
    });
    Ok((format, track_id, time_base, sample_rate, src_ch, frames))
}

#[allow(clippy::type_complexity)]
fn open_symphonia(
    bytes: Arc<[u8]>,
    format_hint: Option<&str>,
) -> Result<
    (
        Box<dyn FormatReader>,
        Box<dyn AudioDecoder>,
        u32,
        Option<TimeBase>,
        u32,
        u16,
        Option<u64>,
    ),
    DecodeError,
> {
    let (format, track_id, time_base, sample_rate, src_ch, frames) =
        open_symphonia_format(bytes, format_hint)?;
    let audio_params = format
        .tracks()
        .iter()
        .find(|t| t.id == track_id)
        .and_then(|t| t.codec_params.as_ref())
        .and_then(|p| p.audio())
        .ok_or_else(|| DecodeError::Unsupported("missing audio codec params".into()))?;
    let decoder = symphonia::default::get_codecs()
        .make_audio_decoder(audio_params, &AudioDecoderOptions::default())
        .map_err(|e| DecodeError::Unsupported(e.to_string()))?;
    Ok((
        format,
        decoder,
        track_id,
        time_base,
        sample_rate,
        src_ch.min(2) as u16,
        frames,
    ))
}

#[inline]
fn is_riff_wave(bytes: &[u8]) -> bool {
    bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WAVE"
}

fn find_wav_chunk_range(bytes: &[u8], target: &[u8; 4]) -> Option<(usize, usize)> {
    if !is_riff_wave(bytes) {
        return None;
    }
    let mut pos = 12usize;
    while pos + 8 <= bytes.len() {
        let id = &bytes[pos..pos + 4];
        let size = u32::from_le_bytes([
            bytes[pos + 4],
            bytes[pos + 5],
            bytes[pos + 6],
            bytes[pos + 7],
        ]) as usize;
        pos += 8;
        let end = pos.saturating_add(size).min(bytes.len());
        if id == target {
            return Some((pos, end));
        }
        pos = pos.saturating_add(size + (size & 1));
    }
    None
}

// scratch-audio src/ADPCMSoundDecoder.js
const IMA_STEP_TABLE: [i32; 89] = [
    7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66,
    73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449,
    494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272,
    2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493,
    10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
];
const IMA_INDEX_TABLE: [i32; 16] = [-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8];

#[derive(Clone, Copy)]
struct ScratchAdpcmHeader {
    sample_rate: u32,
    samples_per_block: usize,
    block_size: usize,
    data_start: usize,
    data_end: usize,
    total_frames: usize,
}

impl ScratchAdpcmHeader {
    fn parse(bytes: &[u8]) -> Result<Self, DecodeError> {
        let (fs, fe) = find_wav_chunk_range(bytes, b"fmt ")
            .ok_or_else(|| DecodeError::Unsupported("missing WAV fmt chunk".into()))?;
        let fmt = &bytes[fs..fe];
        if fmt.len() < 20 {
            return Err(DecodeError::Failed("ADPCM fmt chunk too short".into()));
        }
        let encoding = u16::from_le_bytes([fmt[0], fmt[1]]);
        let channels = u16::from_le_bytes([fmt[2], fmt[3]]);
        let sample_rate = u32::from_le_bytes([fmt[4], fmt[5], fmt[6], fmt[7]]);
        let block_align = u16::from_le_bytes([fmt[12], fmt[13]]) as usize;
        // Standard IMA ADPCM (0x0011) stores samplesPerBlock at offset 18; Scratch's legacy ADPCM
        // files (encoding 0x0002) store it at offset 20 (see engine/web/host/audio.js).
        let samples_per_block = if encoding == 0x0002 && fmt.len() >= 22 {
            u16::from_le_bytes([fmt[20], fmt[21]]) as usize
        } else {
            u16::from_le_bytes([fmt[18], fmt[19]]) as usize
        };
        if (encoding != 0x0011 && encoding != 0x0002) || channels != 1 || sample_rate == 0 {
            return Err(DecodeError::Unsupported(format!(
                "not mono Scratch ADPCM (encoding=0x{encoding:04x}, channels={channels})"
            )));
        }
        let block_size = if samples_per_block >= 1 {
            ((samples_per_block - 1) / 2) + 4
        } else {
            block_align
        };
        if block_size <= 4 {
            return Err(DecodeError::Failed("invalid ADPCM block size".into()));
        }
        let (data_start, data_end) = find_wav_chunk_range(bytes, b"data")
            .ok_or_else(|| DecodeError::Unsupported("missing WAV data chunk".into()))?;
        let data_len = data_end.saturating_sub(data_start);
        if data_len < 4 {
            return Err(DecodeError::Failed("ADPCM data chunk too short".into()));
        }
        let samples_per_block = (block_size - 4) * 2 + 1;
        let full_blocks = data_len / block_size;
        let rem = data_len % block_size;
        let total_frames =
            full_blocks * samples_per_block + if rem >= 4 { (rem - 4) * 2 + 1 } else { 0 };
        Ok(Self {
            sample_rate,
            samples_per_block,
            block_size,
            data_start,
            data_end,
            total_frames,
        })
    }

    fn block_count(&self) -> usize {
        let len = self.data_end.saturating_sub(self.data_start);
        len / self.block_size + usize::from(len % self.block_size >= 4)
    }

    fn decode_block(&self, bytes: &[u8], block: usize, out: &mut Vec<i16>) {
        let base = self.data_start + block * self.block_size;
        let end = (base + self.block_size).min(self.data_end);
        if base + 4 > end {
            return;
        }
        let mut sample = i16::from_le_bytes([bytes[base], bytes[base + 1]]) as i32;
        let mut index = (bytes[base + 2] as i32).min(88);
        out.push(sample as i16);
        for &byte in &bytes[base + 4..end] {
            for nibble in [byte & 0x0F, (byte >> 4) & 0x0F] {
                let code = nibble as usize;
                let step = IMA_STEP_TABLE[index as usize];
                let mut delta = step >> 3;
                if code & 4 != 0 {
                    delta += step;
                }
                if code & 2 != 0 {
                    delta += step >> 1;
                }
                if code & 1 != 0 {
                    delta += step >> 2;
                }
                if code & 8 != 0 {
                    delta = -delta;
                }
                sample = (sample + delta).clamp(-32768, 32767);
                index = (index + IMA_INDEX_TABLE[code]).clamp(0, 88);
                out.push(sample as i16);
            }
        }
    }
}

#[derive(Clone, Copy)]
struct PcmWavHeader {
    sample_rate: u32,
    channels: u16,
    format: u16,
    bits: u16,
    data_start: usize,
    total_frames: usize,
}

impl PcmWavHeader {
    fn parse(bytes: &[u8]) -> Result<Self, DecodeError> {
        let (fs, fe) = find_wav_chunk_range(bytes, b"fmt ")
            .ok_or_else(|| DecodeError::Unsupported("missing WAV fmt chunk".into()))?;
        let fmt = &bytes[fs..fe];
        if fmt.len() < 16 {
            return Err(DecodeError::Failed("WAV fmt chunk too short".into()));
        }
        let format = u16::from_le_bytes([fmt[0], fmt[1]]);
        let channels = u16::from_le_bytes([fmt[2], fmt[3]]);
        let sample_rate = u32::from_le_bytes([fmt[4], fmt[5], fmt[6], fmt[7]]);
        let bits = u16::from_le_bytes([fmt[14], fmt[15]]);
        if channels == 0 || sample_rate == 0 {
            return Err(DecodeError::Failed(
                "invalid WAV channel count or sample rate".into(),
            ));
        }
        let bytes_per_sample = match (format, bits) {
            (1, 8) => 1,
            (1, 16) => 2,
            (1, 24) => 3,
            (3, 32) => 4,
            _ => {
                return Err(DecodeError::Unsupported(format!(
                    "unsupported WAV format={format}, bits={bits}"
                )));
            }
        };
        let (data_start, data_end) = find_wav_chunk_range(bytes, b"data")
            .ok_or_else(|| DecodeError::Unsupported("missing WAV data chunk".into()))?;
        let frame_bytes = usize::from(channels) * bytes_per_sample;
        let total_frames = data_end.saturating_sub(data_start) / frame_bytes;
        if total_frames == 0 {
            return Err(DecodeError::Failed("empty WAV data".into()));
        }
        Ok(Self {
            sample_rate,
            channels,
            format,
            bits,
            data_start,
            total_frames,
        })
    }

    fn decode_frames(&self, bytes: &[u8], start_frame: usize, count: usize, out: &mut Vec<i16>) {
        let ch = usize::from(self.channels);
        let out_ch = ch.min(2);
        let bps = (self.bits / 8) as usize;
        let frame_bytes = ch * bps;
        out.reserve(count * out_ch);
        for f in 0..count {
            let base = self.data_start + (start_frame + f) * frame_bytes;
            for c in 0..out_ch {
                let p = base + c * bps;
                let sample = match (self.format, self.bits) {
                    (1, 8) => ((bytes[p] as i32 - 128) << 8) as i16,
                    (1, 16) => i16::from_le_bytes([bytes[p], bytes[p + 1]]),
                    (1, 24) => i16::from_le_bytes([bytes[p + 1], bytes[p + 2]]),
                    (3, 32) => {
                        let v = f32::from_le_bytes([
                            bytes[p],
                            bytes[p + 1],
                            bytes[p + 2],
                            bytes[p + 3],
                        ]);
                        if v.is_finite() {
                            (v.clamp(-1.0, 1.0) * 32767.0).round() as i16
                        } else {
                            0
                        }
                    }
                    _ => 0,
                };
                out.push(sample);
            }
        }
    }
}
