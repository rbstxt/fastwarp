//! Drawings: their size as scratch-render sees it, and pictures of them at any scale.
//!
//! The steps before drawing follow scratch-svg-renderer (fixup-svg-string.js, load-svg-string.js,
//! transform-applier.js; MPL-2.0), the fonts and `usvg` options `crates/rw-stage-render/src/svg.rs`.

use super::costume::{Picture, MISSING};
use resvg::{tiny_skia, usvg};
use std::borrow::Cow;
use std::sync::{Arc, Mutex, PoisonError};
use usvg::fontdb;

/// Families that Scratch's editor offers, in the order of scratch-render-fonts, with their files.
macro_rules! font { ($name:literal) => { include_bytes!(concat!("../../../rw-stage-render/assets/fonts/", $name)) as &[u8] }; }
const FAMILIES: [(&str, &[u8]); 7] = [
    ("Sans Serif", font!("NotoSans-Medium.ttf")),
    ("Serif", font!("SourceSerifPro-Regular.ttf")),
    ("Handwriting", font!("handlee-regular.ttf")),
    ("Marker", font!("Knewave.ttf")),
    ("Curly", font!("Griffy-Regular.ttf")),
    ("Pixel", font!("Grand9K-Pixel.ttf")),
    ("Scratch", font!("ScratchSavers_b2.ttf")),
];

type Families = Arc<Vec<(String, fontdb::ID)>>;

/// Photos in drawings are decoded here, as browsers do it, and handed on as a PNG. `empty`: only their size counts.
fn photos(empty: bool) -> usvg::ImageHrefDataResolverFn<'static> {
    let others = usvg::ImageHrefResolver::default_data_resolver();
    Box::new(move |mime, data, options| {
        let png = || {
            if empty {
                let (width, height) = super::costume::bitmap_size(&data)?;
                return Some(usvg::ImageKind::PNG(Arc::new(black(width, height)?)));
            }
            let (width, height, rgba) = super::costume::decode_jpeg(&data)?;
            Some(usvg::ImageKind::PNG(Arc::new(stored(width, height, &rgba))))
        };
        if data.starts_with(&[0xFF, 0xD8]) && let Some(picture) = png() { Some(picture) } else { others(mime, data, options) }
    })
}

/// The drawing with a small black picture in place of each photo, as wide for its height. Nothing else has to go through
/// millions of letters then. `None` when there is no photo that can be read.
fn without_photos(text: &str) -> Option<String> {
    const PHOTO: &str = ";base64,/9j/";
    let (mut out, mut from) = (String::new(), 0);
    let mut look = 0;
    while let Some(at) = text[look..].find(';').map(|at| look + at) {
        look = at + 1;
        if !text[at..].starts_with(PHOTO) {
            continue;
        }
        let first = at + ";base64,".len();
        let Some(mut end) = text.as_bytes()[first..].iter().position(|b| matches!(b, b'"' | b'\'')).map(|n| first + n) else { break };
        let Some(start) = text[from..at].rfind("data:").map(|n| from + n).filter(|start| at - start < 40) else { continue };
        // The size mostly stands in the first few bytes.
        let letters = &text.as_bytes()[first..end];
        let Some((w, h)) = [letters.len().min(4096), letters.len()].iter().find_map(|&n| super::costume::bitmap_size(&unbase64(&letters[..n])?)) else { continue };
        if w == 0 || h == 0 {
            continue;
        }
        // One pixel is enough where the picture fills its box as it is, as in what Scratch's editor writes.
        let tag = text[..start].rfind('<').map_or("", |at| &text[at..start]).split_once(char::is_whitespace);
        let after = &text[end..][..text[end..].find('>').unwrap_or(0)];
        let given = |name: &str| {
            let mut found = [tag?.1, after].into_iter().flat_map(|part| part.match_indices(name).map(move |(at, _)| (part, at))).filter(|(part, at)| part[..*at].is_empty() || part[..*at].ends_with(char::is_whitespace));
            let (part, at) = found.next()?;
            let value = part[at + name.len()..].strip_prefix(['"', '\''])?;
            found.next().is_none().then(|| value.split(['"', '\'']).next().unwrap_or_default().parse::<f64>().ok()).flatten()
        };
        let fills = tag.is_some_and(|tag| tag.0 == "<image" && !tag.1.contains("preserveAspectRatio")) && !after.contains("preserveAspectRatio")
            && given("width=").zip(given("height=")).is_some_and(|(across, down)| across > 0.0 && across * h as f64 == down * w as f64);
        let common = { let (mut a, mut b) = (w, h); while b > 0 { (a, b) = (b, a % b) } a };
        let Some(small) = (if fills { black(1, 1) } else { black(w / common, h / common) }) else { continue };
        out.push_str(&text[from..start]);
        out.push_str("data:image/png;base64,");
        base64(&small, &mut out);
        if fills {
            // Behind the quote that ends the address.
            out.push_str(&text[end..end + 1]);
            out.push_str(" preserveAspectRatio=\"none\"");
            end += 1;
        }
        (from, look) = (end, end);
    }
    (from > 0).then(|| out + &text[from..])
}

fn unbase64(letters: &[u8]) -> Option<Vec<u8>> {
    let (mut out, mut bits, mut n) = (Vec::with_capacity(letters.len() / 4 * 3 + 3), 0u32, 0);
    for &b in letters {
        let digit = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' | b' ' | b'\n' | b'\r' | b'\t' => continue,
            _ => return None,
        };
        (bits, n) = (bits << 6 | digit as u32, n + 6);
        if n >= 8 {
            n -= 8;
            out.push((bits >> n) as u8);
        }
    }
    Some(out)
}

fn base64(data: &[u8], out: &mut String) {
    let digit = |v: u32| b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"[v as usize & 63] as char;
    for c in data.chunks(3) {
        let n = c.iter().fold(0, |n, b| n << 8 | *b as u32) << (8 * (3 - c.len()));
        out.extend((0..4).map(|i| if i > c.len() { '=' } else { digit(n >> (18 - 6 * i)) }));
    }
}

/// A PNG without anything on it but black.
fn black(width: usize, height: usize) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let mut encoder = png::Encoder::new(&mut out, width as u32, height as u32);
    (encoder.set_color(png::ColorType::Grayscale), encoder.set_depth(png::BitDepth::One), encoder.set_compression(png::Compression::Fast));
    encoder.write_header().ok()?.write_image_data(&vec![0; width.div_ceil(8) * height]).ok()?;
    Some(out)
}

/// A PNG whose pixels are not compressed: it is read again at once.
fn stored(width: usize, height: usize, rgba: &[u8]) -> Vec<u8> {
    const MOST: usize = 0xFFFF;
    let row = width * 4 + 1;
    let (size, blocks) = (row * height, (row * height).div_ceil(MOST));
    let mut out = Vec::with_capacity(size + blocks * 5 + 63);
    fn chunk(out: &mut Vec<u8>, name: &[u8; 4], write: impl FnOnce(&mut Vec<u8>)) {
        let at = out.len();
        out.extend([0; 4]);
        out.extend(name);
        write(out);
        let length = (out.len() - at - 8) as u32;
        out[at..at + 4].copy_from_slice(&length.to_be_bytes());
        let sum = crc32fast::hash(&out[at + 4..]);
        out.extend(sum.to_be_bytes());
    }
    out.extend(b"\x89PNG\r\n\x1A\n");
    chunk(&mut out, b"IHDR", |out| {
        out.extend((width as u32).to_be_bytes());
        out.extend((height as u32).to_be_bytes());
        out.extend([8, 6, 0, 0, 0]);
    });
    chunk(&mut out, b"IDAT", |out| {
        out.extend([0x78, 1]);
        let mut sum = simd_adler32::Adler32::new();
        // Room in the block, and what comes after it.
        let (mut room, mut rest) = (0, size);
        let mut put = |out: &mut Vec<u8>, mut data: &[u8]| {
            sum.write(data);
            while !data.is_empty() {
                if room == 0 {
                    room = rest.min(MOST);
                    rest -= room;
                    out.push((rest == 0) as u8);
                    out.extend((room as u16).to_le_bytes());
                    out.extend((!(room as u16)).to_le_bytes());
                }
                let (now, later) = data.split_at(data.len().min(room));
                out.extend_from_slice(now);
                room -= now.len();
                data = later;
            }
        };
        for pixels in rgba.chunks_exact(width * 4) {
            put(out, &[0]); // no filter
            put(out, pixels);
        }
        out.extend(sum.finish().to_be_bytes());
    });
    chunk(&mut out, b"IEND", |_| {});
    out
}

/// The fonts of drawings, read when the first drawing with text comes.
#[derive(Default)]
pub struct Fonts(Mutex<Loaded>);

#[derive(Default)]
struct Loaded {
    own: Vec<(String, Arc<Vec<u8>>)>,
    loaded: Option<(Arc<fontdb::Database>, Families)>,
}

impl Fonts {
    /// A font that the project brings along (TTF or OTF).
    pub fn add(&self, family: &str, data: Vec<u8>) {
        let mut fonts = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        fonts.own.push((family.into(), Arc::new(data)));
        fonts.loaded = None;
    }

    /// `empty`: without the pixels of photos.
    fn options(&self, text: bool, empty: bool) -> usvg::Options<'static> {
        let mut options = usvg::Options {
            font_family: FAMILIES[0].0.into(),
            resources_dir: None,
            // Costumes never link to files: a project must not make this read from the disk.
            image_href_resolver: usvg::ImageHrefResolver { resolve_string: Box::new(|_, _| None), resolve_data: photos(empty) },
            ..Default::default()
        };
        if !text {
            return options;
        }
        let mut fonts = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let Loaded { own, loaded } = &mut *fonts;
        let (database, families) = loaded.get_or_insert_with(|| {
            let mut database = fontdb::Database::new();
            let mut families = Vec::new();
            let mut load = |name: &str, data: fontdb::Source| {
                if let Some(id) = database.load_font_source(data).first() {
                    families.push((name.to_string(), *id));
                }
            };
            for (name, data) in own.iter() {
                load(name, fontdb::Source::Binary(data.clone()));
            }
            for (name, data) in FAMILIES {
                load(name, fontdb::Source::Binary(Arc::new(data)));
            }
            (Arc::new(database), Arc::new(families))
        });
        options.fontdb = database.clone();
        let families = families.clone();
        options.font_resolver = usvg::FontResolver {
            select_fallback: usvg::FontResolver::default_fallback_selector(),
            // The files carry other names than the families Scratch gives them.
            select_font: Box::new(move |font, _| {
                let find = |wanted: &str| families.iter().find(|(name, _)| name.eq_ignore_ascii_case(wanted.trim())).map(|(_, id)| *id);
                font.families().iter().find_map(|family| match family {
                    usvg::FontFamily::Named(name) => find(name),
                    usvg::FontFamily::Serif => find("Serif"),
                    _ => None,
                }).or_else(|| find("Sans Serif"))
            }),
        };
        options
    }
}

pub fn decode_text(bytes: &[u8]) -> Cow<'_, str> {
    String::from_utf8_lossy(bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(bytes))
}

/// A number that `f64::from_str` takes, as Chrome reads those of SVG: digit by digit in single precision, which is not
/// always the nearest one ("0.13503" ends a step lower). Projects see it in how large a sprite can get.
fn dom_number(text: &str) -> f32 {
    let (text, exponent) = text.split_once(['e', 'E']).map_or((text, 0), |(text, e)| (text, e.parse::<i32>().unwrap_or(0)));
    let (negative, digits) = (text.starts_with('-'), text.trim_start_matches(['+', '-']));
    let (whole, decimals) = digits.split_once('.').unwrap_or((digits, ""));
    let (mut value, mut place) = (0f32, 1f32);
    for digit in whole.bytes().rev() {
        value += place * (digit - b'0') as f32;
        place *= 10.0;
    }
    let (mut part, mut place) = (0f32, 1f32);
    for digit in decimals.bytes() {
        place *= 0.1;
        part += (digit - b'0') as f32 * place;
    }
    value += part;
    if exponent != 0 {
        value *= 10f64.powi(exponent) as f32;
    }
    if negative { -value } else { value }
}

/// The four numbers of a viewBox as the DOM keeps them.
fn numbers(value: &str) -> Option<[f64; 4]> {
    let mut out = [0.0; 4];
    let mut parts = value.split(|c: char| c == ',' || c.is_ascii_whitespace()).filter(|s| !s.is_empty());
    for slot in &mut out {
        let part = parts.next()?;
        // Rust reads words like "inf" too.
        if !part.bytes().all(|b| b.is_ascii_digit() || b"+-.eE".contains(&b)) {
            return None;
        }
        part.parse::<f64>().ok()?;
        *slot = dom_number(part) as f64;
    }
    (parts.next().is_none() && out.iter().all(|v| v.is_finite())).then_some(out)
}

/// `engine/web/render/svg/fast-viewbox.js`: the root's viewBox without parsing the file, if there is no doubt.
fn fast_view_box(text: &str) -> Option<[f64; 4]> {
    let mut rest = text.trim_start();
    loop {
        let end = if rest.starts_with("<?") { "?>" } else if rest.starts_with("<!--") { "-->" } else if rest.starts_with("<!DOCTYPE") || rest.starts_with("<!doctype") { ">" } else { break };
        rest = rest[2..].split_once(end)?.1.trim_start();
    }
    let tag = rest.strip_prefix("<svg")?;
    let tag = &tag[..tag.find('>').filter(|end| *end <= 4096)?];
    let mut found = None;
    for (at, name) in tag.match_indices("viewBox") {
        let Some(value) = tag[at + name.len()..].trim_start().strip_prefix('=') else { continue };
        if found.is_some() || !tag[..at].ends_with(|c: char| c.is_ascii_whitespace()) {
            return None;
        }
        let value = value.trim_start();
        let quote = value.chars().next().filter(|c| matches!(c, '"' | '\''))?;
        found = Some(value[1..].split_once(quote)?.0);
    }
    numbers(found?).filter(|v| v[2] > 0.0 && v[3] > 0.0)
}

/// The box that is the costume, and whether it had to be measured because the file does not say.
pub fn view_box(text: &str, fonts: &Fonts) -> Option<([f64; 4], bool)> {
    if let Some(view) = fast_view_box(text) {
        return Some((view, false));
    }
    let fixed = fixup(text);
    let document = parse(&fixed)?;
    let root = document.root_element();
    if root.tag_name().name() != "svg" {
        return None;
    }
    if let Some(value) = root.attribute("viewBox").filter(|v| !v.is_empty()) {
        return Some((numbers(value).unwrap_or_default(), false));
    }
    // transformMeasurements: the box of all shapes, with half of the thickest line around it.
    let line = thickest_line(root, Matrix::default(), 1.0);
    drop(document);
    let Some(tree) = tree(&fixed, fonts, true) else { return Some(([0.0; 4], true)) };
    let found = tree.root().has_children().then(|| tree.root().abs_bounding_box());
    let Some(b) = found else { return Some(([0.0; 4], true)) };
    let [x, y, w, h] = [b.x(), b.y(), b.width(), b.height()].map(|v| v as f64);
    let half = if w == 0.0 || h == 0.0 { 0.0 } else { line / 2.0 };
    Some(([x - half, y - half, w + half * 2.0, h + half * 2.0].map(|v| v as f32 as f64), true))
}

/// A picture of the drawing: `from` is the corner to begin at, `size` the costume's in Scratch units. `shape`: photos have
/// no colors in it.
pub fn draw(text: &str, from: [f64; 2], size: [f64; 2], scale: f64, fonts: &Fonts, shape: bool) -> Option<Picture> {
    let (w, h) = ((size[0] * scale) as u32, (size[1] * scale) as u32);
    let mut pixmap = tiny_skia::Pixmap::new(w, h)?;
    let short = if shape { without_photos(text) } else { None };
    let text = short.as_deref().unwrap_or(text);
    // Broken after its first tag: the same stand-in as for a missing file.
    let tree = tree(&fixup(text), fonts, shape).or_else(|| tree(MISSING, fonts, shape))?;
    let scale = scale as f32;
    let place = tiny_skia::Transform::from_scale(scale, scale).pre_translate(-from[0] as f32, -from[1] as f32);
    resvg::render(&tree, place, &mut pixmap.as_mut());
    Some(Picture::new(w as usize, h as usize, pixmap.take()))
}

fn parse(text: &str) -> Option<roxmltree::Document<'_>> {
    roxmltree::Document::parse_with_options(text, roxmltree::ParsingOptions { allow_dtd: true, ..Default::default() }).ok()
}

fn tree(fixed: &str, fonts: &Fonts, empty: bool) -> Option<usvg::Tree> {
    let even = even_lines(fixed);
    usvg::Tree::from_str(even.as_deref().unwrap_or(fixed), &fonts.options(fixed.contains("<text"), empty)).ok()
}

/// fixup-svg-string.js, and from load-svg-string.js what concerns the root's size and embedded images.
fn fixup(text: &str) -> String {
    let mut s = text.to_string();
    if let Some(at) = s.find("<svg ") {
        if let Some(end) = s[at..].find('>').map(|end| at + end) {
            let mut tag = s[at..end].to_string();
            if !tag.contains("xmlns=") {
                tag.insert_str(5, "xmlns=\"http://www.w3.org/2000/svg\" ");
            }
            // Illustrator uses entities it does not declare.
            if tag.contains("&ns_") && !s.contains("<!DOCTYPE") {
                while let Some(from) = tag.find("&ns_") {
                    let Some(to) = tag[from..].find(';') else { break };
                    tag.replace_range(from..from + to + 1, "http://ns.adobe.com/Extensibility/1.0/");
                }
            }
            s.replace_range(at..end, &tag);
        }
    }
    if s.contains("data:img/png") {
        s = s.replace("data:img/png", "data:image/png");
    }
    // Inkscape binds other prefixes to the namespace that belongs to "xml".
    const XML: &str = "\"http://www.w3.org/XML/1998/namespace\"";
    let mut from = 0;
    while let Some(at) = s[from..].find(XML).map(|at| from + at) {
        from = at + 1;
        let prefix = s[..at].trim_end_matches('=').rsplit(|c: char| c.is_whitespace()).next().unwrap_or("");
        if prefix.starts_with("xmlns:") && prefix != "xmlns:xml" {
            s.replace_range(at..at + XML.len(), "\"http://dummy.namespace\"");
        }
    }
    if s.contains("svg:") {
        s = s.replace("<svg:", "<").replace("</svg:", "</");
    }
    for (open, close) in [("<metadata>", "</metadata>"), ("<script", "</script>")] {
        if let (Some(a), Some(b)) = (s.find(open), s.rfind(close)) {
            if a < b {
                s.replace_range(a..b + close.len(), "");
            }
        }
    }
    let edits = parse(&s).map(|document| {
        let mut edits = Vec::new();
        let root = document.root_element();
        let has = |name: &str| root.attribute(name).is_some_and(|v| !v.is_empty());
        // Scratch writes both sizes anew from the viewBox unless both are there.
        if has("viewBox") && !(has("width") && has("height")) {
            edits.extend(root.attributes().filter(|a| matches!(a.name(), "width" | "height")).map(|a| (a.range(), "")));
        }
        for image in root.descendants().filter(|n| n.tag_name().name() == "image" && n.attribute("image-rendering").is_none()) {
            let at = s[image.range()].find(|c: char| c.is_whitespace() || c == '/' || c == '>').map(|i| image.range().start + i);
            edits.extend(at.map(|at| (at..at, " image-rendering=\"optimizeSpeed\"")));
        }
        edits
    });
    apply(&s, edits.unwrap_or_default()).unwrap_or(s)
}

fn apply<T: AsRef<str>>(s: &str, mut edits: Vec<(std::ops::Range<usize>, T)>) -> Option<String> {
    if edits.is_empty() {
        return None;
    }
    edits.sort_by_key(|(range, _)| range.start);
    let (mut out, mut at) = (String::with_capacity(s.len() + 256), 0);
    for (range, text) in &edits {
        out.push_str(&s[at..range.start]);
        out.push_str(text.as_ref());
        at = range.end;
    }
    out.push_str(&s[at..]);
    Some(out)
}

/// a, b, c, d, e, f of SVG's `matrix()`.
#[derive(Clone, Copy)]
struct Matrix([f64; 6]);

impl Default for Matrix {
    fn default() -> Self { Matrix([1.0, 0.0, 0.0, 1.0, 0.0, 0.0]) }
}

impl Matrix {
    fn of(node: roxmltree::Node<'_, '_>) -> Matrix {
        let t = node.attribute("transform").and_then(|t| t.parse::<svgtypes::Transform>().ok()).unwrap_or_default();
        Matrix([t.a, t.b, t.c, t.d, t.e, t.f])
    }
    fn then(self, inner: Matrix) -> Matrix {
        let (Matrix([a, b, c, d, e, f]), Matrix([g, h, i, j, k, l])) = (self, inner);
        Matrix([a * g + c * h, b * g + d * h, a * i + c * j, b * i + d * j, a * k + c * l + e, b * k + d * l + f])
    }
    fn invert(self) -> Option<Matrix> {
        let Matrix([a, b, c, d, e, f]) = self;
        let det = a * d - b * c;
        (det != 0.0).then(|| Matrix([d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det]))
    }
    fn apply(self, x: f64, y: f64) -> (f64, f64) {
        let Matrix([a, b, c, d, e, f]) = self;
        (a * x + c * y + e, b * x + d * y + f)
    }
    /// `_quadraticMean(_getScaleFactor(matrix))`
    fn mean_scale(self) -> f64 {
        let Matrix([a, b, c, d, ..]) = self;
        let det = a * d - b * c;
        let (x, y) = if a != 0.0 || b != 0.0 {
            let r = a.hypot(b);
            (r, det / r)
        } else if c != 0.0 || d != 0.0 {
            let s = c.hypot(d);
            (det / s, s)
        } else {
            (0.0, 0.0)
        };
        ((x * x + y * y) / 2.0).sqrt()
    }
    /// Whether a circle stays a circle, so that lines keep the same width all around.
    fn is_even(self) -> bool {
        let Matrix([a, b, c, d, ..]) = self;
        let size = a * a + b * b + c * c + d * d;
        ((a * a + b * b) - (c * c + d * d)).abs() <= size * 1e-6 && (a * c + b * d).abs() <= size * 1e-6
    }
}

fn is_container(node: roxmltree::Node<'_, '_>) -> bool {
    matches!(node.tag_name().name(), "a" | "defs" | "g" | "marker" | "glyph" | "missing-glyph" | "pattern" | "svg" | "switch" | "symbol")
}

fn line_width(node: roxmltree::Node<'_, '_>, inherited: f64) -> f64 {
    node.attribute("stroke-width").map_or(inherited, |v| v.trim().parse().unwrap_or(0.0))
}

/// `_findLargestStrokeWidth`, on the widths that `even_lines` would leave.
fn thickest_line(node: roxmltree::Node<'_, '_>, matrix: Matrix, inherited: f64) -> f64 {
    let width = line_width(node, inherited);
    let stroked = node.ancestors().any(|n| n.attribute("stroke").is_some_and(|v| !v.is_empty()));
    let matrix = matrix.then(Matrix::of(node));
    if is_container(node) {
        return node.children().filter(|n| n.is_element()).map(|n| thickest_line(n, matrix, width)).fold(0.0, f64::max);
    }
    let scale = if node.tag_name().name() == "path" { matrix.mean_scale() } else { 1.0 };
    (width * scale).max(stroked as u8 as f64)
}

/// transform-applier.js: Scratch gives the outline of a stretched path the same width all around. Paths
/// where that makes a difference become two, the filling as it was and a line around the stretched path.
fn even_lines(s: &str) -> Option<String> {
    if !s.contains("stroke") || !(s.contains("transform")) {
        return None;
    }
    let document = parse(s)?;
    let mut edits = Vec::new();
    fn walk(node: roxmltree::Node<'_, '_>, parent: Matrix, inherited: f64, edits: &mut Vec<(std::ops::Range<usize>, String)>) {
        let (width, matrix) = (line_width(node, inherited), parent.then(Matrix::of(node)));
        if is_container(node) {
            for child in node.children().filter(|n| n.is_element()) {
                walk(child, matrix, width, edits);
            }
        } else if node.tag_name().name() == "path" && width != 0.0 && !matrix.is_even() {
            edits.extend(split_path(node, parent, matrix, width).map(|text| (node.range(), text)));
        }
    }
    walk(document.root_element(), Matrix::default(), 1.0, &mut edits);
    apply(s, edits)
}

fn split_path(node: roxmltree::Node<'_, '_>, parent: Matrix, matrix: Matrix, width: f64) -> Option<String> {
    use std::fmt::Write;
    use svgtypes::SimplePathSegment as Seg;
    let stroke = node.ancestors().find_map(|n| n.attribute("stroke")).filter(|v| *v != "none")?;
    let styled = node.ancestors().any(|n| n.attribute("style").is_some_and(|v| v.contains("stroke")));
    // Gradients would have to be bent along; those lines stay as they are.
    if styled || stroke.contains("url(") {
        return None;
    }
    let back = parent.invert()?;
    let mut path = String::new();
    for segment in svgtypes::SimplifyingPathParser::from(node.attribute("d")?) {
        let mut put = |letter: char, points: &[(f64, f64)]| {
            path.push(letter);
            for (x, y) in points {
                let (x, y) = matrix.apply(*x, *y);
                let _ = write!(path, "{x} {y} ");
            }
        };
        match segment {
            Ok(Seg::MoveTo { x, y }) => put('M', &[(x, y)]),
            Ok(Seg::LineTo { x, y }) => put('L', &[(x, y)]),
            Ok(Seg::CurveTo { x1, y1, x2, y2, x, y }) => put('C', &[(x1, y1), (x2, y2), (x, y)]),
            Ok(Seg::Quadratic { x1, y1, x, y }) => put('Q', &[(x1, y1), (x, y)]),
            Ok(Seg::ClosePath) => put('Z', &[]),
            Err(_) => break,
        }
    }
    let element = |skip: &[&str], extra: &str| {
        let mut text = String::from("<path");
        for a in node.attributes().filter(|a| a.namespace().is_none() && !skip.contains(&a.name())) {
            let value = a.value().replace('&', "&amp;").replace('<', "&lt;").replace('"', "&quot;");
            let _ = write!(text, " {}=\"{value}\"", a.name());
        }
        text + extra + "/>"
    };
    let [a, b, c, d, e, f] = back.0;
    let width = matrix.mean_scale() * width;
    Some(element(&["stroke"], " stroke=\"none\"")
        + &element(&["id", "d", "fill", "transform", "stroke-width"], &format!(" fill=\"none\" d=\"{path}\" transform=\"matrix({a} {b} {c} {d} {e} {f})\" stroke-width=\"{width}\"")))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sized(text: &str) -> Option<([f64; 4], bool)> { view_box(text, &Fonts::default()) }

    #[test]
    fn view_boxes() {
        let fast = |s: &str| fast_view_box(s);
        assert_eq!(fast("<?xml version='1'?><!-- > --><!DOCTYPE svg>\n<svg viewBox='-1.5, 2 30 40.1' width='9'>"), Some([-1.5, 2.0, 30.0, 40.1f32 as f64]));
        assert_eq!(fast("<svg data-viewBox='0 0 1 1'>"), None);
        assert_eq!(fast("<svg viewBox='0 0 1 1' viewBox='0 0 2 2'>"), None);
        assert_eq!(fast("<svg viewBox='0 0 0 5'>"), None);
        assert_eq!(sized("<svg viewBox='0 0 0 5'/>"), Some(([0.0, 0.0, 0.0, 5.0], false)));
        assert_eq!(sized("<svg viewBox='0 0 5'/>"), Some(([0.0; 4], false)));
        assert_eq!(sized("<svg><rect"), None);
        // Without a viewBox the size attributes do not count, only the drawing does.
        let rect = "<svg width='100' height='90'><g transform='translate(5,0)'><rect x='10' y='20' width='30' height='40' stroke='red' stroke-width='4'/></g></svg>";
        assert_eq!(sized(rect), Some(([13.0, 18.0, 34.0, 44.0], true)));
        assert_eq!(sized("<svg width='100' height='90'></svg>"), Some(([0.0; 4], true)));
    }

    #[test]
    fn measured_drawings_move_to_the_corner() {
        let rect = "<svg><rect x='10' y='20' width='3' height='2' fill='#ff0000'/></svg>";
        let p = draw(rect, [10.0, 20.0], [3.0, 2.0], 1.0, &Fonts::default(), false).unwrap();
        assert_eq!(p.size(), (3, 2));
        assert!(p.rgba.chunks(4).all(|px| px == [255, 0, 0, 255]));
    }

    #[test]
    fn stretched_lines_keep_one_width() {
        // A line of width 2 stretched 9 times sideways: Scratch makes both of its directions 2 * sqrt((81 + 1) / 2).
        let svg = "<svg viewBox='0 0 100 60'><g transform='scale(9 1)'><path d='M0 30 L20 30' stroke='#000' stroke-width='2'/></g></svg>";
        let p = draw(svg, [0.0; 2], [100.0, 60.0], 1.0, &Fonts::default(), false).unwrap();
        let rows = (0..60).filter(|y| p.at(50, *y)[3] > 127).count();
        assert_eq!(rows, 13);
        // Turning and even scaling need nothing.
        assert!(even_lines(&fixup("<svg><path transform='rotate(30) scale(2)' d='M0 0 L1 1' stroke='#000'/></svg>")).is_none());
    }

    #[test]
    fn repairs_files() {
        let text = "<svg version='1' viewBox='0 0 4 4'><metadata>a & b</metadata><svg:rect width='4' height='4'/></svg>";
        let p = draw(text, [0.0; 2], [4.0, 4.0], 1.0, &Fonts::default(), false).unwrap();
        assert!(p.rgba.chunks(4).all(|px| px[3] == 255));
        // Only one of the sizes is there: both come from the viewBox.
        let p = draw("<svg width='1' viewBox='0 0 4 4'><rect width='4' height='4'/></svg>", [0.0; 2], [4.0, 4.0], 1.0, &Fonts::default(), false).unwrap();
        assert!(p.rgba.chunks(4).all(|px| px[3] == 255));
    }

    #[test]
    fn text_and_images_show() {
        for family in ["Sans Serif", "Serif", "Handwriting", "Marker", "Curly", "Pixel", "Scratch", "Arial"] {
            let svg = format!("<svg viewBox='0 0 80 30'><text x='2' y='22' font-family='{family}' font-size='20'>Hi</text></svg>");
            let p = draw(&svg, [0.0; 2], [80.0, 30.0], 1.0, &Fonts::default(), false).unwrap();
            assert!(p.rgba.chunks(4).any(|px| px[3] != 0), "{family}");
        }
        // One red texel, enlarged without smoothing.
        let png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
        let svg = format!("<svg xmlns:xlink='http://www.w3.org/1999/xlink' viewBox='0 0 4 4'><image width='4' height='4' xlink:href='data:img/png;base64,{png}'/></svg>");
        let p = draw(&svg, [0.0; 2], [4.0, 4.0], 1.0, &Fonts::default(), false).unwrap();
        assert!(p.rgba.chunks(4).all(|px| px == [255, 0, 0, 255]), "{:?}", &p.rgba[..8]);
        // A photo keeps the bytes that browsers show: the first of testdata/jpeg.bin that is 8 by 8.
        let all = include_bytes!("testdata/jpeg.bin");
        let (mut at, word) = (0, |at: usize| u32::from_le_bytes(all[at..at + 4].try_into().unwrap()) as usize);
        while word(at + 4 + word(at)) != 8 {
            at += 16 + word(at);
        }
        let photo = &all[at + 4..][..word(at)];
        let base64: String = photo.chunks(3).map(|c| {
            let n = c.iter().fold(0, |n, b| n << 8 | *b as usize) << (8 * (3 - c.len()));
            (0..4).map(|i| if i > c.len() { '=' } else { b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"[n >> (18 - 6 * i) & 63] as char }).collect::<String>()
        }).collect();
        let svg = format!("<svg xmlns:xlink='http://www.w3.org/1999/xlink' viewBox='0 0 8 8'><image width='8' height='8' xlink:href='data:image/jpeg;base64,{base64}'/></svg>");
        let p = draw(&svg, [0.0; 2], [8.0, 8.0], 1.0, &Fonts::default(), false).unwrap();
        assert!(p.rgba == super::super::jpeg::decode(photo).unwrap().2);
    }

    #[test]
    fn numbers_are_read_as_chrome_reads_them() {
        assert_eq!(numbers("0 0 0.18004 0.13503"), Some([0.0, 0.0, 0.18004000186920166, 0.13502998650074005]));
        assert_eq!(numbers("-1.5,+2 480 3e2"), Some([-1.5, 2.0, 480.0, 300.0]));
        assert_eq!(numbers("0 0 1 e"), None);
    }
}
