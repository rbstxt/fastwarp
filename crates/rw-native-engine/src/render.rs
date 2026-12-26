//! What the host asks of a renderer (the contract of `engine/web/render`, with the names of `engine/web/host`).
//!
//! `mem` is always the runtime's whole linear memory, `targets` are target addresses from back to front.
//! Coordinates are Scratch's: the origin is the middle of the stage and y points up.

/// A costume as the project stores it.
pub struct CostumeSpec<'a> {
    /// `None` when the file is missing: the project still runs, as in Scratch.
    pub bytes: Option<&'a [u8]>,
    /// "svg", "png", "jpg", ... from `dataFormat`.
    pub format: &'a str,
    pub cx: f64,
    pub cy: f64,
    pub res: f64,
}

/// Size and rotation centre in Scratch units, as `rt_metrics` holds them.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Metrics {
    pub width: f64,
    pub height: f64,
    pub center_x: f64,
    pub center_y: f64,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Bounds {
    pub left: f64,
    pub right: f64,
    pub top: f64,
    pub bottom: f64,
}

/// The addresses a color question needs besides the memory.
pub struct ColorQuery<'a> {
    /// `rt_cmd()`: pen commands not drawn yet belong to the picture that is asked about.
    pub cmd: u32,
    pub target: u32,
    /// The color asked for and the sprite's own color, or `None` for "touching color", each as 0xRRGGBB.
    pub color: u32,
    pub mask: Option<u32>,
    pub targets: &'a [u32],
}

/// Reads the file of a costume by its global number.
pub type Source = Box<dyn FnMut(u32) -> Option<Vec<u8>> + Send>;

pub trait Renderer: Send {
    fn reset(&mut self, stage_width: f64, stage_height: f64);
    /// Where to get the file of a costume whenever it is needed, so that `add_costume` need not keep it.
    fn read_later(&mut self, _source: Source) {}
    fn add_costume(&mut self, global_id: u32, spec: &CostumeSpec<'_>) -> Metrics;
    /// The box around the visible part of a sprite, or `None` without a costume.
    fn touch_bounds(&mut self, mem: &[u8], target: u32) -> Option<Bounds>;
    fn touching_point(&mut self, mem: &[u8], target: u32, x: f64, y: f64) -> bool;
    fn touching_targets(&mut self, mem: &[u8], target: u32, others: &[u32]) -> bool;
    fn touching_color(&mut self, mem: &[u8], query: &ColorQuery<'_>) -> bool;
    /// After `touching_color`: the number of the scene behind the sprite that asked, if that is as it was at the question before and
    /// the sprite is a small one. Then `ahead` can tell what it would see elsewhere.
    fn settled(&self) -> Option<u32> { None }
    /// The colors under the sprite that asks at each of these places, as exactly as a question tells them apart: those of a place end in
    /// `seen` where `ends` says. Stops at a place that it cannot tell anything about.
    fn ahead(&mut self, _mem: &[u8], _query: &ColorQuery<'_>, _places: &[(f64, f64)], _seen: &mut Vec<u32>, _ends: &mut Vec<usize>) {}
    /// Goes up when a costume gets another picture, though nothing about the sprites has changed.
    fn changes(&self) -> u32 { 0 }
    /// Index into `targets` of the topmost one at this point, or -1.
    fn pick(&mut self, mem: &[u8], x: f64, y: f64, targets: &[u32]) -> i32;
    /// Takes the pen commands out of the buffer at `cmd`; the host resets the buffer afterwards.
    fn flush_pen(&mut self, mem: &[u8], cmd: u32);
    fn draw_frame(&mut self, mem: &[u8], cmd: u32, targets: &[u32]);
    /// Lets the work beside the scripts go on, until it is done or this moment has come.
    fn rest(&mut self, _until: std::time::Instant) {}
    fn set_bubble(&mut self, _target: u32, _text: Option<&str>, _think: bool) {}
    /// The project has no block that looks at colors: nobody but the screen will want the pen layer.
    fn colors_are_never_asked(&mut self) {}
    /// The project has a block that asks whether something touches something.
    fn touching_is_asked(&mut self) {}
    /// False when nothing but the targets and the pen can have changed the picture.
    fn stale(&self) -> bool { false }
}

/// Knows the sizes of costumes and nothing else (`engine/web/host/fallback-renderer.js`).
#[derive(Default)]
pub struct NullRenderer;

impl Renderer for NullRenderer {
    fn reset(&mut self, _: f64, _: f64) {}
    fn add_costume(&mut self, _: u32, spec: &CostumeSpec<'_>) -> Metrics {
        let res = if spec.res > 0.0 { spec.res } else { 1.0 };
        let (width, height) = spec
            .bytes
            .and_then(|b| crate::image_size::measure(b, spec.format))
            .map(|(w, h)| if spec.format.eq_ignore_ascii_case("svg") { (w, h) } else { (w / res, h / res) })
            .unwrap_or((spec.cx * 2.0 / res, spec.cy * 2.0 / res));
        Metrics { width, height, center_x: spec.cx / res, center_y: spec.cy / res }
    }
    fn touch_bounds(&mut self, _: &[u8], _: u32) -> Option<Bounds> { None }
    fn touching_point(&mut self, _: &[u8], _: u32, _: f64, _: f64) -> bool { false }
    fn touching_targets(&mut self, _: &[u8], _: u32, _: &[u32]) -> bool { false }
    fn touching_color(&mut self, _: &[u8], _: &ColorQuery<'_>) -> bool { false }
    fn pick(&mut self, _: &[u8], _: f64, _: f64, targets: &[u32]) -> i32 { targets.len() as i32 - 1 }
    fn flush_pen(&mut self, _: &[u8], _: u32) {}
    fn draw_frame(&mut self, _: &[u8], _: u32, _: &[u32]) {}
}
