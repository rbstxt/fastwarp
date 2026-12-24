use std::{
    collections::{HashMap, HashSet},
    fmt::Write,
    sync::{Arc, OnceLock},
};

use egui::Color32;
use kurbo::{Affine, BezPath, PathEl, Point, Rect, Shape, Vec2};
use resvg::{tiny_skia, usvg};

use crate::{ARTBOARD, fonts, geometry, text_raster};

mod scene;
#[cfg(target_arch = "wasm32")]
pub(crate) use scene::ViewportCache;
pub(crate) use scene::{RenderScene, SceneSource};

/// Hard cap on SVG element nesting depth. Deeper SVGs cannot be parsed or drawn safely because
/// the dependencies recurse on element depth:
/// - roxmltree 0.20 (`src/tokenizer.rs:519` `parse_element` -> `:574` `parse_content` -> `:618`
///   `parse_element`),
/// - usvg 0.45.1 (`src/parser/converter.rs:503` `convert_children` -> `:509` `convert_element`
///   -> `:580`/`:584` `convert_children`),
/// - resvg 0.45.1 (`src/render.rs:10` `render_nodes` -> `:17` `render_node` -> `:29` `render_group`
///   -> `:58` `render_nodes`).
///
/// `Element` and `usvg::Tree` also drop/traverse recursively, so this cap stays until those
/// libraries are replaced or made iterative.
pub(crate) const MAX_SVG_DEPTH: usize = 128;

#[cfg(test)]
pub(crate) mod counters {
    use std::cell::Cell;

    thread_local! {
        pub static RESOURCE_SCANS: Cell<usize> = const { Cell::new(0) };
        pub static BEZIER_CLONES: Cell<usize> = const { Cell::new(0) };
        pub static ERASE_CHECKS: Cell<usize> = const { Cell::new(0) };
        pub static ITEM_TREES: Cell<usize> = const { Cell::new(0) };
        pub static FULL_BOUNDS: Cell<usize> = const { Cell::new(0) };
        pub static VECTOR_CLONES: Cell<usize> = const { Cell::new(0) };
    }

    pub(crate) fn reset() {
        RESOURCE_SCANS.with(|c| c.set(0));
        BEZIER_CLONES.with(|c| c.set(0));
        ERASE_CHECKS.with(|c| c.set(0));
        ITEM_TREES.with(|c| c.set(0));
        FULL_BOUNDS.with(|c| c.set(0));
        VECTOR_CLONES.with(|c| c.set(0));
    }

    pub(crate) fn resource_scans() -> usize {
        RESOURCE_SCANS.with(|c| c.get())
    }

    pub(crate) fn bezier_clones() -> usize {
        BEZIER_CLONES.with(|c| c.get())
    }

    pub(crate) fn erase_checks() -> usize {
        ERASE_CHECKS.with(|c| c.get())
    }

    pub(crate) fn full_bounds() -> usize {
        FULL_BOUNDS.with(|c| c.get())
    }

    pub(crate) fn vector_clones() -> usize {
        VECTOR_CLONES.with(|c| c.get())
    }
}

const KAPPA: f64 = 0.5522847498307936;

/// Path to a specific leaf `Element` inside `Vector::items` (`0` = top-level item index,
/// subsequent elements = child indices in `Element::children`).
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) struct NodePath(pub Vec<usize>);

impl NodePath {
    pub fn top(&self) -> Option<usize> {
        self.0.first().copied()
    }
}

/// Endpoint snap hit for the Vector Line tool (polyline continuation, closing, and path joining).
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct EndpointHit {
    pub item: usize,
    pub is_first: bool,
    pub point: Point,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum Gradient {
    #[default]
    Solid,
    Horizontal,
    Vertical,
    Radial,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Paint {
    pub colors: [Option<Color32>; 2],
    pub gradient: Gradient,
}

impl Paint {
    pub fn solid(color: Option<Color32>) -> Self {
        Self {
            colors: [color, None],
            gradient: Gradient::Solid,
        }
    }

    pub fn is_transparent(self) -> bool {
        match self.gradient {
            Gradient::Solid => self.colors[0].is_none(),
            _ => self.colors[0].is_none() && self.colors[1].is_none(),
        }
    }
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

/// Skip one tag starting at the first byte after `<`. Returns the byte index after its `>` and
/// whether the tag is self-closing. Quotes are honoured so `>` inside an attribute value does not
/// end the tag. Malformed input returns `None` and is left for roxmltree to report.
fn skip_start_tag(bytes: &[u8], start: usize) -> Option<(usize, bool)> {
    let mut quote = None;
    let mut last = 0u8;
    let mut i = start;
    while i < bytes.len() {
        let byte = bytes[i];
        if let Some(q) = quote {
            if byte == q {
                quote = None;
            }
        } else {
            match byte {
                b'"' | b'\'' => quote = Some(byte),
                b'>' => return Some((i + 1, last == b'/')),
                _ => {}
            }
        }
        if !byte.is_ascii_whitespace() {
            last = byte;
        }
        i += 1;
    }
    None
}

/// Skip a `<!...>` declaration (such as DOCTYPE with an internal subset). Returns `None` when the
/// declaration is unterminated.
fn skip_declaration(bytes: &[u8], start: usize) -> Option<usize> {
    let mut quote = None;
    let mut subset_depth = 0usize;
    let mut i = start;
    while i < bytes.len() {
        let byte = bytes[i];
        if let Some(q) = quote {
            if byte == q {
                quote = None;
            }
        } else if bytes[i..].starts_with(b"<!--") {
            let end = find_bytes(&bytes[i + 4..], b"-->")?;
            i += 4 + end + 3;
            continue;
        } else {
            match byte {
                b'"' | b'\'' => quote = Some(byte),
                b'[' => subset_depth += 1,
                b']' => subset_depth = subset_depth.saturating_sub(1),
                b'>' if subset_depth == 0 => return Some(i + 1),
                _ => {}
            }
        }
        i += 1;
    }
    None
}

/// Count element nesting without recursion. roxmltree 0.20 parses nested elements recursively
/// (`tokenizer.rs:519 parse_element` -> `:597 parse_content` -> `:618 parse_element`), so checking
/// after parsing would already have overflowed the stack on deeply nested input. Comments, CDATA,
/// processing instructions and declarations are skipped so tags inside them are not counted.
fn check_svg_depth(svg: &str, max_depth: usize) -> Result<(), String> {
    let bytes = svg.as_bytes();
    let mut open = 0usize;
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'<' {
            i += 1;
            continue;
        }
        let Some(&next) = bytes.get(i + 1) else {
            break;
        };
        match next {
            b'!' => {
                if bytes[i..].starts_with(b"<!--") {
                    let Some(end) = find_bytes(&bytes[i + 4..], b"-->") else {
                        break;
                    };
                    i += 4 + end + 3;
                } else if bytes[i..].starts_with(b"<![CDATA[") {
                    let Some(end) = find_bytes(&bytes[i + 9..], b"]]>") else {
                        break;
                    };
                    i += 9 + end + 3;
                } else {
                    let Some(after) = skip_declaration(bytes, i + 2) else {
                        break;
                    };
                    i = after;
                }
            }
            b'?' => {
                let Some(end) = find_bytes(&bytes[i + 2..], b"?>") else {
                    break;
                };
                i += 2 + end + 2;
            }
            b'/' => {
                let Some(end) = bytes[i + 2..].iter().position(|&byte| byte == b'>') else {
                    break;
                };
                i += 2 + end + 1;
                open = open.saturating_sub(1);
            }
            _ => {
                let Some((after, self_closing)) = skip_start_tag(bytes, i + 1) else {
                    break;
                };
                if open > max_depth {
                    return Err(format!("SVG nesting depth exceeds limit ({max_depth})"));
                }
                if !self_closing {
                    open += 1;
                }
                i = after;
            }
        }
    }
    Ok(())
}

/// Validate SVG nesting depth before handing the document to roxmltree, whose parser recurses on
/// nested elements. The scan itself uses an explicit counter, so overly deep input is rejected
/// without touching the stack.
fn parse_svg_with_depth_limit(
    svg: &str,
    max_depth: usize,
) -> Result<roxmltree::Document<'_>, String> {
    let svg = svg.trim_start_matches('\u{feff}');
    check_svg_depth(svg, max_depth)?;
    roxmltree::Document::parse_with_options(
        svg,
        roxmltree::ParsingOptions {
            allow_dtd: true,
            ..Default::default()
        },
    )
    .map_err(|error| error.to_string())
}

#[derive(Clone, Debug, PartialEq)]
enum Content {
    Element(Element),
    Text(String),
}

#[derive(Debug, Default)]
struct GeometryCache(OnceLock<Option<(Arc<BezPath>, Rect)>>);

impl Clone for GeometryCache {
    fn clone(&self) -> Self {
        match self.0.get() {
            Some(cached) => {
                let next = OnceLock::new();
                let _ = next.set(cached.clone());
                Self(next)
            }
            None => Self(OnceLock::new()),
        }
    }
}

impl PartialEq for GeometryCache {
    fn eq(&self, _other: &Self) -> bool {
        true
    }
}

#[derive(Debug, Default)]
struct AffineCache(OnceLock<Affine>);

impl Clone for AffineCache {
    fn clone(&self) -> Self {
        match self.0.get() {
            Some(&cached) => {
                let next = OnceLock::new();
                let _ = next.set(cached);
                Self(next)
            }
            None => Self(OnceLock::new()),
        }
    }
}

impl PartialEq for AffineCache {
    fn eq(&self, _other: &Self) -> bool {
        true
    }
}

fn attr_affects_geometry(name: &str) -> bool {
    matches!(
        name,
        "d" | "x"
            | "y"
            | "width"
            | "height"
            | "rx"
            | "ry"
            | "cx"
            | "cy"
            | "r"
            | "x1"
            | "y1"
            | "x2"
            | "y2"
            | "points"
    )
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Element {
    tag: String,
    attrs: Vec<(String, String)>,
    children: Vec<Content>,
    geom_cache: GeometryCache,
    affine_cache: AffineCache,
}

const XML_PRESENTATION_ATTRS: [&str; 10] = [
    "font-family",
    "font-weight",
    "font-size",
    "font-style",
    "fill",
    "fill-opacity",
    "stroke",
    "stroke-opacity",
    "stroke-width",
    "fill-rule",
];

const INHERITABLE_STYLE_PROPS: [&str; 17] = [
    "fill",
    "fill-opacity",
    "fill-rule",
    "stroke",
    "stroke-width",
    "stroke-linecap",
    "stroke-linejoin",
    "stroke-miterlimit",
    "stroke-dasharray",
    "stroke-dashoffset",
    "stroke-opacity",
    "opacity",
    "font-family",
    "font-size",
    "font-weight",
    "font-style",
    "text-anchor",
];

impl Element {
    pub fn new(tag: &str) -> Self {
        Self {
            tag: tag.into(),
            attrs: Vec::new(),
            children: Vec::new(),
            geom_cache: GeometryCache::default(),
            affine_cache: AffineCache::default(),
        }
    }

    #[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
    pub(crate) fn tag_name(&self) -> &str {
        &self.tag
    }

    #[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
    pub(crate) fn get_pub(&self, name: &str) -> Option<&str> {
        self.get(name)
    }

    #[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
    pub(crate) fn property_pub(&self, name: &str) -> Option<&str> {
        self.property(name)
    }

    #[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
    pub(crate) fn text_content_pub(&self) -> String {
        self.text_content()
    }

    #[cfg(target_arch = "wasm32")]
    pub(crate) fn write_pub(&self, out: &mut String) {
        self.write(out);
    }

    #[cfg(target_arch = "wasm32")]
    pub(crate) fn id_matches(&self, id: &str) -> bool {
        self.get("id") == Some(id)
    }

    #[cfg(target_arch = "wasm32")]
    pub(crate) fn gradient_stops_pub(&self) -> Vec<(f64, String)> {
        let mut out = Vec::new();
        for child in &self.children {
            if let Content::Element(stop) = child
                && stop.tag == "stop"
            {
                let offset_str = stop.get("offset").unwrap_or("0").trim();
                let offset = if let Some(pct) = offset_str.strip_suffix('%') {
                    pct.trim().parse::<f64>().unwrap_or(0.0) / 100.0
                } else {
                    offset_str.parse::<f64>().unwrap_or(0.0)
                }
                .clamp(0.0, 1.0);
                let color = stop.property("stop-color").unwrap_or("#000000");
                let opacity: f64 = stop
                    .property("stop-opacity")
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(1.0);
                if opacity < 1.0
                    && let Ok(c) = color.parse::<svgtypes::Color>()
                {
                    out.push((
                        offset,
                        format!("rgba({},{},{},{})", c.red, c.green, c.blue, opacity),
                    ));
                } else {
                    out.push((offset, color.to_owned()));
                }
            }
        }
        out
    }

    fn parse(node: roxmltree::Node<'_, '_>, depth: usize) -> Result<Option<Self>, String> {
        if depth > MAX_SVG_DEPTH {
            return Err(format!("SVG nesting depth exceeds limit ({MAX_SVG_DEPTH})"));
        }
        let tag = node.tag_name();
        if tag
            .namespace()
            .is_some_and(|ns| ns != "http://www.w3.org/2000/svg")
            || matches!(
                tag.name(),
                "script"
                    | "foreignObject"
                    | "animate"
                    | "set"
                    | "animateTransform"
                    | "animateMotion"
            )
        {
            return Ok(None);
        }
        let mut element = Self::new(tag.name());
        for attribute in node.attributes() {
            let name = attribute.name();
            let value = attribute.value();
            if name.to_ascii_lowercase().starts_with("on")
                || (name == "href" && !value.starts_with('#') && !value.starts_with("data:image/"))
            {
                continue;
            }
            let name = match attribute.namespace().and_then(|ns| node.lookup_prefix(ns)) {
                Some(prefix) => format!("{prefix}:{name}"),
                None => name.to_owned(),
            };
            element.set(&name, value);
        }
        for child in node.children() {
            if child.is_element() {
                if let Some(child) = Self::parse(child, depth + 1)? {
                    element.push(child);
                }
            } else if matches!(
                element.tag.as_str(),
                "text" | "tspan" | "textPath" | "style" | "title" | "desc"
            ) && let Some(text) = child.text()
            {
                element.children.push(Content::Text(text.into()));
            }
        }
        Ok(Some(element))
    }

    fn max_depth(&self) -> usize {
        let mut best = 1usize;
        let mut stack = vec![(self, 1usize)];
        while let Some((el, d)) = stack.pop() {
            if d > best {
                best = d;
            }
            for child in &el.children {
                if let Content::Element(c) = child {
                    stack.push((c, d + 1));
                }
            }
        }
        best
    }

    pub fn path(path: &BezPath) -> Self {
        let mut element = Self::new("path");
        element.set("d", path.to_svg());
        element
    }

    pub fn text(position: Point, text: &str, family: &str) -> Self {
        Self::text_with_size(position, text, family, 40.0) // scratch-paint helper/tools/text-tool.js:253
    }

    pub fn text_with_size(position: Point, text: &str, family: &str, size: f64) -> Self {
        let mut node = Self::new("text");
        node.set("x", format_num(position.x));
        node.set("y", format_num(position.y));
        node.set("font-size", format_num(size));
        node.set("font-family", family);
        // scratch-paint helper/tools/text-tool.js:253-260,355-356
        node.set("line-height", format_num(text_raster::TOOL_LEADING_RATIO));
        node.set("xml:space", "preserve");
        node.replace_text(text);
        node
    }

    fn replace_text(&mut self, text: &str) {
        let x = self.get("x").unwrap_or("0").to_owned();
        let leading = self.text_leading(self.text_size());
        self.children.clear();
        for (index, line) in text.split('\n').enumerate() {
            let mut span = Self::new("tspan");
            span.set("x", &x);
            span.set(
                "dy",
                if index == 0 {
                    "0".into()
                } else {
                    format!("{leading}px")
                },
            );
            span.children.push(Content::Text(line.into()));
            self.push(span);
        }
    }

    fn text_content(&self) -> String {
        let mut result = String::new();
        let mut last_y: Option<&str> = self.get("y");
        let mut first = true;
        for child in &self.children {
            match child {
                Content::Text(text) => result.push_str(text),
                Content::Element(span) => {
                    let y = span.get("y");
                    let new_line = span
                        .get("dy")
                        .and_then(|dy| parse_css_length(dy, 1.0))
                        .is_some_and(|dy| dy != 0.0)
                        || (y.is_some() && last_y.is_some() && y != last_y);
                    if new_line && !first {
                        result.push('\n');
                    }
                    if y.is_some() {
                        last_y = y;
                    }
                    result.push_str(&span.text_content());
                }
            }
            first = false;
        }
        result
    }

    fn is_point_text(&self) -> bool {
        self.tag == "text"
            && self.children.iter().all(|child| match child {
                Content::Text(_) => true,
                Content::Element(span) => {
                    span.tag == "tspan"
                        && span
                            .attrs
                            .iter()
                            .all(|(key, _)| matches!(key.as_str(), "x" | "y" | "dy"))
                        && span
                            .children
                            .iter()
                            .all(|child| matches!(child, Content::Text(_)))
                }
            })
    }

    pub(crate) fn text_size(&self) -> f64 {
        self.property("font-size")
            .and_then(|size| parse_css_length(size, 16.0))
            .filter(|size| size.is_finite() && *size > 0.0)
            .unwrap_or(16.0)
    }

    pub(crate) fn text_leading(&self, size: f64) -> f64 {
        // @turbowarp/paper 0.13.0 paper-full.js:12628-12633,15152-15172
        self.children
            .iter()
            .rev()
            .find_map(|child| {
                let Content::Element(span) = child else {
                    return None;
                };
                let dy = span.get("dy")?;
                let value = if let Some(em) = dy.strip_suffix("em") {
                    em.parse::<f64>().ok()? * size
                } else {
                    parse_css_length(dy, size)?
                };
                (value.is_finite() && value > 0.0).then_some(value)
            })
            .or_else(|| {
                self.property("line-height")?
                    .parse::<f64>()
                    .ok()
                    .map(|ratio| size * ratio)
            })
            .unwrap_or(size * 1.2)
    }

    pub(crate) fn text_origin(&self) -> Point {
        let coordinate = |name| {
            self.get(name)
                .and_then(|v| parse_css_length(v, 0.0))
                .unwrap_or(0.0)
        };
        Point::new(coordinate("x"), coordinate("y"))
    }

    pub fn push(&mut self, child: Element) {
        self.children.push(Content::Element(child));
    }

    pub fn set(&mut self, name: &str, value: impl Into<String>) {
        if attr_affects_geometry(name) {
            self.geom_cache = GeometryCache::default();
        }
        if name == "transform" {
            self.affine_cache = AffineCache::default();
        }
        let value = value.into();
        if let Some((_, current)) = self.attrs.iter_mut().find(|(key, _)| key == name) {
            *current = value;
        } else {
            self.attrs.push((name.into(), value));
        }
    }

    pub(crate) fn remove(&mut self, name: &str) {
        if attr_affects_geometry(name) {
            self.geom_cache = GeometryCache::default();
        }
        if name == "transform" {
            self.affine_cache = AffineCache::default();
        }
        self.attrs.retain(|(key, _)| key != name);
    }

    fn get(&self, name: &str) -> Option<&str> {
        self.attrs
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.as_str())
    }

    fn property(&self, name: &str) -> Option<&str> {
        self.get("style")
            .into_iter()
            .flat_map(|style| style.split(';'))
            .filter_map(|declaration| declaration.split_once(':'))
            .filter(|(key, _)| key.trim() == name)
            .map(|(_, value)| value.trim())
            .next_back()
            .or_else(|| self.get(name))
    }

    fn remove_style_property(&mut self, name: &str) {
        let Some(existing) = self.get("style").map(str::to_owned) else {
            return;
        };
        let remaining = existing
            .split(';')
            .filter(|entry| {
                let trimmed = entry.trim();
                !trimmed.is_empty()
                    && !trimmed
                        .split_once(':')
                        .is_some_and(|(key, _)| key.trim() == name)
            })
            .collect::<Vec<_>>()
            .join(";");
        if remaining.is_empty() {
            self.remove("style");
        } else {
            self.set("style", remaining);
        }
    }

    fn set_property(&mut self, name: &str, value: &str) {
        if XML_PRESENTATION_ATTRS.contains(&name) {
            self.remove_style_property(name);
            self.set(name, value);
            return;
        }
        let mut style = self
            .get("style")
            .unwrap_or_default()
            .split(';')
            .filter(|entry| {
                !entry.trim().is_empty()
                    && !entry
                        .split_once(':')
                        .is_some_and(|(key, _)| key.trim() == name)
            })
            .collect::<Vec<_>>()
            .join(";");
        if !style.is_empty() {
            style.push(';');
        }
        let _ = write!(style, "{name}:{value}");
        self.set("style", style);
    }

    /// Set a paint (`fill` or `stroke`) with optional SVG 1.1 opacity (`fill-opacity`/`stroke-opacity`).
    /// Emits 6-digit `#rrggbb` + `*-opacity` instead of 8-digit `#rrggbbaa`.
    pub(crate) fn set_paint_attr(&mut self, name: &str, value: &str, opacity: Option<&str>) {
        let opacity_attr = if name == "fill" {
            "fill-opacity"
        } else {
            "stroke-opacity"
        };
        self.remove_style_property(name);
        self.remove_style_property(opacity_attr);
        self.set(name, value);
        if let Some(op) = opacity {
            self.set(opacity_attr, op);
        } else {
            self.remove(opacity_attr);
        }
    }

    fn apply_paint_attr(&mut self, name: &str, value: &str, opacity: Option<&str>) {
        if matches!(self.tag.as_str(), "g" | "a" | "svg" | "switch") {
            for child in &mut self.children {
                if let Content::Element(child) = child {
                    child.apply_paint_attr(name, value, opacity);
                }
            }
        } else if !resource(&self.tag) && !matches!(self.tag.as_str(), "image") {
            self.set_paint_attr(name, value, opacity);
        }
    }

    fn clear_child_font_family(&mut self) {
        for child in &mut self.children {
            if let Content::Element(span) = child {
                if span.tag == "tspan" {
                    span.remove("font-family");
                    span.remove_style_property("font-family");
                }
                span.clear_child_font_family();
            }
        }
    }

    fn apply_property(&mut self, name: &str, value: &str) {
        if matches!(self.tag.as_str(), "g" | "a" | "svg" | "switch") {
            for child in &mut self.children {
                if let Content::Element(child) = child {
                    child.apply_property(name, value);
                }
            }
        } else if !resource(&self.tag) && !matches!(self.tag.as_str(), "image") {
            if matches!(name, "fill" | "stroke") {
                self.set_paint_attr(name, value, None);
            } else if name == "font-family" {
                self.set_property("font-family", value);
                if self.tag == "text" {
                    self.clear_child_font_family();
                }
            } else {
                self.set_property(name, value);
            }
        }
    }

    /// Merge inherited presentation properties from a parent `<g>`'s `style="..."` into `self`
    /// without overriding properties already specified on `self` (and multiplying `opacity`).
    fn merge_parent_style(&mut self, parent_style: &str) {
        for decl in parent_style.split(';') {
            let Some((k, v)) = decl.split_once(':') else {
                continue;
            };
            let k = k.trim();
            let v = v.trim();
            if k.is_empty() || v.is_empty() || !INHERITABLE_STYLE_PROPS.contains(&k) {
                continue;
            }
            if k == "opacity" {
                let p_op = v.parse::<f64>().unwrap_or(1.0);
                let c_op = self
                    .property("opacity")
                    .and_then(|s| s.parse::<f64>().ok())
                    .unwrap_or(1.0);
                let combined = (p_op * c_op).clamp(0.0, 1.0);
                if (combined - 1.0).abs() > 1e-6 {
                    self.set_property("opacity", &format_num(combined));
                }
            } else if self.property(k).is_none() {
                self.set_property(k, v);
            }
        }
    }

    /// Merge all inheritable attributes (both XML attrs and `style`) from a parent `<g>` into `self`.
    fn inherit_from_group(&mut self, parent: &Element) {
        for (key, value) in &parent.attrs {
            if matches!(key.as_str(), "id" | "transform" | "data-paper-data") {
                continue;
            }
            if key == "style" {
                self.merge_parent_style(value);
            } else if key == "opacity" {
                let p_op = value.parse::<f64>().unwrap_or(1.0);
                let c_op = self
                    .property("opacity")
                    .and_then(|s| s.parse::<f64>().ok())
                    .unwrap_or(1.0);
                let combined = (p_op * c_op).clamp(0.0, 1.0);
                if (combined - 1.0).abs() > 1e-6 {
                    self.set_property("opacity", &format_num(combined));
                }
            } else if self.property(key).is_none() && self.get(key).is_none() {
                self.set(key, value);
            }
        }
    }

    fn set_outline_width(&mut self, width: f64, transform: Affine) {
        let transform = transform * self.affine();
        if matches!(self.tag.as_str(), "g" | "a" | "svg" | "switch") {
            for child in &mut self.children {
                if let Content::Element(child) = child {
                    child.set_outline_width(width, transform);
                }
            }
        } else if self.tag != "image" && !resource(&self.tag) {
            let scale = transform.determinant().abs().sqrt().max(1e-6);
            self.set_property("stroke-width", &format_num(width / scale));
        }
    }

    pub(crate) fn affine(&self) -> Affine {
        *self.affine_cache.0.get_or_init(|| {
            self.get("transform")
                .and_then(|value| value.parse::<svgtypes::Transform>().ok())
                .map_or(Affine::IDENTITY, |m| {
                    Affine::new([m.a, m.b, m.c, m.d, m.e, m.f])
                })
        })
    }

    fn with_transform(mut self, transform: Affine) -> Element {
        if !is_identity_affine(transform) {
            self.set("transform", matrix(transform * self.affine()));
        }
        self
    }

    pub(crate) fn bezier(&self) -> Option<BezPath> {
        #[cfg(test)]
        counters::BEZIER_CLONES.with(|c| c.set(c.get() + 1));
        self.bezier_cached().map(|(path, _)| path.clone())
    }

    pub(crate) fn bezier_cached(&self) -> Option<(&BezPath, Rect)> {
        self.geom_cache
            .0
            .get_or_init(|| {
                let path = self.parse_bezier()?;
                let bbox = path.bounding_box();
                Some((Arc::new(path), bbox))
            })
            .as_ref()
            .map(|(path, bbox)| (path.as_ref(), *bbox))
    }

    fn parse_bezier(&self) -> Option<BezPath> {
        let num = |key: &str| {
            self.get(key)
                .and_then(|value| parse_css_length(value, 0.0))
                .unwrap_or(0.0)
        };
        let point = |x, y| Point::new(num(x), num(y));
        Some(match self.tag.as_str() {
            "path" => BezPath::from_svg(self.get("d")?).ok()?,
            "rect" => {
                let x = num("x");
                let y = num("y");
                let w = num("width").max(0.0);
                let h = num("height").max(0.0);
                let rx_opt = self.get("rx").and_then(|v| parse_css_length(v, w));
                let ry_opt = self.get("ry").and_then(|v| parse_css_length(v, h));
                let (rx, ry) = match (rx_opt, ry_opt) {
                    (Some(rx), Some(ry)) => (rx.max(0.0), ry.max(0.0)),
                    (Some(rx), None) => (rx.max(0.0), rx.max(0.0)),
                    (None, Some(ry)) => (ry.max(0.0), ry.max(0.0)),
                    (None, None) => (0.0, 0.0),
                };
                let rx = rx.min(w / 2.0);
                let ry = ry.min(h / 2.0);
                if rx > 0.0 && ry > 0.0 {
                    elliptical_rounded_rect(x, y, w, h, rx, ry)
                } else {
                    geometry::rectangle(Point::new(x, y), Point::new(x + w, y + h))
                }
            }
            "circle" => {
                let mut p = kurbo::Circle::new(point("cx", "cy"), num("r")).to_path(0.1);
                if !matches!(p.elements().last(), Some(kurbo::PathEl::ClosePath)) {
                    p.close_path();
                }
                p
            }
            "ellipse" => {
                let mut p =
                    kurbo::Ellipse::new(point("cx", "cy"), (num("rx"), num("ry")), 0.0).to_path(0.1);
                if !matches!(p.elements().last(), Some(kurbo::PathEl::ClosePath)) {
                    p.close_path();
                }
                p
            }
            "line" => geometry::line(point("x1", "y1"), point("x2", "y2")),
            "polygon" | "polyline" => {
                let mut points = svgtypes::PointsParser::from(self.get("points")?);
                let mut path = BezPath::new();
                path.move_to(points.next()?);
                for point in points {
                    path.line_to(point);
                }
                if self.tag == "polygon" {
                    path.close_path();
                }
                path
            }
            _ => return None,
        })
    }

    fn transparent_rect(&self) -> Option<Rect> {
        if self.tag != "rect" {
            return None;
        }
        let transparent = |name| {
            self.property(name)
                .and_then(|value| value.parse::<f64>().ok())
                == Some(0.0)
        };
        if transparent("opacity")
            || transparent("fill-opacity")
            || self.property("fill") == Some("transparent")
        {
            return self.bezier_cached().map(|(_, bbox)| bbox);
        }
        None
    }

    fn with_path(&self, path: &BezPath) -> Self {
        let mut node = self.clone();
        node.tag = "path".into();
        for attr in [
            "x", "y", "width", "height", "cx", "cy", "rx", "ry", "r", "x1", "y1", "x2", "y2",
            "points",
        ] {
            node.remove(attr);
        }
        node.set("d", path.to_svg());
        let cache = OnceLock::new();
        let _ = cache.set(Some((Arc::new(path.clone()), path.bounding_box())));
        node.geom_cache = GeometryCache(cache);
        node
    }

    /// Bake `world_transform` directly into leaf path geometry so non-uniform scaling & skew
    /// preserve isotropic `stroke-width`.
    fn bake_transform(&mut self, world_transform: Affine, old_parent_scale: f64) {
        if matches!(self.tag.as_str(), "g" | "a" | "svg" | "switch") {
            let local = self.affine();
            let combined = world_transform * local;
            let next_old_scale = old_parent_scale * local.determinant().abs().sqrt().max(1e-6);
            self.remove("transform");
            for child in &mut self.children {
                if let Content::Element(c) = child {
                    c.bake_transform(combined, next_old_scale);
                }
            }
            return;
        }
        if matches!(self.tag.as_str(), "text" | "image") || resource(&self.tag) {
            let combined = world_transform * self.affine();
            if combined == Affine::IDENTITY {
                self.remove("transform");
            } else {
                self.set("transform", matrix(combined));
            }
            return;
        }
        if let Some(mut bez) = self.bezier() {
            let local = self.affine();
            let combined = world_transform * local;
            let old_scale = old_parent_scale * local.determinant().abs().sqrt().max(1e-6);
            bez.apply_affine(combined);
            let mut next = self.with_path(&bez);
            next.remove("transform");
            // Preserve isotropic visual stroke-width from before transform!
            if let Some(sw_str) = self.property("stroke-width")
                && let Ok(sw) = parse_css_length(sw_str, 0.0).ok_or(())
            {
                next.set_property("stroke-width", &format_num(sw * old_scale));
            }
            *self = next;
        } else {
            let combined = world_transform * self.affine();
            if combined != Affine::IDENTITY {
                self.set("transform", matrix(combined));
            }
        }
    }

    fn fill_at(
        &mut self,
        point: Point,
        tolerance: f64,
        color: &str,
        opacity: Option<&str>,
        inherited: InheritedStyle<'_>,
    ) -> FillOutcome {
        let transform = self.affine();
        if transform.determinant().abs() < 1e-9 {
            return FillOutcome::Miss;
        }
        let local_pt = transform.inverse() * point;
        let local_tol = tolerance / transform.determinant().abs().sqrt();

        // Snapshot resolved style strings before mutating `self` or children.
        let eff_fill = self.property("fill").map(str::to_owned).or_else(|| inherited.fill.map(str::to_owned));
        let eff_stroke = self.property("stroke").map(str::to_owned).or_else(|| inherited.stroke.map(str::to_owned));
        let eff_width = self
            .property("stroke-width")
            .and_then(|v| v.trim_end_matches("px").parse().ok())
            .unwrap_or(inherited.stroke_width);
        let eff_fill_rule = self
            .property("fill-rule")
            .map(str::to_owned)
            .or_else(|| inherited.fill_rule.map(str::to_owned));

        if matches!(self.tag.as_str(), "g" | "a" | "svg" | "switch") {
            let next_inherited = InheritedStyle {
                fill: eff_fill.as_deref(),
                stroke: eff_stroke.as_deref(),
                stroke_width: eff_width,
                stroke_opacity: inherited.stroke_opacity,
                fill_rule: eff_fill_rule.as_deref(),
            };
            let mut insert_at: Option<(usize, Element)> = None;
            for (idx, child) in self.children.iter_mut().enumerate().rev() {
                if let Content::Element(child_el) = child {
                    match child_el.fill_at(local_pt, local_tol, color, opacity, next_inherited) {
                        FillOutcome::Hit => return FillOutcome::Hit,
                        FillOutcome::InsertHole(hole) => {
                            insert_at = Some((idx + 1, hole));
                            break;
                        }
                        FillOutcome::Miss => {}
                    }
                }
            }
            if let Some((pos, hole)) = insert_at {
                self.children.insert(pos, Content::Element(hole));
                return FillOutcome::Hit;
            }
            return FillOutcome::Miss;
        }

        let Some((path, local_bbox)) = self.bezier_cached() else {
            return FillOutcome::Miss;
        };
        if !local_bbox
            .inflate(eff_width + local_tol, eff_width + local_tol)
            .contains(local_pt)
        {
            return FillOutcome::Miss;
        }
        let has_stroke = eff_stroke.as_deref().is_some_and(|v| v != "none") && eff_width > 0.0;
        if has_stroke && geometry::stroke(path, eff_width + 2.0 * local_tol).contains(local_pt) {
            self.set_paint_attr("stroke", color, opacity);
            return FillOutcome::Hit;
        }

        let closed = path.elements().contains(&kurbo::PathEl::ClosePath);
        let even_odd = eff_fill_rule
            .as_deref()
            .is_some_and(|r| r.eq_ignore_ascii_case("evenodd"));
        // scratch-paint helper/tools/fill-tool.js:51-53,84: an open path is still fillable when it has
        // more than two segments and its last point is within 8 project units of the first.
        let allow_fill = closed
            || almost_closed(path, self.affine().determinant().abs().sqrt().max(1e-6))
            || eff_fill.as_deref() != Some("none");

        if allow_fill && geometry::contains_with_rule(path, local_pt, even_odd) {
            self.set_paint_attr("fill", color, opacity);
            return FillOutcome::Hit;
        }

        // Compound path hole fill (e.g. clicking the hollow interior of an evenodd donut)!
        if closed {
            let subpaths = geometry::split_subpaths(path);
            if subpaths.len() > 1 {
                // Find smallest-area subpath containing `local_pt` (the interior hole).
                let mut best_hole: Option<(usize, f64)> = None;
                for (si, sub) in subpaths.iter().enumerate() {
                    if sub.winding(local_pt) != 0 {
                        let area = sub.area().abs();
                        if best_hole.is_none_or(|(_, best_area)| area < best_area) {
                            best_hole = Some((si, area));
                        }
                    }
                }
                if let Some((hole_idx, _)) = best_hole {
                    let same_solid_fill = eff_fill
                        .as_deref()
                        .is_some_and(|f| f.eq_ignore_ascii_case(color))
                        && opacity.is_none()
                        && self.property("fill-opacity").is_none_or(|o| o == "1");
                    if same_solid_fill && !has_stroke {
                        // Filling a hole with the same color removes the hole from the compound path!
                        let mut merged = BezPath::new();
                        for (si, sub) in subpaths.into_iter().enumerate() {
                            if si != hole_idx {
                                merged.extend(sub.elements().iter().copied());
                            }
                        }
                        *self = self.with_path(&merged);
                        return FillOutcome::Hit;
                    }
                    // Otherwise create a new filled <path> element for the hole (expanded by 0.1px).
                    let hole_path = geometry::expand_subpath(&subpaths[hole_idx], 0.1);
                    let mut hole_el = Element::path(&hole_path);
                    hole_el.set_paint_attr("fill", color, opacity);
                    hole_el.set("stroke", "none");
                    if transform != Affine::IDENTITY {
                        hole_el.set("transform", matrix(transform));
                    }
                    return FillOutcome::InsertHole(hole_el);
                }
            }
        }
        FillOutcome::Miss
    }

    /// Whether the Fill tool would recolour this element at `local_pt` (fill or stroke).
    ///
    /// Mirrors the hit branches of [`Element::fill_at`] without mutating anything, so the hover
    /// preview only lights up where the click would actually change a paint. Reference
    /// scratch-paint helper/tools/fill-tool.js:43-75 (`getHitOptions`).
    fn fill_hit_at(&self, local_pt: Point, local_tol: f64, inherited: InheritedStyle<'_>) -> bool {
        let transform = self.affine();
        if transform.determinant().abs() < 1e-9 {
            return false;
        }
        let eff_fill = self.property("fill").or(inherited.fill);
        let eff_stroke = self.property("stroke").or(inherited.stroke);
        let eff_width = self
            .property("stroke-width")
            .and_then(|v| v.trim_end_matches("px").parse().ok())
            .unwrap_or(inherited.stroke_width);
        let eff_fill_rule = self.property("fill-rule").or(inherited.fill_rule);

        if matches!(self.tag.as_str(), "g" | "a" | "svg" | "switch") {
            let next_inherited = InheritedStyle {
                fill: eff_fill,
                stroke: eff_stroke,
                stroke_width: eff_width,
                stroke_opacity: inherited.stroke_opacity,
                fill_rule: eff_fill_rule,
            };
            // Same reverse z-order walk as `fill_at`.
            return self.children.iter().rev().any(|child| {
                matches!(child, Content::Element(child_el)
                    if child_el.fill_hit_at(local_pt, local_tol, next_inherited))
            });
        }

        let Some((path, local_bbox)) = self.bezier_cached() else {
            return false;
        };
        if !local_bbox
            .inflate(eff_width + local_tol, eff_width + local_tol)
            .contains(local_pt)
        {
            return false;
        }
        let has_stroke = eff_stroke.is_some_and(|v| v != "none") && eff_width > 0.0;
        if has_stroke && geometry::stroke(path, eff_width + 2.0 * local_tol).contains(local_pt) {
            return true;
        }
        let closed = path.elements().contains(&kurbo::PathEl::ClosePath);
        let even_odd = eff_fill_rule.is_some_and(|r| r.eq_ignore_ascii_case("evenodd"));
        let scale = transform.determinant().abs().sqrt().max(1e-6);
        let allow_fill = closed || almost_closed(path, scale) || eff_fill != Some("none");
        if allow_fill && geometry::contains_with_rule(path, local_pt, even_odd) {
            return true;
        }
        // Compound-path holes get a synthesised `<path>` on click, but they are still a fill hit.
        if closed {
            let subpaths = geometry::split_subpaths(path);
            if subpaths.len() > 1 && subpaths.iter().any(|sub| sub.winding(local_pt) != 0) {
                return true;
            }
        }
        false
    }

    fn erase(&self, eraser: &BezPath, inherited: InheritedStyle<'_>) -> Option<(Vec<Self>, bool)> {
        #[cfg(test)]
        counters::ERASE_CHECKS.with(|c| c.set(c.get() + 1));
        let transform = self.affine();
        if transform.determinant().abs() < f64::EPSILON {
            return Some((vec![self.clone()], false));
        }
        let style = inherited.resolve(self);
        let eraser = transform.inverse() * eraser;
        if let Some((path, path_bbox)) = self.bezier_cached() {
            let has_fill = style.fill != Some("none") && self.tag != "line";
            let has_stroke = style.stroke.is_some_and(|value| value != "none");
            let width = style.stroke_width;
            if (has_fill || has_stroke)
                && path_bbox
                    .inflate(width, width)
                    .intersect(eraser.bounding_box())
                    .area()
                    > 0.0
            {
                if has_fill {
                    let pieces = geometry::difference_contours(
                        path,
                        &eraser,
                        style.fill_rule == Some("evenodd"),
                    );
                    if pieces.len() == 1 && &pieces[0] == path {
                        return Some((vec![self.clone()], false));
                    }
                    let elements: Vec<Self> = pieces
                        .into_iter()
                        .enumerate()
                        .map(|(index, piece)| {
                            let mut node = self.with_path(&piece);
                            if index > 0 {
                                node.remove("id");
                            }
                            node
                        })
                        .collect();
                    return (!elements.is_empty()).then_some((elements, true));
                }
                if has_stroke && width > 0.0 {
                    let is_closed = path.elements().contains(&kurbo::PathEl::ClosePath);
                    if !is_closed {
                        // Open stroked path: split cleanly along centerline preserving stroke attrs!
                        let pieces = geometry::split_open_path_by_polygon(path, &eraser);
                        if pieces.len() == 1 && &pieces[0] == path {
                            return Some((vec![self.clone()], false));
                        }
                        let elements: Vec<Self> = pieces
                            .into_iter()
                            .enumerate()
                            .map(|(index, piece)| {
                                let mut node = self.with_path(&piece);
                                if index > 0 {
                                    node.remove("id");
                                }
                                node.set_paint_attr("fill", "none", None);
                                if let Some(s) = style.stroke {
                                    node.set_paint_attr("stroke", s, style.stroke_opacity);
                                }
                                node.set_property("stroke-width", &format_num(width));
                                if node.property("stroke-linecap").is_none() {
                                    node.set("stroke-linecap", "round");
                                }
                                node
                            })
                            .collect();
                        return (!elements.is_empty()).then_some((elements, true));
                    }
                    let stroke_outline = geometry::stroke(path, width);
                    let pieces = geometry::difference_contours(&stroke_outline, &eraser, false);
                    if pieces.len() == 1 && pieces[0] == stroke_outline {
                        return Some((vec![self.clone()], false));
                    }
                    let elements: Vec<Self> = pieces
                        .into_iter()
                        .map(|piece| {
                            let mut node = self.with_path(&piece);
                            node.remove("id");
                            node.set_paint_attr(
                                "fill",
                                style.stroke.unwrap_or("none"),
                                style.stroke_opacity,
                            );
                            node.set_paint_attr("stroke", "none", None);
                            node
                        })
                        .collect();
                    return (!elements.is_empty()).then_some((elements, true));
                }
            }
        }
        let mut node = self.clone();
        if matches!(node.tag.as_str(), "g" | "a" | "svg" | "switch") {
            let mut changed = false;
            let mut next_children = Vec::with_capacity(self.children.len());
            for child in &self.children {
                match child {
                    Content::Element(child) if !resource(&child.tag) => {
                        if let Some((pieces, child_changed)) = child.erase(&eraser, style) {
                            changed |= child_changed;
                            next_children.extend(pieces.into_iter().map(Content::Element));
                        } else {
                            changed = true;
                        }
                    }
                    _ => next_children.push(child.clone()),
                }
            }
            if next_children.is_empty() {
                return None;
            }
            node.children = next_children;
            return Some((vec![node], changed));
        }
        Some((vec![node], false))
    }

    fn write(&self, output: &mut String) {
        output.push('<');
        output.push_str(&self.tag);
        for (key, value) in &self.attrs {
            let _ = write!(output, " {key}=\"");
            escape(output, value);
            output.push('"');
        }
        if self.children.is_empty() {
            output.push_str("/>");
            return;
        }
        output.push('>');
        for child in &self.children {
            match child {
                Content::Element(child) => child.write(output),
                Content::Text(text) => escape(output, text),
            }
        }
        let _ = write!(output, "</{}>", self.tag);
    }

    fn write_with_transform(
        &self,
        output: &mut String,
        extra: Affine,
        previous: &mut Option<([u64; 6], String)>,
    ) {
        if is_identity_affine(extra) {
            self.write(output);
            return;
        }
        // Imported siblings often share the same placement. Compare the
        // exact bits so even the spelling of signed zero stays unchanged.
        let placement = extra * self.affine();
        let key = placement.as_coeffs().map(f64::to_bits);
        let combined = match previous {
            Some((old, value)) if *old == key => value.as_str(),
            _ => previous.insert((key, matrix(placement))).1.as_str(),
        };
        output.push('<');
        output.push_str(&self.tag);
        let mut wrote_transform = false;
        for (key, value) in &self.attrs {
            let _ = write!(output, " {key}=\"");
            if key == "transform" {
                output.push_str(combined);
                wrote_transform = true;
            } else {
                escape(output, value);
            }
            output.push('"');
        }
        if !wrote_transform {
            output.push_str(" transform=\"");
            output.push_str(combined);
            output.push('"');
        }
        if self.children.is_empty() {
            output.push_str("/>");
            return;
        }
        output.push('>');
        for child in &self.children {
            match child {
                Content::Element(child) => child.write(output),
                Content::Text(text) => escape(output, text),
            }
        }
        let _ = write!(output, "</{}>", self.tag);
    }

    #[cfg(target_arch = "wasm32")]
    fn write_for_render(
        &self,
        output: &mut String,
        resources: &[Element],
        project: &fonts::ProjectFonts,
        viewport: Option<(Affine, Rect)>,
    ) {
        let projected = viewport.filter(|(matrix, _)| matrix.determinant() != 0.0);
        let local_transform = self.affine();
        if (text_raster::needs_browser_text(self, project)
            || (projected.is_some() && self.is_point_text()))
            && let Some((data_url, rect)) = text_raster::rasterize_text_data_url(
                self,
                resources,
                projected.map(|(parent, clip)| (parent * local_transform, clip)),
            )
        {
            output.push_str("<image");
            if let Some(id) = self.get("id") {
                let _ = write!(output, " id=\"");
                escape(output, id);
                output.push('"');
            }
            if let Some((parent, _)) = projected {
                // Canvas2D has already applied the view and item transforms to the glyphs.
                // Undo the parent transform so resvg copies the cropped device pixels 1:1.
                let _ = write!(
                    output,
                    " transform=\"{}\" image-rendering=\"optimizeSpeed\"",
                    matrix(parent.inverse())
                );
            } else if let Some(tr) = self.get("transform") {
                let _ = write!(output, " transform=\"");
                escape(output, tr);
                output.push('"');
            }
            for attribute in ["visibility", "display", "clip-path", "mask", "filter"] {
                if let Some(value) = self.property(attribute) {
                    let _ = write!(output, " {attribute}=\"");
                    escape(output, value);
                    output.push('"');
                }
            }
            let _ = write!(
                output,
                " x=\"{}\" y=\"{}\" width=\"{}\" height=\"{}\" xlink:href=\"{}\"/>",
                format_num(rect.x0),
                format_num(rect.y0),
                format_num(rect.width()),
                format_num(rect.height()),
                data_url,
            );
            return;
        }
        output.push('<');
        output.push_str(&self.tag);
        for (key, value) in &self.attrs {
            let _ = write!(output, " {key}=\"");
            escape(output, value);
            output.push('"');
        }
        if self.children.is_empty() {
            output.push_str("/>");
            return;
        }
        output.push('>');
        for child in &self.children {
            match child {
                Content::Element(child) => child.write_for_render(
                    output,
                    resources,
                    project,
                    viewport.map(|(parent, clip)| (parent * local_transform, clip)),
                ),
                Content::Text(text) => escape(output, text),
            }
        }
        let _ = write!(output, "</{}>", self.tag);
    }

    fn collect_url_refs(&self, out: &mut HashSet<String>) {
        #[cfg(test)]
        counters::RESOURCE_SCANS.with(|c| c.set(c.get() + 1));
        for (_, value) in &self.attrs {
            extract_url_refs(value, out);
        }
        for child in &self.children {
            if let Content::Element(c) = child {
                c.collect_url_refs(out);
            }
        }
    }
}

enum FillOutcome {
    Miss,
    Hit,
    InsertHole(Element),
}

pub(crate) struct FillPreview {
    item: usize,
    original_item: Item,
    original_resources_len: usize,
    original_next_gradient: u64,
    hole: Option<usize>,
}

impl FillPreview {
    pub(crate) fn item(&self) -> usize {
        self.item
    }

    pub(crate) fn original_item(&self) -> (usize, &Item) {
        (self.item, &self.original_item)
    }

    pub(crate) fn hole(&self) -> Option<usize> {
        self.hole
    }
}

/// True when an open path still counts as fillable: more than two segments and endpoints within
/// 8 project units (scratch-paint helper/tools/fill-tool.js:44-47,56).
fn almost_closed(path: &BezPath, scale: f64) -> bool {
    if path.elements().contains(&kurbo::PathEl::ClosePath) {
        return false;
    }
    let mut endpoints = 0usize;
    let mut first = None;
    let mut last = None;
    for element in path.elements() {
        match element {
            PathEl::MoveTo(point) => {
                if first.is_none() {
                    first = Some(*point);
                }
            }
            PathEl::LineTo(point) | PathEl::QuadTo(_, point) | PathEl::CurveTo(_, _, point) => {
                endpoints += 1;
                last = Some(*point);
            }
            PathEl::ClosePath => {}
        }
    }
    endpoints + 1 > 2 && matches!((first, last), (Some(a), Some(b)) if a.distance(b) < 8.0 / scale)
}

fn extract_url_refs(value: &str, out: &mut HashSet<String>) {
    let mut rest = value;
    while let Some(idx) = rest.find("url(") {
        let after = &rest[idx + 4..];
        if let Some(end) = after.find(')') {
            let inner = after[..end].trim().trim_matches(|c| c == '"' || c == '\'');
            if let Some(id) = inner.strip_prefix('#') {
                out.insert(id.to_owned());
            }
            rest = &after[end + 1..];
        } else {
            break;
        }
    }
    if let Some(id) = value.trim().strip_prefix('#') {
        out.insert(id.to_owned());
    }
}

fn elliptical_rounded_rect(x: f64, y: f64, w: f64, h: f64, rx: f64, ry: f64) -> BezPath {
    let kx = rx * KAPPA;
    let ky = ry * KAPPA;
    let x0 = x;
    let y0 = y;
    let x1 = x + w;
    let y1 = y + h;
    let mut p = BezPath::new();
    p.move_to((x0 + rx, y0));
    p.line_to((x1 - rx, y0));
    p.curve_to((x1 - rx + kx, y0), (x1, y0 + ry - ky), (x1, y0 + ry));
    p.line_to((x1, y1 - ry));
    p.curve_to((x1, y1 - ry + ky), (x1 - rx + kx, y1), (x1 - rx, y1));
    p.line_to((x0 + rx, y1));
    p.curve_to((x0 + rx - kx, y1), (x0, y1 - ry + ky), (x0, y1 - ry));
    p.line_to((x0, y0 + ry));
    p.curve_to((x0, y0 + ry - ky), (x0 + rx - kx, y0), (x0 + rx, y0));
    p.close_path();
    p
}

#[derive(Clone, Copy)]
struct InheritedStyle<'a> {
    fill: Option<&'a str>,
    stroke: Option<&'a str>,
    stroke_width: f64,
    stroke_opacity: Option<&'a str>,
    fill_rule: Option<&'a str>,
}

impl<'a> Default for InheritedStyle<'a> {
    fn default() -> Self {
        Self {
            fill: None,
            stroke: None,
            stroke_width: 1.0,
            stroke_opacity: None,
            fill_rule: None,
        }
    }
}

impl<'a> InheritedStyle<'a> {
    fn resolve(self, element: &'a Element) -> Self {
        Self {
            fill: element.property("fill").or(self.fill),
            stroke: element.property("stroke").or(self.stroke),
            stroke_width: element
                .property("stroke-width")
                .and_then(|width| width.trim_end_matches("px").parse().ok())
                .unwrap_or(self.stroke_width),
            stroke_opacity: element.property("stroke-opacity").or(self.stroke_opacity),
            fill_rule: element.property("fill-rule").or(self.fill_rule),
        }
    }
}

fn resource(tag: &str) -> bool {
    matches!(
        tag,
        "defs"
            | "style"
            | "title"
            | "desc"
            | "metadata"
            | "linearGradient"
            | "radialGradient"
            | "pattern"
            | "clipPath"
            | "mask"
            | "filter"
            | "marker"
            | "symbol"
    )
}

fn escape(output: &mut String, text: &str) {
    if !text.bytes().any(|b| matches!(b, b'&' | b'<' | b'>' | b'"')) {
        output.push_str(text);
        return;
    }
    for ch in text.chars() {
        match ch {
            '&' => output.push_str("&amp;"),
            '<' => output.push_str("&lt;"),
            '>' => output.push_str("&gt;"),
            '"' => output.push_str("&quot;"),
            _ => output.push(ch),
        }
    }
}

pub(crate) fn format_num(value: f64) -> String {
    if !value.is_finite() {
        return "0".to_owned();
    }
    let rounded = (value * 100_000.0).round() / 100_000.0;
    let rounded = if rounded == 0.0 { 0.0 } else { rounded };
    let mut s = format!("{rounded:.5}");
    if s.contains('.') {
        while s.ends_with('0') {
            s.pop();
        }
        if s.ends_with('.') {
            s.pop();
        }
    }
    if s == "-0" {
        "0".to_owned()
    } else {
        s
    }
}

/// Parse an SVG/CSS length with unit conversion (`px`, `pt`, `pc`, `in`, `cm`, `mm`, `%`, `em`, `rem`).
pub(crate) fn parse_css_length(raw: &str, percent_base: f64) -> Option<f64> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    let (num_str, factor) = if let Some(v) = s.strip_suffix("px") {
        (v, 1.0)
    } else if let Some(v) = s.strip_suffix("pt") {
        (v, 96.0 / 72.0)
    } else if let Some(v) = s.strip_suffix("pc") {
        (v, 16.0)
    } else if let Some(v) = s.strip_suffix("in") {
        (v, 96.0)
    } else if let Some(v) = s.strip_suffix("cm") {
        (v, 96.0 / 2.54)
    } else if let Some(v) = s.strip_suffix("mm") {
        (v, 96.0 / 25.4)
    } else if let Some(v) = s.strip_suffix("rem") {
        (v, 16.0)
    } else if let Some(v) = s.strip_suffix("em") {
        (v, 16.0)
    } else if let Some(v) = s.strip_suffix('%') {
        (v, percent_base / 100.0)
    } else {
        (s, 1.0)
    };
    let n = num_str.trim().parse::<f64>().ok()?;
    n.is_finite().then_some(n * factor)
}

fn parse_view_box(raw: &str) -> Option<[f64; 4]> {
    let nums: Vec<f64> = raw
        .split(|c: char| c.is_ascii_whitespace() || c == ',')
        .filter(|s| !s.is_empty())
        .filter_map(|s| s.parse::<f64>().ok())
        .filter(|n| n.is_finite())
        .collect();
    if nums.len() == 4 && nums[2] > 0.0 && nums[3] > 0.0 {
        Some([nums[0], nums[1], nums[2], nums[3]])
    } else {
        None
    }
}

fn view_box_transform(
    width: Option<f64>,
    height: Option<f64>,
    view_box: Option<[f64; 4]>,
    preserve_aspect_ratio: Option<&str>,
) -> Affine {
    let (Some(w), Some(h), Some([min_x, min_y, vb_w, vb_h])) = (width, height, view_box) else {
        return Affine::IDENTITY;
    };
    if w <= 0.0 || h <= 0.0 {
        return Affine::IDENTITY;
    }
    let sx = w / vb_w;
    let sy = h / vb_h;
    let par = preserve_aspect_ratio.unwrap_or("xMidYMid meet").trim();
    if par.starts_with("none") {
        return Affine::scale_non_uniform(sx, sy) * Affine::translate((-min_x, -min_y));
    }
    let slice = par.contains("slice");
    let scale = if slice { sx.max(sy) } else { sx.min(sy) };
    let align = par.split_whitespace().next().unwrap_or("xMidYMid");
    let tx = if align.starts_with("xMin") {
        0.0
    } else if align.starts_with("xMax") {
        w - vb_w * scale
    } else {
        (w - vb_w * scale) * 0.5
    };
    let ty = if align.ends_with("YMin") {
        0.0
    } else if align.ends_with("YMax") {
        h - vb_h * scale
    } else {
        (h - vb_h * scale) * 0.5
    };
    Affine::translate((tx, ty)) * Affine::scale(scale) * Affine::translate((-min_x, -min_y))
}

pub(crate) fn matrix(transform: Affine) -> String {
    let [a, b, c, d, x, y] = transform.as_coeffs();
    format!("matrix({a} {b} {c} {d} {x} {y})")
}

pub(crate) fn color_hex(color: Color32) -> String {
    let [r, g, b, _] = color.to_srgba_unmultiplied();
    format!("#{r:02x}{g:02x}{b:02x}")
}

pub(crate) fn color_opacity(color: Color32) -> Option<String> {
    let a = color.a();
    (a < 255).then(|| format_num(f64::from(a) / 255.0))
}

pub(crate) fn color_css(color: Color32) -> String {
    let [r, g, b, alpha] = color.to_srgba_unmultiplied();
    if alpha == 255 {
        color_hex(color)
    } else {
        format!("#{r:02x}{g:02x}{b:02x}{alpha:02x}")
    }
}

fn is_pure_translation(transform: Affine) -> bool {
    let [a, b, c, d, _, _] = transform.as_coeffs();
    (a - 1.0).abs() < 1e-9 && b.abs() < 1e-9 && c.abs() < 1e-9 && (d - 1.0).abs() < 1e-9
}

fn is_identity_affine(transform: Affine) -> bool {
    let [a, b, c, d, e, f] = transform.as_coeffs();
    (a - 1.0).abs() < 1e-9
        && b.abs() < 1e-9
        && c.abs() < 1e-9
        && (d - 1.0).abs() < 1e-9
        && e.abs() < 1e-9
        && f.abs() < 1e-9
}

/// Undo snapshots and gesture originals share both the source and its derived tree.
/// All writes (including edits deep inside a group) pass through DerefMut.
#[derive(Clone, Debug)]
pub(crate) struct Item {
    data: Arc<ItemData>,
    rendered: Option<Arc<scene::Part>>,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct ItemData {
    pub node: Element,
    pub transform: Affine,
}

impl std::ops::Deref for Item {
    type Target = ItemData;

    fn deref(&self) -> &ItemData {
        &self.data
    }
}

impl std::ops::DerefMut for Item {
    fn deref_mut(&mut self) -> &mut ItemData {
        self.rendered = None;
        Arc::make_mut(&mut self.data)
    }
}

impl PartialEq for Item {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.data, &other.data) || self.data == other.data
    }
}

impl Item {
    pub fn new(node: Element) -> Self {
        Self::placed(node, Affine::IDENTITY)
    }

    fn placed(node: Element, transform: Affine) -> Self {
        Self {
            data: Arc::new(ItemData { node, transform }),
            rendered: None,
        }
    }

    /// Apply a transform to this item. Pure translations update `item.transform` directly;
    /// scaling/skewing/rotating bakes into leaf path geometry so `stroke-width` stays isotropic.
    pub fn apply_transform(&mut self, transform: Affine) {
        if is_pure_translation(transform) || matches!(self.node.tag.as_str(), "text" | "image") {
            self.transform = transform * self.transform;
            return;
        }
        let old_scale = self.transform.determinant().abs().sqrt().max(1e-6);
        let combined = transform * self.transform;
        self.node.bake_transform(combined, old_scale);
        self.transform = Affine::IDENTITY;
    }

    pub fn editable_text(&self) -> Option<(Point, String, String, f32)> {
        let (node, transform) = self.single_shape();
        if node.tag != "text" {
            return None;
        }
        let size = node.text_size();
        let scale = (transform * Point::new(0.0, 1.0) - transform * Point::ORIGIN).hypot();
        let raw_family = node.property("font-family").unwrap_or(fonts::FAMILIES[0]);
        let family = raw_family
            .trim()
            .trim_matches(|c| c == '"' || c == '\'');
        let family = if fonts::CJK_FAMILIES.iter().any(|&(_, f)| f == raw_family) {
            raw_family
        } else {
            family
        };
        Some((
            transform * node.text_origin(),
            node.text_content(),
            family.to_owned(),
            (size * scale) as f32,
        ))
    }

    pub fn text_bounds(&self, tree: &dyn SceneSource, index: usize) -> Option<Rect> {
        let (node, transform) = self.single_shape();
        if !node.is_point_text() {
            return None;
        }
        let bounds = point_text_bounds(node, tree, index)?;
        Some(transform.transform_rect_bbox(bounds))
    }

    pub fn text_edit_layout(&self, tree: &dyn SceneSource, index: usize) -> Option<(Point, f64)> {
        let (node, transform) = self.single_shape();
        if !node.is_point_text() {
            return None;
        }
        let bounds = point_text_bounds(node, tree, index)?;
        // Scratch Paint text-tool.js:166-185 puts the input's origin at internalBounds.
        let leading = (transform * Point::new(0.0, node.text_leading(node.text_size()))
            - transform * Point::ORIGIN)
            .hypot();
        Some((transform * bounds.origin(), leading))
    }

    pub fn text_font(&self) -> Option<String> {
        self.editable_text().map(|(_, _, family, _)| family)
    }

    pub fn replace_text(&mut self, value: &str, font: Option<&str>) {
        let node = self.node.single_shape_mut();
        if node.text_content() != value {
            node.replace_text(value);
        }
        if let Some(font) = font {
            node.set_property("font-family", font);
            node.clear_child_font_family();
        }
    }

    fn element(&self) -> Element {
        self.node.clone().with_transform(self.transform)
    }
}

#[derive(Debug, PartialEq)]
pub(crate) struct Vector {
    pub items: Vec<Item>,
    pub board: Rect,
    resources: Vec<Element>,
    root_attrs: Vec<(String, String)>,
    next_gradient: u64,
}

impl Clone for Vector {
    fn clone(&self) -> Self {
        #[cfg(test)]
        counters::VECTOR_CLONES.with(|c| c.set(c.get() + 1));
        Self {
            items: self.items.clone(),
            board: self.board,
            resources: self.resources.clone(),
            root_attrs: self.root_attrs.clone(),
            next_gradient: self.next_gradient,
        }
    }
}

impl Default for Vector {
    fn default() -> Self {
        Self::new(ARTBOARD)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum BooleanBlocker {
    NeedSelection,
    NonPath,
}

#[derive(Clone, Debug)]
struct BooleanStyleState {
    fill: String,
    fill_opacity: f64,
    fill_rule: String,
    stroke: String,
    stroke_opacity: f64,
    stroke_width: String,
    stroke_linecap: String,
    stroke_linejoin: String,
    stroke_miterlimit: String,
    stroke_dasharray: String,
    stroke_dashoffset: String,
    color: String,
    opacity: f64,
}

impl Default for BooleanStyleState {
    fn default() -> Self {
        Self {
            fill: "#000000".into(),
            fill_opacity: 1.0,
            fill_rule: "nonzero".into(),
            stroke: "none".into(),
            stroke_opacity: 1.0,
            stroke_width: "1".into(),
            stroke_linecap: "butt".into(),
            stroke_linejoin: "miter".into(),
            stroke_miterlimit: "4".into(),
            stroke_dasharray: "none".into(),
            stroke_dashoffset: "0".into(),
            color: "#000000".into(),
            opacity: 1.0,
        }
    }
}

fn parse_opacity_value(raw: &str) -> Option<f64> {
    parse_css_length(raw.trim(), 1.0).map(|value| value.clamp(0.0, 1.0))
}

impl BooleanStyleState {
    fn apply<'a>(&mut self, get: impl Fn(&str) -> Option<&'a str>) {
        let read = |name: &str| {
            get(name)
                .map(str::trim)
                .filter(|value| !value.is_empty() && !value.eq_ignore_ascii_case("inherit"))
        };
        if let Some(value) = read("fill") {
            self.fill = value.to_owned();
        }
        if let Some(value) = read("fill-opacity").and_then(parse_opacity_value) {
            self.fill_opacity = value;
        }
        if let Some(value) = read("fill-rule") {
            self.fill_rule = value.to_owned();
        }
        if let Some(value) = read("stroke") {
            self.stroke = value.to_owned();
        }
        if let Some(value) = read("stroke-opacity").and_then(parse_opacity_value) {
            self.stroke_opacity = value;
        }
        if let Some(value) = read("stroke-width") {
            self.stroke_width = value.to_owned();
        }
        if let Some(value) = read("stroke-linecap") {
            self.stroke_linecap = value.to_owned();
        }
        if let Some(value) = read("stroke-linejoin") {
            self.stroke_linejoin = value.to_owned();
        }
        if let Some(value) = read("stroke-miterlimit") {
            self.stroke_miterlimit = value.to_owned();
        }
        if let Some(value) = read("stroke-dasharray") {
            self.stroke_dasharray = value.to_owned();
        }
        if let Some(value) = read("stroke-dashoffset") {
            self.stroke_dashoffset = value.to_owned();
        }
        if let Some(value) = read("color") {
            self.color = value.to_owned();
        }
        if let Some(value) = read("opacity").and_then(parse_opacity_value) {
            self.opacity = (self.opacity * value).clamp(0.0, 1.0);
        }
    }

    fn resolve_paint(&self, value: &str) -> String {
        if value.eq_ignore_ascii_case("currentColor") {
            self.color.clone()
        } else {
            value.to_owned()
        }
    }

    fn resolved_fill(&self) -> String {
        self.resolve_paint(&self.fill)
    }

    fn resolved_stroke(&self) -> String {
        self.resolve_paint(&self.stroke)
    }
}

fn root_attr_property<'a>(attrs: &'a [(String, String)], name: &str) -> Option<&'a str> {
    let mut value = attrs
        .iter()
        .rev()
        .find(|(key, _)| key == name)
        .map(|(_, value)| value.as_str());
    if let Some((_, style)) = attrs.iter().rev().find(|(key, _)| key == "style") {
        for declaration in style.split(';') {
            if let Some((key, item)) = declaration.split_once(':')
                && key.trim() == name
            {
                value = Some(item.trim());
            }
        }
    }
    value
}

fn is_boolean_container(tag: &str) -> bool {
    matches!(tag, "g" | "a" | "svg" | "switch")
}

fn is_boolean_shape_tag(tag: &str) -> bool {
    matches!(
        tag,
        "path" | "rect" | "circle" | "ellipse" | "line" | "polyline" | "polygon"
    )
}

fn boolean_convertible(node: &Element) -> bool {
    if is_boolean_container(&node.tag) {
        let mut saw_element = false;
        for child in &node.children {
            if let Content::Element(child) = child
                && !resource(&child.tag)
            {
                saw_element = true;
                if !boolean_convertible(child) {
                    return false;
                }
            }
        }
        saw_element
    } else {
        is_boolean_shape_tag(&node.tag) && node.bezier_cached().is_some()
    }
}

fn parse_svg_affine(raw: &str) -> Affine {
    raw.trim()
        .parse::<svgtypes::Transform>()
        .ok()
        .map_or(Affine::IDENTITY, |m| {
            Affine::new([m.a, m.b, m.c, m.d, m.e, m.f])
        })
}

fn paint_url_id(value: &str) -> Option<&str> {
    let start = value.find("url(")? + 4;
    let rest = &value[start..];
    let end = rest.find(')')?;
    let inner = rest[..end].trim().trim_matches(|c| c == '"' || c == '\'');
    inner.strip_prefix('#')
}

fn replace_paint_url(value: &str, old: &str, new: &str) -> String {
    let old_ref = format!("#{old}");
    let new_ref = format!("#{new}");
    value.replacen(old_ref.as_str(), new_ref.as_str(), 1)
}

#[derive(Clone, Debug)]
struct BooleanShape {
    world_path: BezPath,
    even_odd: bool,
    style: BooleanStyleState,
    world: Affine,
    local_bbox: Rect,
}

fn collect_boolean_node(
    node: &Element,
    parent_world: Affine,
    parent_style: &BooleanStyleState,
    out: &mut Vec<BooleanShape>,
) -> Result<(), BooleanBlocker> {
    let world = parent_world * node.affine();
    let mut style = parent_style.clone();
    style.apply(|name| node.property(name));
    if is_boolean_container(&node.tag) {
        for child in &node.children {
            if let Content::Element(child) = child
                && !resource(&child.tag)
            {
                collect_boolean_node(child, world, &style, out)?;
            }
        }
        return Ok(());
    }
    if is_boolean_shape_tag(&node.tag)
        && let Some((path, local_bbox)) = node.bezier_cached()
    {
        let mut world_path = path.clone();
        world_path.apply_affine(world);
        let even_odd = style.fill_rule.eq_ignore_ascii_case("evenodd");
        out.push(BooleanShape {
            world_path,
            even_odd,
            style,
            world,
            local_bbox,
        });
        return Ok(());
    }
    Err(BooleanBlocker::NonPath)
}

fn element_by_id<'a>(node: &'a Element, id: &str) -> Option<&'a Element> {
    if node.get("id") == Some(id) {
        return Some(node);
    }
    node.children.iter().find_map(|child| match child {
        Content::Element(child) => element_by_id(child, id),
        Content::Text(_) => None,
    })
}

fn resource_by_id<'a>(resources: &'a [Element], id: &str) -> Option<&'a Element> {
    resources
        .iter()
        .find_map(|resource| element_by_id(resource, id))
}

fn gradient_attr_map(start: &Element, resources: &[Element]) -> HashMap<String, String> {
    let mut chain: Vec<&Element> = Vec::new();
    let mut current = Some(start);
    while let Some(element) = current {
        if chain.iter().any(|seen| std::ptr::eq(*seen, element)) {
            break;
        }
        chain.push(element);
        current = element
            .get("href")
            .or_else(|| element.get("xlink:href"))
            .and_then(|value| value.trim().strip_prefix('#'))
            .and_then(|id| resource_by_id(resources, id));
    }
    let mut attrs = HashMap::new();
    for element in chain {
        for name in [
            "gradientUnits",
            "gradientTransform",
            "x1",
            "y1",
            "x2",
            "y2",
            "cx",
            "cy",
            "r",
            "fx",
            "fy",
            "spreadMethod",
        ] {
            if !attrs.contains_key(name)
                && let Some(value) = element.property(name)
            {
                attrs.insert(name.to_owned(), value.to_owned());
            }
        }
    }
    attrs
}

impl Vector {
    pub fn new(board: Rect) -> Self {
        Self {
            board,
            items: Vec::new(),
            resources: Vec::new(),
            root_attrs: Vec::new(),
            next_gradient: 0,
        }
    }

    #[cfg(target_arch = "wasm32")]
    pub(crate) fn resources_clone(&self) -> Vec<Element> {
        self.resources.clone()
    }

    pub fn import(svg: &str, center: Point, board: Rect) -> Result<Self, String> {
        Self::import_with_fonts(svg, center, board, &fonts::ProjectFonts::default())
            .map(|(vector, _)| vector)
    }

    pub(crate) fn import_with_fonts(
        svg: &str,
        center: Point,
        board: Rect,
        project: &fonts::ProjectFonts,
    ) -> Result<(Self, usvg::Tree), String> {
        let vector = Self::parse(svg, center, board)?;
        let tree = vector.tree_with_fonts(project)?;
        Ok((vector, tree))
    }

    pub(crate) fn parse(svg: &str, center: Point, board: Rect) -> Result<Self, String> {
        let xml = parse_svg_with_depth_limit(svg, MAX_SVG_DEPTH)?;
        let root = xml.root_element();
        if root.tag_name().name() != "svg" {
            return Err("Costume data has no SVG root".into());
        }
        let root_element = Element::parse(root, 0)?.ok_or("Invalid SVG namespace")?;
        let mut vector = Self::new(board);
        vector.root_attrs.extend(root.namespaces().filter_map(|ns| {
            ns.name()
                .filter(|prefix| !matches!(*prefix, "xml" | "xlink"))
                .map(|prefix| (format!("xmlns:{prefix}"), ns.uri().into()))
        }));

        let svg_w = root_element
            .get("width")
            .and_then(|v| parse_css_length(v, board.width() / 2.0));
        let svg_h = root_element
            .get("height")
            .and_then(|v| parse_css_length(v, board.height() / 2.0));
        let view_box = root_element.get("viewBox").and_then(parse_view_box);
        let par = root_element.get("preserveAspectRatio");
        let vb_transform = view_box_transform(svg_w, svg_h, view_box, par);
        // Scratch / TurboWarp (`SVGSkin.js`, `paper-canvas.jsx`) define `rotationCenter` in the
        // SVG's viewBox coordinate space, so compensate for non-zero viewBox origin when a
        // viewport transform is applied.
        let eff_center = match (svg_w, svg_h, view_box) {
            (Some(w), Some(h), Some([min_x, min_y, vb_w, vb_h]))
                if w > 0.0 && h > 0.0 && vb_w > 0.0 && vb_h > 0.0 =>
            {
                Point::new(center.x - min_x, center.y - min_y)
            }
            _ => center,
        };

        let transform = Affine::translate(board.center().to_vec2() - eff_center.to_vec2() * 2.0)
            * Affine::scale(2.0)
            * vb_transform
            * root_element.affine();

        vector
            .root_attrs
            .extend(root_element.attrs.into_iter().filter(|(key, _)| {
                !matches!(
                    key.as_str(),
                    "x" | "y"
                        | "width"
                        | "height"
                        | "viewBox"
                        | "version"
                        | "transform"
                        | "preserveAspectRatio"
                        | "overflow"
                )
            }));

        let mut content_nodes = Vec::new();
        for child in root_element.children {
            if let Content::Element(node) = child {
                if resource(&node.tag) {
                    vector.resources.push(node);
                } else {
                    content_nodes.push(node);
                }
            }
        }

        // Scratch 3.0 double-<g> unwrap:
        // Scratch/TurboWarp exports `<svg ...><g transform="translate(-x,-y)"><g ...>items...</g></g></svg>`.
        // Unwrap the 2 outer Scratch wrapper groups while preserving their transform & inherited styles.
        if content_nodes.len() == 1 && content_nodes[0].tag == "g" {
            let outer = &content_nodes[0];
            let inner_elements: Vec<&Element> = outer
                .children
                .iter()
                .filter_map(|c| match c {
                    Content::Element(e) if !resource(&e.tag) => Some(e),
                    _ => None,
                })
                .collect();
            if inner_elements.len() == 1 && inner_elements[0].tag == "g" {
                let mut outer = content_nodes.pop().unwrap();
                let outer_affine = outer.affine();
                let outer_children = std::mem::take(&mut outer.children);
                let mut inner = None;
                for c in outer_children {
                    if let Content::Element(e) = c {
                        if resource(&e.tag) {
                            vector.resources.push(e);
                        } else {
                            inner = Some(e);
                        }
                    }
                }
                if let Some(mut inner_g) = inner {
                    let inner_affine = inner_g.affine();
                    let combined_transform = transform * outer_affine * inner_affine;
                    let children = std::mem::take(&mut inner_g.children);
                    for c in children {
                        if let Content::Element(mut node) = c {
                            if resource(&node.tag) {
                                vector.resources.push(node);
                            } else {
                                node.inherit_from_group(&inner_g);
                                node.inherit_from_group(&outer);
                                vector.items.push(Item::placed(node, combined_transform));
                            }
                        }
                    }
                }
            } else {
                for node in content_nodes {
                    vector.items.push(Item::placed(node, transform));
                }
            }
        } else {
            for node in content_nodes {
                vector.items.push(Item::placed(node, transform));
            }
        }

        Ok(vector)
    }

    fn svg(
        &self,
        crop_origin: Point,
        size: [f64; 2],
        transform: Affine,
        annotate: bool,
        crisp: bool,
        render_project: Option<(&fonts::ProjectFonts, Option<(Affine, Rect)>)>,
    ) -> String {
        self.svg_subset(
            crop_origin,
            size,
            transform,
            annotate,
            crisp,
            render_project,
            &self.resources,
            None,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn svg_subset(
        &self,
        crop_origin: Point,
        size: [f64; 2],
        transform: Affine,
        annotate: bool,
        crisp: bool,
        render_project: Option<(&fonts::ProjectFonts, Option<(Affine, Rect)>)>,
        resources: &[Element],
        only_indices: Option<&[usize]>,
        used_resources: Option<&HashSet<String>>,
    ) -> String {
        #[cfg(not(target_arch = "wasm32"))]
        let _ = render_project;
        let [width, height] = size;
        let w = format_num(width);
        let h = format_num(height);
        let item_count = only_indices.map_or(self.items.len(), <[usize]>::len);
        let mut output = String::with_capacity(item_count * 128 + 256);
        let _ = write!(
            output,
            "<svg version=\"1.1\" xmlns=\"http://www.w3.org/2000/svg\" xmlns:xlink=\"http://www.w3.org/1999/xlink\" width=\"{w}\" height=\"{h}\" viewBox=\"0,0,{w},{h}\""
        );
        if crisp {
            output.push_str(" shape-rendering=\"crispEdges\"");
        }
        for (name, value) in &self.root_attrs {
            let _ = write!(output, " {name}=\"");
            escape(&mut output, value);
            output.push('"');
        }
        output.push('>');
        for res in resources {
            if let Some(used) = used_resources
                && matches!(res.tag.as_str(), "linearGradient" | "radialGradient")
                && let Some(id) = res.get("id")
                && id.starts_with("rw_Paint_Gradient_")
                && !used.contains(id)
            {
                continue;
            }
            res.write(&mut output);
        }
        let wrap_crop = !annotate && item_count > 0;
        if wrap_crop {
            // scratch-paint hocs/update-image-hoc.jsx:150-156 exports a translated painting layer.
            // Keep the translation outside the artwork groups and unwrap it on import.
            let x = format_num(-crop_origin.x);
            let y = format_num(-crop_origin.y);
            let _ = write!(output, "<g transform=\"translate({x},{y})\"><g>");
        }
        let mut previous = None;
        let mut write_item = |index: usize, item: &Item| {
            if annotate {
                let _ = write!(
                    output,
                    "<g id=\"rw_Paint_Item_{index}\" transform=\"{}\">",
                    matrix(item.transform)
                );
                #[cfg(target_arch = "wasm32")]
                if let Some((project, viewport)) = render_project {
                    item.node.write_for_render(
                        &mut output,
                        resources,
                        project,
                        viewport.map(|(world, clip)| (world * item.transform, clip)),
                    );
                    output.push_str("</g>");
                    return;
                }
                item.node.write(&mut output);
                output.push_str("</g>");
            } else {
                item.node
                    .write_with_transform(&mut output, transform * item.transform, &mut previous);
            }
        };
        if let Some(indices) = only_indices {
            for &index in indices {
                if let Some(item) = self.items.get(index) {
                    write_item(index, item);
                }
            }
        } else {
            for (index, item) in self.items.iter().enumerate() {
                write_item(index, item);
            }
        }
        if wrap_crop {
            output.push_str("</g></g>");
        }
        output.push_str("</svg>");
        output
    }

    pub(crate) fn contains_text(&self) -> bool {
        self.items.iter().any(|item| Self::has_text(&item.node))
    }

    fn has_text(element: &Element) -> bool {
        element.tag == "text"
            || element.children.iter().any(|child| {
                matches!(child, Content::Element(child) if Self::has_text(child))
            })
    }

    pub(crate) fn tree_for_indices(
        &self,
        indices: &[usize],
        project: &fonts::ProjectFonts,
        crisp: bool,
    ) -> Result<usvg::Tree, String> {
        let svg = self.svg_subset(
            Point::ORIGIN,
            [self.board.width(), self.board.height()],
            Affine::IDENTITY,
            true,
            crisp,
            Some((project, None)),
            &self.resources,
            Some(indices),
            None,
        );
        let xml = parse_svg_with_depth_limit(&svg, MAX_SVG_DEPTH + 4)?;
        usvg::Tree::from_xmltree(&xml, &fonts::svg_options_with_crisp(project, crisp))
            .map_err(|error| error.to_string())
    }

    pub(crate) fn reset_gesture_preview(&mut self, original: &Self, item: Option<usize>) {
        self.items.truncate(original.items.len());
        self.resources.truncate(original.resources.len());
        self.next_gradient = original.next_gradient;
        if let Some(index) = item {
            self.items[index] = original.items[index].clone();
        }
    }

    pub fn tree(&self) -> Result<usvg::Tree, String> {
        self.tree_with_fonts(&fonts::ProjectFonts::default())
    }

    pub fn tree_with_fonts(&self, project: &fonts::ProjectFonts) -> Result<usvg::Tree, String> {
        self.tree_with_options(project, false)
    }

    pub fn tree_with_options(
        &self,
        project: &fonts::ProjectFonts,
        crisp: bool,
    ) -> Result<usvg::Tree, String> {
        self.parse_render_tree(project, crisp, None)
    }

    fn parse_render_tree(
        &self,
        project: &fonts::ProjectFonts,
        crisp: bool,
        viewport: Option<(Affine, Rect)>,
    ) -> Result<usvg::Tree, String> {
        let svg = self.svg(
            Point::ORIGIN,
            [self.board.width(), self.board.height()],
            Affine::IDENTITY,
            true,
            crisp,
            Some((project, viewport)),
        );
        let xml = parse_svg_with_depth_limit(&svg, MAX_SVG_DEPTH + 4)?;
        usvg::Tree::from_xmltree(&xml, &fonts::svg_options_with_crisp(project, crisp))
            .map_err(|error| error.to_string())
    }

    #[cfg(target_arch = "wasm32")]
    pub fn viewport_tree(
        &self,
        project: &fonts::ProjectFonts,
        world_to_pixel: Affine,
        width: u32,
        height: u32,
    ) -> Option<usvg::Tree> {
        if !self.contains_text() {
            return None;
        }
        let clip = Rect::new(0.0, 0.0, width.into(), height.into());
        self.parse_render_tree(project, false, Some((world_to_pixel, clip)))
            .ok()
    }

    pub fn export(&self, tree: Option<&impl SceneSource>) -> (String, Point) {
        let used = self
            .has_prunable_gradient()
            .then(|| self.used_resource_ids());
        let visual = tree.map(|tree| tree.visual_bounds(self.items.len()));
        let bounds = union_bounds(self.items.iter().enumerate().filter_map(|(index, item)| {
            let drawn = visual
                .as_ref()
                .and_then(|bounds| bounds.get(index).copied().flatten());
            let transparent = item
                .node
                .transparent_rect()
                .map(|rect| (item.transform * item.node.affine()).transform_rect_bbox(rect));
            match (drawn, transparent) {
                (Some(art), Some(padding)) => Some(art.union(padding)),
                (art, padding) => art.or(padding),
            }
        }))
        .filter(|rect| rect.width() > 0.0 && rect.height() > 0.0);
        let Some(bounds) = bounds else {
            return (
                Self::default().svg(
                    Point::ORIGIN,
                    [0.0, 0.0],
                    Affine::IDENTITY,
                    false,
                    false,
                    None,
                ),
                Point::ORIGIN,
            );
        };
        // scratch-paint hocs/update-image-hoc.jsx:123-159 removes the workspace mask,
        // exports drawn bounds at half scale, and measures the pivot from the crop origin.
        let svg_scale = Affine::scale(0.5);
        let origin = svg_scale * bounds.origin();
        (
            self.svg_subset(
                origin,
                [bounds.width() / 2.0, bounds.height() / 2.0],
                svg_scale,
                false,
                false,
                None,
                &self.resources,
                None,
                used.as_ref(),
            ),
            (svg_scale * self.board.center() - origin).to_point(),
        )
    }

    pub fn raster_item(data_url: &str, rect: Rect) -> Item {
        let mut node = Element::new("image");
        node.set("x", format_num(rect.x0));
        node.set("y", format_num(rect.y0));
        node.set("width", format_num(rect.width()));
        node.set("height", format_num(rect.height()));
        node.set("xlink:href", data_url);
        Item::new(node)
    }

    fn used_resource_ids(&self) -> HashSet<String> {
        let mut used = HashSet::new();
        for item in &self.items {
            item.node.collect_url_refs(&mut used);
        }
        // Also keep resources referenced transitively by used resources (e.g. xlink:href gradients).
        loop {
            let before = used.len();
            for res in &self.resources {
                if res.get("id").is_some_and(|id| used.contains(id)) || res.tag == "defs" {
                    res.collect_url_refs(&mut used);
                }
            }
            if used.len() == before {
                break;
            }
        }
        used
    }

    fn has_prunable_gradient(&self) -> bool {
        self.resources.iter().any(|res| {
            matches!(res.tag.as_str(), "linearGradient" | "radialGradient")
                && res
                    .get("id")
                    .is_some_and(|id| id.starts_with("rw_Paint_Gradient_"))
        })
    }

    /// Prune any `<linearGradient>` / `<radialGradient>` in `self.resources` not referenced by any item.
    pub fn prune_unused_resources(&mut self) {
        if !self.has_prunable_gradient() {
            return;
        }
        let used = self.used_resource_ids();
        self.resources.retain(|res| {
            if matches!(res.tag.as_str(), "linearGradient" | "radialGradient")
                && let Some(id) = res.get("id")
                && id.starts_with("rw_Paint_Gradient_")
            {
                return used.contains(id);
            }
            true
        });
    }

    /// Returns `(paint_attr_value, optional_opacity_attr_value)` conforming to SVG 1.1
    /// (`#rrggbb` + `fill-opacity`/`stroke-opacity`, never 8-digit `#rrggbbaa`).
    pub fn paint_parts(&mut self, paint: Paint) -> (String, Option<String>) {
        if paint.gradient == Gradient::Solid {
            return match paint.colors[0] {
                None => ("none".into(), None),
                Some(color) => (color_hex(color), color_opacity(color)),
            };
        }
        let id = loop {
            let id = format!("rw_Paint_Gradient_{}", self.next_gradient);
            self.next_gradient += 1;
            if !self.resources.iter().any(|resource| resource.has_id(&id)) {
                break id;
            }
        };
        let mut node = Element::new(if paint.gradient == Gradient::Radial {
            "radialGradient"
        } else {
            "linearGradient"
        });
        node.set("id", &id);
        if paint.gradient == Gradient::Vertical {
            node.set("x2", "0%");
            node.set("y2", "100%");
        }
        for (index, color) in paint.colors.into_iter().enumerate() {
            let mut stop = Element::new("stop");
            stop.set("offset", index.to_string());
            if let Some(color) = color {
                stop.set("stop-color", color_hex(color));
                if let Some(op) = color_opacity(color) {
                    stop.set("stop-opacity", op);
                }
            } else {
                stop.set(
                    "stop-color",
                    paint.colors[1 - index].map_or_else(|| "#000000".into(), color_hex),
                );
                stop.set("stop-opacity", "0");
            }
            node.push(stop);
        }
        self.resources.push(node);
        (format!("url(#{id})"), None)
    }

    #[allow(dead_code)]
    pub fn paint(&mut self, paint: Paint) -> String {
        self.paint_parts(paint).0
    }

    /// Hover hit test for the vector Fill tool: the topmost item whose paint `point` is over.
    ///
    /// Port of scratch-paint helper/tools/fill-tool.js:95-155 (`updateFillPreview` ->
    /// `getHoveredItem(event, this.getHitOptions(), true)` with `subselect`), which walks the
    /// topmost hit down into groups. Items whose paint would not change are skipped so the preview
    /// never disagrees with the click.
    pub fn fill_hit_at(&self, point: Point, tolerance: f64) -> Option<usize> {
        self.fill_hit_at_with_bounds(point, tolerance, None)
    }

    /// [`Self::fill_hit_at`] with the cached world-space visual bounds used as a broadphase, so
    /// pointer moves in Fill mode skip items whose bounding box cannot contain the point.
    pub fn fill_hit_at_with_bounds(
        &self,
        point: Point,
        tolerance: f64,
        item_visual_bounds: Option<&[Option<Rect>]>,
    ) -> Option<usize> {
        self.fill_hit_at_pristine(point, tolerance, item_visual_bounds, None, None)
    }

    /// Hit-test the document as if a hover preview at `override_item` and an inserted hole at
    /// `hole_pos` were not applied, without cloning the whole document. Logical indices match the
    /// pristine document; `item_visual_bounds` is indexed by physical item index.
    pub(crate) fn fill_hit_at_pristine(
        &self,
        point: Point,
        tolerance: f64,
        item_visual_bounds: Option<&[Option<Rect>]>,
        override_item: Option<(usize, &Item)>,
        hole_pos: Option<usize>,
    ) -> Option<usize> {
        let logical_len = self.items.len().saturating_sub(usize::from(hole_pos.is_some()));
        for logical in (0..logical_len).rev() {
            let physical = match hole_pos {
                Some(hole) if logical >= hole => logical + 1,
                _ => logical,
            };
            let item = match override_item {
                Some((index, original)) if index == logical => original,
                _ => &self.items[physical],
            };
            if let Some(bounds) = item_visual_bounds
                .and_then(|slice| slice.get(physical).copied().flatten())
                && !bounds.inflate(tolerance, tolerance).contains(point)
            {
                continue;
            }
            let transform = item.transform;
            if transform.determinant().abs() <= 1e-9 {
                continue;
            }
            let local_pt = transform.inverse() * point;
            let local_tol = tolerance / transform.determinant().abs().sqrt();
            if item
                .node
                .fill_hit_at(local_pt, local_tol, InheritedStyle::default())
                || item.node.tag == "text"
            {
                return Some(logical);
            }
        }
        None
    }

    /// Preview a Fill-tool recolour of one item in place. The caller stores the returned snapshot
    /// and restores it with [`Self::restore_fill_preview`], so hover previews only clone the single
    /// hovered item instead of the whole document.
    pub(crate) fn start_fill_preview(&self, item: usize) -> Option<FillPreview> {
        Some(FillPreview {
            item,
            original_item: self.items.get(item)?.clone(),
            original_resources_len: self.resources.len(),
            original_next_gradient: self.next_gradient,
            hole: None,
        })
    }

    pub(crate) fn apply_fill_preview(
        &mut self,
        preview: &mut FillPreview,
        point: Point,
        paint: Paint,
        tolerance: f64,
    ) -> bool {
        let (color, opacity) = self.paint_parts(paint);
        let Some(item) = self.items.get_mut(preview.item) else {
            self.resources.truncate(preview.original_resources_len);
            self.next_gradient = preview.original_next_gradient;
            return false;
        };
        let transform = item.transform;
        let mut matched = false;
        let mut hole_node = None;
        if transform.determinant().abs() > 1e-9 {
            match item.node.fill_at(
                transform.inverse() * point,
                tolerance / transform.determinant().abs().sqrt(),
                &color,
                opacity.as_deref(),
                InheritedStyle::default(),
            ) {
                FillOutcome::Hit => matched = true,
                FillOutcome::InsertHole(node) => {
                    matched = true;
                    hole_node = Some(node);
                }
                FillOutcome::Miss => {}
            }
        }
        if !matched && item.node.tag == "text" {
            item.node.set_paint_attr("fill", &color, opacity.as_deref());
            matched = true;
        }
        if !matched {
            self.resources.truncate(preview.original_resources_len);
            self.next_gradient = preview.original_next_gradient;
            return false;
        }
        if let Some(node) = hole_node {
            let pos = preview.item + 1;
            self.items.insert(
                pos,
                Item::placed(node, transform),
            );
            preview.hole = Some(pos);
        }
        true
    }

    pub(crate) fn restore_fill_preview(&mut self, preview: FillPreview) {
        if let Some(hole) = preview.hole
            && hole < self.items.len()
        {
            self.items.remove(hole);
        }
        if let Some(slot) = self.items.get_mut(preview.item) {
            *slot = preview.original_item;
        }
        self.resources.truncate(preview.original_resources_len);
        self.next_gradient = preview.original_next_gradient;
    }

    /// Fill at `point` and return the index of the item whose pixels changed (the item containing
    /// an inserted hole owner or the recoloured item), if any.
    pub fn fill_at(
        &mut self,
        point: Point,
        paint: Paint,
        tolerance: f64,
        target: Option<usize>,
    ) -> Option<usize> {
        let original_resource_count = self.resources.len();
        let original_gradient = self.next_gradient;
        let (color, opacity) = self.paint_parts(paint);
        let mut insert_hole: Option<(usize, Item)> = None;
        let mut matched = None;
        for (index, item) in self.items.iter_mut().enumerate().rev() {
            if target.is_some_and(|hit| index < hit) {
                break;
            }
            let transform = item.transform;
            if transform.determinant().abs() > 1e-9 {
                let local = transform.inverse() * point;
                let tol = tolerance / transform.determinant().abs().sqrt();
                // Avoid detaching every leaf above the hit. The read-only hover
                // predicate expects local coordinates, so keep the exact mutating
                // walk for groups and transformed elements.
                if !matches!(item.node.tag.as_str(), "g" | "a" | "svg" | "switch" | "text")
                    && item.node.affine() == Affine::IDENTITY
                    && !item.node.fill_hit_at(local, tol, InheritedStyle::default())
                {
                    continue;
                }
                let mut candidate = item.clone();
                match candidate.node.fill_at(
                    local,
                    tol,
                    &color,
                    opacity.as_deref(),
                    InheritedStyle::default(),
                ) {
                    FillOutcome::Hit => {
                        *item = candidate;
                        matched = Some(index);
                        break;
                    }
                    FillOutcome::InsertHole(hole_node) => {
                        insert_hole = Some((
                            index + 1,
                            Item::placed(hole_node, transform),
                        ));
                        matched = Some(index);
                        break;
                    }
                    FillOutcome::Miss => {}
                }
            }
            if target == Some(index) && item.node.tag == "text" {
                item.node.set_paint_attr("fill", &color, opacity.as_deref());
                matched = Some(index);
                break;
            }
        }
        if let Some((pos, hole_item)) = insert_hole {
            self.items.insert(pos, hole_item);
        }
        if matched.is_some() {
            self.prune_unused_resources();
        } else {
            self.resources.truncate(original_resource_count);
            self.next_gradient = original_gradient;
        }
        matched
    }

    pub(crate) fn apply_paint_preview(&mut self, selection: &[usize], property: &str, paint: Paint) {
        let (value, opacity) = self.paint_parts(paint);
        for &index in selection {
            if let Some(item) = self.items.get_mut(index) {
                item.node
                    .apply_paint_attr(property, &value, opacity.as_deref());
            }
        }
    }

    pub fn apply_paint(&mut self, selection: &[usize], property: &str, paint: Paint) {
        self.apply_paint_preview(selection, property, paint);
        self.prune_unused_resources();
    }

    pub fn apply_property(&mut self, selection: &[usize], property: &str, value: &str) {
        for &index in selection {
            if let Some(item) = self.items.get_mut(index) {
                item.node.apply_property(property, value);
            }
        }
    }

    pub fn set_outline_width(&mut self, indexes: &[usize], width: f64) {
        for &index in indexes {
            let Some(item) = self.items.get_mut(index) else {
                continue;
            };
            let transform = item.transform;
            item.node.set_outline_width(width, transform);
        }
    }

    pub fn group(&mut self, selection: &[usize]) -> Vec<usize> {
        let mut indices: Vec<usize> = selection
            .iter()
            .copied()
            .filter(|&i| i < self.items.len())
            .collect();
        indices.sort_unstable();
        indices.dedup();
        if indices.len() < 2 {
            return indices;
        }
        // Depth guard: keep grouped output within `MAX_SVG_DEPTH`, which usvg/resvg require
        // (see the cap's comment for the recursive dependency sites).
        let max_child_depth = indices
            .iter()
            .map(|&i| self.items[i].node.max_depth())
            .max()
            .unwrap_or(0);
        if max_child_depth + 1 > MAX_SVG_DEPTH {
            return indices;
        }
        let mut node = Element::new("g");
        for &index in &indices {
            node.push(self.items[index].element());
        }
        let at = indices[indices.len() - 1] + 1 - indices.len();
        self.delete(&indices);
        let at = at.min(self.items.len());
        self.items.insert(at, Item::new(node));
        vec![at]
    }

    pub fn is_group(&self, index: usize) -> bool {
        self.items
            .get(index)
            .is_some_and(|item| item.node.tag == "g")
    }

    pub fn ungroup(&mut self, selection: &[usize]) -> Vec<usize> {
        let mut selected = vec![];
        let previous = std::mem::take(&mut self.items);
        for (index, item) in previous.into_iter().enumerate() {
            let is_selected = selection.contains(&index);
            if is_selected && item.node.tag == "g" {
                let mut wrapper = item.node.clone();
                let children = std::mem::take(&mut wrapper.children);
                for child in children {
                    if let Content::Element(child) = child {
                        let mut node = child.with_transform(wrapper.affine());
                        node.inherit_from_group(&wrapper);
                        selected.push(self.items.len());
                        self.items.push(Item::placed(node, item.transform));
                    }
                }
            } else {
                if is_selected {
                    selected.push(self.items.len());
                }
                self.items.push(item);
            }
        }
        selected
    }

    pub fn order(&mut self, selection: &[usize], forward: bool, end: bool) -> Vec<usize> {
        let len = self.items.len();
        let valid: Vec<usize> = selection.iter().copied().filter(|&i| i < len).collect();
        if valid.is_empty() {
            return Vec::new();
        }
        let mut order: Vec<_> = (0..len).collect();
        if end {
            order.sort_by_key(|index| valid.contains(index) == forward);
        } else if forward {
            for i in (1..len).rev() {
                if valid.contains(&order[i - 1]) && !valid.contains(&order[i]) {
                    order.swap(i - 1, i);
                }
            }
        } else {
            for i in 1..len {
                if valid.contains(&order[i]) && !valid.contains(&order[i - 1]) {
                    order.swap(i - 1, i);
                }
            }
        }
        let old = std::mem::take(&mut self.items);
        let mut old = old.into_iter().map(Some).collect::<Vec<_>>();
        let selected = order
            .iter()
            .enumerate()
            .filter_map(|(i, index)| valid.contains(index).then_some(i))
            .collect();
        self.items = order
            .into_iter()
            .filter_map(|index| old[index].take())
            .collect();
        selected
    }

    fn is_single_boolean_container(&self, index: usize) -> bool {
        let Some(item) = self.items.get(index) else {
            return false;
        };
        if item.node.tag == "g" {
            return true;
        }
        let (node, _) = item.single_shape();
        node.tag == "path"
            && node
                .bezier_cached()
                .is_some_and(|(path, _)| geometry::split_subpaths(path).len() > 1)
    }

    pub(crate) fn boolean_blocker(&self, selection: &[usize]) -> Option<BooleanBlocker> {
        let mut indices: Vec<usize> = selection
            .iter()
            .copied()
            .filter(|&index| index < self.items.len())
            .collect();
        indices.sort_unstable();
        indices.dedup();
        if indices.is_empty() {
            return Some(BooleanBlocker::NeedSelection);
        }
        for &index in &indices {
            if !boolean_convertible(&self.items[index].node) {
                return Some(BooleanBlocker::NonPath);
            }
        }
        if indices.len() == 1 && !self.is_single_boolean_container(indices[0]) {
            return Some(BooleanBlocker::NeedSelection);
        }
        None
    }

    fn collect_boolean_shapes(
        &self,
        indices: &[usize],
    ) -> Result<Vec<BooleanShape>, BooleanBlocker> {
        let mut root_style = BooleanStyleState::default();
        root_style.apply(|name| root_attr_property(&self.root_attrs, name));
        let mut shapes = Vec::new();
        for &index in indices {
            let item = self.items.get(index).ok_or(BooleanBlocker::NeedSelection)?;
            collect_boolean_node(&item.node, item.transform, &root_style, &mut shapes)?;
        }
        if shapes.is_empty() {
            return Err(BooleanBlocker::NonPath);
        }
        Ok(shapes)
    }

    fn freeze_boolean_gradient(
        &mut self,
        paint: &str,
        source_world: Affine,
        source_bbox: Rect,
        frozen: &mut HashMap<String, String>,
    ) -> String {
        let Some(old_id) = paint_url_id(paint).map(str::to_owned) else {
            return paint.to_owned();
        };
        if let Some(new_id) = frozen.get(&old_id) {
            return replace_paint_url(paint, &old_id, new_id);
        }
        let Some(original) = resource_by_id(&self.resources, &old_id).cloned() else {
            return paint.to_owned();
        };
        let tag = original.tag.clone();
        if !matches!(tag.as_str(), "linearGradient" | "radialGradient") {
            return paint.to_owned();
        }
        let attrs = gradient_attr_map(&original, &self.resources);
        let attr = |name: &str| attrs.get(name).map(String::as_str);
        let units = attr("gradientUnits").unwrap_or("objectBoundingBox");
        let original_transform = attr("gradientTransform").map_or(Affine::IDENTITY, parse_svg_affine);
        let new_id = loop {
            let candidate = format!("rw_Paint_Gradient_{}", self.next_gradient);
            self.next_gradient += 1;
            if !self.resources.iter().any(|resource| resource.has_id(&candidate)) {
                break candidate;
            }
        };
        let mut node = original;
        node.set("id", &new_id);
        node.set("gradientUnits", "userSpaceOnUse");
        let world_transform = if units.eq_ignore_ascii_case("userSpaceOnUse") {
            source_world * original_transform
        } else {
            let coord = |name: &str, default: f64| {
                attr(name)
                    .and_then(|raw| parse_css_length(raw, 1.0))
                    .unwrap_or(default)
            };
            if tag == "linearGradient" {
                node.set("x1", format_num(coord("x1", 0.0)));
                node.set("y1", format_num(coord("y1", 0.0)));
                node.set("x2", format_num(coord("x2", 1.0)));
                node.set("y2", format_num(coord("y2", 0.0)));
            } else {
                let cx = coord("cx", 0.5);
                let cy = coord("cy", 0.5);
                let r = coord("r", 0.5);
                let fx = attr("fx")
                    .and_then(|raw| parse_css_length(raw, 1.0))
                    .unwrap_or(cx);
                let fy = attr("fy")
                    .and_then(|raw| parse_css_length(raw, 1.0))
                    .unwrap_or(cy);
                node.set("cx", format_num(cx));
                node.set("cy", format_num(cy));
                node.set("r", format_num(r));
                node.set("fx", format_num(fx));
                node.set("fy", format_num(fy));
            }
            let bbox_transform = Affine::translate((source_bbox.x0, source_bbox.y0))
                * Affine::scale_non_uniform(
                    source_bbox.width().max(1e-9),
                    source_bbox.height().max(1e-9),
                );
            source_world * bbox_transform * original_transform
        };
        node.set("gradientTransform", matrix(world_transform));
        self.resources.push(node);
        frozen.insert(old_id.clone(), new_id.clone());
        replace_paint_url(paint, &old_id, &new_id)
    }

    fn boolean_result_node(
        &mut self,
        path: &BezPath,
        source: &BooleanShape,
        frozen: &mut HashMap<String, String>,
    ) -> Element {
        let style = source.style.clone();
        let fill = style.resolved_fill();
        let fill = self.freeze_boolean_gradient(
            &fill,
            source.world,
            source.local_bbox,
            frozen,
        );
        let stroke = style.resolved_stroke();
        let stroke = self.freeze_boolean_gradient(
            &stroke,
            source.world,
            source.local_bbox,
            frozen,
        );
        let scale = source.world.determinant().abs().sqrt().max(1e-6);
        let mut node = Element::new("path");
        node.set("d", path.to_svg());
        let fill_opacity = ((style.fill_opacity - 1.0).abs() > 1e-6)
            .then(|| format_num(style.fill_opacity.clamp(0.0, 1.0)));
        node.set_paint_attr("fill", &fill, fill_opacity.as_deref());
        node.set("fill-rule", "nonzero");
        let stroke_opacity = ((style.stroke_opacity - 1.0).abs() > 1e-6)
            .then(|| format_num(style.stroke_opacity.clamp(0.0, 1.0)));
        node.set_paint_attr("stroke", &stroke, stroke_opacity.as_deref());
        let stroke_width = parse_css_length(&style.stroke_width, self.board.width())
            .unwrap_or(1.0)
            * scale;
        node.set("stroke-width", format_num(stroke_width.max(0.0)));
        if !style.stroke_linecap.eq_ignore_ascii_case("butt") {
            node.set("stroke-linecap", &style.stroke_linecap);
        }
        if !style.stroke_linejoin.eq_ignore_ascii_case("miter") {
            node.set("stroke-linejoin", &style.stroke_linejoin);
        }
        if let Some(limit) = style.stroke_miterlimit.trim().parse::<f64>().ok()
            && (limit - 4.0).abs() > 1e-6
        {
            node.set("stroke-miterlimit", format_num(limit));
        }
        if !style.stroke_dasharray.eq_ignore_ascii_case("none") {
            let scaled: Vec<String> = style
                .stroke_dasharray
                .split(|c: char| c == ',' || c.is_whitespace())
                .filter(|part| !part.is_empty())
                .filter_map(|part| {
                    parse_css_length(part, self.board.width())
                        .map(|value| format_num(value * scale))
                })
                .collect();
            if !scaled.is_empty() {
                node.set("stroke-dasharray", scaled.join(" "));
            } else {
                node.set("stroke-dasharray", &style.stroke_dasharray);
            }
        }
        if let Some(offset) =
            parse_css_length(&style.stroke_dashoffset, self.board.width())
            && offset.abs() * scale > 1e-9
        {
            node.set("stroke-dashoffset", format_num(offset * scale));
        }
        if (style.opacity - 1.0).abs() > 1e-6 {
            node.set("opacity", format_num(style.opacity.clamp(0.0, 1.0)));
        }
        node
    }

    /// Apply a pathfinder boolean operation to the selected top-level shapes and return the
    /// resulting selection. Nothing is mutated when the selection cannot be converted or the
    /// geometry engine fails.
    pub fn boolean(
        &mut self,
        selection: &[usize],
        op: geometry::BooleanOp,
    ) -> Result<Vec<usize>, BooleanBlocker> {
        if let Some(blocker) = self.boolean_blocker(selection) {
            return Err(blocker);
        }
        let mut indices: Vec<usize> = selection
            .iter()
            .copied()
            .filter(|&index| index < self.items.len())
            .collect();
        indices.sort_unstable();
        indices.dedup();
        let shapes = self.collect_boolean_shapes(&indices)?;
        let inputs: Vec<(BezPath, bool)> = shapes
            .iter()
            .map(|shape| (shape.world_path.clone(), shape.even_odd))
            .collect();
        let Some(mut result) = geometry::boolean_operation(&inputs, op) else {
            return Err(BooleanBlocker::NonPath);
        };
        if result.area().abs() < 1e-8 {
            result = BezPath::new();
        }
        let source_index = if op == geometry::BooleanOp::Subtract {
            indices[0]
        } else {
            *indices.last().unwrap_or(&indices[0])
        };
        let insertion = (0..source_index)
            .filter(|index| indices.binary_search(index).is_err())
            .count();
        let result_item = if result.elements().is_empty() {
            None
        } else {
            let source = if op == geometry::BooleanOp::Subtract {
                &shapes[0]
            } else {
                shapes.last().unwrap()
            };
            let mut frozen = HashMap::new();
            let node = self.boolean_result_node(&result, source, &mut frozen);
            Some(Item::new(node))
        };
        for &index in indices.iter().rev() {
            self.items.remove(index);
        }
        let mut new_selection = Vec::new();
        if let Some(item) = result_item {
            let at = insertion.min(self.items.len());
            self.items.insert(at, item);
            new_selection.push(at);
        }
        self.prune_unused_resources();
        Ok(new_selection)
    }

    pub fn delete(&mut self, selection: &[usize]) {
        let mut indices: Vec<usize> = selection
            .iter()
            .copied()
            .filter(|&i| i < self.items.len())
            .collect();
        indices.sort_unstable();
        indices.dedup();
        for index in indices.into_iter().rev() {
            self.items.remove(index);
        }
        self.prune_unused_resources();
    }

    pub fn erase(&mut self, eraser: &BezPath, selection: &[usize]) -> Option<Vec<usize>> {
        self.erase_with_bounds(eraser, selection, None)
    }

    /// [`Self::erase`] with the cached world-space visual bounds used as a broadphase, so an
    /// eraser stroke only checks items whose box can overlap it and leaves every other item
    /// untouched (moved instead of deep-cloned).
    pub(crate) fn erase_with_bounds(
        &mut self,
        eraser: &BezPath,
        selection: &[usize],
        item_visual_bounds: Option<&[Option<Rect>]>,
    ) -> Option<Vec<usize>> {
        let eraser_bounds = eraser.bounding_box();
        let run = |items: Vec<Item>, only: Option<&[usize]>| -> (Vec<Item>, Vec<usize>, bool) {
            let mut next = Vec::with_capacity(items.len());
            let mut next_selection = Vec::new();
            let mut changed = false;
            for (index, item) in items.into_iter().enumerate() {
                let targeted = only.is_none_or(|indices| indices.contains(&index));
                let transform = item.transform;
                let outside = item_visual_bounds
                    .and_then(|slice| slice.get(index).copied().flatten())
                    .is_some_and(|bounds| {
                        bounds.intersect(eraser_bounds).area() <= 0.0
                    });
                let selected = only.is_some_and(|indices| indices.contains(&index));
                if !targeted || outside || transform.determinant().abs() < f64::EPSILON {
                    if selected {
                        next_selection.push(next.len());
                    }
                    next.push(item);
                    continue;
                }
                if let Some((pieces, item_changed)) =
                    item.node
                        .erase(&(transform.inverse() * eraser), InheritedStyle::default())
                {
                    changed |= item_changed;
                    for node in pieces {
                        if only.is_some() {
                            next_selection.push(next.len());
                        }
                        next.push(Item::placed(node, transform));
                    }
                } else {
                    changed = true;
                }
            }
            (next, next_selection, changed)
        };
        if !selection.is_empty() {
            let items = std::mem::take(&mut self.items);
            let (next, next_selection, changed) = run(items, Some(selection));
            self.items = next;
            if changed {
                return Some(next_selection);
            }
        }
        let items = std::mem::take(&mut self.items);
        let (next, _, changed) = run(items, None);
        self.items = next;
        if changed { Some(Vec::new()) } else { None }
    }

    /// Merge a newly drawn brush stroke with overlapping same-color top-level brush paths
    /// (`reference/scratch-paint/src/helper/blob-tools/blob.js:195-244`) and return the index of
    /// the resulting item.
    pub fn merge_brush(&mut self, new_item_index: usize) -> usize {
        let Some(new_item) = self.items.get(new_item_index) else {
            return new_item_index;
        };
        if new_item.node.tag != "path" {
            return new_item_index;
        }
        let Some(new_fill) = new_item.node.property("fill").map(str::to_owned) else {
            return new_item_index;
        };
        if new_fill == "none" || new_fill.starts_with("url(") {
            return new_item_index;
        }
        let new_fill_opacity = new_item
            .node
            .property("fill-opacity")
            .unwrap_or("1")
            .to_owned();
        let has_no_stroke = |el: &Element| {
            el.property("stroke").is_none_or(|s| s == "none")
                || el
                    .property("stroke-width")
                    .and_then(|v| v.parse::<f64>().ok())
                    .is_some_and(|w| w <= 0.0)
        };
        if !has_no_stroke(&new_item.node) {
            return new_item_index;
        }
        let Some(mut merged_bez) = new_item.node.bezier() else {
            return new_item_index;
        };
        merged_bez.apply_affine(new_item.transform * new_item.node.affine());
        let mut merged_bbox = merged_bez.bounding_box();

        // Precompute cheap world AABBs from cached local geometry and materialize transformed
        // BezPaths lazily only when a candidate actually passes color and bbox filters.
        let world_bboxes: Vec<Option<Rect>> = self
            .items
            .iter()
            .map(|item| {
                if item.node.tag == "g" {
                    return None;
                }
                let (_, local_bbox) = item.node.bezier_cached()?;
                let world = item.transform * item.node.affine();
                Some(world.transform_rect_bbox(local_bbox))
            })
            .collect();
        let mut world_paths: Vec<Option<BezPath>> = vec![None; self.items.len()];
        fn get_world_path<'a>(
            idx: usize,
            items: &[Item],
            cache: &'a mut [Option<BezPath>],
        ) -> Option<&'a BezPath> {
            if cache[idx].is_none() {
                let item = &items[idx];
                if item.node.tag != "g" {
                    let mut bez = item.node.bezier()?;
                    bez.apply_affine(item.transform * item.node.affine());
                    cache[idx] = Some(bez);
                }
            }
            cache[idx].as_ref()
        }
        let bboxes_touch = |a: Rect, b: Rect| {
            !(a.x1 < b.x0 - 1.0 || b.x1 < a.x0 - 1.0 || a.y1 < b.y0 - 1.0 || b.y1 < a.y0 - 1.0)
        };

        let color_matches = |item: &Item| {
            item.node.tag == "path"
                && has_no_stroke(&item.node)
                && item
                    .node
                    .property("fill")
                    .is_some_and(|f| f.eq_ignore_ascii_case(&new_fill))
                && item.node.property("fill-opacity").unwrap_or("1") == new_fill_opacity
        };

        let mut absorbed = Vec::new();
        let mut target_z: Option<usize> = None;
        let mut i = new_item_index;
        while i > 0 {
            i -= 1;
            if !color_matches(&self.items[i]) {
                continue;
            }
            let Some(other_bbox) = world_bboxes[i] else {
                continue;
            };
            if !bboxes_touch(merged_bbox, other_bbox) {
                continue;
            }
            let Some(other_bez) = get_world_path(i, &self.items, &mut world_paths).cloned() else {
                continue;
            };
            if !geometry::paths_touch(&merged_bez, &other_bez) {
                continue;
            }
            // Z-order safety check: don't merge across an intervening different-colored overlapping item.
            let top_idx = target_z.unwrap_or(new_item_index);
            let mut occluded = false;
            for j in (i + 1)..top_idx {
                if absorbed.contains(&j) {
                    continue;
                }
                let Some(mid_bbox) = world_bboxes[j] else {
                    continue;
                };
                if !bboxes_touch(mid_bbox, other_bbox) {
                    continue;
                }
                if get_world_path(j, &self.items, &mut world_paths)
                    .is_some_and(|mid| geometry::paths_touch(mid, &other_bez))
                {
                    occluded = true;
                    break;
                }
            }
            if occluded {
                continue;
            }
            if let Some(united) = geometry::union(&merged_bez, &other_bez) {
                merged_bbox = united.bounding_box();
                merged_bez = united;
                if target_z.is_none() {
                    target_z = Some(i);
                }
                absorbed.push(i);
            }
        }

        if let Some(insert_z) = target_z {
            let mut merged_node = self.items[new_item_index].node.with_path(&merged_bez);
            merged_node.remove("transform");
            // Remove absorbed items + new_item_index, then insert merged item at insert_z (adjusted).
            let mut to_remove = absorbed;
            to_remove.push(new_item_index);
            to_remove.sort_unstable();
            to_remove.dedup();
            let shift_down = to_remove.iter().filter(|&&idx| idx < insert_z).count();
            for idx in to_remove.into_iter().rev() {
                self.items.remove(idx);
            }
            let pos = (insert_z - shift_down).min(self.items.len());
            self.items.insert(pos, Item::new(merged_node));
            pos
        } else {
            new_item_index
        }
    }

    pub fn anchors(&self, index: usize) -> Option<(BezPath, Affine)> {
        let (path, transform) = self.anchors_ref(index)?;
        Some((path.clone(), transform))
    }

    pub(crate) fn anchors_ref(&self, index: usize) -> Option<(&BezPath, Affine)> {
        let item = self.items.get(index)?;
        let (node, transform) = item.single_shape();
        let (path, _) = node.bezier_cached()?;
        Some((path, transform))
    }

    /// Resolve a `NodePath` to its leaf `Element`'s `BezPath` and accumulated world `Affine`.
    pub fn anchors_at(&self, path: &NodePath) -> Option<(BezPath, Affine)> {
        let (bez, transform) = self.anchors_at_ref(path)?;
        Some((bez.clone(), transform))
    }

    pub(crate) fn anchors_at_ref(&self, path: &NodePath) -> Option<(&BezPath, Affine)> {
        let (node, transform) = self.leaf_at(path)?;
        let (bez, _) = node.bezier_cached()?;
        Some((bez, transform))
    }

    pub fn leaf_bounds_outline(
        &self,
        tree: &dyn SceneSource,
        path: &NodePath,
    ) -> Option<(BezPath, Affine)> {
        let (node, world) = self.leaf_at(path)?;
        let bounds = placed_bounds(node, world, tree, path.top()?)?;
        Some((bounds.to_path(0.0), world))
    }

    /// Contours Paper.js strokes over a selected item's selection guide.
    ///
    /// `paper.Item#_drawSelection` (paper.js src/item/Item.js:4795-4825) calls the item's
    /// `_drawSelected` when `item.selected` is set, and `Path#_drawSelected`
    /// (src/path/PathItem.js:964-969) strokes the path's own segments. scratch-paint selects every
    /// leaf of a selected root item fully (helper/selection.js:79-115 `_setGroupSelection`), so each
    /// selected leaf path gets a contour; `paper.Path#_drawSelected` + `drawHandles` use
    /// `paper.settings.handleSize`, which the paint editor leaves at 0 (containers/paper-canvas.jsx:63-64),
    /// so only the contour is visible.
    pub fn selection_contours(&self, indices: &[usize]) -> Vec<(&BezPath, Affine)> {
        fn walk<'a>(
            node: &'a Element,
            transform: Affine,
            out: &mut Vec<(&'a BezPath, Affine)>,
        ) {
            if matches!(node.tag.as_str(), "g" | "a" | "svg" | "switch") {
                for child in &node.children {
                    if let Content::Element(child) = child
                        && !resource(&child.tag)
                    {
                        walk(child, transform * child.affine(), out);
                    }
                }
                return;
            }
            if node.tag == "text" {
                // `<text>` has no segments in paper either; its bounds box is drawn instead.
                return;
            }
            if let Some((path, _)) = node.bezier_cached() {
                out.push((path, transform));
            }
        }
        let mut out = Vec::new();
        for &index in indices {
            let Some(item) = self.items.get(index) else {
                continue;
            };
            walk(&item.node, item.transform * item.node.affine(), &mut out);
        }
        out
    }

    /// Indices of selected top-level items whose selection outline is their bounding box rather
    /// than a contour: `<text>` and `<image>`. paper.PointText has no `_drawSelected`
    /// (paper.js src/text/PointText.js), so `Item#_drawSelection` falls back to `_selectBounds`
    /// (src/item/Item.js:4774-4776), and a `Raster` is a bounds item too
    /// (scratch-paint helper/item.js `isBoundsItem`).
    pub fn bounds_only_selection(&self, indices: &[usize]) -> Vec<usize> {
        indices
            .iter()
            .copied()
            .filter(|&index| {
                let Some(item) = self.items.get(index) else {
                    return false;
                };
                let (node, _) = item.single_shape();
                matches!(node.tag.as_str(), "text" | "image")
            })
            .collect()
    }

    fn leaf_at(&self, path: &NodePath) -> Option<(&Element, Affine)> {
        let &top = path.0.first()?;
        let item = self.items.get(top)?;
        let mut node = &item.node;
        let mut transform = item.transform * node.affine();
        for &child_idx in &path.0[1..] {
            match node.children.get(child_idx)? {
                Content::Element(child) => {
                    node = child;
                    transform *= node.affine();
                }
                Content::Text(_) => return None,
            }
        }
        Some((node, transform))
    }

    /// Replace the leaf `Element` at `NodePath` with a `<path>` carrying `bez`.
    pub fn replace_path_at(&mut self, path: &NodePath, bez: &BezPath) {
        let Some(&top) = path.0.first() else {
            return;
        };
        let Some(item) = self.items.get_mut(top) else {
            return;
        };
        let mut node = &mut item.node;
        for &child_idx in &path.0[1..] {
            let Some(Content::Element(child)) = node.children.get_mut(child_idx) else {
                return;
            };
            node = child;
        }
        *node = node.with_path(bez);
    }

    /// Remove a leaf node at `NodePath` (deleting its enclosing item/group if empty).
    pub fn remove_node_at(&mut self, path: &NodePath) -> bool {
        let Some(&top) = path.0.first() else {
            return false;
        };
        if top >= self.items.len() {
            return false;
        }
        if path.0.len() == 1 {
            self.items.remove(top);
            return true;
        }
        fn remove_rec(parent: &mut Element, indices: &[usize]) -> bool {
            let Some(&idx) = indices.first() else {
                return false;
            };
            if indices.len() == 1 {
                if idx < parent.children.len() {
                    parent.children.remove(idx);
                    return true;
                }
                return false;
            }
            if let Some(Content::Element(child)) = parent.children.get_mut(idx) {
                let removed = remove_rec(child, &indices[1..]);
                if removed && child.children.is_empty() {
                    parent.children.remove(idx);
                }
                return removed;
            }
            false
        }
        let removed = remove_rec(&mut self.items[top].node, &path.0[1..]);
        if removed && self.items[top].node.children.is_empty() {
            self.items.remove(top);
        }
        removed
    }

    /// Subselect hit-test for Reshape mode: descends into `<g>` groups in reverse z-order to find
    /// the topmost leaf shape hit at `point`.
    pub fn hit_leaf(&self, tree: &dyn SceneSource, point: Point, tolerance: f64) -> Option<NodePath> {
        self.hit_leaf_with_bounds(tree, None, point, tolerance)
    }

    pub(crate) fn hit_leaf_with_bounds(
        &self,
        tree: &dyn SceneSource,
        item_visual_bounds: Option<&[Option<Rect>]>,
        point: Point,
        tolerance: f64,
    ) -> Option<NodePath> {
        HitTest {
            tree,
            item_visual_bounds,
            point,
            tolerance,
            segments: false,
        }
        .find(&self.items)
    }

    /// Collect all leaf shape `NodePath`s across the document (for Reshape Cmd+A & marquee).
    pub fn all_leaf_paths(&self) -> Vec<NodePath> {
        fn walk(node: &Element, prefix: &mut Vec<usize>, out: &mut Vec<NodePath>) {
            if matches!(node.tag.as_str(), "g" | "a" | "svg" | "switch") {
                for (i, child) in node.children.iter().enumerate() {
                    if let Content::Element(c) = child
                        && !resource(&c.tag)
                    {
                        prefix.push(i);
                        walk(c, prefix, out);
                        prefix.pop();
                    }
                }
            } else if node.bezier_cached().is_some() {
                out.push(NodePath(prefix.clone()));
            }
        }
        let mut out = Vec::new();
        let mut prefix = Vec::new();
        for (i, item) in self.items.iter().enumerate() {
            prefix.clear();
            prefix.push(i);
            walk(&item.node, &mut prefix, &mut out);
        }
        out
    }

    /// Return the default leaf `NodePath` for a top-level item if it wraps a single shape.
    pub fn single_leaf_path(&self, index: usize) -> Option<NodePath> {
        let item = self.items.get(index)?;
        let mut path = vec![index];
        let mut node = &item.node;
        loop {
            match node.children.as_slice() {
                [Content::Element(child)] if node.tag == "g" => {
                    path.push(0);
                    node = child;
                }
                _ => {
                    return node.bezier_cached().map(|_| NodePath(path));
                }
            }
        }
    }

    pub fn item_bounds(&self, tree: &dyn SceneSource, index: usize) -> Option<Rect> {
        self.items
            .get(index)?
            .text_bounds(tree, index)
            .or_else(|| geometry_bounds(tree, index))
    }

    pub(crate) fn item_bounds_indexed(
        &self,
        tree: &dyn SceneSource,
        bounds: &SceneBounds,
        index: usize,
    ) -> Option<Rect> {
        self.items
            .get(index)?
            .text_bounds(tree, index)
            .or_else(|| bounds.geometry.get(index).copied().flatten())
    }

    /// Partial-intersection marquee test matching Paper.js `_handleRectangularSelectionItems`:
    /// selects an item if ANY descendant path has a segment point inside `rect` OR intersects
    /// `rect`'s boundary, OR if a `<text>` descendant's bounds intersect `rect`.
    ///
    /// An `<image>` is a bounds item (scratch-paint `src/helper/item.js`). Its quad comes from
    /// `x`/`y`/`width`/`height` through the item transform, then the corner-inside-or-boundary
    /// test in scratch-paint `src/helper/selection.js` `_checkBoundsItem`. usvg 0.45's image
    /// `abs_bounding_box` is `rect.transform(parent.pre_concat(image_ts))` where `image_ts`
    /// already maps pixels onto that rectangle, so a non-zero origin is applied twice.
    pub fn item_intersects_marquee(&self, tree: &dyn SceneSource, index: usize, rect: Rect) -> bool {
        let Some(item) = self.items.get(index) else {
            return false;
        };
        fn walk(
            node: &Element,
            parent_transform: Affine,
            rect: Rect,
            tree: &dyn SceneSource,
            top_index: usize,
        ) -> bool {
            let world = parent_transform * node.affine();
            if matches!(node.tag.as_str(), "g" | "a" | "svg" | "switch") {
                return node.children.iter().any(|c| match c {
                    Content::Element(child) if !resource(&child.tag) => {
                        walk(child, world, rect, tree, top_index)
                    }
                    _ => false,
                });
            }
            if let Some(mut bez) = node.bezier() {
                bez.apply_affine(world);
                return geometry::path_intersects_rect(&bez, rect);
            }
            if node.tag == "image" {
                return image_quad_hits_marquee(node, world, rect);
            }
            if node.tag == "text" {
                let bounds = node
                    .is_point_text()
                    .then(|| point_text_bounds(node, tree, top_index))
                    .flatten()
                    .map(|bounds| world.transform_rect_bbox(bounds))
                    .or_else(|| geometry_bounds(tree, top_index));
                return bounds.is_some_and(|b| {
                    !(b.x1 < rect.x0 || b.x0 > rect.x1 || b.y1 < rect.y0 || b.y0 > rect.y1)
                });
            }
            false
        }
        walk(&item.node, item.transform, rect, tree, index)
    }

    pub fn open_path_info(&self, index: usize) -> Option<(BezPath, Affine, Point, Point, usize)> {
        let item = self.items.get(index)?;
        let (node, transform) = item.single_shape();
        match node.tag.as_str() {
            "path" | "line" | "polyline" => {}
            _ => return None,
        }
        let (path, _) = node.bezier_cached()?;
        let elements = path.elements();
        if elements.len() < 2
            || elements[1..]
                .iter()
                .any(|el| matches!(el, kurbo::PathEl::ClosePath | kurbo::PathEl::MoveTo(_)))
        {
            return None;
        }
        let first = geometry::endpoint(elements[0])?;
        let last = geometry::endpoint(elements[elements.len() - 1])?;
        let len = elements.len();
        Some((path.clone(), transform, transform * first, transform * last, len))
    }

    fn open_path_endpoints(&self, index: usize, point: Point, tolerance: f64) -> Option<(Point, Point)> {
        let item = self.items.get(index)?;
        let (node, transform) = item.single_shape();
        match node.tag.as_str() {
            "path" | "line" | "polyline" => {}
            _ => return None,
        }
        let (path, local_bbox) = node.bezier_cached()?;
        let world_bbox = transform.transform_rect_bbox(local_bbox).inflate(tolerance, tolerance);
        if !world_bbox.contains(point) {
            return None;
        }
        let elements = path.elements();
        if elements.len() < 2
            || elements[1..]
                .iter()
                .any(|el| matches!(el, kurbo::PathEl::ClosePath | kurbo::PathEl::MoveTo(_)))
        {
            return None;
        }
        let first = geometry::endpoint(elements[0])?;
        let last = geometry::endpoint(elements[elements.len() - 1])?;
        Some((transform * first, transform * last))
    }

    pub fn snap_endpoint(
        &self,
        point: Point,
        tolerance: f64,
        exclude_item: Option<usize>,
    ) -> Option<EndpointHit> {
        for index in (0..self.items.len()).rev() {
            if exclude_item == Some(index) {
                continue;
            }
            let Some((first, last)) = self.open_path_endpoints(index, point, tolerance) else {
                continue;
            };
            if first.distance(point) < tolerance {
                return Some(EndpointHit {
                    item: index,
                    is_first: true,
                    point: first,
                });
            }
            if last.distance(point) < tolerance {
                return Some(EndpointHit {
                    item: index,
                    is_first: false,
                    point: last,
                });
            }
        }
        None
    }

    pub fn replace_path(&mut self, index: usize, path: &BezPath) {
        if let Some(item) = self.items.get_mut(index) {
            let node = item.node.single_shape_mut();
            *node = node.with_path(path);
        }
    }

    pub fn copy(&self, selection: &[usize]) -> Self {
        let mut copy = Self {
            items: selection
                .iter()
                .filter_map(|&index| self.items.get(index).cloned())
                .collect(),
            board: self.board,
            resources: self.resources.clone(),
            root_attrs: self.root_attrs.clone(),
            next_gradient: self.next_gradient,
        };
        copy.prune_unused_resources();
        copy
    }

    pub fn paste(&mut self, clipboard: &Self, offset: Vec2) -> Vec<usize> {
        let range = self.items.len()..self.items.len() + clipboard.items.len();
        if self.resources != clipboard.resources
            || self.root_attrs != clipboard.root_attrs
            || clipboard.items.iter().any(|item| item.node.contains_ids())
        {
            // Scope copied IDs so their references resolve independently of the originals.
            let mut clipboard = clipboard.clone();
            let prefix = format!("rw_Paste_{}_", self.next_gradient);
            self.next_gradient += 1;
            let mut ids = Vec::new();
            for element in clipboard
                .resources
                .iter()
                .chain(clipboard.items.iter().map(|item| &item.node))
            {
                element.collect_ids(&mut ids);
            }
            for element in clipboard
                .resources
                .iter_mut()
                .chain(clipboard.items.iter_mut().map(|item| &mut item.node))
            {
                element.rewrite_ids(&ids, &prefix);
            }
            self.resources.extend(clipboard.resources);
            self.items
                .extend(clipboard.items.into_iter().map(|mut item| {
                    for (name, value) in &clipboard.root_attrs {
                        if matches!(
                            name.as_str(),
                            "style" | "fill" | "stroke" | "stroke-width" | "fill-rule"
                        ) && item.node.get(name).is_none()
                        {
                            item.node.set(name, value);
                        }
                    }
                    item.transform = Affine::translate(offset) * item.transform;
                    item
                }));
        } else {
            self.items
                .extend(clipboard.items.iter().cloned().map(|mut item| {
                    item.transform = Affine::translate(offset) * item.transform;
                    item
                }));
        }
        range.collect()
    }
}

impl Item {
    fn single_shape(&self) -> (&Element, Affine) {
        let mut node = &self.node;
        let mut transform = self.transform;
        loop {
            transform *= node.affine();
            match node.children.as_slice() {
                [Content::Element(child)] if node.tag == "g" => node = child,
                _ => return (node, transform),
            }
        }
    }
}

impl Element {
    fn single_shape_mut(&mut self) -> &mut Self {
        if self.tag != "g"
            || self.children.len() != 1
            || !matches!(self.children[0], Content::Element(_))
        {
            return self;
        }
        match &mut self.children[0] {
            Content::Element(child) => child.single_shape_mut(),
            _ => unreachable!(),
        }
    }

    fn has_id(&self, id: &str) -> bool {
        self.get("id") == Some(id)
            || self
                .children
                .iter()
                .any(|child| matches!(child, Content::Element(child) if child.has_id(id)))
    }

    fn contains_ids(&self) -> bool {
        self.get("id").is_some()
            || self
                .children
                .iter()
                .any(|child| matches!(child, Content::Element(child) if child.contains_ids()))
    }

    fn collect_ids(&self, ids: &mut Vec<String>) {
        if let Some(id) = self.get("id") {
            ids.push(id.into());
        }
        for child in &self.children {
            if let Content::Element(child) = child {
                child.collect_ids(ids);
            }
        }
    }

    fn rewrite_ids(&mut self, ids: &[String], prefix: &str) {
        for (name, value) in &mut self.attrs {
            if name == "id" {
                value.insert_str(0, prefix);
            } else {
                *value = prefixed_references(value, ids, prefix);
            }
        }
        for child in &mut self.children {
            match child {
                Content::Element(child) => child.rewrite_ids(ids, prefix),
                Content::Text(text) if self.tag == "style" => {
                    *text = prefixed_references(text, ids, prefix)
                }
                _ => {}
            }
        }
    }
}

fn prefixed_references(value: &str, ids: &[String], prefix: &str) -> String {
    if !value.contains('#') {
        return value.to_owned();
    }
    let mut value = value.to_owned();
    let mut positions = Vec::new();
    for id in ids {
        let mut search_start = 0;
        positions.clear();
        while let Some(rel) = value[search_start..].find('#') {
            let hash_idx = search_start + rel;
            let after_hash = hash_idx + 1;
            if let Some(rest) = value[after_hash..].strip_prefix(id.as_str())
                && !rest
                    .starts_with(|ch: char| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-'))
            {
                positions.push(after_hash);
            }
            search_start = after_hash;
        }
        for pos in positions.iter().rev().copied() {
            value.insert_str(pos, prefix);
        }
    }
    value
}

fn parse_paint_item_id(id: &str) -> Option<usize> {
    id.strip_prefix("rw_Paint_Item_")?.parse::<usize>().ok()
}

fn svg_node(tree: &usvg::Tree, index: usize) -> Option<&usvg::Node> {
    let children = tree.root().children();
    if let Some(node) = children.get(index)
        && parse_paint_item_id(node.id()) == Some(index)
    {
        return Some(node);
    }
    fn find(group: &usvg::Group, index: usize) -> Option<&usvg::Node> {
        for node in group.children() {
            if parse_paint_item_id(node.id()) == Some(index) {
                return Some(node);
            }
            if let usvg::Node::Group(child) = node
                && let Some(found) = find(child, index)
            {
                return Some(found);
            }
        }
        None
    }
    find(tree.root(), index)
}

#[derive(Clone, Debug, Default)]
pub(crate) struct SceneBounds {
    pub(crate) visual: Vec<Option<Rect>>,
    pub(crate) geometry: Vec<Option<Rect>>,
    pub(crate) artwork: Option<Rect>,
    pub(crate) supports_partial: bool,
}

fn collect_visual_bounds(tree: &usvg::Tree, item_count: usize) -> Vec<Option<Rect>> {
    let mut visual = vec![None; item_count];
    fn walk(group: &usvg::Group, visual: &mut [Option<Rect>]) {
        for node in group.children() {
            if let Some(index) = parse_paint_item_id(node.id())
                && index < visual.len()
            {
                visual[index] = node_bounds(node, true);
                continue;
            }
            if let usvg::Node::Group(child) = node {
                walk(child, visual);
            }
        }
    }
    walk(tree.root(), &mut visual);
    visual
}

pub(crate) fn compute_scene_bounds(tree: &usvg::Tree, item_count: usize) -> SceneBounds {
    #[cfg(test)]
    counters::FULL_BOUNDS.with(|c| c.set(c.get() + 1));
    let mut visual = vec![None; item_count];
    let mut geometry = vec![None; item_count];
    fn walk(
        group: &usvg::Group,
        visual: &mut [Option<Rect>],
        geometry: &mut [Option<Rect>],
    ) {
        for node in group.children() {
            if let Some(index) = parse_paint_item_id(node.id())
                && index < visual.len()
            {
                visual[index] = node_bounds(node, true);
                geometry[index] = node_bounds(node, false);
                continue;
            }
            if let usvg::Node::Group(child) = node {
                walk(child, visual, geometry);
            }
        }
    }
    walk(tree.root(), &mut visual, &mut geometry);
    let artwork = union_bounds(visual.iter().copied().flatten());
    let supports_partial = supports_partial_render(tree);
    SceneBounds {
        visual,
        geometry,
        artwork,
        supports_partial,
    }
}

/// Bounds for just the annotated items in a subset tree (`tree_for_indices`), without allocating
/// slot vectors proportional to the whole document on every drag update.
pub(crate) fn compute_bounds_for_indices(
    tree: &usvg::Tree,
    indices: &[usize],
) -> Vec<(Option<Rect>, Option<Rect>)> {
    let mut result = vec![(None, None); indices.len()];
    fn walk(
        group: &usvg::Group,
        indices: &[usize],
        result: &mut [(Option<Rect>, Option<Rect>)],
    ) {
        for node in group.children() {
            if let Some(index) = parse_paint_item_id(node.id()) {
                if let Some(slot) = indices.iter().position(|&wanted| wanted == index) {
                    result[slot] = (node_bounds(node, true), node_bounds(node, false));
                }
                continue;
            }
            if let usvg::Node::Group(child) = node {
                walk(child, indices, result);
            }
        }
    }
    walk(tree.root(), indices, &mut result);
    result
}

/// `x`/`y`/`width`/`height` mapped by `world`, tested like `_checkBoundsItem`: any corner inside
/// the marquee, or a marquee edge crossing the quad. A marquee strictly inside the quad misses.
fn image_quad_hits_marquee(node: &Element, world: Affine, rect: Rect) -> bool {
    let length = |key: &str| {
        node.get(key)
            .and_then(|value| parse_css_length(value, 0.0))
            .unwrap_or(0.0)
    };
    let (x, y, w, h) = (length("x"), length("y"), length("width"), length("height"));
    if !(w.is_finite() && h.is_finite() && w > 0.0 && h > 0.0) {
        return false;
    }
    let mut quad = BezPath::new();
    quad.move_to(world * Point::new(x, y));
    quad.line_to(world * Point::new(x + w, y));
    quad.line_to(world * Point::new(x + w, y + h));
    quad.line_to(world * Point::new(x, y + h));
    quad.close_path();
    geometry::path_intersects_rect(&quad, rect)
}

fn point_text_bounds(element: &Element, tree: &dyn SceneSource, index: usize) -> Option<Rect> {
    #[cfg(target_arch = "wasm32")]
    if let Some(width) = text_raster::measured_width(element) {
        return Some(text_raster::measured_bounds(element, width));
    }
    fn text_width(node: &usvg::Node) -> Option<f64> {
        match node {
            usvg::Node::Text(text) => Some(text.bounding_box().width().into()),
            usvg::Node::Group(group) => group.children().iter().find_map(text_width),
            _ => None,
        }
    }
    let width = text_width(tree.item_node(index)?)?;
    Some(text_raster::measured_bounds(element, width))
}

/// Stroke-inclusive visual bounding box (used for SVG export `width`/`height`/`viewBox`,
/// viewport fitting, and hit-test broadphase).
pub(crate) fn visual_bounds(tree: &dyn SceneSource, index: usize) -> Option<Rect> {
    node_bounds(tree.item_node(index)?, true)
}

/// Iterate annotated top-level items in one pass. Looking up every ID separately scans
/// the tree once per item.
pub(crate) fn artwork_bounds(tree: &usvg::Tree) -> Option<Rect> {
    union_bounds(tree.root().children().iter().filter_map(|node| node_bounds(node, true)))
}

/// Cropped rendering changes resvg's layer allocation limits. Keep the viewport-sized
/// render for SVGs with isolated groups (filters, masks, blend modes, etc.).
pub(crate) fn supports_partial_render(tree: &usvg::Tree) -> bool {
    fn simple_group(group: &usvg::Group) -> bool {
        !group.should_isolate() && group.children().iter().all(|node| match node {
            usvg::Node::Group(child) => simple_group(child),
            usvg::Node::Text(_) | usvg::Node::Image(_) => false,
            usvg::Node::Path(_) => true,
        })
    }
    simple_group(tree.root())
}

/// Stroke-free geometry bounding box (used for selection box handles, resize pivot/ratio math,
/// and `paint-snap` object bounds, matching Paper.js `item.bounds`).
pub(crate) fn geometry_bounds(tree: &dyn SceneSource, index: usize) -> Option<Rect> {
    node_bounds(tree.item_node(index)?, false)
}

fn node_bounds(node: &usvg::Node, include_stroke: bool) -> Option<Rect> {
    let bounds = match node {
        usvg::Node::Group(group) if include_stroke && !group.filters().is_empty() => {
            group.abs_layer_bounding_box().to_rect()
        }
        // usvg gives empty groups a fallback layer box at the origin. Visit children so
        // one empty path or group cannot expand the artwork bounds.
        usvg::Node::Group(group) => {
            return union_bounds(
                group.children().iter().filter_map(|child| node_bounds(child, include_stroke)),
            );
        }
        usvg::Node::Path(path) if !path.is_visible() => return None,
        usvg::Node::Image(image) if !image.is_visible() => return None,
        usvg::Node::Image(image) => {
            // scratch-paint helper/item.js:10-15 treats a raster as a bounds item.
            // usvg 0.45's cached image box applies the viewport origin and scale
            // twice. Transform the intrinsic image rectangle just as resvg does.
            let size = image.size();
            let t = image.abs_transform();
            let transform = Affine::new([t.sx, t.ky, t.kx, t.sy, t.tx, t.ty].map(f64::from));
            return Some(transform.transform_rect_bbox(Rect::new(
                0.0,
                0.0,
                f64::from(size.width()),
                f64::from(size.height()),
            )));
        }
        _ if include_stroke => node.abs_stroke_bounding_box(),
        _ => {
            // A stroked line can have zero geometric width or height.
            node.abs_stroke_bounding_box().to_non_zero_rect()?;
            node.abs_bounding_box()
        }
    };
    if include_stroke {
        bounds.to_non_zero_rect()?;
    }
    Some(Rect::new(
        bounds.left().into(),
        bounds.top().into(),
        bounds.right().into(),
        bounds.bottom().into(),
    ))
}

/// Alias kept for callers that need visual bounds (tests / export).
#[allow(dead_code)]
pub(crate) fn bounds(tree: &dyn SceneSource, index: usize) -> Option<Rect> {
    visual_bounds(tree, index)
}

pub(crate) fn union_bounds(mut it: impl Iterator<Item = Rect>) -> Option<Rect> {
    let first = it.next()?;
    Some(it.fold(first, |bounds, next| bounds.union(next)))
}

pub(crate) fn hit(
    tree: &dyn SceneSource,
    items: &[Item],
    point: Point,
    tolerance: f64,
) -> Option<usize> {
    hit_with_bounds(tree, None, items, point, tolerance)
}

pub(crate) fn hit_with_bounds(
    tree: &dyn SceneSource,
    item_visual_bounds: Option<&[Option<Rect>]>,
    items: &[Item],
    point: Point,
    tolerance: f64,
) -> Option<usize> {
    HitTest {
        tree,
        item_visual_bounds,
        point,
        tolerance,
        segments: true,
    }
    .find(items)?
    .top()
}

struct HitTest<'a> {
    tree: &'a dyn SceneSource,
    item_visual_bounds: Option<&'a [Option<Rect>]>,
    point: Point,
    tolerance: f64,
    segments: bool,
}

impl HitTest<'_> {
    fn find(&self, items: &[Item]) -> Option<NodePath> {
        let pad = self.tolerance + 2.0;
        for (index, item) in items.iter().enumerate().rev() {
            if let Some(bounds) = self
                .item_visual_bounds
                .and_then(|slice| slice.get(index).copied().flatten())
                && !bounds.inflate(pad, pad).contains(self.point)
            {
                continue;
            }
            let mut path = vec![index];
            if self.walk(&item.node, item.transform, InheritedStyle::default(), &mut path) {
                return Some(NodePath(path));
            }
        }
        None
    }

    fn walk(
        &self,
        node: &Element,
        parent_transform: Affine,
        inherited: InheritedStyle<'_>,
        path: &mut Vec<usize>,
    ) -> bool {
        let world = parent_transform * node.affine();
        if world.determinant() == 0.0 || node.property("display") == Some("none") {
            return false;
        }
        let style = inherited.resolve(node);
        if matches!(node.tag.as_str(), "g" | "a" | "svg" | "switch") {
            for (index, child) in node.children.iter().enumerate().rev() {
                if let Content::Element(child) = child
                    && !resource(&child.tag)
                {
                    path.push(index);
                    if self.walk(child, world, style, path) {
                        return true;
                    }
                    path.pop();
                }
            }
            return false;
        }
        if node.property("visibility") == Some("hidden") {
            return false;
        }

        let local = world.inverse() * self.point;
        let has_fill = style.fill != Some("none") && node.tag != "line";
        let Some((curve, local_bbox)) = node.bezier_cached() else {
            return (node.tag != "text" || has_fill)
                && placed_bounds(node, world, self.tree, path[0])
                    .is_some_and(|bounds| bounds.contains(local));
        };
        let stroke_radius = if style.stroke.is_some_and(|paint| paint != "none") {
            style.stroke_width.max(0.0) * 0.5
        } else {
            0.0
        };
        let [a, b, c, d, _, _] = world.as_coeffs();
        let bounds = world.transform_rect_bbox(local_bbox).inflate(
            self.tolerance + stroke_radius * a.hypot(c),
            self.tolerance + stroke_radius * b.hypot(d),
        );
        if !bounds.contains(self.point) {
            return false;
        }
        // scratch-paint select-tool.js getHitOptions and reshape-tool.js
        // getUnselectedAndFillHitOptions. Reshape handles selected anchors separately.
        let hits_segment = self.segments
            && curve
                .iter()
                .filter_map(geometry::endpoint)
                .any(|p| (world * p).distance(self.point) <= self.tolerance);
        let even_odd = style
            .fill_rule
            .is_some_and(|r| r.eq_ignore_ascii_case("evenodd"));
        hits_segment
            || geometry::hits_curve(curve, world, self.point, self.tolerance, stroke_radius)
            || (has_fill && geometry::contains_with_rule(curve, local, even_odd))
    }
}

fn placed_bounds(
    node: &Element,
    world: Affine,
    tree: &dyn SceneSource,
    index: usize,
) -> Option<Rect> {
    if node.tag == "image" {
        let length = |key: &str| node.get(key).and_then(|v| parse_css_length(v, 0.0));
        let x = length("x").unwrap_or(0.0);
        let y = length("y").unwrap_or(0.0);
        let (w, h) = (length("width")?, length("height")?);
        return (w > 0.0 && h > 0.0).then(|| Rect::new(x, y, x + w, y + h));
    }
    if node.tag != "text" {
        return None;
    }
    #[cfg(target_arch = "wasm32")]
    if node.is_point_text() && let Some(width) = text_raster::measured_width(node) {
        return Some(text_raster::measured_bounds(node, width));
    }

    fn find_text<'a>(
        node: &'a usvg::Node,
        world: Affine,
        content: &str,
        origin: [Option<f64>; 2],
    ) -> Option<&'a usvg::Text> {
        match node {
            usvg::Node::Group(group) => group.children().iter()
                .find_map(|child| find_text(child, world, content, origin)),
            usvg::Node::Text(text) => {
                let t = text.abs_transform();
                let coefficients = [t.sx, t.ky, t.kx, t.sy, t.tx, t.ty];
                let same_transform = world.as_coeffs().into_iter().zip(coefficients).all(
                    |(a, b)| (a - f64::from(b)).abs() <= 1e-5 * a.abs().max(1.0),
                );
                let chunk = text.chunks().first()?;
                let same_origin = origin.into_iter().zip([chunk.x(), chunk.y()]).all(
                    |(a, b)| a.zip(b).is_none_or(|(a, b)| (a - f64::from(b)).abs() <= 1e-3),
                );
                let same_content = text.chunks().iter().map(usvg::TextChunk::text)
                    .eq(content.lines());
                (same_transform && same_origin && same_content).then_some(text)
            }
            _ => None,
        }
    }

    let origin = ["x", "y"].map(|key| node.get(key).and_then(|v| parse_css_length(v, 0.0)));
    let (tree, annotation) = tree.item_tree(index)?;
    let root = svg_node(tree, annotation)?;
    let text = match node.get("id").and_then(|id| tree.node_by_id(id)) {
        Some(usvg::Node::Text(text)) => text,
        _ => find_text(root, world, &node.text_content(), origin)?,
    };
    let bounds = text.bounding_box();
    if node.is_point_text() {
        return Some(text_raster::measured_bounds(node, bounds.width().into()));
    }
    Some(Rect::new(
        bounds.left().into(),
        bounds.top().into(),
        bounds.right().into(),
        bounds.bottom().into(),
    ))
}

#[derive(Clone, Copy)]
pub(crate) struct SelectionStyle {
    pub fill: Option<Paint>,
    pub stroke: Option<Paint>,
    pub width: Option<f64>,
}

impl SelectionStyle {
    fn from_path(path: &usvg::Path) -> Self {
        let fill = path.fill().map_or(Paint::solid(None), |fill| {
            from_svg_paint(fill.paint(), fill.opacity().get())
        });
        let stroke = path.stroke().map_or(Paint::solid(None), |stroke| {
            from_svg_paint(stroke.paint(), stroke.opacity().get())
        });
        let transform = path.abs_transform();
        let scale = (transform.sx * transform.sy - transform.kx * transform.ky)
            .abs()
            .sqrt();
        let width = path
            .stroke()
            .map_or(0.0, |stroke| f64::from(stroke.width().get() * scale));
        Self {
            fill: Some(fill),
            stroke: Some(stroke),
            width: Some(width),
        }
    }

    fn merge(&mut self, next: Self) {
        if self.fill != next.fill {
            self.fill = None;
        }
        if self.stroke != next.stroke {
            self.stroke = None;
        }
        if self
            .width
            .zip(next.width)
            .is_none_or(|(a, b)| (a - b).abs() > 0.001)
        {
            self.width = None;
        }
    }
}

pub(crate) fn selection_style(tree: &dyn SceneSource, indices: &[usize]) -> Option<SelectionStyle> {
    fn collect(node: &usvg::Node, update: &mut impl FnMut(SelectionStyle)) {
        match node {
            usvg::Node::Path(path) => update(SelectionStyle::from_path(path)),
            usvg::Node::Group(group) => {
                for child in group.children() {
                    collect(child, update);
                }
            }
            usvg::Node::Text(text) => {
                for child in text.flattened().children() {
                    collect(child, update);
                }
            }
            // scratch-paint helper/style-path.js:437-483: a `paper.Raster` (an `<image>` here) has no
            // `fillColor`/`strokeColor`, so `getColorsFromSelection` reports `null` for both and a
            // stroke width of 0 (`itemStrokeColorString || itemStrokeColor2String` is falsy). Skipping
            // images left `style` empty for a raster-only selection, and `Editor::refresh_styles` then
            // kept the previous vector selection's colours in the Fill/Outline swatches instead of
            // showing Scratch Paint's no-fill swatches with width 0.
            usvg::Node::Image(_) => update(SelectionStyle {
                fill: Some(Paint::solid(None)),
                stroke: Some(Paint::solid(None)),
                width: Some(0.0),
            }),
        }
    }
    let mut style: Option<SelectionStyle> = None;
    for node in indices.iter().filter_map(|&index| tree.item_node(index)) {
        collect(node, &mut |next| {
            if let Some(style) = &mut style {
                style.merge(next);
            } else {
                style = Some(next);
            }
        });
    }
    style
}

fn from_svg_paint(paint: &usvg::Paint, opacity: f32) -> Paint {
    let color = |color: usvg::Color, alpha: f32| {
        let alpha = (alpha * opacity * 255.0).round() as u8;
        (alpha > 0)
            .then(|| Color32::from_rgba_unmultiplied(color.red, color.green, color.blue, alpha))
    };
    let stops = |stops: &[usvg::Stop]| {
        [stops.first(), stops.last()]
            .map(|stop| stop.and_then(|stop| color(stop.color(), stop.opacity().get())))
    };
    match paint {
        usvg::Paint::Color(rgb) => Paint::solid(color(*rgb, 1.0)),
        usvg::Paint::LinearGradient(gradient) => {
            let horizontal =
                (gradient.x2() - gradient.x1()).abs() >= (gradient.y2() - gradient.y1()).abs();
            Paint {
                colors: stops(gradient.stops()),
                gradient: if horizontal {
                    Gradient::Horizontal
                } else {
                    Gradient::Vertical
                },
            }
        }
        usvg::Paint::RadialGradient(gradient) => Paint {
            colors: stops(gradient.stops()),
            gradient: Gradient::Radial,
        },
        usvg::Paint::Pattern(_) => Paint::solid(None),
    }
}

pub(crate) fn render(
    tree: &dyn SceneSource,
    width: u32,
    height: u32,
    scale: f32,
    x: f32,
    y: f32,
) -> Option<tiny_skia::Pixmap> {
    let mut pixmap = tiny_skia::Pixmap::new(width, height)?;
    let transform = tiny_skia::Transform::from_scale(scale, scale).post_translate(x, y);
    tree.draw(transform, &mut pixmap.as_mut());
    Some(pixmap)
}

/// Rasterise a small standalone SVG document (guide icons such as the bounding box rotation
/// arrow) into `width`x`height` RGBA pixels. The caller caches the resulting texture.
pub(crate) fn rasterize_svg(svg: &str, width: u32, height: u32) -> Option<egui::ColorImage> {
    if width == 0 || height == 0 {
        return None;
    }
    let options = fonts::svg_options_with_crisp(&fonts::ProjectFonts::default(), true);
    let tree = usvg::Tree::from_str(svg, &options).ok()?;
    let mut pixmap = tiny_skia::Pixmap::new(width, height)?;
    let size = tree.size();
    let sx = width as f32 / size.width().max(f32::EPSILON);
    let sy = height as f32 / size.height().max(f32::EPSILON);
    resvg::render(
        &tree,
        tiny_skia::Transform::from_scale(sx, sy),
        &mut pixmap.as_mut(),
    );
    let pixels = pixmap
        .pixels()
        .iter()
        .map(|pixel| {
            let color = pixel.demultiply();
            Color32::from_rgba_unmultiplied(color.red(), color.green(), color.blue(), color.alpha())
        })
        .collect();
    Some(egui::ColorImage::new([width as usize, height as usize], pixels))
}

pub(crate) type Scene = Arc<RenderScene>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn moving_dangos_yellow_piece_exports_tight_bounds_and_keeps_the_pivot() {
        use crate::default_costume::{DANGO, ROTATION_CENTER};

        let mut vector = Vector::import(DANGO, ROTATION_CENTER, ARTBOARD).unwrap();
        let yellow = vector
            .items
            .iter_mut()
            .find(|item| item.node.get("fill") == Some("#ffd983"))
            .unwrap();
        // Delta measured in the TurboWarp audit SVG; paper-canvas.jsx:293 imports at 2x.
        yellow.apply_transform(Affine::translate((2.0 * 16.17658, 2.0 * 5.39219)));

        let tree = vector.tree().unwrap();
        let (svg, center) = vector.export(Some(&tree));
        let document = roxmltree::Document::parse(&svg).unwrap();
        let root = document.root_element();
        let size = ["width", "height"]
            .map(|attr| root.attribute(attr).unwrap().parse::<f64>().unwrap());
        let view_box = parse_view_box(root.attribute("viewBox").unwrap()).unwrap();
        assert_eq!(view_box, [0.0, 0.0, size[0], size[1]]);
        // Measured in 120-after-small-move-tw.sb3 from the audit.
        assert!((size[0] - 65.53276).abs() < 0.001, "size={size:?}");
        assert!((size[1] - 117.72954).abs() < 0.001, "size={size:?}");
        assert!(center.distance(ROTATION_CENTER) < 0.001, "center={center:?}");

        let reopened = Vector::import(&svg, center, ARTBOARD).unwrap();
        let reopened_tree = reopened.tree().unwrap();
        assert_eq!(reopened.items.len(), vector.items.len());
        let before = render(&tree, 480, 360, 0.5, 0.0, 0.0).unwrap();
        let after = render(&reopened_tree, 480, 360, 0.5, 0.0, 0.0).unwrap();
        assert_eq!(before.data(), after.data());
    }

    #[test]
    fn svg_round_trip_preserves_pixels_and_separate_items() {
        let source = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="-10 0 80 60">
          <defs><linearGradient id="stripe"><stop offset="0" stop-color="red"/><stop offset="1" stop-color="blue"/></linearGradient></defs>
          <path d="M0 0 C20 0 30 15 30 30 L0 30 Z" fill="url(#stripe)"/>
          <g transform="translate(20,10)"><circle cx="24" cy="24" r="10" fill="#12ab34"/></g>
        </svg>"##;
        let mut original = Vector::import(source, (12.0, 16.0).into(), ARTBOARD).unwrap();
        original.items[1].transform =
            Affine::translate(Vec2::new(7.0, -6.0)) * original.items[1].transform;
        let tree = original.tree().unwrap();
        let (svg, center) = original.export(Some(&tree));
        let round_trip = Vector::import(&svg, center, ARTBOARD).unwrap();
        assert_eq!(round_trip.items.len(), 2);
        assert!(round_trip.is_group(1));
        assert!(svg.contains("linearGradient"));
        assert!(svg.contains("C20 0 30 15"));
        let rerender = round_trip.tree().unwrap();
        let original = render(&tree, 300, 300, 1.0, -350.0, -220.0).unwrap();
        let round_trip = render(&rerender, 300, 300, 1.0, -350.0, -220.0).unwrap();
        assert!(
            round_trip.data() == original.data(),
            "reopened SVG changed the rendered pixels"
        );
    }

    #[test]
    fn deep_nested_svg_is_rejected_cleanly_at_max_depth() {
        let make = |n: usize| {
            format!(
                "<svg xmlns='http://www.w3.org/2000/svg' width='100' height='100'>{}<rect width='10' height='10'/>{}</svg>",
                "<g>".repeat(n),
                "</g>".repeat(n)
            )
        };
        assert!(Vector::import(&make(600), Point::ORIGIN, ARTBOARD).is_err());
        assert!(Vector::import(&make(2500), Point::ORIGIN, ARTBOARD).is_err());
        assert!(Vector::import(&make(120), Point::ORIGIN, ARTBOARD).is_ok());
        // The pre-parse scan rejects excessive depth without recursing into roxmltree.
        assert!(Vector::import(&make(50_000), Point::ORIGIN, ARTBOARD).is_err());
        // Boundary: 128 ancestors are allowed, 129 are rejected by the scan.
        let exact = |n: usize| {
            format!(
                "<svg xmlns='http://www.w3.org/2000/svg'>{}<rect width='10' height='10'/>{}</svg>",
                "<g>".repeat(n),
                "</g>".repeat(n)
            )
        };
        // `n` groups put the self-closing rect at depth `n + 1` (the svg root is depth 0).
        assert!(check_svg_depth(&exact(127), MAX_SVG_DEPTH).is_ok());
        assert!(check_svg_depth(&exact(128), MAX_SVG_DEPTH).is_err());
    }

    #[test]
    fn svg_depth_scan_ignores_quotes_comments_cdata_and_declarations() {
        let quoted = r##"<!DOCTYPE svg [<!ELEMENT svg ANY><!ENTITY note "a > b">]>
        <svg xmlns='http://www.w3.org/2000/svg' data-note="a > b > c">
            <!-- <g><g><g></g></g></g> -->
            <?pi <g><g> ?>
            <![CDATA[<g><g><g></g></g></g>]]>
            <rect width='10' height='10'/>
        </svg>"##;
        assert!(check_svg_depth(quoted, 2).is_ok());
        assert!(
            roxmltree::Document::parse_with_options(
                quoted,
                roxmltree::ParsingOptions {
                    allow_dtd: true,
                    ..Default::default()
                }
            )
            .is_ok()
        );
        // Quotes and doctype subsets must not hide real nested elements.
        let nested = r##"<!DOCTYPE svg [<!ELEMENT svg ANY>]><svg xmlns='http://www.w3.org/2000/svg' data-x=">"><g><g><rect/></g></g></svg>"##;
        assert!(check_svg_depth(nested, 2).is_err());
        assert!(check_svg_depth(nested, 3).is_ok());
    }

    #[test]
    fn scaled_viewbox_double_g_exports_162_with_viewbox_and_zero_drift() {
        let svg = r##"<svg version="1.1" xmlns="http://www.w3.org/2000/svg" width="200" height="200" viewBox="0 0 100 100"><g transform="translate(0,0)"><g><rect x="10" y="10" width="80" height="80" fill="#ff3333" stroke="#000000" stroke-width="1"/></g></g></svg>"##;
        let mut v = Vector::import(svg, (100.0, 100.0).into(), ARTBOARD).unwrap();
        assert_eq!(v.items.len(), 1);
        assert!(!v.is_group(0), "Scratch double-<g> wrapper should be unwrapped");
        let tree = v.tree().unwrap();
        let (out1, c1) = v.export(Some(&tree));
        assert!(out1.contains(r#"width="162" height="162""#), "out1={out1}");
        assert!(out1.contains(r#"viewBox="0,0,162,162""#), "out1={out1}");
        // Nudge 5 times and re-import/export -> 0 drift!
        let mut cur_svg = out1;
        let mut cur_c = c1;
        for _ in 0..5 {
            v = Vector::import(&cur_svg, cur_c, ARTBOARD).unwrap();
            v.items[0].apply_transform(Affine::translate((2.0, 0.0)));
            let t = v.tree().unwrap();
            let (next_svg, next_c) = v.export(Some(&t));
            assert!(next_svg.contains(r#"width="162" height="162""#), "next={next_svg}");
            cur_svg = next_svg;
            cur_c = next_c;
        }
    }

    #[test]
    fn css_length_units_convert_accurately() {
        assert!((parse_css_length("75pt", 480.0).unwrap() - 100.0).abs() < 1e-6);
        assert!((parse_css_length("1in", 480.0).unwrap() - 96.0).abs() < 1e-6);
        assert!((parse_css_length("50%", 480.0).unwrap() - 240.0).abs() < 1e-6);
        assert!((parse_css_length("50%", 360.0).unwrap() - 180.0).abs() < 1e-6);
    }

    #[test]
    fn xml_font_family_attribute_is_written_without_inline_style() {
        let mut v = Vector::default();
        v.items.push(Item::new(Element::text(
            ARTBOARD.center(),
            "Hello",
            "Sans Serif",
        )));
        v.apply_property(&[0], "font-family", "Pixel");
        let tree = v.tree().unwrap();
        let (svg, _) = v.export(Some(&tree));
        assert!(svg.contains(r#"font-family="Pixel""#), "svg={svg}");
        assert!(!svg.contains("style=\"font-family"), "svg={svg}");
    }

    #[test]
    fn ungroup_merges_parent_style_properties() {
        let svg = r##"<svg width="100" height="100"><g style="fill:#ff0000;stroke:#0000ff"><rect x="0" y="0" width="50" height="50" style="stroke-width:4"/></g></svg>"##;
        let mut v = Vector::import(svg, (50.0, 50.0).into(), ARTBOARD).unwrap();
        let sel = v.ungroup(&[0]);
        assert_eq!(sel, vec![0]);
        assert_eq!(v.items[0].node.property("fill"), Some("#ff0000"));
        assert_eq!(v.items[0].node.property("stroke"), Some("#0000ff"));
        assert_eq!(v.items[0].node.property("stroke-width"), Some("4"));
    }

    #[test]
    fn fill_hit_broadphase_skips_items_outside_cached_bounds() {
        let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360"><circle cx="240" cy="180" r="80" fill="#ff0000"/></svg>"##;
        let vector = Vector::import(svg, (240.0, 180.0).into(), ARTBOARD).unwrap();
        let point = ARTBOARD.center();
        assert_eq!(vector.fill_hit_at(point, 2.0), Some(0));
        // Missing bounds are treated conservatively (no pruning).
        let none = [None];
        assert_eq!(
            vector.fill_hit_at_with_bounds(point, 2.0, Some(&none)),
            Some(0)
        );
        let away = [Some(Rect::new(0.0, 0.0, 10.0, 10.0))];
        assert_eq!(
            vector.fill_hit_at_with_bounds(point, 2.0, Some(&away)),
            None
        );
        let around = [Some(Rect::new(
            point.x - 10.0,
            point.y - 10.0,
            point.x + 10.0,
            point.y + 10.0,
        ))];
        assert_eq!(
            vector.fill_hit_at_with_bounds(point, 2.0, Some(&around)),
            Some(0)
        );
    }

    #[test]
    fn fill_hit_broadphase_matches_unbounded_at_small_zoom() {
        let board = Rect::new(0.0, 0.0, 320.0, 240.0);
        let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" width="160" height="120"><path d="M20 20 L70 20" fill="none" stroke="#000000" stroke-width="10" stroke-linecap="round"/><rect x="50" y="45" width="60" height="45" fill="#cc3333" stroke="#000000" stroke-width="8"/><circle cx="110" cy="90" r="18" fill="#2244cc"/></svg>"##;
        let vector = Vector::import(svg, (80.0, 60.0).into(), board).unwrap();
        let tree = vector.tree().unwrap();
        let bounds = compute_scene_bounds(&tree, vector.items.len()).visual;
        for zoom in [1.0, 0.5, 0.333] {
            let tolerance = 2.0 / zoom;
            let mut y = 0.5;
            while y < 240.0 {
                let mut x = 0.5;
                while x < 320.0 {
                    let point = Point::new(x, y);
                    let unbounded = vector.fill_hit_at(point, tolerance);
                    let bounded =
                        vector.fill_hit_at_with_bounds(point, tolerance, Some(&bounds));
                    assert_eq!(
                        bounded, unbounded,
                        "zoom {zoom} at ({x}, {y}) tolerance {tolerance}"
                    );
                    x += 3.0;
                }
                y += 3.0;
            }
        }
    }

    #[test]
    fn evenodd_donut_hole_fill_inserts_hole_path_and_same_color_merges() {
        let svg = r##"<svg width="480" height="360" viewBox="0 0 480 360"><path fill="#ff0000" fill-rule="evenodd" d="M140,80 L300,80 L300,240 L140,240 Z M210,150 L270,150 L270,210 L210,210 Z"/></svg>"##;
        let mut v = Vector::import(svg, (240.0, 180.0).into(), ARTBOARD).unwrap();
        // Hole center in SVG is (240, 180) -> artboard center (480, 360)
        assert!(
            v.fill_at(
                ARTBOARD.center(),
                Paint::solid(Some(Color32::from_rgb(0, 0, 255))),
                2.0,
                None,
            )
            .is_some()
        );
        assert_eq!(v.items.len(), 2, "hole should become a new blue path");
        assert_eq!(v.items[0].node.property("fill"), Some("#ff0000"));
        assert_eq!(v.items[1].node.property("fill"), Some("#0000ff"));

        // Same-color fill removes hole
        let mut v2 = Vector::import(svg, (240.0, 180.0).into(), ARTBOARD).unwrap();
        assert!(
            v2.fill_at(
                ARTBOARD.center(),
                Paint::solid(Some(Color32::from_rgb(255, 0, 0))),
                2.0,
                None,
            )
            .is_some()
        );
        assert_eq!(v2.items.len(), 1);
        let bez = v2.items[0].node.bezier().unwrap();
        assert_eq!(geometry::split_subpaths(&bez).len(), 1);
    }

    #[test]
    fn svg11_opacity_attributes_avoid_8_digit_hex() {
        let mut v = Vector::default();
        let mut node = Element::path(&geometry::rectangle((0.0, 0.0).into(), (40.0, 40.0).into()));
        let (val, op) = v.paint_parts(Paint::solid(Some(Color32::from_rgba_unmultiplied(
            255, 0, 0, 128,
        ))));
        node.set_paint_attr("fill", &val, op.as_deref());
        v.items.push(Item::new(node));
        let tree = v.tree().unwrap();
        let (svg, _) = v.export(Some(&tree));
        assert!(svg.contains(r##"fill="#ff0000""##), "svg={svg}");
        assert!(svg.contains("fill-opacity="), "svg={svg}");
        assert!(!svg.contains("#ff000080"), "svg={svg}");
    }

    #[test]
    fn rect_rx_ne_ry_preserves_elliptical_radii() {
        let mut el = Element::new("rect");
        el.set("x", "10");
        el.set("y", "10");
        el.set("width", "120");
        el.set("height", "80");
        el.set("rx", "30");
        el.set("ry", "10");
        let bez = el.bezier().unwrap();
        // Top-left horizontal segment starts at x = 10 + 30 = 40, y = 10
        assert_eq!(geometry::endpoint(bez.elements()[0]).unwrap(), Point::new(40.0, 10.0));
        // Top-right curve ends at x = 130, y = 10 + 10 = 20
        assert_eq!(geometry::endpoint(bez.elements()[2]).unwrap(), Point::new(130.0, 20.0));
    }

    #[test]
    fn bounds_checks_never_panic_on_oob_indices() {
        let mut v = Vector::default();
        assert!(v.group(&[]).is_empty());
        assert!(v.group(&[999]).is_empty());
        assert!(!v.is_group(999));
        assert!(v.copy(&[999]).items.is_empty());
        v.set_outline_width(&[999], 2.0);
        v.delete(&[999]);
        assert!(v.order(&[999], true, false).is_empty());
    }

    #[test]
    fn transparent_bounds_preserve_padding_and_rotation_metadata() {
        let svg = "<svg width='60' height='50'><rect width='60' height='50' opacity='0'/><rect x='10' y='15' width='20' height='20'/></svg>";
        let vector = Vector::import(svg, (23.0, 17.0).into(), ARTBOARD).unwrap();
        let (svg, center) = vector.export(vector.tree().as_ref().ok());
        assert!(svg.contains(r#"width="60" height="50""#));
        assert!(svg.contains(r#"opacity="0""#));
        assert_eq!(center, Point::new(23.0, 17.0));
    }

    #[test]
    fn fill_edits_replace_svg_paint_and_opacity() {
        let source = "<svg><rect width='20' height='20' fill='blue' fill-opacity='0.25'/></svg>";
        let mut vector = Vector::import(source, Point::ORIGIN, ARTBOARD).unwrap();
        vector.apply_paint(
            &[0],
            "fill",
            Paint::solid(Some(Color32::from_rgba_unmultiplied(255, 0, 0, 128))),
        );
        let tree = vector.tree().unwrap();
        let pixmap = render(&tree, 41, 41, 1.0, -480.0, -360.0).unwrap();
        let color = pixmap.pixel(10, 10).unwrap().demultiply();
        assert_eq!(
            [color.red(), color.green(), color.blue(), color.alpha()],
            [255, 0, 0, 128]
        );
    }

    #[test]
    fn selection_reports_individual_and_mixed_svg_paints() {
        let svg = "<svg><rect width='10' height='10' fill='red' stroke='blue' stroke-width='3'/><rect x='10' width='10' height='10' fill='blue'/></svg>";
        let mut vector = Vector::import(svg, Point::ORIGIN, ARTBOARD).unwrap();
        let tree = vector.tree().unwrap();
        let first = selection_style(&tree, &[0]).unwrap();
        assert_eq!(first.fill, Some(Paint::solid(Some(Color32::RED))));
        assert_eq!(first.width, Some(6.0));
        let both = selection_style(&tree, &[0, 1]).unwrap();
        assert_eq!(both.fill, None);
        assert_eq!(both.width, None);

        vector.set_outline_width(&[0], 4.0);
        let tree = vector.tree().unwrap();
        assert_eq!(selection_style(&tree, &[0]).unwrap().width, Some(4.0));
    }

    #[test]
    fn hit_test_follows_item_transform_and_layer_order() {
        let mut vector = Vector::default();
        for x in [0.0, 10.0] {
            let mut node =
                Element::path(&geometry::rectangle((0.0, 0.0).into(), (40.0, 50.0).into()));
            node.set("fill", "#0055ff");
            vector.items.push(Item::placed(node, Affine::translate(Vec2::new(x + 300.0, 150.0))));
        }
        let tree = vector.tree().unwrap();
        assert_eq!(
            hit(&tree, &vector.items, (305.0, 170.0).into(), 1.0),
            Some(0)
        );
        assert_eq!(
            hit(&tree, &vector.items, (325.0, 170.0).into(), 1.0),
            Some(1)
        );
        assert_eq!(hit(&tree, &vector.items, (400.0, 170.0).into(), 1.0), None);
        assert_eq!(vector.order(&[0], true, false), vec![1]);
        let tree = vector.tree().unwrap();
        assert_eq!(
            hit(&tree, &vector.items, (305.0, 170.0).into(), 1.0),
            Some(1)
        );
    }

    #[test]
    fn select_hits_thin_stroke_at_its_geometric_tolerance() {
        let mut vector = Vector::default();
        let mut path = BezPath::new();
        path.move_to((290.0, 150.125));
        path.curve_to((305.0, 150.125), (325.0, 150.125), (340.0, 150.125));
        let mut node = Element::path(&path);
        node.set("fill", "none");
        node.set("stroke", "#000000");
        node.set("stroke-width", "0.02");
        vector.items.push(Item::new(node));
        let tree = vector.tree().unwrap();
        assert_eq!(hit(&tree, &vector.items, (315.0, 148.12).into(), 2.0), Some(0));
        assert_eq!(hit(&tree, &vector.items, (315.0, 148.11).into(), 2.0), None);
    }

    #[test]
    fn reshape_curve_tolerance_uses_project_space() {
        let mut vector = Vector::default();
        let mut path = BezPath::new();
        path.move_to((0.0, 0.0));
        path.line_to((20.0, 0.0));
        let mut node = Element::path(&path);
        node.set("fill", "none");
        let world = Affine::scale_non_uniform(10.0, 0.25);
        vector.items.push(Item::placed(node, world));
        let tree = vector.tree().unwrap();
        for (distance, expected) in [(6.0, true), (6.5, false)] {
            let point = Point::new(100.0, distance);
            assert_eq!(vector.hit_leaf(&tree, point, 6.25).is_some(), expected);
            assert_eq!(
                geometry::insert_point_on_curve(&path, world, point, 6.25).is_some(),
                expected
            );
        }
    }

    #[test]
    fn reshape_hover_hits_image_quad() {
        let mut vector = Vector::default();
        let mut image = Element::new("image");
        image.set("x", "20");
        image.set("y", "30");
        image.set("width", "40");
        image.set("height", "10");
        let world = Affine::translate((100.0, 120.0)) * Affine::rotate(std::f64::consts::FRAC_PI_4);
        vector.items.push(Item::placed(image, world));
        let tree = vector.tree().unwrap();
        let inside = world * Point::new(40.0, 35.0);
        let outside = world * Point::new(40.0, 45.0);
        assert_eq!(vector.hit_leaf(&tree, inside, 6.25), Some(NodePath(vec![0])));
        assert_eq!(vector.hit_leaf(&tree, outside, 6.25), None);
    }

    #[test]
    fn bitmap_conversion_embeds_a_raster_and_round_trips() {
        use crate::bitmap::Bitmap;
        let mut bitmap = Bitmap::default();
        bitmap.brush(&[ARTBOARD.center()], 10.0, Some(Color32::RED), false);
        let (url, _, rect) = bitmap.export().unwrap();
        let mut vector = Vector::default();
        vector.items.push(Vector::raster_item(&url, rect));
        let tree = vector.tree().unwrap();
        let (svg, pivot) = vector.export(Some(&tree));
        let loaded = Vector::import(&svg, pivot, ARTBOARD)
            .unwrap()
            .tree()
            .unwrap();
        let pixmap = render(&loaded, 960, 720, 1.0, 0.0, 0.0).unwrap();
        assert!(
            Bitmap::from_pixmap(pixmap).pixels() == bitmap.pixels(),
            "embedded PNG changed the rendered pixels"
        );
    }

    #[test]
    fn erasing_inherited_stroked_group_and_splitting_shapes_works() {
        let svg = r#"<svg width="100" height="100">
            <g fill="none" stroke="black" stroke-width="6">
                <line x1="10" y1="50" x2="90" y2="50"/>
            </g>
            <rect x="10" y="10" width="80" height="20" fill="red"/>
        </svg>"#;
        let mut vector = Vector::import(svg, (50.0, 50.0).into(), ARTBOARD).unwrap();
        // Cut vertically down the middle of the artboard.
        let eraser = geometry::rectangle(
            (ARTBOARD.center().x - 10.0, 0.0).into(),
            (ARTBOARD.center().x + 10.0, 720.0).into(),
        );
        let erased = vector.erase(&eraser, &[]);
        assert!(erased.is_some());
        // The rectangle splits into 2 top-level items plus the group with 2 split stroke halves.
        assert_eq!(vector.items.len(), 3);
    }

    #[test]
    fn scratch_font_names_resolve_and_render_text() {
        for family in fonts::FAMILIES {
            let mut vector = Vector::default();
            vector.items.push(Item::new(Element::text(
                ARTBOARD.center(),
                "Scratch & Rust",
                family,
            )));
            let tree = vector.tree().unwrap();
            assert!(tree.has_text_nodes(), "{family}");
            assert!(bounds(&tree, 0).is_some(), "{family}");
        }
    }

    #[test]
    fn reshape_subselect_inside_group_leaves_group_and_sibling_untouched() {
        let grouped_svg = r##"<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360">
            <rect x="4" y="4" width="2" height="2" fill="#cccccc"/>
            <rect x="474" y="354" width="2" height="2" fill="#cccccc"/>
            <g>
                <rect x="120" y="100" width="110" height="120" fill="#9966ff" stroke="#000000" stroke-width="4"/>
                <circle cx="310" cy="160" r="55" fill="#ff9900" stroke="#000000" stroke-width="4"/>
            </g>
        </svg>"##;
        let mut vector = Vector::import(grouped_svg, (240.0, 180.0).into(), ARTBOARD).unwrap();
        // Click purple rect interior at SVG (175, 160) -> 2x artboard (350, 320)
        let leaf = vector
            .hit_leaf(&vector.tree().unwrap(), Point::new(350.0, 320.0), 12.5)
            .unwrap();
        assert_eq!(leaf, NodePath(vec![2, 0]));

        // Drag top-left corner (120, 100) by (-30, -30) in SVG units
        let (bez, tr) = vector.anchors_at(&leaf).unwrap();
        let inv = tr.inverse();
        let local_delta = inv * Point::new(-60.0, -60.0) - inv * Point::ORIGIN;
        let moved = geometry::move_points(&bez, &[0], local_delta);
        vector.replace_path_at(&leaf, &moved);

        let tree = vector.tree().unwrap();
        let (exported, center) = vector.export(Some(&tree));
        assert!(
            exported.contains("<g><path "),
            "unmoved <g> must not gain a synthetic transform matrix: {exported}"
        );
        assert!(
            exported.contains(r##"<circle cx="310" cy="160" r="55" fill="#ff9900""##),
            "sibling circle inside <g> must remain untouched: {exported}"
        );
        assert!(
            exported.contains("M90,70 "),
            "purple rect top-left corner should move to (90,70): {exported}"
        );
        assert!(
            exported.contains("L230,220 "),
            "purple rect bottom-right corner should stay at (230,220): {exported}"
        );
        assert!(
            exported.contains(r#"viewBox="0,0,472,352""#),
            "viewBox should be relative to the crop origin: {exported}"
        );
        assert_eq!(center, Point::new(236.0, 176.0));

        // Round-trip re-import must render pixel-identically with zero drift!
        let round_trip = Vector::import(&exported, center, ARTBOARD).unwrap();
        let rerender = round_trip.tree().unwrap();
        let before_px = render(&tree, 480, 360, 0.5, 0.0, 0.0).unwrap();
        let after_px = render(&rerender, 480, 360, 0.5, 0.0, 0.0).unwrap();
        assert_eq!(before_px.data(), after_px.data(), "group viewBox export must round-trip with zero drift");
    }

    /// 1×1 PNG. Display size equals the pixel size so usvg 0.45's doubled origin is (2x, 2y).
    const PIXEL_PNG: &str = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

    fn image_vector(rect: Rect, transform: Affine) -> (Vector, usvg::Tree) {
        let mut vector = Vector::default();
        let mut item = Vector::raster_item(PIXEL_PNG, rect);
        item.transform = transform;
        vector.items.push(item);
        let tree = vector.tree().expect("image document");
        (vector, tree)
    }

    #[test]
    fn scaled_raster_selection_and_visual_bounds_match_its_placement() {
        let rect = Rect::new(10.0, 20.0, 30.0, 40.0);
        let transform = Affine::translate(Vec2::new(11.0, 17.0)) * Affine::scale(2.0);
        let (vector, tree) = image_vector(rect, transform);
        let expected = Rect::new(31.0, 57.0, 71.0, 97.0);
        assert_eq!(vector.item_bounds(&tree, 0), Some(expected));
        assert_eq!(visual_bounds(&tree, 0), Some(expected));
    }

    #[test]
    fn marquee_selects_image_at_nonzero_origin_not_usvg_doubled_box() {
        // Placed at (10, 20) size 1×1. usvg reports (20, 40) size 1×1.
        let (vector, tree) = image_vector(Rect::new(10.0, 20.0, 11.0, 21.0), Affine::IDENTITY);
        let hits = |rect: Rect| vector.item_intersects_marquee(&tree, 0, rect);
        // Corner (11, 20) only: partial overlap of the placed quad.
        assert!(hits(Rect::new(10.5, 19.5, 11.5, 20.5)));
        // Whole placed quad.
        assert!(hits(Rect::new(9.5, 19.5, 11.5, 21.5)));
        // The doubled-origin box usvg would have used, and a clear miss.
        assert!(!hits(Rect::new(20.2, 40.2, 20.8, 40.8)));
        assert!(!hits(Rect::new(0.0, 0.0, 5.0, 5.0)));
        // Strictly inside the quad: no corner inside and no boundary crossing.
        assert!(!hits(Rect::new(10.2, 20.2, 10.8, 20.8)));
    }

    /// scratch-paint helper/style-path.js:437-500: a `paper.Raster` has no `fillColor`/`strokeColor`,
    /// so a raster-only selection reports `null` fill, `null` stroke and width 0 (no-fill swatches).
    #[test]
    fn raster_selection_reports_no_fill_and_no_outline() {
        let (_, tree) = image_vector(Rect::new(10.0, 20.0, 30.0, 40.0), Affine::IDENTITY);
        let style = selection_style(&tree, &[0]).expect("raster selection style");
        assert_eq!(style.fill, Some(Paint::solid(None)));
        assert_eq!(style.stroke, Some(Paint::solid(None)));
        assert_eq!(style.width, Some(0.0));
    }

    #[test]
    fn marquee_selects_rotated_scaled_image_by_transformed_quad() {
        // Local rect (10, 20) size 10×10, scale 2 then +90° (y-down clockwise):
        // (10,20)->(-40,20), (20,20)->(-40,40), (20,30)->(-60,40), (10,30)->(-60,20).
        let transform = Affine::rotate(std::f64::consts::FRAC_PI_2) * Affine::scale(2.0);
        let (vector, tree) = image_vector(Rect::new(10.0, 20.0, 20.0, 30.0), transform);
        let hits = |rect: Rect| vector.item_intersects_marquee(&tree, 0, rect);
        // Corner (-60, 20).
        assert!(hits(Rect::new(-61.0, 19.0, -59.0, 21.0)));
        // Crosses the edge x=-40, y=20..40, without containing a corner.
        assert!(hits(Rect::new(-41.0, 25.0, -39.0, 28.0)));
        // Untransformed x/y box, and a marquee strictly inside the quad.
        assert!(!hits(Rect::new(10.0, 20.0, 20.0, 30.0)));
        assert!(!hits(Rect::new(-50.0, 28.0, -45.0, 32.0)));
        assert!(!hits(Rect::new(0.0, 0.0, 5.0, 5.0)));
    }

    fn grid_svg(count: usize) -> String {
        let mut svg =
            String::from("<svg xmlns='http://www.w3.org/2000/svg' width='480' height='360' viewBox='0 0 480 360'>");
        for i in 0..count {
            let x = (i % 20) * 23 + 2;
            let y = (i / 20) * 23 + 2;
            svg.push_str(&format!(
                "<rect x='{x}' y='{y}' width='18' height='18' fill='#cc3333'/>"
            ));
        }
        svg.push_str("</svg>");
        svg
    }

    #[test]
    fn prune_and_export_skip_item_scans_without_prunable_gradients() {
        let mut vector = Vector::import(&grid_svg(40), (240.0, 180.0).into(), ARTBOARD).unwrap();
        let tree = vector.tree().unwrap();
        counters::reset();
        vector.prune_unused_resources();
        assert_eq!(
            counters::resource_scans(),
            0,
            "no gradient can be pruned, so item attributes need no scan"
        );
        let (_svg, _center) = vector.export(Some(&tree));
        assert_eq!(
            counters::resource_scans(),
            0,
            "export needs no used-resource set when no gradient can be filtered"
        );

        let with_gradient = r##"<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360">
            <defs><linearGradient id="g"><stop offset="0" stop-color="red"/><stop offset="1" stop-color="blue"/></linearGradient></defs>
            <rect x="10" y="10" width="20" height="20" fill="url(#g)"/>
        </svg>"##;
        let mut vector = Vector::import(with_gradient, (240.0, 180.0).into(), ARTBOARD).unwrap();
        vector.apply_paint(
            &[0],
            "fill",
            Paint {
                colors: [Some(Color32::RED), Some(Color32::BLUE)],
                gradient: Gradient::Horizontal,
            },
        );
        let tree = vector.tree().unwrap();
        counters::reset();
        vector.prune_unused_resources();
        assert!(counters::resource_scans() > 0);
        counters::reset();
        let (svg, _) = vector.export(Some(&tree));
        assert!(counters::resource_scans() > 0);
        assert!(svg.contains("linearGradient"));
    }

    #[test]
    fn copy_clones_only_the_selected_items() {
        let vector = Vector::import(&grid_svg(40), (240.0, 180.0).into(), ARTBOARD).unwrap();
        counters::reset();
        let copy = vector.copy(&[3]);
        assert_eq!(copy.items.len(), 1);
        assert_eq!(counters::vector_clones(), 0);
        assert_eq!(counters::resource_scans(), 0);
    }

    #[test]
    fn fill_uses_cached_geometry_without_cloning_the_path() {
        let svg = "<svg xmlns='http://www.w3.org/2000/svg' width='480' height='360'><rect x='10' y='10' width='60' height='60' fill='#ff0000'/></svg>";
        let mut vector = Vector::import(svg, (240.0, 180.0).into(), ARTBOARD).unwrap();
        counters::reset();
        assert!(
            vector
                .fill_at(
                    Point::new(40.0, 40.0),
                    Paint::solid(Some(Color32::from_rgb(0, 0, 255))),
                    2.0,
                    Some(0),
                )
                .is_some()
        );
        assert_eq!(
            counters::bezier_clones(),
            0,
            "fill_at should borrow the cached BezPath instead of cloning it"
        );
    }

    #[test]
    fn erase_broadphase_checks_only_overlapping_items_and_moves_the_rest() {
        let mut vector = Vector::import(&grid_svg(200), (240.0, 180.0).into(), ARTBOARD).unwrap();
        let tree = vector.tree().unwrap();
        let bounds = compute_scene_bounds(&tree, vector.items.len()).visual;
        let fill_ptr = vector.items[5].node.get_pub("fill").unwrap().as_ptr();
        counters::reset();
        let miss = geometry::brush(&[Point::new(-500.0, -500.0)], 4.0);
        assert!(
            vector
                .erase_with_bounds(&miss, &[], Some(&bounds))
                .is_none()
        );
        assert_eq!(counters::erase_checks(), 0);
        assert_eq!(
            vector.items[5].node.get_pub("fill").unwrap().as_ptr(),
            fill_ptr,
            "unaffected items must be moved, not deep-cloned"
        );

        counters::reset();
        // The first grid rect is at (2, 2)..(20, 20) in SVG, doubled to (4, 4)..(40, 40) on the board.
        let eraser = geometry::brush(&[Point::new(22.0, 22.0)], 4.0);
        assert!(
            vector
                .erase_with_bounds(&eraser, &[], Some(&bounds))
                .is_some()
        );
        assert_eq!(
            counters::erase_checks(),
            1,
            "only the intersecting item should enter Element::erase"
        );
    }

    #[test]
    #[ignore = "run separately on CI to report edit phase timings"]
    fn paint_scene_phases() {
        use std::time::Instant;

        let fonts = fonts::ProjectFonts::default();
        for count in [100, 1000, 5000] {
            let mut svg = String::from("<svg xmlns='http://www.w3.org/2000/svg' width='480' height='360'>");
            for i in 0..count {
                svg.push_str(&format!(
                    "<rect x='{}' y='{}' width='4' height='6' fill='#cc3333'/>",
                    (i % 96) * 5, (i / 96) * 6,
                ));
            }
            svg.push_str("</svg>");
            let mut vector = Vector::import(&svg, (240.0, 180.0).into(), ARTBOARD).unwrap();
            assert_eq!(vector.items.len(), count);
            let mut times = [Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new()];
            for sample in 0..6 {
                vector.items[count / 2].transform *= Affine::translate((0.25, 0.0));
                let start = Instant::now();
                let svg = vector.svg(
                    Point::ORIGIN, [vector.board.width(), vector.board.height()],
                    Affine::IDENTITY, true, false, Some((&fonts, None)),
                );
                let written = Instant::now();
                let xml = parse_svg_with_depth_limit(&svg, MAX_SVG_DEPTH + 4).unwrap();
                let parsed = Instant::now();
                let tree = usvg::Tree::from_xmltree(&xml, &fonts::svg_options_with_crisp(&fonts, false)).unwrap();
                let converted = Instant::now();
                let bounds = compute_scene_bounds(&tree, count);
                let bounded = Instant::now();
                let pixels = render(&tree, 960, 720, 1.0, 0.0, 0.0).unwrap();
                let rendered = Instant::now();
                std::hint::black_box((&bounds, &pixels));
                if sample != 0 {
                    let marks = [start, written, parsed, converted, bounded, rendered];
                    for (times, pair) in times.iter_mut().zip(marks.windows(2)) {
                        times.push((pair[1] - pair[0]).as_micros());
                    }
                }
            }
            let medians = times.map(|mut samples| {
                samples.sort_unstable();
                samples[2]
            });
            println!("paint {count} items, median us [SVG, XML, usvg, bounds, raster] {medians:?}");

            // Measure repeated cold builds on this runner, without retaining
            // the previous iteration's parts or charging their drop time.
            let mut cold = Vec::new();
            for _ in 0..5 {
                let mut fresh = vector.clone();
                let start = Instant::now();
                let scene = fresh.render_scene(&fonts).unwrap();
                let bounds = scene.bounds(count);
                cold.push(start.elapsed().as_micros());
                std::hint::black_box((&scene, &bounds));
            }
            cold.sort_unstable();
            let cold = cold[2];
            let mut scene = vector.render_scene(&fonts).unwrap();
            let mut bounds = scene.bounds(count);
            let mut edits = Vec::new();
            for _ in 0..5 {
                vector.items[count / 2].transform *= Affine::translate((0.25, 0.0));
                let start = Instant::now();
                assert!(vector.update_properties(&mut scene, &mut bounds, &[count / 2], &fonts));
                edits.push(start.elapsed().as_nanos());
            }
            edits.sort_unstable();
            let start = Instant::now();
            let pixels = render(&scene, 960, 720, 1.0, 0.0, 0.0).unwrap();
            let raster = start.elapsed().as_micros();
            std::hint::black_box((&bounds, &pixels));
            println!("paint {count} items, cold scene {cold} us, median update {} ns, raster {raster} us", edits[2]);
        }
    }

    #[test]
    fn repeated_export_matrices_match_individual_writes() {
        let mut previous = None;
        let mut rect = Element::new("rect");
        for translate in ["translate(4 2)", "translate(4 2)", "translate(-2 1)", "scale(2)"] {
            rect.set("transform", translate);
            let extra = Affine::translate((3.25, -4.0));
            let mut actual = String::new();
            rect.write_with_transform(&mut actual, extra, &mut previous);
            assert_eq!(actual, format!(r#"<rect transform="{}"/>"#, matrix(extra * rect.affine())));
        }
    }

    #[test]
    fn subset_scene_bounds_match_full_bounds() {
        let vector = Vector::import(&grid_svg(30), (240.0, 180.0).into(), ARTBOARD).unwrap();
        let full_tree = vector.tree().unwrap();
        let full = compute_scene_bounds(&full_tree, vector.items.len());
        let subset = vector
            .tree_for_indices(&[3, 17], &fonts::ProjectFonts::default(), false)
            .unwrap();
        let partial = compute_bounds_for_indices(&subset, &[3, 17]);
        assert_eq!(partial[0], (full.visual[3], full.geometry[3]));
        assert_eq!(partial[1], (full.visual[17], full.geometry[17]));
    }

    fn boolean_result_path(vector: &Vector, index: usize) -> BezPath {
        let item = &vector.items[index];
        let mut path = item.node.bezier().expect("boolean result path");
        path.apply_affine(item.transform * item.node.affine());
        geometry::closed(&path)
    }

    fn boolean_filled(path: &BezPath, x: f64, y: f64) -> bool {
        geometry::contains_with_rule(path, Point::new(x, y), false)
    }

    fn import_centered(svg: &str) -> Vector {
        Vector::import(svg, (240.0, 180.0).into(), ARTBOARD).unwrap()
    }

    #[test]
    fn boolean_applies_nested_group_transforms_and_uses_front_or_back_style() {
        // SVG coordinates are doubled by the 2x import onto the 960x720 artboard.
        // Bottom: (40..80, 40..80) scaled 1.5 and translated +20 -> (80..140, 60..120).
        // Top: (100..140, 60..100) rotated 90 degrees around (120,80) -> same square.
        let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360">
            <g transform="translate(20 0)" opacity="0.8">
                <g transform="scale(1.5)">
                    <rect x="40" y="40" width="40" height="40" fill="#00aa00" stroke="#000000" stroke-width="2"/>
                </g>
            </g>
            <g transform="rotate(90 120 80)">
                <rect x="100" y="60" width="40" height="40" fill="#cc0000" opacity="0.5"/>
            </g>
        </svg>"##;
        let mut union = import_centered(svg);
        assert_eq!(union.boolean_blocker(&[0, 1]), None);
        assert_eq!(union.boolean(&[0, 1], geometry::BooleanOp::Union), Ok(vec![0]));
        assert_eq!(union.items.len(), 1);
        let path = boolean_result_path(&union, 0);
        assert!((path.area().abs() - 14400.0).abs() < 1.0, "area {}", path.area());
        assert!(boolean_filled(&path, 180.0, 130.0));
        assert!(boolean_filled(&path, 240.0, 160.0));
        let node = &union.items[0].node;
        assert_eq!(node.property("fill"), Some("#cc0000"), "union uses front style");
        assert_eq!(node.property("opacity"), Some("0.5"));
        assert_eq!(node.property("stroke"), Some("none"));
        assert_eq!(node.property("fill-rule"), Some("nonzero"));

        let mut subtract = import_centered(svg);
        assert_eq!(
            subtract.boolean(&[0, 1], geometry::BooleanOp::Subtract),
            Ok(vec![0])
        );
        let path = boolean_result_path(&subtract, 0);
        assert!((path.area().abs() - 8000.0).abs() < 1.0, "area {}", path.area());
        assert!(boolean_filled(&path, 180.0, 130.0));
        assert!(!boolean_filled(&path, 240.0, 160.0), "front shape cuts a hole");
        let node = &subtract.items[0].node;
        assert_eq!(node.property("fill"), Some("#00aa00"), "subtract uses back style");
        assert_eq!(node.property("opacity"), Some("0.8"));
        assert_eq!(node.property("stroke"), Some("#000000"));
        let stroke_width: f64 = node.property("stroke-width").unwrap().parse().unwrap();
        assert!((stroke_width - 6.0).abs() < 1e-4, "stroke width {stroke_width}");

        for (op, expected_area, hole) in [
            (geometry::BooleanOp::Intersect, 6400.0, false),
            (geometry::BooleanOp::Exclude, 8000.0, true),
        ] {
            let mut vector = import_centered(svg);
            assert_eq!(vector.boolean(&[0, 1], op), Ok(vec![0]));
            let path = boolean_result_path(&vector, 0);
            assert!((path.area().abs() - expected_area).abs() < 1.0, "area {}", path.area());
            assert_eq!(boolean_filled(&path, 240.0, 160.0), !hole);
            assert_eq!(vector.items[0].node.property("fill"), Some("#cc0000"));
        }
    }

    #[test]
    fn boolean_enables_single_compound_path_and_normalizes_evenodd() {
        let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360">
            <path fill="#ff0000" fill-rule="evenodd" d="M40 40 H140 V140 H40 Z M65 65 H115 V115 H65 Z"/>
        </svg>"##;
        let mut vector = import_centered(svg);
        assert_eq!(vector.boolean_blocker(&[0]), None);
        assert_eq!(
            vector.boolean(&[0], geometry::BooleanOp::Union),
            Ok(vec![0])
        );
        let path = boolean_result_path(&vector, 0);
        // Donut: (100*100 - 50*50) SVG area, doubled in each axis.
        assert!((path.area().abs() - 30000.0).abs() < 2.0, "area {}", path.area());
        assert!(boolean_filled(&path, 100.0, 100.0));
        assert!(!boolean_filled(&path, 180.0, 180.0), "evenodd hole survives");
        assert_eq!(vector.items[0].node.property("fill-rule"), Some("nonzero"));
        assert_eq!(vector.items[0].node.property("fill"), Some("#ff0000"));

        let single_rect = r##"<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360"><rect x="40" y="40" width="60" height="60" fill="#00aa00"/></svg>"##;
        let mut vector = import_centered(single_rect);
        assert_eq!(vector.boolean_blocker(&[0]), Some(BooleanBlocker::NeedSelection));
        assert!(vector.boolean(&[0], geometry::BooleanOp::Union).is_err());
    }

    #[test]
    fn boolean_closes_open_stroked_paths() {
        let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360">
            <path d="M30 30 L130 30 L80 110" fill="none" stroke="#000000" stroke-width="4"/>
            <rect x="150" y="30" width="40" height="40" fill="#0000ff"/>
        </svg>"##;
        let mut vector = import_centered(svg);
        assert_eq!(vector.boolean_blocker(&[0, 1]), None);
        assert_eq!(
            vector.boolean(&[0, 1], geometry::BooleanOp::Union),
            Ok(vec![0])
        );
        let path = boolean_result_path(&vector, 0);
        assert!(path.elements().contains(&PathEl::ClosePath));
        // Open triangle area 0.5*100*80 + rect 40*40, doubled in each axis.
        assert!((path.area().abs() - 22400.0).abs() < 2.0, "area {}", path.area());
        assert!(boolean_filled(&path, 160.0, 90.0));
        assert!(boolean_filled(&path, 340.0, 100.0));
    }

    #[test]
    fn boolean_rejects_text_and_raster_selections_without_mutating() {
        let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360">
            <rect x="40" y="40" width="60" height="60" fill="#00aa00"/>
        </svg>"##;
        let mut vector = import_centered(svg);
        vector.items.push(Vector::raster_item(
            PIXEL_PNG,
            Rect::new(300.0, 100.0, 340.0, 140.0),
        ));
        let before = vector.clone();
        assert_eq!(vector.boolean_blocker(&[0, 1]), Some(BooleanBlocker::NonPath));
        assert_eq!(
            vector.boolean(&[0, 1], geometry::BooleanOp::Union),
            Err(BooleanBlocker::NonPath)
        );
        assert_eq!(vector, before);
        assert_eq!(vector.boolean_blocker(&[]), Some(BooleanBlocker::NeedSelection));
        assert_eq!(vector.boolean_blocker(&[99]), Some(BooleanBlocker::NeedSelection));
    }

    #[test]
    fn boolean_places_result_at_style_source_z_order_and_handles_empty_results() {
        let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360">
            <rect x="10" y="10" width="20" height="20" fill="#111111"/>
            <rect x="60" y="40" width="60" height="60" fill="#aa0000"/>
            <rect x="200" y="10" width="20" height="20" fill="#222222"/>
            <rect x="90" y="60" width="60" height="60" fill="#00aa00"/>
            <rect x="120" y="80" width="60" height="60" fill="#0000aa"/>
        </svg>"##;
        let mut union = import_centered(svg);
        assert_eq!(union.boolean(&[1, 3, 4], geometry::BooleanOp::Union), Ok(vec![2]));
        assert_eq!(union.items.len(), 3);
        assert_eq!(union.items[2].node.property("fill"), Some("#0000aa"));
        assert_eq!(union.items[1].node.property("fill"), Some("#222222"));

        let mut subtract = import_centered(svg);
        assert_eq!(
            subtract.boolean(&[1, 3, 4], geometry::BooleanOp::Subtract),
            Ok(vec![1])
        );
        assert_eq!(subtract.items.len(), 3);
        assert_eq!(subtract.items[1].node.property("fill"), Some("#aa0000"));
        assert_eq!(subtract.items[0].node.property("fill"), Some("#111111"));
        assert_eq!(subtract.items[2].node.property("fill"), Some("#222222"));

        let disjoint = r##"<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360">
            <rect x="10" y="10" width="20" height="20" fill="#111111"/>
            <rect x="60" y="40" width="60" height="60" fill="#aa0000"/>
            <rect x="200" y="40" width="60" height="60" fill="#00aa00"/>
        </svg>"##;
        let mut empty = import_centered(disjoint);
        assert_eq!(empty.boolean(&[1, 2], geometry::BooleanOp::Intersect), Ok(vec![]));
        assert_eq!(empty.items.len(), 1);
        assert_eq!(empty.items[0].node.property("fill"), Some("#111111"));
    }

    #[test]
    fn boolean_freezes_object_bounding_box_gradient_to_original_visual_position() {
        let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360">
            <defs>
                <linearGradient id="g">
                    <stop offset="0" stop-color="#ff0000"/>
                    <stop offset="1" stop-color="#0000ff"/>
                </linearGradient>
            </defs>
            <rect x="40" y="60" width="100" height="80" fill="#00ff00"/>
            <rect x="100" y="60" width="100" height="80" fill="url(#g)"/>
        </svg>"##;
        let mut vector = import_centered(svg);
        assert_eq!(vector.boolean(&[0, 1], geometry::BooleanOp::Union), Ok(vec![0]));
        let fill = vector.items[0].node.property("fill").unwrap().to_owned();
        assert!(fill.starts_with("url(#rw_Paint_Gradient_"), "fill={fill}");
        let new_id = fill.trim_start_matches("url(#").trim_end_matches(')');
        let frozen = vector
            .resources
            .iter()
            .find(|resource| resource.get("id") == Some(new_id))
            .expect("frozen gradient resource");
        assert_eq!(frozen.get("gradientUnits"), Some("userSpaceOnUse"));
        assert!(frozen.get("gradientTransform").is_some());

        let tree = vector.tree().unwrap();
        let pixmap = render(&tree, 480, 360, 0.5, 0.0, 0.0).unwrap();
        // SVG x=60 is left of the original top rectangle (x=100), so the padded gradient is red.
        let left = pixmap.pixel(60, 100).unwrap().demultiply();
        assert!(left.red() > 250 && left.green() < 5 && left.blue() < 5, "{left:?}");
        // SVG x=150 is the midpoint of the original top rectangle (x=100..200).
        let middle = pixmap.pixel(150, 100).unwrap().demultiply();
        assert!(
            (i32::from(middle.red()) - 128).abs() < 8
                && (i32::from(middle.blue()) - 128).abs() < 8,
            "gradient must still be centred on the original shape: {middle:?}"
        );
    }

    #[test]
    fn boolean_export_round_trip_keeps_rendered_pixels() {
        let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360">
            <defs>
                <linearGradient id="g">
                    <stop offset="0" stop-color="#ffcc00"/>
                    <stop offset="1" stop-color="#cc00ff"/>
                </linearGradient>
            </defs>
            <rect x="60" y="60" width="100" height="80" fill="#22aa66" stroke="#000000" stroke-width="4"/>
            <circle cx="170" cy="100" r="50" fill="url(#g)" opacity="0.75"/>
        </svg>"##;
        let mut vector = import_centered(svg);
        assert_eq!(vector.boolean(&[0, 1], geometry::BooleanOp::Union), Ok(vec![0]));
        let before_tree = vector.tree().unwrap();
        let before = render(&before_tree, 480, 360, 0.5, 0.0, 0.0).unwrap();
        let (saved, center) = vector.export(Some(&before_tree));
        let reopened = Vector::import(&saved, center, ARTBOARD).unwrap();
        let after_tree = reopened.tree().unwrap();
        let after = render(&after_tree, 480, 360, 0.5, 0.0, 0.0).unwrap();
        assert_eq!(before.data(), after.data(), "saved SVG changed the boolean result");
        assert_eq!(reopened.items.len(), 1);
    }
}
