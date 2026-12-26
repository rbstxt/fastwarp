//! Shared types between the window/overlay (`ui.rs`, `window.rs`), the GPU painter (`gpu/`), and sound (`sound/`).
//!
//! `Overlay` describes every rectangle, text and icon in window logical points. `ui.rs` only rebuilds it when
//! visible state changes, bumping `revision` so the painter skips work on idle frames.

/// Straight (non-premultiplied) sRGB color.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Color {
    pub r: u8,
    pub g: u8,
    pub b: u8,
    pub a: u8,
}

impl Color {
    pub const fn rgb(r: u8, g: u8, b: u8) -> Self { Self { r, g, b, a: 255 } }
    pub const fn rgba(r: u8, g: u8, b: u8, a: u8) -> Self { Self { r, g, b, a } }
    pub const fn hex(rgb: u32) -> Self { Self::rgb(((rgb >> 16) & 0xFF) as u8, ((rgb >> 8) & 0xFF) as u8, (rgb & 0xFF) as u8) }

    pub fn alpha_f32(self) -> f32 { self.a as f32 / 255.0 }
}

/// A filled (and optionally stroked) rounded rectangle in window points.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Rect {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    pub radius: f32,
    pub fill: Color,
    pub stroke: Option<(Color, f32)>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Align {
    #[default]
    Left,
    Center,
    Right,
}

/// One line of text positioned inside a box `[x, y, w, h]` in window points.
#[derive(Clone, Debug, PartialEq)]
pub struct Text {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    pub text: String,
    pub size: f32,
    pub color: Color,
    pub align: Align,
    pub bold: bool,
    /// Optional clip rectangle `[x, y, w, h]` in window points.
    pub clip: Option<[f32; 4]>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum IconKind {
    Logo,
    GreenFlag,
    Pause,
    Play,
    Stop,
    SoundOn,
    SoundOff,
    FullscreenEnter,
    FullscreenExit,
    Check,
    OpenFile,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Icon {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    pub kind: IconKind,
    pub color: Color,
}

/// One overlay primitive, stored in back-to-front painter's order.
#[derive(Clone, Debug, PartialEq)]
pub enum Draw {
    Rect(Rect),
    Text(Text),
    Icon(Icon),
}

/// Complete description of everything drawn over the stage, in window logical points.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Overlay {
    /// Incremented whenever the overlay is rebuilt.
    pub revision: u64,
    /// Window logical size in points.
    pub width: f32,
    pub height: f32,
    /// Stage rectangle `[x, y, w, h]` in window points.
    pub stage: [f32; 4],
    /// Letterbox background color behind the stage.
    pub background: Color,
    /// Primitives in back-to-front draw order.
    pub items: Vec<Draw>,
}

/// Interface implemented by the GPU painter (`gpu/`) or the fallback overlay presenter.
pub trait Painter {
    fn resize(&mut self, width: u32, height: u32, scale: f64);
    fn set_stage_size(&mut self, width: f32, height: f32);
    fn set_overlay(&mut self, overlay: &Overlay);
    fn set_visible(&mut self, visible: bool);
    fn draw(&mut self);
}

/// Interface implemented by the audio backend (`sound/`) once it lands.
pub trait SoundOut: Send {
    fn set_muted(&mut self, muted: bool);
    fn stop_all(&mut self);
}

/// Placeholder audio sink used until `sound/` lands.
#[derive(Default)]
pub struct NullSound {
    pub muted: bool,
}

impl SoundOut for NullSound {
    fn set_muted(&mut self, muted: bool) { self.muted = muted; }
    fn stop_all(&mut self) {}
}
