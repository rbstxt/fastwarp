//! Costumes: measured when they are added, decoded when somebody first asks about their pixels.

use super::svg::{self, Fonts};
use crate::render::{CostumeSpec, Metrics};
use std::borrow::Cow;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};

/// Premultiplied RGBA, rows from the top. scratch-render keeps what a canvas gives back and multiplies that
/// by alpha again, which leads to the same bytes.
pub struct Picture {
    width: usize,
    height: usize,
    /// 1 when every texel stands for four: Scratch enlarges bitmaps of resolution 1.
    pub shift: usize,
    pub rgba: Vec<u8>,
}

impl Picture {
    pub fn new(width: usize, height: usize, rgba: Vec<u8>) -> Picture {
        assert_eq!(rgba.len(), width * height * 4);
        Picture { width, height, shift: 0, rgba }
    }
    /// The size questions see.
    pub fn size(&self) -> (usize, usize) { (self.width << self.shift, self.height << self.shift) }
    /// The pixel dimensions of `rgba`, before any `shift` enlargement.
    pub fn raw_size(&self) -> (usize, usize) { (self.width, self.height) }
    pub fn row(&self, y: usize) -> &[u8] { &self.rgba[y * self.width * 4..][..self.width * 4] }
    #[inline(always)]
    pub fn at(&self, x: usize, y: usize) -> [u8; 4] {
        let i = ((y >> self.shift) * self.width + (x >> self.shift)) * 4;
        self.rgba[i..i + 4].try_into().unwrap()
    }
}

#[derive(Clone, Copy)]
pub enum Kind {
    Bitmap { shift: usize },
    Svg {
        /// The root's viewBox: x, y, width, height.
        view: [f64; 4],
        /// The file has no viewBox: Scratch measures the drawing instead and moves it to the corner.
        measured: bool,
        max_scale: f64,
        /// `_largestMIPScale`: questions are answered from the largest picture made so far.
        largest: f64,
    },
    /// A picture without an area: nothing touches it.
    Empty,
}

/// Files from this size on may take milliseconds to decode.
const HEAVY: usize = 32 << 10;

#[derive(Clone)]
pub struct Costume {
    pub kind: Kind,
    pub size: [f64; 2],
    pub center: [f64; 2],
    /// From the center to the farthest corner.
    pub radius: f64,
    /// Kept only without a `set_source`.
    pub bytes: Option<Arc<[u8]>>,
    /// Counts the changes of `largest`.
    pub revision: u32,
    /// No other costume ever has the same.
    pub number: u64,
    /// The size of the file, and whether it is worth decoding on another thread.
    pub length: usize,
    pub heavy: bool,
    /// It holds a JPEG, whose pixels do not count for the shape.
    pub photo: bool,
}

impl Costume {
    pub fn new(kind: Kind, size: [f64; 2], center: [f64; 2]) -> Costume {
        static ADDED: AtomicU64 = AtomicU64::new(0);
        Costume { kind, size, center, radius: 0.0, bytes: None, revision: 0, number: ADDED.fetch_add(1, Relaxed), length: 0, heavy: false, photo: false }
    }
}

/// Largest side of a picture made from a drawing (`maxTextureDimension`).
const MAX_SIDE: f64 = 2048.0;

/// The mip levels of `SVGSkin.getTexture`: powers of two from 1/256 on, each for half to all of its own size.
fn mip_scale(requested: f64) -> f64 { (requested.log2().ceil() + 8.0).max(0.0).exp2() / 256.0 }

/// Shown for files that are missing or broken (`engine/web/render/costumes.js`).
pub const MISSING: &str = r##"<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 40 40"><rect x="1" y="1" width="38" height="38" fill="#ddd" stroke="#999"/><path d="M10 10 30 30M30 10 10 30" stroke="#999"/></svg>"##;

impl Costume {
    /// Reads no more of the file than its size needs.
    pub fn measure(spec: &CostumeSpec<'_>, fonts: &Fonts, keep: bool) -> Costume {
        let known = spec.bytes.and_then(|bytes| {
            if spec.format.eq_ignore_ascii_case("svg") { Costume::svg(bytes, spec.cx, spec.cy, fonts) } else { Costume::bitmap(bytes, spec) }
        });
        let mut costume = match known {
            Some(mut costume) => {
                let bytes = spec.bytes.unwrap_or_default();
                (costume.length, costume.heavy) = (bytes.len(), bytes.len() >= HEAVY);
                costume.photo = costume.heavy && match costume.kind {
                    Kind::Bitmap { .. } => bytes.starts_with(&[0xFF, 0xD8]),
                    // How the first bytes of a JPEG look in base64.
                    _ => svg::decode_text(bytes).contains(";base64,/9j/"),
                };
                if keep && !matches!(costume.kind, Kind::Empty) {
                    costume.bytes = spec.bytes.map(Arc::from);
                }
                costume
            }
            None => {
                let mut costume = Costume::svg(MISSING.as_bytes(), 20.0, 20.0, fonts).expect("the stand-in has a viewBox");
                costume.bytes = Some(Arc::from(MISSING.as_bytes()));
                costume
            }
        };
        let far = |k: usize| costume.center[k].abs().max((costume.size[k] - costume.center[k]).abs());
        costume.radius = far(0).hypot(far(1));
        costume
    }

    fn bitmap(bytes: &[u8], spec: &CostumeSpec<'_>) -> Option<Costume> {
        let (w, h) = bitmap_size(bytes)?;
        if w == 0 || h == 0 {
            return None;
        }
        // scratch-vm brings every bitmap to resolution 2, by doubling those of resolution 1.
        let shift = (spec.res == 1.0) as usize;
        let (width, height) = ((w << shift) as f64 / 2.0, (h << shift) as f64 / 2.0);
        let center = |c: f64, size: f64| (if c.is_nan() { size / 2.0 } else { c * (1 << shift) as f64 / 2.0 }) as f32 as f64;
        Some(Costume::new(Kind::Bitmap { shift }, [width, height], [center(spec.cx, width), center(spec.cy, height)]))
    }

    fn svg(bytes: &[u8], cx: f64, cy: f64, fonts: &Fonts) -> Option<Costume> {
        let text = svg::decode_text(bytes);
        let (view, measured) = svg::view_box(&text, fonts)?;
        let [x, y, width, height] = view;
        if width == 0.0 || height == 0.0 {
            return Some(Costume::new(Kind::Empty, [width, height], [0.0; 2]));
        }
        let side = width.max(height).ceil();
        let mut max_scale = 1.0;
        while side * max_scale * 2.0 <= MAX_SIDE {
            max_scale *= 2.0;
        }
        let center = |c: f64, size: f64, from: f64| (if c.is_nan() { size / 2.0 } else { c } - from) as f32 as f64;
        Some(Costume::new(Kind::Svg { view, measured, max_scale, largest: 0.0 }, [width, height], [center(cx, width, x), center(cy, height, y)]))
    }

    pub fn metrics(&self) -> Metrics {
        Metrics { width: self.size[0], height: self.size[1], center_x: self.center[0], center_y: self.center[1] }
    }

    /// `SVGSkin.getTexture`: the scale of the picture that is drawn at this size (in percent). 1 for bitmaps.
    /// `None` when the picture would have no texels.
    pub fn scale_for(&self, size: f64) -> Option<f64> {
        let Kind::Svg { max_scale, .. } = self.kind else { return Some(1.0) };
        let scale = mip_scale((size.abs() / 100.0).min(max_scale));
        ((self.size[0] * scale) >= 1.0 && (self.size[1] * scale) >= 1.0).then_some(scale)
    }

    /// Scratch makes the picture for this size now. Here that only decides what a later question reads: true
    /// when that has changed.
    pub fn show(&mut self, size: f64) -> bool {
        let Some(scale) = self.scale_for(size) else { return false };
        match &mut self.kind {
            Kind::Svg { largest, .. } if scale > *largest => {
                *largest = scale;
                self.revision += 1;
                true
            }
            _ => false,
        }
    }

    /// Whether `show` would change nothing at this scale.
    #[inline]
    pub fn is_shown(&self, scale: f64) -> bool {
        match self.kind {
            Kind::Svg { max_scale, largest, .. } => scale.min(max_scale) <= largest,
            _ => true,
        }
    }

    /// `scale_for(100.0).is_some()`, which every question asks.
    #[inline]
    pub fn has_texels(&self) -> bool {
        match self.kind {
            // `max_scale` is never below 1.
            Kind::Svg { .. } => self.size[0] >= 1.0 && self.size[1] >= 1.0,
            _ => true,
        }
    }

    /// The scale of the picture that questions read, or `None` as long as there is none.
    pub fn asked_scale(&self) -> Option<f64> {
        match self.kind {
            Kind::Bitmap { .. } => Some(1.0),
            Kind::Svg { largest, .. } => (largest > 0.0).then_some(largest),
            Kind::Empty => None,
        }
    }

    /// `shape`: only what is transparent counts, so photos are not decoded.
    pub fn decode(&self, bytes: &[u8], scale: f64, fonts: &Fonts, shape: bool) -> Option<Picture> {
        match self.kind {
            Kind::Bitmap { shift } if shape && self.photo => bitmap_size(bytes).map(|(w, h)| Picture { shift, ..Picture::new(w, h, vec![255; w * h * 4]) }),
            Kind::Bitmap { shift } => decode_bitmap(bytes).map(|picture| Picture { shift, ..picture }),
            Kind::Svg { view, measured, .. } => {
                let text: Cow<'_, str> = svg::decode_text(bytes);
                let from = if measured { [view[0], view[1]] } else { [0.0; 2] };
                svg::draw(&text, from, [view[2], view[3]], scale, fonts, shape)
            }
            Kind::Empty => None,
        }
    }
}

fn be16(b: &[u8], at: usize) -> Option<usize> { Some(u16::from_be_bytes(b.get(at..at + 2)?.try_into().ok()?) as usize) }
fn le16(b: &[u8], at: usize) -> Option<usize> { Some(u16::from_le_bytes(b.get(at..at + 2)?.try_into().ok()?) as usize) }
fn le32(b: &[u8], at: usize) -> Option<i32> { Some(i32::from_le_bytes(b.get(at..at + 4)?.try_into().ok()?)) }

pub(super) fn bitmap_size(b: &[u8]) -> Option<(usize, usize)> {
    if b.starts_with(b"\x89PNG") {
        return Some((be16(b, 16)? << 16 | be16(b, 18)?, be16(b, 20)? << 16 | be16(b, 22)?));
    }
    if b.starts_with(b"GIF8") {
        return Some((le16(b, 6)?, le16(b, 8)?));
    }
    if b.starts_with(b"BM") {
        return if le32(b, 14)? == 12 { Some((le16(b, 18)?, le16(b, 20)?)) } else { Some((le32(b, 18)?.max(0) as usize, le32(b, 22)?.unsigned_abs() as usize)) };
    }
    let jpeg = Jpeg::read(b)?;
    Some(if jpeg.orientation >= 5 { (jpeg.height, jpeg.width) } else { (jpeg.width, jpeg.height) })
}

struct Jpeg { width: usize, height: usize, orientation: u16 }

impl Jpeg {
    /// Browsers turn pictures as their Exif part says.
    fn read(b: &[u8]) -> Option<Jpeg> {
        if !b.starts_with(&[0xFF, 0xD8]) {
            return None;
        }
        let (mut at, mut orientation) = (2, 1);
        loop {
            if *b.get(at)? != 0xFF {
                return None;
            }
            let marker = *b.get(at + 1)?;
            match marker {
                0xFF => { at += 1; continue }
                0xE1 if b.get(at + 4..at + 10) == Some(b"Exif\0\0") => {
                    let end = (at + 2 + be16(b, at + 2)?).min(b.len());
                    orientation = exif_orientation(b.get(at + 10..end)?).unwrap_or(1);
                }
                0xC0..=0xCF if !matches!(marker, 0xC4 | 0xC8 | 0xCC) => {
                    return Some(Jpeg { width: be16(b, at + 7)?, height: be16(b, at + 5)?, orientation });
                }
                0xD9 | 0xDA => return None,
                _ => {}
            }
            at += 2 + be16(b, at + 2)?;
        }
    }
}

fn exif_orientation(tiff: &[u8]) -> Option<u16> {
    let little = tiff.starts_with(b"II");
    let u16_at = |at: usize| if little { le16(tiff, at) } else { be16(tiff, at) };
    let u32_at = |at: usize| Some(if little { u16_at(at + 2)? << 16 | u16_at(at)? } else { u16_at(at)? << 16 | u16_at(at + 2)? });
    let first = u32_at(4)?;
    (0..u16_at(first)?).find_map(|i| {
        let at = first + 2 + i * 12;
        (u16_at(at)? == 0x0112).then(|| u16_at(at + 8)).flatten()
    }).map(|v| v as u16).filter(|v| (1..=8).contains(v))
}

pub fn decode_bitmap(b: &[u8]) -> Option<Picture> {
    let (w, h, mut rgba) = if b.starts_with(b"\x89PNG") {
        decode_png(b)?
    } else if b.starts_with(b"GIF8") {
        decode_gif(b)?
    } else if b.starts_with(b"BM") {
        decode_bmp(b)?
    } else {
        decode_jpeg(b)?
    };
    for px in rgba.chunks_exact_mut(4) {
        let a = px[3] as u32;
        if a != 255 {
            for c in &mut px[..3] {
                // Rounded c * a / 255, as canvases multiply.
                let v = *c as u32 * a + 128;
                *c = ((v + (v >> 8)) >> 8) as u8;
            }
        }
    }
    Some(Picture::new(w, h, rgba))
}

type Raw = (usize, usize, Vec<u8>);

fn decode_png(b: &[u8]) -> Option<Raw> {
    let mut decoder = png::Decoder::new(b);
    decoder.set_transformations(png::Transformations::normalize_to_color8());
    let mut reader = decoder.read_info().ok()?;
    let mut data = vec![0; reader.output_buffer_size()];
    // A file that breaks off still shows what came before, as in browsers.
    let info = reader.next_frame(&mut data);
    let (width, height) = (reader.info().width as usize, reader.info().height as usize);
    let color = match &info { Ok(info) => info.color_type, Err(_) => reader.output_color_type().0 };
    let each = match color {
        png::ColorType::Grayscale => 1,
        png::ColorType::GrayscaleAlpha => 2,
        png::ColorType::Rgb => 3,
        png::ColorType::Rgba => 4,
        png::ColorType::Indexed => return None,
    };
    if each == 4 {
        return Some((width, height, data));
    }
    let mut rgba = Vec::with_capacity(width * height * 4);
    for px in data.chunks_exact(each) {
        rgba.extend_from_slice(&match *px {
            [g] => [g, g, g, 255],
            [g, a] => [g, g, g, a],
            [r, g, b] => [r, g, b, 255],
            _ => return None,
        });
    }
    Some((width, height, rgba))
}

fn decode_gif(b: &[u8]) -> Option<Raw> {
    let mut options = gif::DecodeOptions::new();
    options.set_color_output(gif::ColorOutput::RGBA);
    let mut decoder = options.read_info(b).ok()?;
    let (w, h) = (decoder.width() as usize, decoder.height() as usize);
    let frame = decoder.read_next_frame().ok()??;
    // Only the first picture; it may cover less than the whole.
    let mut rgba = vec![0; w * h * 4];
    let (left, top, fw) = (frame.left as usize, frame.top as usize, frame.width as usize);
    let n = fw.min(w.saturating_sub(left)) * 4;
    for (y, row) in frame.buffer.chunks_exact((fw * 4).max(1)).enumerate().take(h.saturating_sub(top)) {
        rgba[((top + y) * w + left) * 4..][..n].copy_from_slice(&row[..n]);
    }
    Some((w, h, rgba))
}

pub(super) fn decode_jpeg(b: &[u8]) -> Option<Raw> {
    use zune_jpeg::zune_core::{colorspace::ColorSpace, options::DecoderOptions};
    let orientation = Jpeg::read(b)?.orientation;
    // As browsers show it; the other decoder knows the rare kinds.
    let (w, h, data) = super::jpeg::decode(b).or_else(|| {
        let options = DecoderOptions::default().set_strict_mode(false).jpeg_set_out_colorspace(ColorSpace::RGBA);
        let mut decoder = zune_jpeg::JpegDecoder::new_with_options(b, options);
        let mut data = decoder.decode().ok()?;
        let (w, h) = decoder.dimensions()?;
        // Grey pictures stay grey whatever is asked for.
        if data.len() == w * h {
            data = data.iter().flat_map(|v| [*v, *v, *v, 255]).collect();
        }
        (data.len() == w * h * 4).then_some((w, h, data))
    })?;
    if orientation == 1 {
        return Some((w, h, data));
    }
    let (ow, oh) = if orientation >= 5 { (h, w) } else { (w, h) };
    let mut rgba = vec![0; data.len()];
    for y in 0..oh {
        for x in 0..ow {
            let (sx, sy) = match orientation {
                2 => (w - 1 - x, y),
                3 => (w - 1 - x, h - 1 - y),
                4 => (x, h - 1 - y),
                5 => (y, x),
                6 => (y, h - 1 - x),
                7 => (w - 1 - y, h - 1 - x),
                _ => (w - 1 - y, x),
            };
            rgba[(y * ow + x) * 4..][..4].copy_from_slice(&data[(sy * w + sx) * 4..][..4]);
        }
    }
    Some((ow, oh, rgba))
}

/// Uncompressed Windows bitmaps, which old projects hold.
fn decode_bmp(b: &[u8]) -> Option<Raw> {
    let (w, h) = bitmap_size(b)?;
    let header = le32(b, 14)? as usize;
    let old = header == 12;
    let (depth, compression) = if old { (le16(b, 24)?, 0) } else { (le16(b, 28)?, le32(b, 30)?) };
    if !(compression == 0 || compression == 3 || compression == 6) || w.checked_mul(h)? > 1 << 28 {
        return None;
    }
    let down = !old && le32(b, 22)? < 0;
    // Three or four masks follow the header or are part of it.
    let default = if depth == 16 { [0x7C00, 0x3E0, 0x1F, 0] } else { [0xFF0000, 0xFF00, 0xFF, 0] };
    let mut masks = default;
    if compression != 0 {
        for (i, mask) in masks.iter_mut().enumerate() {
            if i < 3 || header >= 56 || compression == 6 {
                *mask = le32(b, 54 + i * 4)? as u32;
            }
        }
    }
    let entry = if old { 3 } else { 4 };
    let palette = b.get(14 + header..)?;
    let data = b.get(le32(b, 10)? as usize..)?;
    let stride = (w * depth).div_ceil(32) * 4;
    let mut rgba = vec![0; w * h * 4];
    for y in 0..h {
        let Some(row) = data.get(if down { y } else { h - 1 - y } * stride..) else { continue };
        for x in 0..w {
            let px = match depth {
                1 | 4 | 8 => {
                    let Some(byte) = row.get(x * depth / 8) else { continue };
                    let i = *byte as usize >> (8 - depth - x * depth % 8) & ((1 << depth) - 1);
                    let Some(&[b, g, r]) = palette.get(i * entry..i * entry + 3) else { continue };
                    [r, g, b, 255]
                }
                24 => {
                    let Some(&[b, g, r]) = row.get(x * 3..x * 3 + 3) else { continue };
                    [r, g, b, 255]
                }
                16 | 32 => {
                    let Some(v) = (if depth == 16 { le16(row, x * 2).map(|v| v as u32) } else { le32(row, x * 4).map(|v| v as u32) }) else { continue };
                    let part = |mask: u32| if mask == 0 { 255 } else { ((v & mask) as u64 >> mask.trailing_zeros()) * 255 / (mask >> mask.trailing_zeros()) as u64 };
                    masks.map(|mask| part(mask) as u8)
                }
                _ => return None,
            };
            rgba[(y * w + x) * 4..][..4].copy_from_slice(&px);
        }
    }
    Some((w, h, rgba))
}
