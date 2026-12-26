//! Speech and think bubbles, matching scratch-render's TextBubbleSkin.js and engine/web/render/bubbles.js (MPL-2.0).
//!
//! Text is measured and rasterized with `resvg`/`fontdb` using the same fonts that `render_cpu` carries.

use rw_native_engine::render::Bounds;
use rw_native_engine::render_cpu::Fonts;
use std::collections::HashMap;
use std::fmt::Write;

const MAX_LINE_WIDTH: f32 = 170.0;
const MIN_WIDTH: f32 = 50.0;
const STROKE_WIDTH: f32 = 4.0;
const PADDING: f32 = 10.0;
const CORNER_RADIUS: f32 = 16.0;
const TAIL_HEIGHT: f32 = 12.0;
const FONT_SIZE: f32 = 14.0;
const FONT_HEIGHT_RATIO: f32 = 0.9;
const LINE_HEIGHT: f32 = 16.0;
const MAX_SCALE: f32 = 10.0;
const CHAR_LIMIT: usize = 255;
const MAX_CACHED: usize = 64;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct BubbleKey {
    text: String,
    think: bool,
    on_right: bool,
    /// Scale quantized to tenths so slight window resizes don't thrash textures.
    scale_tenths: u32,
}

pub struct BubbleTexture {
    pub _texture: wgpu::Texture,
    pub bind_group: wgpu::BindGroup,
    pub width: f32,
    pub height: f32,
    pub last_used: u64,
}

/// Placed bubble in Scratch stage coordinates (top-left corner + logical size).
pub struct PlacedBubble {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
    pub on_right: bool,
}

pub struct BubbleCache {
    default_fonts: Fonts,
    /// Width of `"||"` used as anchors so leading/trailing spaces are measured accurately.
    anchor_width: Option<f32>,
    /// Cached line-wrapping results keyed by `(text, think)`.
    layouts: HashMap<String, (Vec<String>, f32, f32)>,
    textures: HashMap<BubbleKey, BubbleTexture>,
}

impl BubbleCache {
    pub fn new() -> Self {
        BubbleCache {
            default_fonts: Fonts::default(),
            anchor_width: None,
            layouts: HashMap::new(),
            textures: HashMap::new(),
        }
    }

    pub fn clear_gpu(&mut self) {
        self.textures.clear();
    }

    pub fn reset(&mut self) {
        self.anchor_width = None;
        self.layouts.clear();
        self.textures.clear();
    }

    fn measure(&mut self, fonts: &Fonts, text: &str) -> f32 {
        if text.is_empty() {
            return 0.0;
        }
        let anchor = *self
            .anchor_width
            .get_or_insert_with(|| measure_anchored(fonts, ""));
        (measure_anchored(fonts, text) - anchor).max(0.0)
    }

    fn reflow(&mut self, fonts: Option<&Fonts>, raw_text: &str) -> (Vec<String>, f32, f32) {
        let clipped: String = raw_text.chars().take(CHAR_LIMIT).collect();
        if let Some(cached) = self.layouts.get(&clipped) {
            return cached.clone();
        }
        let lines = self.wrap_text(fonts, &clipped);
        let mut longest = 0.0f32;
        for line in &lines {
            let w = self.measure_with_opt(fonts, line);
            if w > longest {
                longest = w;
            }
        }
        let padded_w = longest.max(MIN_WIDTH) + PADDING * 2.0;
        let padded_h = LINE_HEIGHT * lines.len() as f32 + PADDING * 2.0;
        if self.layouts.len() >= MAX_CACHED {
            self.layouts.clear();
        }
        self.layouts
            .insert(clipped, (lines.clone(), padded_w, padded_h));
        (lines, padded_w, padded_h)
    }

    fn measure_with_opt(&mut self, fonts: Option<&Fonts>, text: &str) -> f32 {
        if let Some(fonts) = fonts {
            self.measure(fonts, text)
        } else {
            if text.is_empty() {
                return 0.0;
            }
            let anchor = *self
                .anchor_width
                .get_or_insert_with(|| measure_anchored(&self.default_fonts, ""));
            (measure_anchored(&self.default_fonts, text) - anchor).max(0.0)
        }
    }

    fn wrap_text(&mut self, fonts: Option<&Fonts>, input: &str) -> Vec<String> {
        let mut lines = Vec::new();
        for hard_line in input.split('\n') {
            let tokens = split_words(hard_line);
            let mut line = String::new();
            for word in tokens {
                let mut proposed = line.clone();
                proposed.push_str(word);
                if line.is_empty() || self.measure_with_opt(fonts, &proposed) <= MAX_LINE_WIDTH {
                    if line.is_empty() && self.measure_with_opt(fonts, word) > MAX_LINE_WIDTH {
                        // Fall through to character splitting for a single overlong word.
                    } else {
                        line = proposed;
                        continue;
                    }
                }
                if self.measure_with_opt(fonts, word) <= MAX_LINE_WIDTH {
                    if !line.is_empty() {
                        lines.push(std::mem::take(&mut line));
                    }
                    line.push_str(word.trim_start());
                    continue;
                }
                for ch in word.chars() {
                    let mut next = line.clone();
                    next.push(ch);
                    if line.is_empty() || self.measure_with_opt(fonts, &next) <= MAX_LINE_WIDTH {
                        line = next;
                    } else {
                        lines.push(std::mem::take(&mut line));
                        line.push(ch);
                    }
                }
            }
            if !line.is_empty() || hard_line.is_empty() {
                lines.push(line);
            }
        }
        if lines.is_empty() {
            lines.push(String::new());
        }
        lines
    }

    /// Computes bubble placement and returns its GPU texture (rasterizing and uploading on cache miss).
    #[allow(clippy::too_many_arguments)]
    pub fn prepare(
        &mut self,
        fonts: Option<&Fonts>,
        text: &str,
        think: bool,
        target_bounds: Bounds,
        stage_w: f32,
        stage_h: f32,
        pixel_scale: f32,
        frame: u64,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        layout: &wgpu::BindGroupLayout,
        sampler: &wgpu::Sampler,
    ) -> Option<(PlacedBubble, &wgpu::BindGroup)> {
        let (lines, padded_w, padded_h) = self.reflow(fonts, text);
        let bubble_w = padded_w + STROKE_WIDTH;
        let bubble_h = padded_h + STROKE_WIDTH + TAIL_HEIGHT;

        let stage_left = -stage_w * 0.5;
        let stage_right = stage_w * 0.5;
        let stage_top = stage_h * 0.5;
        let left = target_bounds.left as f32;
        let right = target_bounds.right as f32;
        let top = target_bounds.top as f32;
        let bottom = target_bounds.bottom as f32;

        // A bubble sits beside the top 8 pixels of the sprite (engine/web/render/index.js).
        let top_slice_bottom = (top - 8.0).max(bottom);
        let mut on_right = true;
        if bubble_w + right > stage_right && left - bubble_w > stage_left {
            on_right = false;
        }
        let x = if on_right {
            right.min(stage_right - bubble_w).max(stage_left)
        } else {
            (left - bubble_w)
                .max(stage_left)
                .min(stage_right - bubble_w)
        };
        let y = stage_top.min(top_slice_bottom + bubble_h);

        let scale = pixel_scale.clamp(1.0, MAX_SCALE);
        let scale_tenths = (scale * 10.0).round().max(10.0) as u32;
        let key = BubbleKey {
            text: text.chars().take(CHAR_LIMIT).collect(),
            think,
            on_right,
            scale_tenths,
        };
        if !self.textures.contains_key(&key) {
            let render_scale = scale_tenths as f32 / 10.0;
            let px_w = (bubble_w * render_scale).ceil().max(1.0) as u32;
            let px_h = (bubble_h * render_scale).ceil().max(1.0) as u32;
            let svg = build_bubble_svg(
                &lines, padded_w, padded_h, bubble_w, bubble_h, think, on_right,
            );
            let f = fonts.unwrap_or(&self.default_fonts);
            let rgba = f.render_svg(&svg, px_w, px_h, render_scale)?;
            let texture = device.create_texture(&wgpu::TextureDescriptor {
                label: Some("bubble"),
                size: wgpu::Extent3d {
                    width: px_w,
                    height: px_h,
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: wgpu::TextureFormat::Rgba8Unorm,
                usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
                view_formats: &[],
            });
            queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: &texture,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                &rgba,
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(px_w * 4),
                    rows_per_image: Some(px_h),
                },
                wgpu::Extent3d {
                    width: px_w,
                    height: px_h,
                    depth_or_array_layers: 1,
                },
            );
            let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
            let bind_group = device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("bubble-bg"),
                layout,
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::TextureView(&view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::Sampler(sampler),
                    },
                ],
            });
            if self.textures.len() >= MAX_CACHED {
                if let Some(oldest) = self
                    .textures
                    .iter()
                    .min_by_key(|(_, b)| b.last_used)
                    .map(|(k, _)| k.clone())
                {
                    self.textures.remove(&oldest);
                }
            }
            self.textures.insert(
                key.clone(),
                BubbleTexture {
                    _texture: texture,
                    bind_group,
                    width: bubble_w,
                    height: bubble_h,
                    last_used: frame,
                },
            );
        }
        let entry = self.textures.get_mut(&key)?;
        entry.last_used = frame;
        Some((
            PlacedBubble {
                x,
                y,
                width: entry.width,
                height: entry.height,
                on_right,
            },
            &entry.bind_group,
        ))
    }
}

fn measure_anchored(fonts: &Fonts, text: &str) -> f32 {
    let mut svg = String::with_capacity(160 + text.len());
    svg.push_str(r#"<svg xmlns="http://www.w3.org/2000/svg" width="2000" height="40"><text x="0" y="20" font-family="Sans Serif" font-size="14" xml:space="preserve">|"#);
    escape_xml(&mut svg, text);
    svg.push_str("|</text></svg>");
    fonts.measure_svg(&svg).map_or(0.0, |(w, _)| w)
}

/// Splits `s` into alternating runs of whitespace and non-whitespace (matching JS `split(/(\s+)/)`).
fn split_words(s: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut start = 0;
    let mut prev_ws = None;
    for (idx, ch) in s.char_indices() {
        let ws = ch.is_whitespace();
        if let Some(p) = prev_ws
            && p != ws
        {
            out.push(&s[start..idx]);
            start = idx;
        }
        prev_ws = Some(ws);
    }
    if start < s.len() {
        out.push(&s[start..]);
    }
    out
}

fn escape_xml(out: &mut String, text: &str) {
    for ch in text.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            c if c.is_control() && c != '\t' => {}
            c => out.push(c),
        }
    }
}

/// Builds the exact scratch-render speech or think bubble as an SVG document.
pub(crate) fn build_bubble_svg(
    lines: &[String],
    padded_w: f32,
    padded_h: f32,
    width: f32,
    height: f32,
    think: bool,
    on_right: bool,
) -> String {
    let r = CORNER_RADIUS;
    let tx = padded_w - r;
    let ty = padded_h;

    let mut path = String::with_capacity(256);
    // Rounded rectangle starting at bottom-left tangent (r, padded_h), clockwise to (padded_w - r, padded_h).
    let _ = write!(
        path,
        "M {r} {padded_h} A {r} {r} 0 0 1 0 {y1} L 0 {r} A {r} {r} 0 0 1 {r} 0 L {tx} 0 A {r} {r} 0 0 1 {padded_w} {r} L {padded_w} {y1} A {r} {r} 0 0 1 {tx} {padded_h}",
        y1 = padded_h - r,
    );
    if !think {
        // Tail matching TextBubbleSkin.js: bezier(0,4, 4,8, 4,10), arcTo(4,12, 2,12, 2), bezier(-1,12, -11,8, -16,0)
        let _ = write!(
            path,
            " C {tx} {cy1} {cx2} {cy2} {cx2} {cy3} A 2 2 0 0 1 {ax} {ay} C {bx1} {ay} {bx2} {by2} {ex} {ty} Z",
            cy1 = ty + 4.0,
            cx2 = tx + 4.0,
            cy2 = ty + 8.0,
            cy3 = ty + 10.0,
            ax = tx + 2.0,
            ay = ty + 12.0,
            bx1 = tx - 1.0,
            bx2 = tx - 11.0,
            by2 = ty + 8.0,
            ex = tx - 16.0,
        );
    } else {
        // Semicircular bump at (tx - 16, ty) of radius 4.
        let _ = write!(
            path,
            " L {a} {ty} A 4 4 0 0 1 {b} {ty} Z",
            a = tx - 12.0,
            b = tx - 20.0
        );
    }

    let mut svg = String::with_capacity(512 + lines.len() * 64);
    let _ = write!(
        svg,
        r#"<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" viewBox="0 0 {width} {height}">"#,
    );
    let half_stroke = STROKE_WIDTH * 0.5;
    let _ = write!(
        svg,
        r#"<g transform="translate({half_stroke},{half_stroke})">"#
    );
    if on_right {
        let _ = write!(
            svg,
            r#"<g transform="translate({padded_w},0) scale(-1,1)">"#
        );
    } else {
        svg.push_str("<g>");
    }
    // Stroke first, then fill on top so the white fill covers the inner half of the stroke (as canvas stroke+fill does).
    let _ = write!(
        svg,
        r#"<path d="{path}" fill="none" stroke="black" stroke-opacity="0.15" stroke-width="{STROKE_WIDTH}"/>"#
    );
    if think {
        let _ = write!(
            svg,
            r#"<circle cx="{cx1}" cy="{cy1}" r="2.25" fill="none" stroke="black" stroke-opacity="0.15" stroke-width="{STROKE_WIDTH}"/>"#,
            cx1 = tx - 9.25,
            cy1 = ty + 7.25,
        );
        let _ = write!(
            svg,
            r#"<circle cx="{cx2}" cy="{cy2}" r="1.5" fill="none" stroke="black" stroke-opacity="0.15" stroke-width="{STROKE_WIDTH}"/>"#,
            cx2 = tx - 1.5,
            cy2 = ty + 9.5,
        );
    }
    let _ = write!(svg, r#"<path d="{path}" fill="white"/>"#);
    if think {
        let _ = write!(
            svg,
            r#"<circle cx="{cx1}" cy="{cy1}" r="2.25" fill="white"/>"#,
            cx1 = tx - 9.25,
            cy1 = ty + 7.25
        );
        let _ = write!(
            svg,
            r#"<circle cx="{cx2}" cy="{cy2}" r="1.5" fill="white"/>"#,
            cx2 = tx - 1.5,
            cy2 = ty + 9.5
        );
    }
    svg.push_str("</g>");

    for (n, line) in lines.iter().enumerate() {
        let y = PADDING + LINE_HEIGHT * n as f32 + FONT_HEIGHT_RATIO * FONT_SIZE;
        let _ = write!(
            svg,
            r##"<text x="{PADDING}" y="{y}" fill="#575E75" font-family="Sans Serif" font-size="{FONT_SIZE}" xml:space="preserve">"##,
        );
        escape_xml(&mut svg, line);
        svg.push_str("</text>");
    }
    svg.push_str("</g></svg>");
    svg
}
