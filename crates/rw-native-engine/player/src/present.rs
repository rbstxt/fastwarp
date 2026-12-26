//! Runs the GPU on a thread of its own, and turns what `ui.rs` wants to show into textures for it.
//!
//! Each text, icon and rounded box is a small texture that is made once and kept while it is shown, so that a
//! variable whose value changes costs one line of text and not a picture of the whole window.

use crate::gpu::{self, OverlayItem, Target};
use crate::overlay::{Align, Color, Draw, IconKind, Overlay};
use crate::picture::{Mailbox, Picture};
use anyhow::{Context, Result};
use resvg::usvg::{self, fontdb};
use std::collections::HashMap;
use std::collections::hash_map::DefaultHasher;
use std::fmt::Write as _;
use std::hash::{Hash, Hasher};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use winit::window::Window;

/// What the drawing thread looks at before each picture.
struct Wanted {
    size: (u32, u32),
    overlay: Arc<gpu::Overlay>,
}

struct Pixels {
    width: u32,
    height: u32,
    rgba: Arc<[u8]>,
    used: bool,
}

pub struct Presenter {
    wanted: Arc<Mutex<Wanted>>,
    mailbox: Mailbox,
    thread: Option<JoinHandle<()>>,
    scale: f64,
    size: (u32, u32),
    fonts: Option<Arc<fontdb::Database>>,
    pixels: HashMap<u64, Pixels>,
    overlay: Overlay,
}

impl Presenter {
    /// Call it on the thread of the window, where macOS wants surfaces to be made.
    pub fn new(
        window: Arc<Window>,
        width: u32,
        height: u32,
        scale: f64,
        mailbox: Mailbox,
    ) -> Result<Presenter> {
        let mut painter = gpu::Painter::new(Target::Window {
            window,
            width,
            height,
        })?;
        log::info!("drawing with {:?}", painter.adapter_info());
        let ready = mailbox.clone();
        painter.set_on_costume_ready(Arc::new(move || ready.request_repaint()));
        let wanted = Arc::new(Mutex::new(Wanted {
            size: (width, height),
            overlay: Arc::default(),
        }));
        let (shared, pictures) = (wanted.clone(), mailbox.clone());
        let thread = std::thread::Builder::new()
            .name("fastwarp-drawing".into())
            .spawn(move || {
                let mut picture = Picture::default();
                while pictures.take_or_repaint(&mut picture).is_some() {
                    let (size, overlay) = {
                        let wanted = shared.lock().unwrap_or_else(|e| e.into_inner());
                        (wanted.size, wanted.overlay.clone())
                    };
                    painter.resize(size.0, size.1);
                    painter.set_high_quality_pen(picture.high_quality);
                    if let Err(err) = painter.paint(&picture, &overlay) {
                        eprintln!("drawing: {err:#}");
                    }
                    // Installed now; painting the same picture again must not start the pen layer anew.
                    picture.costumes = None;
                }
            })
            .context("the drawing thread")?;
        Ok(Presenter {
            wanted,
            mailbox,
            thread: Some(thread),
            scale,
            size: (width, height),
            fonts: None,
            pixels: HashMap::new(),
            overlay: Overlay::default(),
        })
    }

    pub fn redraw(&self) {
        self.mailbox.request_repaint();
    }

    pub fn resize(&mut self, width: u32, height: u32, scale: f64) {
        if width == 0 || height == 0 {
            return;
        }
        (self.size, self.scale) = ((width, height), scale);
        self.share();
    }

    pub fn set_overlay(&mut self, overlay: &Overlay) {
        self.overlay.clone_from(overlay);
        self.share();
    }

    fn share(&mut self) {
        let s = self.scale as f32;
        let [x, y, w, h] = self.overlay.stage;
        let mut out = gpu::Overlay {
            background: premultiplied(self.overlay.background),
            stage: None,
            items: Vec::new(),
        };
        if w > 0.0 && h > 0.0 {
            out.stage = Some(gpu::Rect {
                x: (x * s).round(),
                y: (y * s).round(),
                w: (w * s).round(),
                h: (h * s).round(),
            });
        }
        self.pixels.values_mut().for_each(|p| p.used = false);
        let items = std::mem::take(&mut self.overlay.items);
        out.items
            .extend(items.iter().filter_map(|item| self.item(item)));
        self.overlay.items = items;
        self.pixels.retain(|_, p| p.used);
        {
            let mut wanted = self.wanted.lock().unwrap_or_else(|e| e.into_inner());
            wanted.size = self.size;
            wanted.overlay = Arc::new(out);
        }
        self.redraw();
    }

    fn item(&mut self, item: &Draw) -> Option<OverlayItem> {
        let s = self.scale as f32;
        if let Draw::Rect(r) = item
            && r.radius <= 0.0
            && r.stroke.is_none()
        {
            let (x, y) = ((r.x * s).round(), (r.y * s).round());
            let rect = gpu::Rect {
                x,
                y,
                w: ((r.x + r.w) * s).round() - x,
                h: ((r.y + r.h) * s).round() - y,
            };
            return Some(OverlayItem::Quad {
                rect,
                color: premultiplied(r.fill),
            });
        }
        // Whole pixels of the window around the item.
        let [x, y, w, h] = extent(item);
        let left = (x * s).floor().max(0.0);
        let top = (y * s).floor().max(0.0);
        let right = ((x + w) * s).ceil().min(self.size.0 as f32);
        let bottom = ((y + h) * s).ceil().min(self.size.1 as f32);
        if right <= left || bottom <= top {
            return None;
        }
        let (width, height) = ((right - left) as u32, (bottom - top) as u32);
        let svg = item_to_svg(
            &moved(item, -left / s, -top / s),
            width as f32 / s,
            height as f32 / s,
        );
        let mut hasher = DefaultHasher::new();
        (&svg, width, height, s.to_bits()).hash(&mut hasher);
        let id = hasher.finish();
        if !self.pixels.contains_key(&id) {
            let rgba = self.rasterize(&svg, width, height)?;
            self.pixels.insert(
                id,
                Pixels {
                    width,
                    height,
                    rgba,
                    used: true,
                },
            );
        }
        let pixels = self.pixels.get_mut(&id)?;
        pixels.used = true;
        Some(OverlayItem::Image {
            rect: gpu::Rect {
                x: left,
                y: top,
                w: width as f32,
                h: height as f32,
            },
            id,
            version: 0,
            width: pixels.width,
            height: pixels.height,
            rgba: Some(pixels.rgba.clone()),
            tint: [1.0; 4],
        })
    }

    fn rasterize(&mut self, svg: &str, width: u32, height: u32) -> Option<Arc<[u8]>> {
        let fonts = self.fonts.get_or_insert_with(|| {
            let mut db = fontdb::Database::new();
            load_ui_fonts(&mut db);
            Arc::new(db)
        });
        let options = usvg::Options {
            fontdb: fonts.clone(),
            ..Default::default()
        };
        let tree = usvg::Tree::from_str(svg, &options)
            .inspect_err(|err| log::error!("interface: {err}"))
            .ok()?;
        let mut pixmap = resvg::tiny_skia::Pixmap::new(width, height)?;
        let s = self.scale as f32;
        resvg::render(
            &tree,
            resvg::tiny_skia::Transform::from_scale(s, s),
            &mut pixmap.as_mut(),
        );
        Some(pixmap.data().into())
    }
}

impl Drop for Presenter {
    fn drop(&mut self) {
        self.mailbox.close();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn premultiplied(c: Color) -> [f32; 4] {
    let a = c.alpha_f32();
    [
        c.r as f32 / 255.0 * a,
        c.g as f32 / 255.0 * a,
        c.b as f32 / 255.0 * a,
        a,
    ]
}

/// Where an item may leave pixels, in points: x, y, width, height.
fn extent(item: &Draw) -> [f32; 4] {
    match item {
        Draw::Rect(r) => {
            let out = r.stroke.map_or(0.0, |(_, width)| width * 0.5) + 1.0;
            [r.x - out, r.y - out, r.w + out * 2.0, r.h + out * 2.0]
        }
        Draw::Icon(i) => [i.x - 2.0, i.y - 2.0, i.w + 4.0, i.h + 4.0],
        Draw::Text(t) => {
            if let Some(clip) = t.clip {
                return clip;
            }
            // No letter is wider than about its height.
            let long = (t.text.chars().count() as f32 * t.size * 1.2).max(t.w);
            let x = match t.align {
                Align::Left => t.x,
                Align::Center => t.x + (t.w - long) * 0.5,
                Align::Right => t.x + t.w - long,
            };
            let tall = t.h.max(t.size * 1.6);
            [x - 2.0, t.y + (t.h - tall) * 0.5, long + 4.0, tall]
        }
    }
}

fn moved(item: &Draw, dx: f32, dy: f32) -> Draw {
    let mut item = item.clone();
    match &mut item {
        Draw::Rect(r) => (r.x, r.y) = (r.x + dx, r.y + dy),
        Draw::Icon(i) => (i.x, i.y) = (i.x + dx, i.y + dy),
        Draw::Text(t) => {
            (t.x, t.y) = (t.x + dx, t.y + dy);
            if let Some(clip) = &mut t.clip {
                (clip[0], clip[1]) = (clip[0] + dx, clip[1] + dy);
            }
        }
    }
    item
}

/// The first of these that are there. The files stay on disk: only the pages that are needed get read.
fn load_ui_fonts(db: &mut fontdb::Database) {
    #[cfg(target_os = "macos")]
    let paths: &[&str] = &[
        "/System/Library/Fonts/ヒラギノ角ゴシック W3.ttc",
        "/System/Library/Fonts/ヒラギノ角ゴシック W6.ttc",
        "/System/Library/Fonts/Helvetica.ttc",
    ];
    #[cfg(target_os = "windows")]
    let paths: &[&str] = &[
        r"C:\Windows\Fonts\YuGothM.ttc",
        r"C:\Windows\Fonts\YuGothB.ttc",
        r"C:\Windows\Fonts\meiryo.ttc",
        r"C:\Windows\Fonts\segoeui.ttf",
        r"C:\Windows\Fonts\segoeuib.ttf",
    ];
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let paths: &[&str] = &[
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
        "/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc",
        "/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    ];
    for path in paths {
        let _ = db.load_font_file(path);
    }
    let family = db
        .faces()
        .find_map(|f| f.families.first().map(|(name, _)| name.clone()));
    if let Some(family) = family {
        db.set_sans_serif_family(family);
    }
}

fn item_to_svg(item: &Draw, width: f32, height: f32) -> String {
    overlay_to_svg(&Overlay {
        width,
        height,
        items: vec![item.clone()],
        ..Overlay::default()
    })
}

/// Converts an `Overlay` into an SVG document in window logical points for `resvg` rasterization.
fn overlay_to_svg(overlay: &Overlay) -> String {
    let mut svg = String::with_capacity(4096);
    let _ = write!(
        svg,
        "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"{}\" height=\"{}\" viewBox=\"0 0 {} {}\">",
        overlay.width, overlay.height, overlay.width, overlay.height
    );
    let mut clip_id = 0usize;
    let mut defs = String::new();
    let mut body = String::new();

    for item in &overlay.items {
        match item {
            Draw::Rect(r) => {
                let _ = write!(
                    body,
                    "<rect x=\"{:.2}\" y=\"{:.2}\" width=\"{:.2}\" height=\"{:.2}\" rx=\"{:.2}\" ry=\"{:.2}\" fill=\"{}\" fill-opacity=\"{:.3}\"",
                    r.x,
                    r.y,
                    r.w,
                    r.h,
                    r.radius,
                    r.radius,
                    hex_color(r.fill),
                    r.fill.alpha_f32()
                );
                if let Some((stroke, width)) = r.stroke {
                    let _ = write!(
                        body,
                        " stroke=\"{}\" stroke-opacity=\"{:.3}\" stroke-width=\"{:.2}\"",
                        hex_color(stroke),
                        stroke.alpha_f32(),
                        width
                    );
                }
                body.push_str("/>");
            }
            Draw::Text(t) => {
                let (anchor, tx) = match t.align {
                    crate::overlay::Align::Left => ("start", t.x),
                    crate::overlay::Align::Center => ("middle", t.x + t.w * 0.5),
                    crate::overlay::Align::Right => ("end", t.x + t.w),
                };
                let ty = t.y + t.h * 0.5 + t.size * 0.35;
                let weight = if t.bold { "700" } else { "400" };
                let clip_attr = if let Some([cx, cy, cw, ch]) = t.clip {
                    clip_id += 1;
                    let _ = write!(
                        defs,
                        "<clipPath id=\"c{clip_id}\"><rect x=\"{cx:.2}\" y=\"{cy:.2}\" width=\"{cw:.2}\" height=\"{ch:.2}\"/></clipPath>"
                    );
                    format!(" clip-path=\"url(#c{clip_id})\"")
                } else {
                    String::new()
                };
                let _ = write!(
                    body,
                    "<text{clip_attr} x=\"{tx:.2}\" y=\"{ty:.2}\" font-family=\"Hiragino Sans, Yu Gothic UI, Meiryo, Noto Sans CJK JP, Segoe UI, sans-serif\" font-size=\"{:.2}\" font-weight=\"{weight}\" text-anchor=\"{anchor}\" fill=\"{}\" fill-opacity=\"{:.3}\">{}</text>",
                    t.size,
                    hex_color(t.color),
                    t.color.alpha_f32(),
                    escape_xml(&t.text)
                );
            }
            Draw::Icon(ic) => write_icon_svg(&mut body, ic.kind, ic.x, ic.y, ic.w, ic.h, ic.color),
        }
    }
    if !defs.is_empty() {
        let _ = write!(svg, "<defs>{defs}</defs>");
    }
    svg.push_str(&body);
    svg.push_str("</svg>");
    svg
}

fn hex_color(c: Color) -> String {
    format!("#{:02x}{:02x}{:02x}", c.r, c.g, c.b)
}

fn escape_xml(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            _ => out.push(c),
        }
    }
    out
}

fn write_icon_svg(out: &mut String, kind: IconKind, x: f32, y: f32, w: f32, h: f32, color: Color) {
    let col = hex_color(color);
    let alpha = color.alpha_f32();
    match kind {
        IconKind::Logo => {
            // FastWarp app icon from `assets/icon.svg`, scaled into `(x, y, w, h)`.
            let sx = w / 132.29167;
            let sy = h / 132.29167;
            let _ = write!(
                out,
                "<g transform=\"translate({x:.2},{y:.2}) scale({sx:.5},{sy:.5})\"><rect width=\"132.29167\" height=\"132.29167\" ry=\"24.961994\" fill=\"#013dff\"/><path fill=\"#edf1ff\" d=\"M 46.933569 35.023702 C 28.88271 35.023702 22.035864 41.426021 22.035864 58.498755 L 22.035864 95.311495 C 22.035864 96.645303 22.658526 97.267965 23.992334 97.267965 L 33.595882 97.267965 C 34.92969 97.267965 35.551835 96.645303 35.551835 95.311495 L 35.551835 72.63691 L 132.29167 72.63691 L 132.29167 60.810758 L 35.551835 60.810758 L 35.551835 59.47699 C 35.551835 50.140338 38.219692 47.561438 47.378503 47.561438 L 132.29167 47.561438 L 132.29167 35.023702 L 46.933569 35.023702 z\"/></g>"
            );
        }
        IconKind::GreenFlag => {
            let sx = w / 24.0;
            let sy = h / 24.0;
            let _ = write!(
                out,
                "<g transform=\"translate({x:.2},{y:.2}) scale({sx:.4},{sy:.4})\"><path fill=\"{col}\" fill-opacity=\"{alpha:.3}\" d=\"M4 3h2v18H4V3zm2 1c4-2 8 2 14-1v10c-6 3-10-1-14 1V4z\"/></g>"
            );
        }
        IconKind::Pause => {
            let sx = w / 24.0;
            let sy = h / 24.0;
            let _ = write!(
                out,
                "<g transform=\"translate({x:.2},{y:.2}) scale({sx:.4},{sy:.4})\"><rect x=\"5\" y=\"4\" width=\"5\" height=\"16\" rx=\"1.5\" fill=\"{col}\" fill-opacity=\"{alpha:.3}\"/><rect x=\"14\" y=\"4\" width=\"5\" height=\"16\" rx=\"1.5\" fill=\"{col}\" fill-opacity=\"{alpha:.3}\"/></g>"
            );
        }
        IconKind::Play => {
            let sx = w / 24.0;
            let sy = h / 24.0;
            let _ = write!(
                out,
                "<g transform=\"translate({x:.2},{y:.2}) scale({sx:.4},{sy:.4})\"><path fill=\"{col}\" fill-opacity=\"{alpha:.3}\" d=\"M6 4l14 8-14 8V4z\"/></g>"
            );
        }
        IconKind::Stop => {
            let sx = w / 24.0;
            let sy = h / 24.0;
            let _ = write!(
                out,
                "<g transform=\"translate({x:.2},{y:.2}) scale({sx:.4},{sy:.4})\"><polygon points=\"8,3 16,3 21,8 21,16 16,21 8,21 3,16 3,8\" fill=\"{col}\" fill-opacity=\"{alpha:.3}\"/></g>"
            );
        }
        IconKind::SoundOn => {
            let sx = w / 24.0;
            let sy = h / 24.0;
            let _ = write!(
                out,
                "<g transform=\"translate({x:.2},{y:.2}) scale({sx:.4},{sy:.4})\"><path fill=\"{col}\" fill-opacity=\"{alpha:.3}\" d=\"M3 9h4l5-4v14l-5-4H3V9z\"/><path fill=\"none\" stroke=\"{col}\" stroke-opacity=\"{alpha:.3}\" stroke-width=\"2\" stroke-linecap=\"round\" d=\"M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13\"/></g>"
            );
        }
        IconKind::SoundOff => {
            let sx = w / 24.0;
            let sy = h / 24.0;
            let _ = write!(
                out,
                "<g transform=\"translate({x:.2},{y:.2}) scale({sx:.4},{sy:.4})\"><path fill=\"{col}\" fill-opacity=\"{alpha:.3}\" d=\"M3 9h4l5-4v14l-5-4H3V9z\"/><path fill=\"none\" stroke=\"{col}\" stroke-opacity=\"{alpha:.3}\" stroke-width=\"2\" stroke-linecap=\"round\" d=\"M16 9l5 6M21 9l-5 6\"/></g>"
            );
        }
        IconKind::FullscreenEnter => {
            let sx = w / 24.0;
            let sy = h / 24.0;
            let _ = write!(
                out,
                "<g transform=\"translate({x:.2},{y:.2}) scale({sx:.4},{sy:.4})\"><path fill=\"none\" stroke=\"{col}\" stroke-opacity=\"{alpha:.3}\" stroke-width=\"2\" stroke-linecap=\"round\" d=\"M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5\"/></g>"
            );
        }
        IconKind::FullscreenExit => {
            let sx = w / 24.0;
            let sy = h / 24.0;
            let _ = write!(
                out,
                "<g transform=\"translate({x:.2},{y:.2}) scale({sx:.4},{sy:.4})\"><path fill=\"none\" stroke=\"{col}\" stroke-opacity=\"{alpha:.3}\" stroke-width=\"2\" stroke-linecap=\"round\" d=\"M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5\"/></g>"
            );
        }
        IconKind::Check => {
            let sx = w / 24.0;
            let sy = h / 24.0;
            let _ = write!(
                out,
                "<g transform=\"translate({x:.2},{y:.2}) scale({sx:.4},{sy:.4})\"><path fill=\"none\" stroke=\"{col}\" stroke-opacity=\"{alpha:.3}\" stroke-width=\"2.6\" stroke-linecap=\"round\" stroke-linejoin=\"round\" d=\"M4 12.5l5.5 5.5L20 6.5\"/></g>"
            );
        }
        IconKind::Options => {
            let sx = w / 24.0;
            let sy = h / 24.0;
            let _ = write!(
                out,
                "<g transform=\"translate({x:.2},{y:.2}) scale({sx:.4},{sy:.4})\" stroke=\"{col}\" stroke-opacity=\"{alpha:.3}\" stroke-width=\"2\" stroke-linecap=\"round\" fill=\"none\"><path d=\"M3 7h9M18 7h3M3 17h3M12 17h9\"/><circle cx=\"15\" cy=\"7\" r=\"3\"/><circle cx=\"9\" cy=\"17\" r=\"3\"/></g>"
            );
        }
        IconKind::OpenFile => {
            let sx = w / 24.0;
            let sy = h / 24.0;
            let _ = write!(
                out,
                "<g transform=\"translate({x:.2},{y:.2}) scale({sx:.4},{sy:.4})\"><path fill=\"{col}\" fill-opacity=\"{alpha:.3}\" d=\"M3 6a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6z\"/></g>"
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::overlay::Text;

    #[test]
    fn a_text_has_the_same_picture_wherever_it_stands() {
        let text = |x: f32| {
            Draw::Text(Text {
                x,
                y: 10.0,
                w: 40.0,
                h: 20.0,
                text: "12".into(),
                size: 12.0,
                color: Color::rgb(0, 0, 0),
                align: Align::Center,
                bold: false,
                clip: None,
            })
        };
        let svg = |item: &Draw| {
            let [x, y, w, h] = extent(item);
            item_to_svg(&moved(item, -x, -y), w, h)
        };
        assert_eq!(svg(&text(0.0)), svg(&text(64.0)));
    }
}
