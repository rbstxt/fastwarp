//! Device-free tests for decoding, file lengths, streaming equivalence, mixer effects, ramps,
//! sound replacement, music notes, and idle sleep detection.

use super::decode::{Pcm, StreamDecoder, decode_whole, probe_info};
use super::mixer::{
    Command, EFFECT_RAMP_SECS, FADE_IN_SECS, FADE_OUT_SECS, Mixer, PcmChunk, STREAM_ACTIVE,
    STREAM_CHUNK_FRAMES, STREAM_IDLE, SoundData, StreamSpec,
};
use super::music::Pack;
use std::f64::consts::FRAC_PI_2;
use std::sync::Arc;
use std::sync::atomic::Ordering;

fn make_pcm16_wav(sample_rate: u32, channels: u16, samples: &[i16]) -> Vec<u8> {
    let data_bytes = (samples.len() * 2) as u32;
    let riff_size = 36 + data_bytes;
    let byte_rate = sample_rate * u32::from(channels) * 2;
    let block_align = channels * 2;

    let mut out = Vec::with_capacity((44 + data_bytes) as usize);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&riff_size.to_le_bytes());
    out.extend_from_slice(b"WAVE");
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&channels.to_le_bytes());
    out.extend_from_slice(&sample_rate.to_le_bytes());
    out.extend_from_slice(&byte_rate.to_le_bytes());
    out.extend_from_slice(&block_align.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_bytes.to_le_bytes());
    for &s in samples {
        out.extend_from_slice(&s.to_le_bytes());
    }
    out
}

fn make_ima_adpcm_wav(sample_rate: u32, encoding: u16, blocks: &[(&[u8], i16, u8)]) -> Vec<u8> {
    let nibbles_len = blocks[0].0.len();
    let block_size = 4 + nibbles_len;
    let samples_per_block = (1 + nibbles_len * 2) as u16;
    let data_bytes = (blocks.len() * block_size) as u32;
    // Legacy Scratch ADPCM (0x0002) places samplesPerBlock at fmt offset 20.
    let fmt_size: u32 = if encoding == 0x0002 { 22 } else { 20 };
    let riff_size = 4 + (8 + fmt_size) + (8 + data_bytes);

    let mut out = Vec::new();
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&riff_size.to_le_bytes());
    out.extend_from_slice(b"WAVE");
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&fmt_size.to_le_bytes());
    out.extend_from_slice(&encoding.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&sample_rate.to_le_bytes());
    out.extend_from_slice(&(sample_rate / 2).to_le_bytes());
    out.extend_from_slice(&(block_size as u16).to_le_bytes());
    out.extend_from_slice(&4u16.to_le_bytes());
    if encoding == 0x0002 {
        out.extend_from_slice(&4u16.to_le_bytes()); // extra size
        out.extend_from_slice(&0u16.to_le_bytes()); // unused before offset 20
    } else {
        out.extend_from_slice(&2u16.to_le_bytes());
    }
    out.extend_from_slice(&samples_per_block.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_bytes.to_le_bytes());
    for &(nibbles, predictor, index) in blocks {
        out.extend_from_slice(&predictor.to_le_bytes());
        out.push(index);
        out.push(0);
        out.extend_from_slice(nibbles);
    }
    out
}

fn make_mp3(num_frames: usize) -> Vec<u8> {
    let mut frame = [0u8; 104];
    frame[0] = 0xFF;
    frame[1] = 0xFB;
    frame[2] = 0x10;
    frame[3] = 0xC4;
    let mut out = Vec::with_capacity(num_frames * frame.len());
    for _ in 0..num_frames {
        out.extend_from_slice(&frame);
    }
    out
}

fn read_all_streaming(bytes: &[u8], hint: Option<&str>, chunk_frames: usize) -> Pcm {
    let mut dec = StreamDecoder::open(Arc::from(bytes), hint).expect("stream opens");
    let mut out = Vec::new();
    let mut chunk = Vec::new();
    while dec
        .read_frames(&mut chunk, chunk_frames)
        .expect("read succeeds")
        > 0
    {
        out.extend_from_slice(&chunk);
    }
    Pcm::new(dec.sample_rate(), dec.channels(), out)
}

#[test]
fn wav_adpcm_and_mp3_lengths_and_streaming_equivalence() {
    // PCM WAV mono and stereo.
    let mono: Vec<i16> = (0..5_000)
        .map(|i| ((i as f64 * 0.1).sin() * 20_000.0) as i16)
        .collect();
    let wav = make_pcm16_wav(22_050, 1, &mono);
    let whole = decode_whole(&wav, Some("wav")).unwrap();
    let info = probe_info(Arc::from(wav.as_slice()), Some("wav")).unwrap();
    assert_eq!(whole.sample_rate, 22_050);
    assert_eq!(whole.channels, 1);
    assert_eq!(whole.frame_count(), mono.len());
    assert_eq!(info.frames, Some(mono.len() as u64));
    assert!((whole.duration_secs() - mono.len() as f64 / 22_050.0).abs() < 1e-9);
    let streamed = read_all_streaming(&wav, Some("wav"), 513);
    assert_eq!(streamed.samples.as_ref(), whole.samples.as_ref());

    let stereo: Vec<i16> = (0..2_000).flat_map(|i| [i as i16, -(i as i16)]).collect();
    let wav_st = make_pcm16_wav(44_100, 2, &stereo);
    let whole_st = decode_whole(&wav_st, Some("wav")).unwrap();
    assert_eq!(whole_st.frame_count(), 2_000);
    assert_eq!(whole_st.channels, 2);
    assert_eq!(
        read_all_streaming(&wav_st, Some("wav"), 333)
            .samples
            .as_ref(),
        whole_st.samples.as_ref()
    );

    // Standard IMA ADPCM (0x0011) and legacy Scratch ADPCM (0x0002).
    let nibbles = [0x01u8, 0x23, 0x45, 0x67, 0x89, 0xAB, 0xCD, 0xEF];
    let expected_frames = 3 * (1 + nibbles.len() * 2);
    for encoding in [0x0011u16, 0x0002u16] {
        let adpcm = make_ima_adpcm_wav(
            22_050,
            encoding,
            &[
                (&nibbles, 1000, 5),
                (&nibbles, -500, 12),
                (&nibbles, 250, 20),
            ],
        );
        let whole_a = decode_whole(&adpcm, Some("wav")).unwrap();
        let info_a = probe_info(Arc::from(adpcm.as_slice()), Some("wav")).unwrap();
        assert_eq!(whole_a.sample_rate, 22_050);
        assert_eq!(
            whole_a.frame_count(),
            expected_frames,
            "encoding=0x{encoding:04x}"
        );
        assert_eq!(
            info_a.frames,
            Some(expected_frames as u64),
            "encoding=0x{encoding:04x}"
        );
        assert!((whole_a.duration_secs() - expected_frames as f64 / 22_050.0).abs() < 1e-9);
        let streamed_a = read_all_streaming(&adpcm, Some("wav"), 7);
        assert_eq!(
            streamed_a.samples.as_ref(),
            whole_a.samples.as_ref(),
            "encoding=0x{encoding:04x}"
        );
    }

    // Seeking on PCM WAV and legacy ADPCM matches slicing whole decoding.
    let mut wav_dec = StreamDecoder::open(Arc::from(wav.as_slice()), Some("wav")).unwrap();
    wav_dec.seek_to_frame(1234);
    let mut tail = Vec::new();
    wav_dec.read_frames(&mut tail, 100).unwrap();
    assert_eq!(&tail[..], &whole.samples[1234..1334]);

    let legacy = make_ima_adpcm_wav(
        22_050,
        0x0002,
        &[
            (&nibbles, 1000, 5),
            (&nibbles, -500, 12),
            (&nibbles, 250, 20),
        ],
    );
    let legacy_whole = decode_whole(&legacy, Some("wav")).unwrap();
    let mut adpcm_dec = StreamDecoder::open(Arc::from(legacy.as_slice()), Some("wav")).unwrap();
    adpcm_dec.seek_to_frame(20);
    let mut a_tail = Vec::new();
    adpcm_dec.read_frames(&mut a_tail, 15).unwrap();
    assert_eq!(&a_tail[..], &legacy_whole.samples[20..35]);

    // MP3: generated frames and a real sample from music.pack.
    let mp3 = make_mp3(4);
    let whole_m = decode_whole(&mp3, Some("mp3")).unwrap();
    assert_eq!(whole_m.sample_rate, 44_100);
    assert_eq!(whole_m.channels, 1);
    assert!(whole_m.frame_count() >= 1152);
    assert_eq!(
        read_all_streaming(&mp3, Some("mp3"), 500).samples.as_ref(),
        whole_m.samples.as_ref()
    );

    let pack = Pack::load().unwrap();
    let piano = pack.pick_note(0, 60.0).unwrap();
    let piano_pcm = pack.decode_sample(piano.sample).unwrap();
    assert!(piano_pcm.duration_secs() > 0.2);
}

#[test]
fn mixer_pitch_changes_duration() {
    let rate = 44_100u32;
    let pcm = Arc::new(Pcm::new(rate, 1, vec![16384; 2000]));

    // +120 pitch = 2x speed = 1000 output frames.
    let (mut mixer, ep) = Mixer::new(rate);
    ep.cmd_tx
        .push(Command::Play {
            player: 1,
            target: 1,
            key: (0, 0),
            pitch: 120.0,
            pan: 0.0,
            volume: 100.0,
            started_ns: 0,
            data: Some(SoundData::Pcm(pcm.clone())),
        })
        .unwrap();
    let mut buf = vec![0.0_f32; 999 * 2];
    mixer.render_stereo(&mut buf, 0);
    assert_eq!(mixer.active_voices(), 1);
    let mut two = vec![0.0_f32; 2 * 2];
    mixer.render_stereo(&mut two, 0);
    assert_eq!(mixer.active_voices(), 0);

    // -120 pitch = 0.5x speed = 4000 output frames.
    let (mut mixer, ep) = Mixer::new(rate);
    ep.cmd_tx
        .push(Command::Play {
            player: 1,
            target: 1,
            key: (0, 0),
            pitch: -120.0,
            pan: 0.0,
            volume: 100.0,
            started_ns: 0,
            data: Some(SoundData::Pcm(pcm)),
        })
        .unwrap();
    let mut buf = vec![0.0_f32; 3999 * 2];
    mixer.render_stereo(&mut buf, 0);
    assert_eq!(mixer.active_voices(), 1);
    let mut two = vec![0.0_f32; 2 * 2];
    mixer.render_stereo(&mut two, 0);
    assert_eq!(mixer.active_voices(), 0);
}

#[test]
fn mixer_pan_matches_scratch_audio_curves() {
    let rate = 44_100u32;
    let stereo = Arc::new(Pcm::new(rate, 2, [24_000i16, -12_000i16].repeat(512)));
    let mono = Arc::new(Pcm::new(rate, 1, vec![16_384i16; 512]));

    // Pan 0 bypasses the panner completely: stereo stays separate with zero -3 dB drop.
    let (mut mixer, ep) = Mixer::new(rate);
    ep.cmd_tx
        .push(Command::Play {
            player: 1,
            target: 1,
            key: (0, 0),
            pitch: 0.0,
            pan: 0.0,
            volume: 100.0,
            started_ns: 0,
            data: Some(SoundData::Pcm(stereo.clone())),
        })
        .unwrap();
    let mut buf = vec![0.0_f32; 256 * 2];
    mixer.render_stereo(&mut buf, 0);
    let last = 200 * 2;
    assert!((buf[last] - 24_000.0 / 32_768.0).abs() < 1e-4);
    assert!((buf[last + 1] - (-12_000.0 / 32_768.0)).abs() < 1e-4);

    // Hard left / right fold stereo to mono and send all energy to one channel.
    let (mut mixer, ep) = Mixer::new(rate);
    ep.cmd_tx
        .push(Command::Play {
            player: 1,
            target: 1,
            key: (0, 0),
            pitch: 0.0,
            pan: -100.0,
            volume: 100.0,
            started_ns: 0,
            data: Some(SoundData::Pcm(stereo)),
        })
        .unwrap();
    mixer.render_stereo(&mut buf, 0);
    assert!((buf[last] - 6_000.0 / 32_768.0).abs() < 1e-4);
    assert!(buf[last + 1].abs() < 1e-6);

    // Pan +50 uses equal-power cos/sin curve.
    let (mut mixer, ep) = Mixer::new(rate);
    ep.cmd_tx
        .push(Command::Play {
            player: 1,
            target: 1,
            key: (0, 0),
            pitch: 0.0,
            pan: 50.0,
            volume: 100.0,
            started_ns: 0,
            data: Some(SoundData::Pcm(mono)),
        })
        .unwrap();
    mixer.render_stereo(&mut buf, 0);
    let angle = 0.75 * FRAC_PI_2;
    assert!((buf[last] - 0.5 * angle.cos() as f32).abs() < 1e-4);
    assert!((buf[last + 1] - 0.5 * angle.sin() as f32).abs() < 1e-4);
}

#[test]
fn mixer_replaces_same_sprite_sound_across_clones_and_ramps() {
    let rate = 44_100u32;
    let fade_in = (FADE_IN_SECS * rate as f64) as usize + 10;
    let fade_out = (FADE_OUT_SECS * rate as f64) as usize + 10;
    let ramp = (EFFECT_RAMP_SECS * rate as f64) as usize;
    let long_a = Arc::new(Pcm::new(rate, 1, vec![16_384i16; 10_000]));
    let long_b = Arc::new(Pcm::new(rate, 1, vec![-16_384i16; 10_000]));

    let (mut mixer, ep) = Mixer::new(rate);
    ep.cmd_tx
        .push(Command::Play {
            player: 1,
            target: 1,
            key: (0, 0),
            pitch: 0.0,
            pan: 0.0,
            volume: 100.0,
            started_ns: 0,
            data: Some(SoundData::Pcm(long_a)),
        })
        .unwrap();
    let mut start = vec![0.0_f32; fade_in * 2];
    mixer.render_stereo(&mut start, 0);
    // Fade-in starts near 0 and climbs smoothly to ~0.5.
    assert!(start[0].abs() < 0.05);
    assert!((start[(fade_in - 1) * 2] - 0.5).abs() < 1e-3);

    // Clone (target 2) plays the same (sprite 0, sound 0): old voice fades out and is replaced.
    ep.cmd_tx
        .push(Command::Play {
            player: 2,
            target: 2,
            key: (0, 0),
            pitch: 0.0,
            pan: 0.0,
            volume: 100.0,
            started_ns: 0,
            data: Some(SoundData::Pcm(long_b)),
        })
        .unwrap();
    let mut mid = vec![0.0_f32; fade_out * 2];
    mixer.render_stereo(&mut mid, 0);
    assert_eq!(mixer.active_voices(), 1);
    assert!((mid[(fade_out - 1) * 2] - (-0.5)).abs() < 1e-3);

    // Volume ramp from 100 to 0 moves monotonically with no abrupt jump.
    ep.cmd_tx
        .push(Command::Effects {
            target: 2,
            pitch: 0.0,
            pan: 0.0,
            volume: 0.0,
        })
        .unwrap();
    let mut ramped = vec![0.0_f32; (ramp + 16) * 2];
    mixer.render_stereo(&mut ramped, 0);
    assert!(ramped[0] < -0.45);
    assert!(ramped[(ramp / 2) * 2] > -0.35 && ramped[(ramp / 2) * 2] < -0.15);
    assert!(ramped[(ramp + 10) * 2].abs() < 1e-4);

    // Stop fades smoothly to 0; after 1 full second of silence, idle flag turns true.
    ep.cmd_tx.push(Command::Stop(2)).unwrap();
    let mut stopping = vec![0.0_f32; fade_out * 2];
    mixer.render_stereo(&mut stopping, 0);
    assert_eq!(mixer.active_voices(), 0);
    assert!(!ep.shared.is_idle());
    let mut silence = vec![0.0_f32; rate as usize * 2];
    mixer.render_stereo(&mut silence, 0);
    assert!(ep.shared.is_idle());
}

#[test]
fn mixer_streaming_matches_whole_playback() {
    let rate = 44_100u32;
    let total = STREAM_CHUNK_FRAMES * 2 + 321;
    let data: Vec<i16> = (0..total)
        .map(|i| ((i as f64 * 0.05).sin() * 20_000.0) as i16)
        .collect();
    let pcm = Arc::new(Pcm::new(rate, 1, data.clone()));

    let (mut whole_mixer, whole_ep) = Mixer::new(rate);
    whole_ep
        .cmd_tx
        .push(Command::Play {
            player: 1,
            target: 1,
            key: (0, 0),
            pitch: 35.0,
            pan: 20.0,
            volume: 80.0,
            started_ns: 0,
            data: Some(SoundData::Pcm(pcm)),
        })
        .unwrap();
    let mut whole_out = vec![0.0_f32; 5000 * 2];
    whole_mixer.render_stereo(&mut whole_out, 0);

    let (mut stream_mixer, stream_ep) = Mixer::new(rate);
    let spec = StreamSpec {
        sound: (0, 0),
        sample_rate: rate,
        channels: 1,
        total_frames: Some(total as u64),
    };
    stream_ep
        .cmd_tx
        .push(Command::Play {
            player: 1,
            target: 1,
            key: (0, 0),
            pitch: 35.0,
            pan: 20.0,
            volume: 80.0,
            started_ns: 0,
            data: Some(SoundData::Stream(spec)),
        })
        .unwrap();
    stream_mixer.drain(0);
    let slot = stream_ep
        .streams
        .iter()
        .find(|s| s.state.load(Ordering::Acquire) == STREAM_ACTIVE)
        .expect("stream slot claimed");
    for chunk_slice in data.chunks(STREAM_CHUNK_FRAMES) {
        let mut c = PcmChunk::with_capacity(1);
        c.data.extend_from_slice(chunk_slice);
        c.frames = chunk_slice.len();
        c.eof = false;
        slot.ready_tx.push(c).unwrap();
    }
    let mut end = PcmChunk::with_capacity(1);
    end.eof = true;
    slot.ready_tx.push(end).unwrap();

    let mut stream_out = vec![0.0_f32; 5000 * 2];
    stream_mixer.render_stereo(&mut stream_out, 0);

    for (i, (&w, &s)) in whole_out.iter().zip(stream_out.iter()).enumerate() {
        assert!((w - s).abs() < 1e-5, "sample {i}: whole={w}, stream={s}");
    }

    // Recycled chunks were pushed back to free_rx and stream slot moved off ACTIVE after EOF.
    let mut returned = 0usize;
    while stream_ep.streams[0].free_rx.pop().is_some() {
        returned += 1;
    }
    assert!(returned >= 1);
    assert_ne!(slot.state.load(Ordering::Acquire), STREAM_IDLE);
}

#[test]
fn mixer_music_note_stops_after_duration_plus_release() {
    let rate = 44_100u32;
    let pcm = Arc::new(Pcm::new(rate, 1, vec![16_384i16; rate as usize]));
    let (mut mixer, ep) = Mixer::new(rate);
    ep.cmd_tx
        .push(Command::PlayMusic {
            sample: 0,
            rate: 1.0,
            duration: 0.05,
            release: 0.05,
            volume: 100.0,
            started_ns: 0,
            pcm: Some(pcm),
        })
        .unwrap();
    let mut hold = vec![0.0_f32; (rate as usize / 20) * 2];
    mixer.render_stereo(&mut hold, 0);
    assert_eq!(mixer.active_voices(), 1);
    let mut rel = vec![0.0_f32; (rate as usize / 20 + 16) * 2];
    mixer.render_stereo(&mut rel, 0);
    assert_eq!(mixer.active_voices(), 0);
    assert!(rel.last().copied().unwrap_or(1.0).abs() < 1e-4);
}
