//! `rw-native-extensions` — Unified Web (`wasm32`) + Native Rust implementation of
//! Scratch's 6 built-in software & standard-hardware extensions:
//!
//! 1. [`pen`] (`pen`)
//! 2. [`music`] (`music`)
//! 3. [`video_sensing`] (`videoSensing`)
//! 4. [`text2speech`] (`text2speech`)
//! 5. [`translate`] (`translate`)
//! 6. [`makeymakey`] (`makeymakey`)
//!
//! Hardware-bridge extensions (`microbit`, `ev3`, `wedo2`, `boost`, `gdxfor`, Scratch Link)
//! are intentionally excluded per FastWarp's unified architecture scope.
//!
//! Ported from `reference/scratch-vm/src/extensions/scratch3_*` (GPL-3.0-only).

pub mod makeymakey;
pub mod music;
pub mod pen;
pub mod text2speech;
pub mod translate;
pub mod video_sensing;

use serde::{Deserialize, Serialize};

pub use makeymakey::{
    DEFAULT_SEQUENCES, KEY_BUFFER_LENGTH, MAKEY_KEY_MAPPINGS, MakeyKeyMapping,
    MakeyMakeyExtension, SEQUENCE_TIMEOUT_MS, makey_key_to_scratch_key,
    normalize_pressed_key_token,
};
pub use music::{
    BEAT_MAX, BEAT_MIN, CONCURRENCY_LIMIT, DEFAULT_SAMPLE_RATE, DEFAULT_TEMPO, DRUM_COUNT,
    DRUM_INFO, DrumInfo, INSTRUMENT_COUNT, INSTRUMENT_INFO, InstrumentInfo, InstrumentTimbre,
    MIDI_DRUMS_ZERO_INDEXED, MIDI_INSTRUMENTS, MIDI_NOTE_MAX, MIDI_NOTE_MIN, MUSIC_STATE_KEY,
    MusicExtension, MusicTargetState, StereoPcmBuffer, TEMPO_MAX, TEMPO_MIN, beats_to_seconds,
    clamp_beats, clamp_midi_note, clamp_tempo, drum_info, instrument_info,
    midi_drum_to_scratch_drum_id, midi_instrument_to_scratch_id, midi_note_to_freq,
    synthesize_drum, synthesize_note, wrap_drum_id, wrap_instrument_id,
};
pub use pen::{
    DEFAULT_PEN_BRIGHTNESS, DEFAULT_PEN_COLOR, DEFAULT_PEN_DIAMETER, DEFAULT_PEN_SATURATION,
    DEFAULT_PEN_SHADE, DEFAULT_PEN_TRANSPARENCY, PEN_LAYER_GROUP, PEN_SIZE_MAX, PEN_SIZE_MIN,
    PEN_STATE_KEY, PenColorParam, PenExtension, PenState, alpha_to_transparency,
    clamp_color_param, clamp_pen_size, hex_to_rgb, hsv_to_rgb_u8, rgb_to_hsv,
    scratch_hsva_to_rgba4f, transparency_to_alpha, wrap_clamp, wrap_color,
};
pub use text2speech::{
    DEFAULT_TTS_LANGUAGE, FEMALE_GIANT_RATE, FEMALE_TENOR_RATE, MAX_TEXT_LENGTH,
    MockSpeechProvider, SPEECH_VOLUME_PERCENT, SpeechGender, SpeechProvider, SpeechRequest,
    SpeechResult, TTS_LANGUAGES, TTS_SERVER_HOST, TTS_SERVER_TIMEOUT_MS, TTS_STATE_KEY,
    Text2SpeechExtension, Text2SpeechTargetState, TtsLanguageInfo, Voice, is_supported_tts_locale,
    kittenize_text, normalize_tts_language, truncate_tts_text,
};
pub use translate::{
    DEFAULT_CACHE_CAPACITY, MockTranslateProvider, PREVIOUSLY_SUPPORTED_LANGUAGES,
    SCRATCH_TO_GOOGLE_MAP, TRANSLATE_LANGUAGES, TRANSLATE_SERVER_TIMEOUT_MS, TRANSLATE_SERVER_URL,
    TRANSLATE_STATE_KEY, TranslateCall, TranslateExtension, TranslateLanguage, TranslateProvider,
    find_language, is_digits_only, language_code_from_arg, language_code_from_name,
    resolve_viewer_language_code, scratch_to_google_code,
};
pub use video_sensing::{
    AMOUNT_SCALE, ANALYSIS_HEIGHT, ANALYSIS_INTERVAL_MS, ANALYSIS_WIDTH,
    DEFAULT_VIDEO_TRANSPARENCY, LOCAL_AMOUNT_SCALE, LOCAL_MOTION_THRESHOLD, MAX_MOTION_AMOUNT,
    MOTION_THRESHOLD, MockVideoFrameProvider, SensingAttribute, SensingSubject, TargetMotionState,
    VIDEO_SENSING_STATE_KEY, VideoFrame, VideoFrameProvider, VideoMotion, VideoSensingExtension,
    VideoState, WINSIZE, motion_vector, scratch_atan2, scratch_degrees,
};

/// Identifiers of the 6 supported built-in Scratch extensions.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum BuiltinExtensionId {
    Pen,
    Music,
    VideoSensing,
    Text2Speech,
    Translate,
    MakeyMakey,
}

impl BuiltinExtensionId {
    /// Ordered list of all 6 supported built-in extensions.
    pub const ALL: [BuiltinExtensionId; 6] = [
        Self::Pen,
        Self::Music,
        Self::VideoSensing,
        Self::Text2Speech,
        Self::Translate,
        Self::MakeyMakey,
    ];

    /// Upstream Scratch extension ID string (`getInfo().id`).
    pub const fn as_scratch_id(self) -> &'static str {
        match self {
            Self::Pen => "pen",
            Self::Music => "music",
            Self::VideoSensing => "videoSensing",
            Self::Text2Speech => "text2speech",
            Self::Translate => "translate",
            Self::MakeyMakey => "makeymakey",
        }
    }

    /// Parse a Scratch extension ID into one of the 6 supported built-in extensions.
    pub fn from_scratch_id(id: &str) -> Option<Self> {
        match id {
            "pen" => Some(Self::Pen),
            "music" => Some(Self::Music),
            "videoSensing" => Some(Self::VideoSensing),
            "text2speech" => Some(Self::Text2Speech),
            "translate" => Some(Self::Translate),
            "makeymakey" => Some(Self::MakeyMakey),
            _ => None,
        }
    }
}

/// Returns `true` if `id` is one of the 6 supported built-in software extensions.
pub fn is_supported_builtin_extension_id(id: &str) -> bool {
    BuiltinExtensionId::from_scratch_id(id).is_some()
}

/// Container holding all 6 built-in Scratch extension state controllers.
#[derive(Clone, Debug, Default)]
pub struct NativeExtensions {
    pub pen: PenExtension,
    pub music: MusicExtension,
    pub video_sensing: VideoSensingExtension,
    pub text2speech: Text2SpeechExtension,
    pub translate: TranslateExtension,
    pub makeymakey: MakeyMakeyExtension,
}

impl NativeExtensions {
    /// Initialize all 6 built-in extensions for the given editor locale (e.g. `"en"`, `"ja"`).
    pub fn new(editor_locale: &str) -> Self {
        Self {
            pen: PenExtension::new(),
            music: MusicExtension::new(),
            video_sensing: VideoSensingExtension::new(),
            text2speech: Text2SpeechExtension::new(editor_locale),
            translate: TranslateExtension::new(editor_locale),
            makeymakey: MakeyMakeyExtension::new(),
        }
    }

    /// Propagate a target clone event across all stateful per-target extensions.
    pub fn on_target_cloned(&mut self, source_id: &str, new_id: &str) {
        self.pen.clone_target_state(source_id, new_id);
        self.music.clone_target_state(source_id, new_id);
        self.text2speech.clone_target_state(source_id, new_id);
    }

    /// Propagate `PROJECT_STOP_ALL` across extensions that react to stop-all.
    pub fn on_project_stop_all(&mut self, speech_provider: Option<&mut dyn SpeechProvider>) {
        self.makeymakey.clear_key_press_buffer();
        if let Some(provider) = speech_provider {
            self.text2speech.stop_all(provider);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rw_stage_render::{Rectangle, Skin, StageRenderer};

    // -------------------------------------------------------------------------
    // 0. Registry & Scope Guardrails
    // -------------------------------------------------------------------------

    #[test]
    fn builtin_extension_registry_covers_only_six_software_extensions() {
        assert_eq!(BuiltinExtensionId::ALL.len(), 6);
        for id in BuiltinExtensionId::ALL {
            assert_eq!(
                BuiltinExtensionId::from_scratch_id(id.as_scratch_id()),
                Some(id)
            );
            assert!(is_supported_builtin_extension_id(id.as_scratch_id()));
        }
        // Hardware/Scratch-Link extensions are intentionally excluded
        for excluded in ["microbit", "ev3", "wedo2", "boost", "gdxfor", "makey"] {
            assert!(!is_supported_builtin_extension_id(excluded));
        }
    }

    // -------------------------------------------------------------------------
    // 1. Pen Extension
    // -------------------------------------------------------------------------

    #[test]
    fn pen_default_state_and_hsva_to_rgba_conversion() {
        let state = PenState::new();
        assert!(!state.pen_down);
        assert_eq!(state.color_hsv, [66.66, 100.0, 100.0]);
        assert_eq!(state.transparency, 0.0);
        assert_eq!(state.diameter, 1.0);
        assert_eq!(state.color4f(), [0.0, 0.0, 1.0, 1.0]);

        // Pure red (hue 0) with 50% transparency
        let red_half = scratch_hsva_to_rgba4f([0.0, 100.0, 100.0], 50.0);
        assert!((red_half[0] - 1.0).abs() < 1e-6);
        assert!(red_half[1].abs() < 1e-6);
        assert!(red_half[2].abs() < 1e-6);
        assert!((red_half[3] - 0.5).abs() < 1e-6);

        // Pure green (~33.3333 hue => 120 deg)
        let green = scratch_hsva_to_rgba4f([100.0 / 3.0, 100.0, 100.0], 0.0);
        assert!(green[0].abs() < 1e-6);
        assert!((green[1] - 1.0).abs() < 1e-6);
        assert!(green[2].abs() < 1e-6);
        assert!((green[3] - 1.0).abs() < 1e-6);

        // Zero saturation => white at brightness 100
        let white = scratch_hsva_to_rgba4f([42.0, 0.0, 100.0], 0.0);
        assert_eq!(white, [1.0, 1.0, 1.0, 1.0]);
    }

    #[test]
    fn pen_color_param_set_change_wrap_and_clamp() {
        let mut state = PenState::new();
        // Color wraps via MathUtil.wrapClamp(v, 0, 100) (range = 101)
        state.set_color_param(PenColorParam::Color, 101.0);
        assert!((state.color_hsv[0] - 0.0).abs() < 1e-9);
        state.change_color_param(PenColorParam::Color, -1.0);
        assert!((state.color_hsv[0] - 100.0).abs() < 1e-9);

        // Saturation, brightness, transparency clamp to 0..=100
        state.set_color_param(PenColorParam::Saturation, 150.0);
        assert_eq!(state.color_hsv[1], 100.0);
        state.change_color_param(PenColorParam::Saturation, -120.0);
        assert_eq!(state.color_hsv[1], 0.0);

        state.set_color_param(PenColorParam::Brightness, -10.0);
        assert_eq!(state.color_hsv[2], 0.0);
        state.change_color_param(PenColorParam::Brightness, 50.0);
        assert_eq!(state.color_hsv[2], 50.0);

        state.set_color_param(PenColorParam::Transparency, 25.0);
        assert!((state.color4f()[3] - 0.75).abs() < 1e-6);
        state.change_color_param(PenColorParam::Transparency, 100.0);
        assert_eq!(state.transparency, 100.0);
        assert!((state.color4f()[3] - 0.0).abs() < 1e-6);
    }

    #[test]
    fn pen_hex_decimal_and_legacy_shade_colors() {
        let mut state = PenState::new();
        state.set_color_hex("#FF0000");
        assert_eq!(state.color4f(), [1.0, 0.0, 0.0, 1.0]);
        assert_eq!(state.transparency, 0.0);

        // 3-digit shorthand hex
        state.set_color_hex("#0F0");
        assert_eq!(state.color4f(), [0.0, 1.0, 0.0, 1.0]);

        // Invalid hex resolves to opaque black (scratch3_pen/index.js:617-622)
        state.set_color_hex("#zzzzzz");
        assert_eq!(state.color4f(), [0.0, 0.0, 0.0, 1.0]);

        // 32-bit ARGB integer: alpha 0x80 (~50.2% opaque => ~49.8% transparent), pure blue
        state.set_color_decimal(0x8000_00FF);
        assert!((state.color4f()[2] - 1.0).abs() < 1e-6);
        assert!((state.color4f()[3] - (128.0 / 255.0)).abs() < 1e-3);

        // Legacy shade 0 darkens, shade 50 is full hue, shade 100 lightens
        state.set_legacy_hue(0.0);
        state.set_legacy_shade(50.0);
        assert!((state.color4f()[0] - 1.0).abs() < 1e-3);
        state.set_legacy_shade(0.0);
        assert!(state.color4f()[0] < 0.25);
    }

    #[test]
    fn pen_size_clamping_respects_scratch_range_and_misc_limits() {
        let mut state = PenState::new();
        state.set_size(0.0);
        assert_eq!(state.diameter, PEN_SIZE_MIN);
        state.set_size(5000.0);
        assert_eq!(state.diameter, PEN_SIZE_MAX);
        state.change_size(-1190.0);
        assert_eq!(state.diameter, 10.0);

        // Unlimited mode (misc_limits = false) allows > 1200 and >= 0
        state.set_size_with_limits(2400.0, false);
        assert_eq!(state.diameter, 2400.0);
        state.set_size_with_limits(-5.0, false);
        assert_eq!(state.diameter, 0.0);
    }

    #[test]
    fn pen_stage_renderer_integration_point_line_stamp_clear() {
        let mut renderer = StageRenderer::with_stage_dimensions(480, 360);
        let mut pen = PenExtension::new();

        // Set bright red, diameter 6, pen down at origin
        pen.set_color_param("sprite1", PenColorParam::Color, 0.0);
        pen.set_size("sprite1", 6.0);
        pen.pen_down("sprite1", 0.0, 0.0, &mut renderer);

        let skin_id = pen.pen_skin_id().expect("pen skin should be created");
        assert!(pen.pen_drawable_id().is_some());

        // Move sprite while pen is down (non-forced draws line; forced does not)
        pen.on_target_moved("sprite1", 0.0, 0.0, 40.0, 0.0, false, &mut renderer);
        pen.on_target_moved("sprite1", 40.0, 0.0, 40.0, 80.0, true, &mut renderer);

        // Verify red pixels exist along the drawn line (x=20, y=0)
        let pen_pixels = match renderer.get_skin(skin_id) {
            Some(Skin::Pen(p)) => p.pixels().to_vec(),
            other => panic!("expected pen skin, got {other:?}"),
        };
        let px = (240 + 20) as usize;
        let py = 180usize;
        let idx = (py * 480 + px) * 4;
        assert!(pen_pixels[idx] > 200, "red channel should be drawn at (20, 0)");
        assert_eq!(pen_pixels[idx + 3], 255, "alpha should be opaque at (20, 0)");

        // Forced drag path at (40, 50) should remain transparent
        let forced_idx = ((180 - 50) * 480 + (240 + 40)) * 4;
        assert_eq!(pen_pixels[forced_idx + 3], 0);

        // Stamp a green 10x10 bitmap sprite at (-50, 0)
        let green_buf: Vec<u8> = [0u8, 255, 0, 255].repeat(100);
        let sprite_skin = renderer.create_bitmap_skin(10, 10, green_buf, Some(1), None);
        let sprite_drawable = renderer.create_drawable("sprite").unwrap();
        renderer.update_drawable_skin_id(sprite_drawable, sprite_skin);
        renderer.update_drawable_position(sprite_drawable, [-50.0, 0.0]);
        pen.pen_stamp(sprite_drawable, &mut renderer);

        let stamped_pixels = match renderer.get_skin(skin_id) {
            Some(Skin::Pen(p)) => p.pixels().to_vec(),
            _ => unreachable!(),
        };
        let stamp_idx = (180 * 480 + (240 - 50)) * 4;
        assert_eq!(stamped_pixels[stamp_idx + 1], 255);
        assert_eq!(stamped_pixels[stamp_idx + 3], 255);

        // Erase all clears the pen layer completely
        pen.pen_clear(&mut renderer);
        let cleared = match renderer.get_skin(skin_id) {
            Some(Skin::Pen(p)) => p.pixels(),
            _ => unreachable!(),
        };
        assert!(cleared.iter().all(|&b| b == 0));
    }

    // -------------------------------------------------------------------------
    // 2. Music Extension
    // -------------------------------------------------------------------------

    #[test]
    fn music_drums_instruments_wrapping_and_legacy_midi_maps() {
        assert_eq!(DRUM_INFO.len(), 18);
        assert_eq!(INSTRUMENT_INFO.len(), 21);
        assert_eq!(MIDI_INSTRUMENTS.len(), 128);
        assert_eq!(MIDI_DRUMS_ZERO_INDEXED.len(), 47);

        // 1-indexed wrapClamp parity
        assert_eq!(wrap_drum_id(1.0), 1);
        assert_eq!(wrap_drum_id(18.0), 18);
        assert_eq!(wrap_drum_id(19.0), 1);
        assert_eq!(wrap_drum_id(0.0), 18);

        assert_eq!(wrap_instrument_id(1.0), 1);
        assert_eq!(wrap_instrument_id(21.0), 21);
        assert_eq!(wrap_instrument_id(22.0), 1);
        assert_eq!(wrap_instrument_id(0.0), 21);

        // Legacy MIDI percussion 35 -> Bass Drum (Scratch 2), out-of-range -> 3 (Side Stick)
        assert_eq!(midi_drum_to_scratch_drum_id(35.0), 2);
        assert_eq!(midi_drum_to_scratch_drum_id(38.0), 1); // Snare
        assert_eq!(midi_drum_to_scratch_drum_id(10.0), 3);

        // Legacy MIDI instrument 1 -> Piano (1), 74 (Flute) -> 12
        assert_eq!(midi_instrument_to_scratch_id(1.0), 1);
        assert_eq!(midi_instrument_to_scratch_id(74.0), 12);
    }

    #[test]
    fn music_tempo_clamping_beat_duration_and_midi_frequency() {
        let mut music = MusicExtension::new();
        assert_eq!(music.tempo(), 60.0);
        assert!((music.beats_to_seconds(1.0) - 1.0).abs() < 1e-9);

        music.set_tempo(120.0);
        assert!((music.beats_to_seconds(0.5) - 0.25).abs() < 1e-9);

        music.set_tempo(5.0);
        assert_eq!(music.tempo(), TEMPO_MIN);
        music.set_tempo(999.0);
        assert_eq!(music.tempo(), TEMPO_MAX);
        music.change_tempo(-440.0);
        assert_eq!(music.tempo(), 60.0);

        // Beats clamped to 0..=100
        assert_eq!(beats_to_seconds(-5.0, 60.0), 0.0);
        assert!((beats_to_seconds(250.0, 60.0) - 100.0).abs() < 1e-9);

        // Equal temperament MIDI frequencies
        assert!((midi_note_to_freq(69.0) - 440.0).abs() < 1e-9);
        assert!((midi_note_to_freq(81.0) - 880.0).abs() < 1e-9);
        assert!((midi_note_to_freq(57.0) - 220.0).abs() < 1e-9);
        assert!((midi_note_to_freq(60.0) - 261.625_565_300_598_6).abs() < 1e-9);
    }

    #[test]
    fn music_synthesizer_notes_deterministic_distinct_and_bounded() {
        let piano_a = synthesize_note(1, 60.0, 0.25, 100.0, 22_050);
        let piano_b = synthesize_note(1, 60.0, 0.25, 100.0, 22_050);
        assert_eq!(piano_a, piano_b, "note synthesis must be deterministic");
        assert!(piano_a.frame_count() > 22_050 / 4);
        assert_eq!(piano_a.samples.len(), piano_a.frame_count() * 2);
        assert!(piano_a.samples.iter().all(|s| s.is_finite() && (-1.0..=1.0).contains(s)));
        let piano_peak = piano_a
            .samples
            .iter()
            .fold(0.0_f32, |acc, &x| acc.max(x.abs()));
        assert!(piano_peak > 0.1, "piano should produce audible signal");

        // Distinct timbres across families produce different waveforms
        let organ = synthesize_note(3, 60.0, 0.25, 100.0, 22_050);
        let pluck = synthesize_note(4, 60.0, 0.25, 100.0, 22_050);
        let clarinet = synthesize_note(10, 60.0, 0.25, 100.0, 22_050);
        let synth_lead = synthesize_note(20, 60.0, 0.25, 100.0, 22_050);
        assert_ne!(piano_a.samples[..1000], organ.samples[..1000]);
        assert_ne!(piano_a.samples[..1000], pluck.samples[..1000]);
        assert_ne!(clarinet.samples[..1000], synth_lead.samples[..1000]);

        // Play note for 0 beats is silent (scratch3_music/index.js:1061-1063)
        let music = MusicExtension::new();
        let silent = music.synthesize_target_note("s1", 60.0, 0.0, 100.0, 22_050);
        assert!(silent.samples.is_empty());
    }

    #[test]
    fn music_synthesizer_all_18_drums_deterministic_and_audible() {
        let mut peaks = Vec::new();
        for drum_id in 1..=18u8 {
            let buf1 = synthesize_drum(drum_id, 100.0, 22_050);
            let buf2 = synthesize_drum(drum_id, 100.0, 22_050);
            assert_eq!(buf1, buf2, "drum {drum_id} must be deterministic");
            assert!(!buf1.samples.is_empty());
            assert_eq!(buf1.samples.len() % 2, 0);
            assert!(buf1.samples.iter().all(|s| s.is_finite() && (-1.0..=1.0).contains(s)));
            let peak = buf1.samples.iter().fold(0.0_f32, |a, &x| a.max(x.abs()));
            assert!(peak > 0.05, "drum {drum_id} should be audible (peak={peak})");
            peaks.push(peak);
        }
        // Snare (1) vs Bass Drum (2) vs Cowbell (11) differ substantially
        let snare = synthesize_drum(1, 100.0, 22_050);
        let bass = synthesize_drum(2, 100.0, 22_050);
        assert_ne!(snare.samples[..500], bass.samples[..500]);
        assert_eq!(peaks.len(), 18);
    }

    // -------------------------------------------------------------------------
    // 3. Video Sensing Extension
    // -------------------------------------------------------------------------

    /// Helper: synthesize a smooth 2D sinusoidal textured RGBA frame shifted by `(shift_x, shift_y)`.
    fn synthetic_textured_frame(width: u32, height: u32, shift_x: f64, shift_y: f64) -> VideoFrame {
        let mut rgba = Vec::with_capacity((width * height * 4) as usize);
        let freq_x = std::f64::consts::TAU / 36.0;
        let freq_y = std::f64::consts::TAU / 36.0;
        for y in 0..height {
            for x in 0..width {
                let sx = x as f64 - shift_x;
                let sy = y as f64 - shift_y;
                let val = 127.5 + 60.0 * (sx * freq_x).sin() + 60.0 * (sy * freq_y).sin();
                let u = val.round().clamp(0.0, 255.0) as u8;
                rgba.extend_from_slice(&[u, u, u, 255]);
            }
        }
        VideoFrame::new(width, height, rgba).unwrap()
    }

    #[test]
    fn video_sensing_state_transparency_and_cardinal_directions() {
        let mut ext = VideoSensingExtension::new();
        let mut provider = MockVideoFrameProvider::new(vec![]);
        assert_eq!(ext.video_state(), VideoState::Off);
        assert_eq!(ext.transparency(), 50.0);

        ext.set_video_state(VideoState::On, Some(&mut provider));
        assert!(provider.enabled);
        assert!(provider.mirror);

        ext.set_video_state(VideoState::OnFlipped, Some(&mut provider));
        assert!(provider.enabled);
        assert!(!provider.mirror);

        ext.set_video_transparency(140.0, Some(&mut provider));
        assert_eq!(ext.transparency(), 100.0);
        assert_eq!(provider.transparency, 100.0);

        ext.set_video_state(VideoState::Off, Some(&mut provider));
        assert!(!provider.enabled);

        // Scratch direction mapping: right=90, left=-90, up=0, down=-180
        assert!((scratch_atan2(0.0, 1.0) - 90.0).abs() < 1e-6);
        assert!((scratch_atan2(0.0, -1.0) - (-90.0)).abs() < 1e-6);
        assert!((scratch_atan2(-1.0, 0.0) - 0.0).abs() < 1e-6);
        assert!((scratch_atan2(1.0, 0.0).abs() - 180.0).abs() < 1e-6);

        // Singular motion_vector fallback returns finite values
        let (u, v) = motion_vector(0.0, 0.0, 0.0, 0.0, 0.0);
        assert_eq!((u, v), (0.0, 0.0));
    }

    #[test]
    fn video_sensing_optical_flow_detects_synthetic_shifts_all_four_directions() {
        let base = synthetic_textured_frame(ANALYSIS_WIDTH, ANALYSIS_HEIGHT, 0.0, 0.0);

        // Static frames => 0 motion
        let mut static_det = VideoMotion::new();
        static_det.add_frame(&base, false);
        static_det.analyze_frame();
        assert_eq!(static_det.motion_amount(), -1.0, "single frame returns -1");
        static_det.add_frame(&base, false);
        static_det.analyze_frame();
        assert_eq!(static_det.motion_amount(), 0.0);

        // Shift right (+2px) => Scratch direction +90 deg
        let shifted_right = synthetic_textured_frame(ANALYSIS_WIDTH, ANALYSIS_HEIGHT, 2.0, 0.0);
        let mut right_det = VideoMotion::new();
        right_det.add_frame(&base, false);
        right_det.add_frame(&shifted_right, false);
        right_det.analyze_frame();
        assert!(right_det.motion_amount() > MOTION_THRESHOLD);
        assert!(right_det.motion_amount() <= MAX_MOTION_AMOUNT);
        assert!(
            (right_det.motion_direction() - 90.0).abs() < 10.0,
            "expected ~90 deg for right shift, got {}",
            right_det.motion_direction()
        );

        // Shift left (-2px) => Scratch direction -90 deg
        let shifted_left = synthetic_textured_frame(ANALYSIS_WIDTH, ANALYSIS_HEIGHT, -2.0, 0.0);
        let mut left_det = VideoMotion::new();
        left_det.add_frame(&base, false);
        left_det.add_frame(&shifted_left, false);
        left_det.analyze_frame();
        assert!(left_det.motion_amount() > MOTION_THRESHOLD);
        assert!(
            (left_det.motion_direction() - (-90.0)).abs() < 10.0,
            "expected ~-90 deg for left shift, got {}",
            left_det.motion_direction()
        );

        // Shift up (-2px in image y) => Scratch direction 0 deg
        let shifted_up = synthetic_textured_frame(ANALYSIS_WIDTH, ANALYSIS_HEIGHT, 0.0, -2.0);
        let mut up_det = VideoMotion::new();
        up_det.add_frame(&base, false);
        up_det.add_frame(&shifted_up, false);
        up_det.analyze_frame();
        assert!(up_det.motion_amount() > MOTION_THRESHOLD);
        assert!(
            up_det.motion_direction().abs() < 10.0,
            "expected ~0 deg for up shift, got {}",
            up_det.motion_direction()
        );

        // Shift down (+2px in image y) => Scratch direction +-180 deg
        let shifted_down = synthetic_textured_frame(ANALYSIS_WIDTH, ANALYSIS_HEIGHT, 0.0, 2.0);
        let mut down_det = VideoMotion::new();
        down_det.add_frame(&base, false);
        down_det.add_frame(&shifted_down, false);
        down_det.analyze_frame();
        assert!(down_det.motion_amount() > MOTION_THRESHOLD);
        assert!(
            (down_det.motion_direction().abs() - 180.0).abs() < 10.0,
            "expected ~+-180 deg for down shift, got {}",
            down_det.motion_direction()
        );
    }

    #[test]
    fn video_sensing_downsampling_provider_interval_and_local_sprite_motion() {
        // Non-480x360 frames (240x180) are resampled cleanly onto the 480x360 grid
        let f1 = synthetic_textured_frame(240, 180, 0.0, 0.0);
        let f2 = synthetic_textured_frame(240, 180, 1.5, 0.0);
        let mut provider = MockVideoFrameProvider::new(vec![f1, f2]);
        let mut ext = VideoSensingExtension::new();
        ext.set_video_state(VideoState::OnFlipped, Some(&mut provider));

        assert!(ext.step_frame(100, &mut provider));
        // Throttled within 33ms interval
        assert!(!ext.step_frame(120, &mut provider));
        assert!(ext.step_frame(140, &mut provider));

        let stage_motion = ext.video_on_stage(SensingAttribute::Motion);
        assert!(stage_motion > MOTION_THRESHOLD);
        let stage_dir = ext.video_on_stage(SensingAttribute::Direction);
        assert!(
            (stage_dir - 90.0).abs() < 15.0,
            "expected ~90 deg for downsampled right shift, got {stage_dir}"
        );

        // Local motion on a 64x64 sprite drawable via StageRenderer
        let mut renderer = StageRenderer::with_stage_dimensions(480, 360);
        let sprite_skin =
            renderer.create_bitmap_skin(64, 64, [255u8, 255, 255, 255].repeat(64 * 64), Some(1), None);
        let drawable = renderer.create_drawable("sprite").unwrap();
        renderer.update_drawable_skin_id(drawable, sprite_skin);
        renderer.update_drawable_position(drawable, [0.0, 0.0]);

        let sprite_motion = ext.video_on_sprite("cat", drawable, SensingAttribute::Motion, &mut renderer);
        assert!(sprite_motion > LOCAL_MOTION_THRESHOLD);
        assert!(ext.when_motion_greater_than("cat", drawable, 5.0, &mut renderer));

        // Privacy restrictions force -1 and false
        ext.set_privacy_restricted(true);
        assert_eq!(ext.video_on_stage(SensingAttribute::Motion), -1.0);
        assert!(!ext.when_motion_greater_than("cat", drawable, 0.0, &mut renderer));

        // Local motion direct bounding box helper
        let mut local_state = TargetMotionState::default();
        ext.detector().get_local_motion_in_bounds(
            Rectangle::from_bounds(-40.0, 40.0, -40.0, 40.0),
            &mut local_state,
            |_, _| true,
        );
        assert!(local_state.motion_amount > LOCAL_MOTION_THRESHOLD);
    }

    // -------------------------------------------------------------------------
    // 4. Text-to-Speech Extension
    // -------------------------------------------------------------------------

    #[test]
    fn text2speech_voices_single_gender_overrides_kitten_and_length_cap() {
        let mut tts = Text2SpeechExtension::new("en");
        let mut provider = MockSpeechProvider::new();

        // Voice parsing: exact ID, case-insensitive, 1-indexed wrapped numbers
        assert!(tts.set_voice("s1", "TENOR"));
        assert_eq!(tts.voice_for("s1"), Voice::Tenor);
        assert!(tts.set_voice("s1", "6")); // wraps 6 -> 1 (Alto)
        assert_eq!(tts.voice_for("s1"), Voice::Alto);
        assert!(tts.set_voice("s1", "giant"));
        assert_eq!(tts.voice_for("s1"), Voice::Giant);
        assert!(!tts.set_voice("s1", "invalid-voice"));
        assert_eq!(tts.voice_for("s1"), Voice::Giant);

        // English Giant uses male voice @ 0.84 rate
        let req_en = tts.build_request("s1", "hello world");
        assert_eq!(req_en.speech_synth_locale, "en-US");
        assert_eq!(req_en.gender, SpeechGender::Male);
        assert_eq!(req_en.playback_rate, 0.84);
        assert_eq!(req_en.volume_percent, SPEECH_VOLUME_PERCENT);

        // Single-gender language (Korean) forces female + FEMALE_GIANT_RATE (0.79)
        assert!(tts.set_language("ko"));
        let req_ko = tts.build_request("s1", "안녕하세요");
        assert_eq!(req_ko.speech_synth_locale, "ko-KR");
        assert_eq!(req_ko.gender, SpeechGender::Female);
        assert_eq!(req_ko.playback_rate, FEMALE_GIANT_RATE);

        // Single-gender Tenor forces female + FEMALE_TENOR_RATE (0.89)
        assert!(tts.set_voice("s1", "TENOR"));
        let req_ko_tenor = tts.build_request("s1", "hello");
        assert_eq!(req_ko_tenor.gender, SpeechGender::Female);
        assert_eq!(req_ko_tenor.playback_rate, FEMALE_TENOR_RATE);

        // Kitten replaces every word with "meow", forces en-US, rate 1.41
        assert!(tts.set_voice("s1", "KITTEN"));
        let req_kitten = tts.build_request("s1", "hello   scratch world!");
        assert_eq!(req_kitten.text, "meow   meow meow");
        assert_eq!(req_kitten.speech_synth_locale, "en-US");
        assert_eq!(req_kitten.playback_rate, 1.41);

        // 128-character truncation cap (scratch3_text2speech/index.js:722)
        assert!(tts.set_voice("s1", "ALTO"));
        let long_text = "a".repeat(200);
        let res = tts.speak("s1", &long_text, &mut provider).unwrap();
        assert_eq!(res.audio_bytes.len(), MAX_TEXT_LENGTH);
        assert_eq!(provider.requests().len(), 1);
        assert_eq!(provider.requests()[0].text.chars().count(), 128);

        tts.stop_all(&mut provider);
        assert_eq!(provider.stop_count(), 1);
    }

    #[test]
    fn text2speech_locale_normalization_table() {
        assert_eq!(TTS_LANGUAGES.len(), 23);
        assert!(is_supported_tts_locale("zh-tw"));
        assert!(is_supported_tts_locale("ja-hira"));
        assert!(is_supported_tts_locale("nn"));
        assert!(!is_supported_tts_locale("tlh"));

        // zh-tw -> zh-cn (cmn-CN), ja-hira -> ja (ja-JP), nn -> nb (nb-NO)
        assert_eq!(normalize_tts_language("ZH-TW").unwrap().id, "zh-cn");
        assert_eq!(normalize_tts_language("ZH-TW").unwrap().speech_synth_locale, "cmn-CN");
        assert_eq!(normalize_tts_language("ja-hira").unwrap().id, "ja");
        assert_eq!(normalize_tts_language("nn").unwrap().id, "nb");

        // Dropped language names work via Translate name table
        let mut tts = Text2SpeechExtension::new("unknown-locale");
        assert_eq!(tts.current_language_id(), "en");
        assert!(tts.set_language("Japanese"));
        assert_eq!(tts.current_language_id(), "ja");
        assert!(tts.set_language("にほんご"));
        assert_eq!(tts.current_language_id(), "ja");
        assert!(tts.set_language("Français"));
        assert_eq!(tts.current_language_id(), "fr");
        // Unrecognized language leaves current language intact
        assert!(!tts.set_language("Klingon"));
        assert_eq!(tts.current_language_id(), "fr");
    }

    // -------------------------------------------------------------------------
    // 5. Translate Extension
    // -------------------------------------------------------------------------

    #[test]
    fn translate_language_table_normalization_and_viewer_language() {
        assert_eq!(TRANSLATE_LANGUAGES.len(), 51);
        assert_eq!(scratch_to_google_code("zh-cn"), Some("zh"));
        assert_eq!(scratch_to_google_code("he"), Some("iw"));
        assert_eq!(scratch_to_google_code("nb"), Some("no"));

        // Direct codes, dropped names, previously supported, and default fallback
        assert_eq!(language_code_from_arg("JA"), "ja");
        assert_eq!(language_code_from_arg("es-419"), "es-419");
        assert_eq!(language_code_from_arg("Japanese"), "ja");
        assert_eq!(language_code_from_arg("にほんご"), "ja");
        assert_eq!(language_code_from_arg("español"), "es");
        assert_eq!(language_code_from_arg("eo"), "eo"); // previouslySupported
        assert_eq!(language_code_from_arg("hi"), "hi"); // previouslySupported
        assert_eq!(language_code_from_arg("unknown-lang"), "en");

        // Viewer language resolution
        let mut tr = TranslateExtension::new("ja-hira");
        assert_eq!(tr.viewer_language_code(), "ja-hira");
        assert_eq!(tr.viewer_language(), "日本語");

        tr.set_viewer_languages(&["xx-ZZ", "es-419", "en"]);
        assert_eq!(tr.viewer_language_code(), "es-419");
        assert_eq!(tr.viewer_language(), "español");

        tr.set_viewer_languages(&["xx-ZZ"]);
        assert_eq!(tr.viewer_language_code(), "en");
        assert_eq!(tr.viewer_language(), "English");
    }

    #[test]
    fn translate_cache_digits_bypass_and_error_fallback() {
        let mut tr = TranslateExtension::with_cache_capacity("en", 2);
        let mut provider = MockTranslateProvider::new();
        provider.insert("ja", "hello", "こんにちは");
        provider.insert("fr", "hello", "bonjour");
        provider.insert("de", "hello", "hallo");

        // Digits-only strings return unchanged without calling provider
        assert_eq!(tr.translate("123456", "ja", &mut provider), "123456");
        assert_eq!(provider.calls().len(), 0);

        // First call invokes provider, second call with dropped name "Japanese" hits cache!
        assert_eq!(tr.translate("hello", "ja", &mut provider), "こんにちは");
        assert_eq!(tr.translate("hello", "Japanese", &mut provider), "こんにちは");
        assert_eq!(provider.calls().len(), 1);
        assert_eq!(tr.cache_len(), 1);

        // Fill capacity (2) and verify LRU eviction
        assert_eq!(tr.translate("hello", "fr", &mut provider), "bonjour");
        assert_eq!(tr.cache_len(), 2);
        // Touch ("ja", "hello") to make ("fr", "hello") the LRU entry
        assert_eq!(tr.translate("hello", "ja", &mut provider), "こんにちは");
        assert_eq!(provider.calls().len(), 2);
        // Inserting "de" evicts "fr", keeping "ja" and "de"
        assert_eq!(tr.translate("hello", "de", &mut provider), "hallo");
        assert_eq!(tr.cache_len(), 2);
        assert_eq!(provider.calls().len(), 3);
        assert_eq!(tr.translate("hello", "ja", &mut provider), "こんにちは");
        assert_eq!(provider.calls().len(), 3, "ja should still be cached");
        assert_eq!(tr.translate("hello", "fr", &mut provider), "bonjour");
        assert_eq!(provider.calls().len(), 4, "fr was evicted and refetched");

        // Provider error falls back to original source text without caching failure
        provider.set_error(Some("network timeout".to_owned()));
        assert_eq!(tr.translate("goodbye", "es", &mut provider), "goodbye");
    }

    // -------------------------------------------------------------------------
    // 6. Makey Makey Extension
    // -------------------------------------------------------------------------

    #[test]
    fn makeymakey_key_mapping_and_when_key_pressed_frame_toggle() {
        assert_eq!(MAKEY_KEY_MAPPINGS.len(), 11);
        assert_eq!(makey_key_to_scratch_key("SPACE"), "space");
        assert_eq!(makey_key_to_scratch_key("UP"), "up arrow");
        assert_eq!(makey_key_to_scratch_key("DOWN"), "down arrow");
        assert_eq!(makey_key_to_scratch_key("RIGHT"), "right arrow");
        assert_eq!(makey_key_to_scratch_key("LEFT"), "left arrow");
        for letter in ["w", "a", "s", "d", "f", "g"] {
            assert_eq!(makey_key_to_scratch_key(letter), letter);
        }

        let mut mm = MakeyMakeyExtension::new();
        assert!(!mm.frame_toggle());
        assert!(!mm.when_key_pressed("SPACE", |k| k == "space"));

        mm.tick_frame();
        assert!(mm.when_key_pressed("SPACE", |k| k == "space"));
        assert!(!mm.when_key_pressed("UP", |k| k == "space"));

        mm.tick_frame();
        assert!(!mm.when_key_pressed("SPACE", |k| k == "space"));
    }

    #[test]
    fn makeymakey_sequence_matching_timeout_and_buffer_cap() {
        let mut mm = MakeyMakeyExtension::new();
        assert_eq!(DEFAULT_SEQUENCES.len(), 9);

        // Single-key sequence never triggers (scratch3_makeymakey/index.js:388-390)
        assert!(!mm.when_code_pressed("SPACE", 0));

        // Register "LEFT UP RIGHT" via first evaluation
        assert!(!mm.when_code_pressed("left up right", 10));

        // Feed Scratch keyboard IO key names ("left arrow", "up arrow", "right arrow")
        mm.key_pressed("left arrow", 20);
        mm.key_pressed("up arrow", 30);
        assert!(!mm.when_code_pressed("LEFT UP RIGHT", 35));
        mm.key_pressed("right arrow", 40);

        // Completed within SEQUENCE_TIMEOUT_MS (100ms)
        assert!(mm.when_code_pressed("LEFT UP RIGHT", 40));
        assert!(mm.when_code_pressed("LEFT UP RIGHT", 139));
        // Expires at >= 100ms after completion (40 + 100 = 140)
        assert!(!mm.when_code_pressed("LEFT UP RIGHT", 140));

        // Konami-like default sequence: UP UP DOWN DOWN LEFT RIGHT LEFT RIGHT
        let konami = DEFAULT_SEQUENCES[8];
        assert!(!mm.when_code_pressed(konami, 200));
        for (idx, k) in [
            "up arrow",
            "up arrow",
            "down arrow",
            "down arrow",
            "left arrow",
            "right arrow",
            "left arrow",
            "right arrow",
        ]
        .iter()
        .enumerate()
        {
            mm.key_pressed(k, 210 + idx as u64);
        }
        assert!(mm.when_code_pressed(konami, 250));
        assert!(!mm.when_code_pressed(konami, 350));

        // Buffer never exceeds KEY_BUFFER_LENGTH (100)
        for i in 0..150u64 {
            mm.key_pressed("w", 400 + i);
        }
        assert_eq!(mm.key_press_buffer().len(), KEY_BUFFER_LENGTH);

        mm.clear_key_press_buffer();
        assert!(mm.key_press_buffer().is_empty());
    }

    #[test]
    fn native_extensions_aggregate_clone_and_stop_all() {
        let mut exts = NativeExtensions::new("ja");
        let mut speech = MockSpeechProvider::new();

        exts.pen.set_size("hero", 12.0);
        exts.music.set_instrument("hero", 5.0);
        exts.text2speech.set_voice("hero", "SQUEAK");

        exts.on_target_cloned("hero", "hero_clone");
        assert_eq!(exts.pen.target_state("hero_clone").unwrap().diameter, 12.0);
        assert_eq!(exts.music.instrument_for("hero_clone"), 5);
        assert_eq!(exts.text2speech.voice_for("hero_clone"), Voice::Squeak);

        exts.makeymakey.key_pressed("space", 10);
        exts.on_project_stop_all(Some(&mut speech));
        assert!(exts.makeymakey.key_press_buffer().is_empty());
        assert_eq!(speech.stop_count(), 1);
    }

    #[test]
    fn pen_state_direct_stage_renderer_helpers() {
        let mut renderer = StageRenderer::with_stage_dimensions(480, 360);
        let unbound = PenState::new();
        assert!(!unbound.pen_point(&mut renderer, 0.0, 0.0));
        assert!(!unbound.pen_line(&mut renderer, 0.0, 0.0, 10.0, 10.0));
        assert!(!unbound.pen_clear(&mut renderer));

        let pen_skin = renderer.create_pen_skin();
        let mut bound = PenState::with_pen_skin(pen_skin);
        bound.set_color_hex("#0000FF");
        bound.set_size(4.0);
        assert!(bound.pen_point(&mut renderer, 0.0, 0.0));
        assert!(bound.pen_line(&mut renderer, 0.0, 0.0, 20.0, 0.0));

        let sprite_skin =
            renderer.create_bitmap_skin(6, 6, [255u8, 255, 0, 255].repeat(36), Some(1), None);
        let sprite_drawable = renderer.create_drawable("sprite").unwrap();
        renderer.update_drawable_skin_id(sprite_drawable, sprite_skin);
        assert!(bound.pen_stamp(&mut renderer, sprite_drawable));
        assert!(bound.pen_clear(&mut renderer));
    }

    #[test]
    fn music_all_21_instruments_synthesize_cleanly() {
        for inst_id in 1..=21u8 {
            let info = instrument_info(inst_id);
            assert_eq!(info.id, inst_id);
            let buf = synthesize_note(inst_id, 64.0, 0.15, 100.0, 22_050);
            assert!(
                buf.duration_seconds() >= 0.15 + info.release_time - 0.002,
                "instrument {inst_id} buffer should cover note + release tail"
            );
            assert!(
                buf.samples
                    .iter()
                    .all(|s| s.is_finite() && (-1.0..=1.0).contains(s))
            );
            let peak = buf.samples.iter().fold(0.0_f32, |a, &x| a.max(x.abs()));
            assert!(peak > 0.05, "instrument {inst_id} should be audible");
        }
    }

    #[test]
    fn video_sensing_mirror_reverses_horizontal_motion_direction() {
        let f1 = synthetic_textured_frame(ANALYSIS_WIDTH, ANALYSIS_HEIGHT, 0.0, 0.0);
        let f2 = synthetic_textured_frame(ANALYSIS_WIDTH, ANALYSIS_HEIGHT, 2.0, 0.0);

        let mut mirrored = VideoMotion::new();
        mirrored.add_frame(&f1, true);
        mirrored.add_frame(&f2, true);
        mirrored.analyze_frame();

        assert!(mirrored.motion_amount() > MOTION_THRESHOLD);
        assert!(
            (mirrored.motion_direction() - (-90.0)).abs() < 10.0,
            "horizontally mirrored right shift should measure ~-90 deg, got {}",
            mirrored.motion_direction()
        );
    }

    #[test]
    fn text2speech_multibyte_utf8_truncation_and_error_propagation() {
        let tts = Text2SpeechExtension::new("ja");
        let mut provider = MockSpeechProvider::new();

        // 150 multibyte Japanese characters safely truncate to 128 chars without panic
        let jp = "あ".repeat(150);
        let req = tts.build_request("s1", &jp);
        assert_eq!(req.text.chars().count(), MAX_TEXT_LENGTH);
        assert_eq!(req.speech_synth_locale, "ja-JP");

        provider.set_error(Some("service unavailable".to_owned()));
        assert!(tts.speak("s1", "こんにちは", &mut provider).is_err());
        assert_eq!(provider.requests().len(), 1);
    }

    #[test]
    fn makeymakey_overlapping_sequences_and_token_normalization() {
        assert_eq!(normalize_pressed_key_token("left arrow"), "LEFT");
        assert_eq!(normalize_pressed_key_token("space"), "SPACE");
        assert_eq!(normalize_pressed_key_token("g"), "G");
        assert_eq!(normalize_pressed_key_token(""), "");

        let mut mm = MakeyMakeyExtension::new();
        assert!(!mm.when_code_pressed("LEFT RIGHT", 0));
        assert!(!mm.when_code_pressed("UP LEFT RIGHT", 0));

        mm.key_pressed("up arrow", 10);
        mm.key_pressed("left arrow", 20);
        mm.key_pressed("right arrow", 30);

        // Both overlapping sequences match simultaneously
        assert!(mm.when_code_pressed("LEFT RIGHT", 50));
        assert!(mm.when_code_pressed("UP LEFT RIGHT", 50));
        assert!(!mm.when_code_pressed("LEFT RIGHT", 130));
        assert!(!mm.when_code_pressed("UP LEFT RIGHT", 130));
    }
}
