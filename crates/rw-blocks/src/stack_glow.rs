use std::collections::BTreeMap;
use std::sync::Arc;

use egui::{
    Color32, ColorImage, Painter, Pos2, Rect, Shape, Stroke, TextureHandle, TextureOptions, Vec2,
    pos2, vec2,
};

use crate::{geometry, layout, render::View};

// editor-stepping/highlighter.js:58–90 uses the same filter for a single path.
const SIGMA: f32 = 4.0; // scratch-blocks core/colours.js:112, core/inject.js:142–147
/// `Blockly.BlockDragSurfaceSvg.SHADOW_STD_DEVIATION = 6` (core/block_drag_surface.js:105).
const DRAG_SIGMA: f32 = 6.0;
const FLOOD_OPACITY: f32 = 1.0; // scratch-blocks core/colours.js:113, core/inject.js:157–163
const TRANSFER_SCALE: f32 = 16.0; // scratch-blocks core/inject.js:148–155 (0 followed by 16 ones)
const FILTER_MARGIN: Vec2 = vec2(0.40, 0.30); // scratch-blocks core/inject.js:133–141
const PATH_STROKE: f32 = 1.0; // scratch-blocks core/css.js:384–386

/// Longest side of one cached local texture, in texels.
///
/// A tile is a fixed square in the filter's local pixel grid. Scrolling only draws other tiles
/// from the same grid; tiles already built stay valid for every scroll position and zoom level.
const TILE_PIXELS: usize = 512;
/// Per-filter texels per workspace unit.
///
/// The glow is a soft band 4–6 workspace units wide; sampling it at about one texel per
/// workspace unit preserves the SVG filter's shape while cutting the CPU work by `(zoom × DPR)²`.
/// `PathGlow` also cuts the glow out of the active and later block paths, so it keeps a sharper
/// local grid (0.25–0.5 workspace units per texel) for that edge.
const PIXELS_PER_UNIT_GLOW: f32 = 1.0;
const PIXELS_PER_UNIT_PATH: f32 = 4.0;
const PIXELS_PER_UNIT_PATH_LARGE: f32 = 2.0;
/// A `PathGlow` filter region larger than this many workspace units² uses the lower resolution.
const PATH_SHARP_AREA: f32 = 100_000.0;
/// Bound per cached script / path / drag shadow.
const MAX_TILES_PER_GLOW: usize = 24;
const MAX_PIXELS_PER_GLOW: usize = 1_500_000;
const RECYCLED_TEXTURES: usize = 4;
/// Bound the whole script-glow / stepping map owned by the editor.
pub(crate) const CACHE_MAX_ENTRIES: usize = 48;
pub(crate) const CACHE_MAX_PIXELS: usize = 2_000_000;
/// How far beyond the visible local rectangle tiles are prefetched, as a fraction of the
/// visible rectangle size on each axis.
const PREFETCH_MARGIN: f32 = 0.5;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum StackFilter {
    Glow,
    PathGlow,
    DragShadow,
}

impl StackFilter {
    /// `stdDeviation` of the SVG filter, in **workspace units**.
    ///
    /// Both filters are attached to `<g>` elements *inside* the `scale(zoom)`-transformed block
    /// canvas (`core/block_svg.js:234-242`, `core/block_drag_surface.js:123-128`), and SVG
    /// resolves `feGaussianBlur.stdDeviation` in the referencing element's user space
    /// (`primitiveUnits="userSpaceOnUse"`), so one `stdDeviation` unit is one workspace unit:
    /// the blur grows linearly with the zoom, exactly like the blocks it surrounds.
    ///
    /// `Blockly.WorkspaceSvg.updateStackGlowScale_` would rewrite the glow's deviation to
    /// `stackGlowSize / this.scale` (`core/workspace_svg.js:1949-1956`) for a constant screen
    /// size, but nothing in the pinned scratch-blocks or scratch-gui ever calls it, so the glow
    /// really does scale. Pinning it to 4 CSS px made it a fat blob at the minimum zoom (bug
    /// #1208); the earlier "constant screen size" reading is what this replaces.
    fn sigma(self) -> f32 {
        match self {
            Self::Glow | Self::PathGlow => SIGMA, // core/colours.js:112 (stackGlowSize)
            Self::DragShadow => DRAG_SIGMA,       // core/block_drag_surface.js:105
        }
    }

    fn margin(self) -> Vec2 {
        match self {
            Self::Glow | Self::PathGlow => FILTER_MARGIN,
            Self::DragShadow => Vec2::splat(0.20), // core/block_drag_surface.js:143–146
        }
    }

    fn pixels_per_unit(self, region: Rect) -> f32 {
        match self {
            Self::Glow | Self::DragShadow => PIXELS_PER_UNIT_GLOW,
            Self::PathGlow if region.area() > PATH_SHARP_AREA => PIXELS_PER_UNIT_PATH_LARGE,
            Self::PathGlow => PIXELS_PER_UNIT_PATH,
        }
    }
}

/// Skip the stack walk, tile lookup and clipping on repaints of an unchanged layout.
///
/// The cache key deliberately does *not* contain the view, zoom or screen clip: the texture lives
/// in the script's local workspace coordinates, so scrolling and zooming reuse it.
#[derive(Default)]
pub(crate) struct SceneGlow {
    key: Option<SceneGlowKey>,
    last_used: u64,
    pub(crate) glow: Option<StackGlow>,
}

struct SceneGlowKey {
    source: std::sync::Weak<()>,
    revision: u64,
    root: String,
    skipped: Vec<usize>,
    color: Color32,
    filter: StackFilter,
}

impl SceneGlow {
    pub(crate) fn last_used(&self) -> u64 {
        self.last_used
    }

    pub(crate) fn pixels(&self) -> usize {
        self.glow.as_ref().map_or(0, StackGlow::pixels)
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn shape(
        &mut self,
        layout: Option<&layout::Layout>,
        root: &str,
        skipped: &[usize],
        painter: &Painter,
        view: View,
        color: Color32,
        filter: StackFilter,
        draw: impl FnOnce(&mut Option<StackGlow>) -> Option<Shape>,
    ) -> Option<Shape> {
        let clip = painter.clip_rect();
        let now = painter.ctx().cumulative_frame_nr();
        self.last_used = now;
        let solid = layout.map(|layout| layout.solid());
        let revision = solid.as_ref().map(|solid| solid.revision);
        let source = solid.as_ref().map(|solid| Arc::downgrade(solid.identity()));
        let key_matches = match (&self.key, &source, revision) {
            (Some(previous), Some(source), Some(revision)) => {
                previous.source.ptr_eq(source)
                    && previous.revision == revision
                    && previous.root == root
                    && previous.skipped == skipped
                    && previous.color == color
                    && previous.filter == filter
            }
            _ => false,
        };
        if key_matches {
            if let Some(glow) = &mut self.glow {
                if let Ok(shape) = glow.shape_for_view(view, clip, now) {
                    return shape;
                }
            } else {
                return None;
            }
        }
        let shape = draw(&mut self.glow);
        self.key = solid.zip(source).map(|(solid, source)| SceneGlowKey {
            source,
            revision: solid.revision,
            root: root.to_owned(),
            skipped: skipped.to_vec(),
            color,
            filter,
        });
        shape
    }
}

/// Cached local-space raster of a script's glow, path glow or drag shadow.
///
/// The mask, blur and colour are produced once per script shape in workspace units. Each tile
/// keeps its `TextureHandle`; updates reuse the handle through `TextureHandle::set` instead of
/// allocating a new texture every frame.
pub(crate) struct StackGlow {
    filter: StackFilter,
    color: Color32,
    /// World position of the local frame's origin (the first block's `at`).
    anchor: Pos2,
    shape: ShapeHash,
    /// SVG `objectBoundingBox` filter region, in local workspace coordinates.
    region: Rect,
    /// Local texels per workspace unit.
    ppu: f32,
    tiles: BTreeMap<(i32, i32), Tile>,
    /// Textures freed by a shape change, kept for reuse through `set`.
    recycle: Vec<(TextureHandle, usize)>,
    recycle_pixels: usize,
    visible: Vec<VisibleTile>,
}

struct Tile {
    texture: TextureHandle,
    image: Arc<ColorImage>,
    uv: Rect,
    pixels: usize,
    last_used: u64,
}

#[derive(Clone, Copy)]
struct VisibleTile {
    coord: (i32, i32),
    rect: Rect,
    uv: Rect,
}

impl StackGlow {
    fn new(
        filter: StackFilter,
        color: Color32,
        anchor: Pos2,
        shape: ShapeHash,
        region: Rect,
        ppu: f32,
    ) -> Self {
        Self {
            filter,
            color,
            anchor,
            shape,
            region,
            ppu,
            tiles: BTreeMap::new(),
            recycle: Vec::new(),
            recycle_pixels: 0,
            visible: Vec::new(),
        }
    }

    fn matches(&self, filter: StackFilter, color: Color32, shape: ShapeHash, ppu: f32) -> bool {
        self.filter == filter && self.color == color && self.shape == shape && self.ppu == ppu
    }

    fn adopt(&mut self, old: Self) {
        // Keep a few texture handles so a script edit updates them with `set` rather than
        // allocating fresh textures. The rest are released immediately.
        for (_, tile) in old.tiles {
            if self.recycle.len() < RECYCLED_TEXTURES {
                self.recycle_pixels += tile.pixels;
                self.recycle.push((tile.texture, tile.pixels));
            }
        }
    }

    pub(crate) fn pixels(&self) -> usize {
        self.recycle_pixels
            + self
                .tiles
                .values()
                .map(|tile| tile.pixels)
                .sum::<usize>()
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn shape<'a>(
        cached: &mut Option<Self>,
        painter: &Painter,
        view: View,
        color: Color32,
        filter: StackFilter,
        blocks: impl Iterator<Item = &'a layout::PlacedBlock>,
        occluders: &[&layout::PlacedBlock],
    ) -> Option<Shape> {
        #[cfg(test)]
        crate::GLOW_WALKS.with(|count| count.set(count.get() + 1));
        let clip = painter.clip_rect();
        if !clip.is_positive() {
            return None;
        }
        let now = painter.ctx().cumulative_frame_nr();
        let all_blocks: Vec<_> = blocks.collect();
        let Some(first) = all_blocks.first() else {
            *cached = None;
            return None;
        };
        let anchor = first.at;
        let mut hash = ShapeHash::new();
        let mut bounds: Option<Rect> = None;
        for block in &all_blocks {
            let rel = block.at - anchor;
            let block_bounds = block
                .measure
                .outline
                .bounds()
                .translate(rel)
                .expand(PATH_STROKE);
            bounds = Some(match bounds {
                Some(previous) => previous.union(block_bounds),
                None => block_bounds,
            });
            hash_block(&mut hash, rel, &block.measure.outline);
        }
        let Some(bounds) = bounds else {
            *cached = None;
            return None;
        };
        let region = bounds.expand2(bounds.size() * filter.margin());
        let ppu = filter.pixels_per_unit(region);

        // Only later paths that can touch the active block's filter region affect PathGlow's
        // cutout. Including that subset in the shape hash lets edits elsewhere in the workspace
        // keep the cached path glow.
        let relevant_occluders: Vec<&layout::PlacedBlock> = if filter == StackFilter::PathGlow {
            let world_region = region.translate(anchor.to_vec2());
            occluders
                .iter()
                .copied()
                .filter(|block| {
                    block
                        .measure
                        .outline
                        .bounds()
                        .translate(block.at.to_vec2())
                        .expand(PATH_STROKE)
                        .intersects(world_region)
                })
                .collect()
        } else {
            Vec::new()
        };
        if filter == StackFilter::PathGlow {
            hash.byte(0xff);
            hash.u32(relevant_occluders.len() as u32);
            for block in &relevant_occluders {
                hash_block(&mut hash, block.at - anchor, &block.measure.outline);
            }
        }

        let same = cached
            .as_ref()
            .is_some_and(|glow| glow.matches(filter, color, hash, ppu));
        if same {
            let glow = cached.as_mut().expect("checked above");
            glow.anchor = anchor;
            glow.region = region;
            glow.ensure_tiles(
                view,
                clip,
                now,
                &all_blocks,
                &relevant_occluders,
                painter.ctx(),
            );
            return glow.shape_for_view(view, clip, now).ok().flatten();
        }

        let old = cached.take();
        let mut glow = Self::new(filter, color, anchor, hash, region, ppu);
        if let Some(old) = old {
            glow.adopt(old);
        }
        glow.ensure_tiles(
            view,
            clip,
            now,
            &all_blocks,
            &relevant_occluders,
            painter.ctx(),
        );
        let shape = glow.shape_for_view(view, clip, now).ok().flatten();
        *cached = Some(glow);
        shape
    }

    fn visible_local(&self, view: View, clip: Rect) -> Rect {
        let world = Rect::from_min_max(view.world(clip.min), view.world(clip.max));
        world.translate(-self.anchor.to_vec2())
    }

    /// A freshly computed shape for `view` without walking the blocks, or `Err` when a visible
    /// tile has not been rasterized yet.
    fn shape_for_view(
        &mut self,
        view: View,
        clip: Rect,
        now: u64,
    ) -> Result<Option<Shape>, ()> {
        let visible = self.visible_local(view, clip);
        let wanted = tile_rects(visible, self.region, self.ppu);
        if wanted.is_empty() {
            self.visible.clear();
            return Ok(None);
        }
        if wanted
            .iter()
            .any(|(coord, _)| !self.tiles.contains_key(coord))
        {
            return Err(());
        }
        self.visible.clear();
        for (coord, rect) in wanted {
            let uv = {
                let tile = self.tiles.get_mut(&coord).expect("checked above");
                tile.last_used = now;
                tile.uv
            };
            self.visible.push(VisibleTile {
                coord,
                rect: project_local_rect(view, self.anchor, rect),
                uv,
            });
        }
        Ok(Some(self.visible_shape()))
    }

    fn visible_shape(&self) -> Shape {
        let mut shapes: Vec<_> = self
            .visible
            .iter()
            .filter_map(|visible| {
                let tile = self.tiles.get(&visible.coord)?;
                Some(Shape::image(
                    tile.texture.id(),
                    visible.rect,
                    visible.uv,
                    Color32::WHITE,
                ))
            })
            .collect();
        if shapes.len() == 1 {
            shapes.pop().expect("one shape")
        } else {
            Shape::Vec(shapes)
        }
    }

    fn ensure_tiles(
        &mut self,
        view: View,
        clip: Rect,
        now: u64,
        blocks: &[&layout::PlacedBlock],
        occluders: &[&layout::PlacedBlock],
        ctx: &egui::Context,
    ) {
        let visible_local = self.visible_local(view, clip);
        let wanted = tile_rects(visible_local, self.region, self.ppu);
        let mut grew = false;
        let visible_coords: Vec<(i32, i32)> = wanted.iter().map(|(coord, _)| *coord).collect();
        // Always build what is on screen, even if the soft budget is exceeded.
        for (coord, rect) in &wanted {
            grew |= self.ensure_tile(*coord, *rect, now, blocks, occluders, ctx);
            if let Some(tile) = self.tiles.get_mut(coord) {
                tile.last_used = now;
            }
        }
        // Prefetch nearby tiles so a normal scroll or zoom reuses textures instead of
        // re-rasterizing the visible area every frame. The drag shadow only follows the pointer
        // (the cached tiles translate with it), so extra tiles there would mostly go unused.
        let margin = if self.filter == StackFilter::DragShadow {
            0.0
        } else {
            PREFETCH_MARGIN
        };
        let prefetch = visible_local.expand2(visible_local.size() * margin);
        for (coord, rect) in tile_rects(prefetch, self.region, self.ppu) {
            if self.tiles.contains_key(&coord) {
                continue;
            }
            let pixels = tile_pixel_count(rect, self.ppu);
            if self.tiles.len() >= MAX_TILES_PER_GLOW
                || self.pixels() + pixels > MAX_PIXELS_PER_GLOW
            {
                break;
            }
            grew |= self.ensure_tile(coord, rect, now, blocks, occluders, ctx);
        }
        if grew {
            self.evict(&visible_coords);
        }
    }

    fn ensure_tile(
        &mut self,
        coord: (i32, i32),
        rect: Rect,
        now: u64,
        blocks: &[&layout::PlacedBlock],
        occluders: &[&layout::PlacedBlock],
        ctx: &egui::Context,
    ) -> bool {
        if self.tiles.contains_key(&coord) {
            return false;
        }
        let Some((_draw_local, uv, image)) = rasterize_tile(
            self.filter,
            self.color,
            self.anchor,
            self.ppu,
            rect,
            blocks,
            occluders,
        ) else {
            return false;
        };
        #[cfg(test)]
        crate::GLOW_RASTERS.with(|count| count.set(count.get() + 1));
        let image = Arc::new(image);
        let [_w, _h] = image.size;
        let pixels = _w * _h;
        let texture = if let Some((mut texture, old_pixels)) = self.recycle.pop() {
            self.recycle_pixels = self.recycle_pixels.saturating_sub(old_pixels);
            texture.set(
                egui::ImageData::Color(Arc::clone(&image)),
                TextureOptions::LINEAR,
            );
            texture
        } else {
            ctx.load_texture(
                "block stack filter",
                egui::ImageData::Color(Arc::clone(&image)),
                TextureOptions::LINEAR,
            )
        };
        self.tiles.insert(
            coord,
            Tile {
                texture,
                image,
                uv,
                pixels,
                last_used: now,
            },
        );
        true
    }

    fn evict(&mut self, keep: &[(i32, i32)]) {
        // Release unused recycle textures first.
        while (self.tiles.len() > MAX_TILES_PER_GLOW || self.pixels() > MAX_PIXELS_PER_GLOW)
            && !self.recycle.is_empty()
        {
            if let Some((_, pixels)) = self.recycle.pop() {
                self.recycle_pixels = self.recycle_pixels.saturating_sub(pixels);
            }
        }
        while self.tiles.len() > MAX_TILES_PER_GLOW || self.pixels() > MAX_PIXELS_PER_GLOW {
            let mut victim: Option<((i32, i32), u64)> = None;
            for (coord, tile) in &self.tiles {
                if keep.contains(coord) {
                    continue;
                }
                if victim.is_none_or(|(_, used)| tile.last_used < used) {
                    victim = Some((*coord, tile.last_used));
                }
            }
            let Some((victim, _)) = victim else { break };
            self.tiles.remove(&victim);
        }
    }

    /// The drag layout is immutable until the drop. A cached local shadow follows the pointer
    /// by translation (and zooms by scaling) without walking the blocks or re-rasterizing.
    pub(crate) fn translated_drag_shape(
        &mut self,
        painter: &Painter,
        view: View,
        color: Color32,
    ) -> Option<Shape> {
        if self.filter != StackFilter::DragShadow || self.color != color {
            return None;
        }
        let clip = painter.clip_rect();
        let now = painter.ctx().cumulative_frame_nr();
        self.shape_for_view(view, clip, now).ok().flatten()
    }

    pub(crate) fn group_images(&self) -> Vec<crate::render::group_opacity::Image> {
        self.visible
            .iter()
            .filter_map(|visible| {
                let tile = self.tiles.get(&visible.coord)?;
                Some(crate::render::group_opacity::Image {
                    pixels: Arc::clone(&tile.image),
                    rect: visible.rect,
                    uv: visible.uv,
                })
            })
            .collect()
    }
}

fn project_local_rect(view: View, anchor: Pos2, local: Rect) -> Rect {
    Rect::from_min_max(
        view.point(anchor + local.min.to_vec2()),
        view.point(anchor + local.max.to_vec2()),
    )
}

/// Tile rectangles (in local coordinates) intersecting `region`, clipped to `filter_region`.
fn tile_rects(region: Rect, filter_region: Rect, ppu: f32) -> Vec<((i32, i32), Rect)> {
    if !region.is_positive() || !filter_region.is_positive() {
        return Vec::new();
    }
    let want = region.intersect(filter_region);
    if !want.is_positive() {
        return Vec::new();
    }
    let tile_world = TILE_PIXELS as f32 / ppu;
    let i0 = (want.min.x / tile_world).floor() as i32;
    let i1 = (want.max.x / tile_world).ceil() as i32;
    let j0 = (want.min.y / tile_world).floor() as i32;
    let j1 = (want.max.y / tile_world).ceil() as i32;
    let mut out = Vec::new();
    for j in j0..j1.max(j0 + 1) {
        for i in i0..i1.max(i0 + 1) {
            let tile = Rect::from_min_max(
                pos2(i as f32 * tile_world, j as f32 * tile_world),
                pos2((i + 1) as f32 * tile_world, (j + 1) as f32 * tile_world),
            );
            let rect = tile.intersect(filter_region);
            if rect.is_positive() {
                out.push(((i, j), rect));
            }
        }
    }
    out
}

fn tile_pixel_count(rect: Rect, ppu: f32) -> usize {
    let x0 = (rect.min.x * ppu).floor();
    let x1 = (rect.max.x * ppu).ceil();
    let y0 = (rect.min.y * ppu).floor();
    let y1 = (rect.max.y * ppu).ceil();
    ((x1 - x0).max(1.0) as usize) * ((y1 - y0).max(1.0) as usize)
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
struct ShapeHash(u64, u64);

impl ShapeHash {
    fn new() -> Self {
        Self(0xcbf2_9ce4_8422_2325, 0x8422_2325_cbf2_9ce4)
    }

    fn byte(&mut self, byte: u8) {
        self.0 = (self.0 ^ u64::from(byte)).wrapping_mul(0x0000_0100_0000_01b3);
        self.1 = (self.1 ^ u64::from(byte)).wrapping_mul(0x9e37_79b9_7f4a_7c15);
    }

    fn bytes(&mut self, bytes: &[u8]) {
        for &byte in bytes {
            self.byte(byte);
        }
    }

    fn u32(&mut self, value: u32) {
        self.bytes(&value.to_le_bytes());
    }

    fn f32(&mut self, value: f32) {
        self.u32(value.to_bits());
    }

    fn flag(&mut self, value: bool) {
        self.byte(u8::from(value));
    }
}

fn hash_block(hash: &mut ShapeHash, rel: Vec2, outline: &geometry::Outline) {
    use crate::definitions::Shape as BlockShape;
    hash.f32(rel.x);
    hash.f32(rel.y);
    hash.f32(outline.size.x);
    hash.f32(outline.size.y);
    hash.byte(match outline.shape {
        BlockShape::Stack => 0,
        BlockShape::Hat => 1,
        BlockShape::Cap => 2,
        BlockShape::Round => 3,
        BlockShape::Boolean => 4,
        BlockShape::Square => 5,
    });
    hash.flag(outline.define_hat);
    hash.flag(outline.rtl);
    hash.byte(match outline.cat_ears {
        None => 0,
        Some(geometry::CatEars::Up) => 1,
        Some(geometry::CatEars::LeftDown) => 2,
        Some(geometry::CatEars::RightDown) => 3,
    });
    hash.f32(outline.scale.padding);
    hash.f32(outline.scale.corner);
    hash.f32(outline.scale.notch);
    hash.flag(outline.scale.custom);
    hash.u32(outline.mouths.len() as u32);
    for mouth in &outline.mouths {
        hash.f32(mouth.top);
        hash.f32(mouth.height);
        hash.f32(mouth.edge);
        hash.flag(mouth.bottom_notch);
    }
}

/// Radius of each of four successive box blurs whose combined variance matches `sigma²`.
///
/// One box of radius `r` has variance `r(r+1)/3`, so four boxes match a Gaussian of
/// `sigma ≈ 2·sqrt(r(r+1)/3)`. Four O(1)-per-pixel passes approximate the Gaussian within ~2%
/// while costing the same at sigma 2 or sigma 16; the old separable kernel cost O(sigma) per pixel.
fn box_radius(sigma: f32) -> usize {
    if sigma <= 0.25 {
        return 0;
    }
    (((1.0 + 3.0 * sigma * sigma).sqrt() - 1.0) * 0.5).round() as usize
}

fn box_blur_axis(
    input: &[f32],
    output: &mut [f32],
    width: usize,
    height: usize,
    radius: usize,
    horizontal: bool,
) {
    if radius == 0 {
        output.copy_from_slice(input);
        return;
    }
    let lines = if horizontal { height } else { width };
    let len = if horizontal { width } else { height };
    if len == 0 {
        return;
    }
    let stride = if horizontal { 1 } else { width };
    let scale = 1.0 / (2 * radius + 1) as f32;
    let head = radius.min(len);
    let mid_end = len.saturating_sub(radius + 1);
    for line in 0..lines {
        let base = if horizontal { line * width } else { line };
        let mut sum = 0.0_f32;
        for pos in 0..=head.min(len - 1) {
            sum += input[base + pos * stride];
        }
        let mut pos = 0usize;
        while pos < head {
            output[base + pos * stride] = sum * scale;
            let add = pos + radius + 1;
            if add < len {
                sum += input[base + add * stride];
            }
            pos += 1;
        }
        while pos < mid_end {
            output[base + pos * stride] = sum * scale;
            sum += input[base + (pos + radius + 1) * stride]
                - input[base + (pos - radius) * stride];
            pos += 1;
        }
        while pos < len {
            output[base + pos * stride] = sum * scale;
            if pos >= radius {
                sum -= input[base + (pos - radius) * stride];
            }
            pos += 1;
        }
    }
}

fn blur_mask(mask: &mut [f32], width: usize, height: usize, sigma: f32) {
    let radius = box_radius(sigma);
    if radius == 0 {
        return;
    }
    let mut other = vec![0.0; mask.len()];
    for _ in 0..4 {
        box_blur_axis(mask, &mut other, width, height, radius, true);
        box_blur_axis(&other, mask, width, height, radius, false);
    }
}

fn transfer_alpha(alpha: f32) -> f32 {
    // Linear interpolation between entries in feFuncA's table, then the feFlood opacity.
    (alpha * TRANSFER_SCALE).min(1.0) * FLOOD_OPACITY
}

/// Rasterize one local tile: mask at `mask` scale around the tile, box-blur it, transfer alpha and
/// colour. Returns the exact local rectangle drawn by the texture and its UV rectangle.
#[allow(clippy::too_many_arguments)]
fn rasterize_tile(
    filter: StackFilter,
    color: Color32,
    anchor: Pos2,
    ppu: f32,
    tile_local: Rect,
    blocks: &[&layout::PlacedBlock],
    occluders: &[&layout::PlacedBlock],
) -> Option<(Rect, Rect, ColorImage)> {
    let tx0 = (tile_local.min.x * ppu).floor() as i64;
    let tx1 = (tile_local.max.x * ppu).ceil() as i64;
    let ty0 = (tile_local.min.y * ppu).floor() as i64;
    let ty1 = (tile_local.max.y * ppu).ceil() as i64;
    if tx1 <= tx0 || ty1 <= ty0 {
        return None;
    }
    let out_w = (tx1 - tx0) as usize;
    let out_h = (ty1 - ty0) as usize;
    let uv = Rect::from_min_max(
        pos2(
            ((tile_local.min.x * ppu - tx0 as f32) / (tx1 - tx0) as f32).clamp(0.0, 1.0),
            ((tile_local.min.y * ppu - ty0 as f32) / (ty1 - ty0) as f32).clamp(0.0, 1.0),
        ),
        pos2(
            ((tile_local.max.x * ppu - tx0 as f32) / (tx1 - tx0) as f32).clamp(0.0, 1.0),
            ((tile_local.max.y * ppu - ty0 as f32) / (ty1 - ty0) as f32).clamp(0.0, 1.0),
        ),
    );

    let sigma = filter.sigma() * ppu;
    let radius = box_radius(sigma);
    let support = 4 * radius; // four box passes, each radius wide
    let mx0 = tx0 - support as i64;
    let my0 = ty0 - support as i64;
    let mask_w = out_w + support * 2;
    let mask_h = out_h + support * 2;
    let mut mask = vec![0.0_f32; mask_w * mask_h];
    if filter == StackFilter::DragShadow {
        // The drag shadow is a blurred silhouette: filling each block's outline polygon directly
        // avoids tessellating its antialiased stroke and fringe only to throw those triangles away.
        rasterize_local_polygons(
            &mut mask,
            mask_w,
            mask_h,
            blocks.iter().copied(),
            anchor,
            ppu,
            pos2(mx0 as f32, my0 as f32),
        );
    } else {
        rasterize_local_paths(
            &mut mask,
            mask_w,
            mask_h,
            blocks.iter().copied(),
            anchor,
            ppu,
            pos2(mx0 as f32, my0 as f32),
            filter != StackFilter::Glow,
        );
    }

    let coverage = if filter == StackFilter::PathGlow {
        let mut coverage = vec![0.0_f32; out_w * out_h];
        for row in 0..out_h {
            let src = (row + support) * mask_w + support;
            let dst = row * out_w;
            coverage[dst..dst + out_w].copy_from_slice(&mask[src..src + out_w]);
        }
        rasterize_local_paths(
            &mut coverage,
            out_w,
            out_h,
            occluders.iter().copied(),
            anchor,
            ppu,
            pos2(tx0 as f32, ty0 as f32),
            true,
        );
        Some(coverage)
    } else {
        None
    };

    blur_mask(&mut mask, mask_w, mask_h, sigma);

    let mut pixels = Vec::with_capacity(out_w * out_h);
    for row in 0..out_h {
        let src = (row + support) * mask_w + support;
        for col in 0..out_w {
            let alpha = match filter {
                StackFilter::Glow => transfer_alpha(mask[src + col]),
                StackFilter::PathGlow => {
                    transfer_alpha(mask[src + col]) * (1.0 - coverage.as_ref().unwrap()[row * out_w + col])
                }
                // SourceAlpha, followed by a linear feFuncA (core/block_drag_surface.js:149–164).
                StackFilter::DragShadow => mask[src + col],
            };
            pixels.push(Color32::from_rgba_unmultiplied(
                color.r(),
                color.g(),
                color.b(),
                (alpha * f32::from(color.a())).round() as u8,
            ));
        }
    }
    Some((
        tile_local,
        uv,
        ColorImage::new([out_w, out_h], pixels),
    ))
}

#[allow(clippy::too_many_arguments)]
fn rasterize_local_paths<'a>(
    mask: &mut [f32],
    width: usize,
    height: usize,
    blocks: impl Iterator<Item = &'a layout::PlacedBlock>,
    anchor: Pos2,
    ppu: f32,
    origin_px: Pos2,
    include_stroke: bool,
) {
    if width == 0 || height == 0 {
        return;
    }
    let region = Rect::from_min_max(
        pos2(origin_px.x / ppu, origin_px.y / ppu),
        pos2(
            (origin_px.x + width as f32) / ppu,
            (origin_px.y + height as f32) / ppu,
        ),
    );
    let mut vertices = Vec::new();
    let mut indices = Vec::new();
    let mut scratch = geometry::TriangulateScratch::default();
    for block in blocks {
        let local_bounds = block
            .measure
            .outline
            .bounds()
            .translate(block.at - anchor)
            .expand(PATH_STROKE);
        if !local_bounds.intersects(region) {
            continue;
        }
        vertices.clear();
        indices.clear();
        geometry::triangulate_outline(
            &block.measure.outline,
            block.at - anchor,
            Color32::WHITE,
            Stroke::new(PATH_STROKE, Color32::WHITE),
            &mut vertices,
            &mut indices,
            &mut scratch,
        );
        let (triangles, _) = indices.as_chunks::<3>();
        for &triangle in triangles {
            let vertices = triangle.map(|i| vertices[i as usize]);
            let is_fringe = |vertex: &geometry::SolidVertex| {
                let [role, aa] = vertex.extrude;
                let fill = role == 0.0 || role == geometry::AA_FILL_INSET;
                let stroke_core = role.abs() == PATH_STROKE && aa == 0.0;
                !(fill || (include_stroke && stroke_core))
            };
            if vertices.iter().any(is_fringe) {
                continue;
            }
            let points = vertices.map(|vertex| {
                // Keep exact fill bounds and the centered SVG stroke for filters that consume the full path.
                let half_stroke = if vertex.extrude[0].abs() == PATH_STROKE {
                    vertex.extrude[0] * 0.5
                } else {
                    0.0
                };
                let at = pos2(
                    vertex.pos[0] + vertex.normal[0] * half_stroke,
                    vertex.pos[1] + vertex.normal[1] * half_stroke,
                );
                pos2(
                    at.x * ppu - origin_px.x,
                    at.y * ppu - origin_px.y,
                )
            });
            rasterize_triangle(mask, width, points);
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn rasterize_local_polygons<'a>(
    mask: &mut [f32],
    width: usize,
    height: usize,
    blocks: impl Iterator<Item = &'a layout::PlacedBlock>,
    anchor: Pos2,
    ppu: f32,
    origin_px: Pos2,
) {
    if width == 0 || height == 0 {
        return;
    }
    let region = Rect::from_min_max(
        pos2(origin_px.x / ppu, origin_px.y / ppu),
        pos2(
            (origin_px.x + width as f32) / ppu,
            (origin_px.y + height as f32) / ppu,
        ),
    );
    let mut path: Vec<Pos2> = Vec::with_capacity(128);
    for block in blocks {
        let rel = block.at - anchor;
        let local_bounds = block
            .measure
            .outline
            .bounds()
            .translate(rel)
            .expand(PATH_STROKE);
        if !local_bounds.intersects(region) {
            continue;
        }
        block.measure.outline.write_points(&mut path);
        for point in &mut path {
            point.x = (point.x + rel.x) * ppu - origin_px.x;
            point.y = (point.y + rel.y) * ppu - origin_px.y;
        }
        fill_polygon(mask, width, height, &path);
    }
}

fn fill_polygon(mask: &mut [f32], width: usize, height: usize, path: &[Pos2]) {
    if path.len() < 3 {
        return;
    }
    let pixel = |pos: f32| (pos - 0.5).ceil().max(0.0) as usize;
    let mut min_y = f32::INFINITY;
    let mut max_y = f32::NEG_INFINITY;
    for point in path {
        min_y = min_y.min(point.y);
        max_y = max_y.max(point.y);
    }
    if !min_y.is_finite() || !max_y.is_finite() {
        return;
    }
    let first_y = pixel(min_y).min(height);
    let end_y = pixel(max_y).min(height);
    let mut crossings: Vec<f32> = Vec::with_capacity(16);
    for y in first_y..end_y {
        let sample_y = y as f32 + 0.5;
        crossings.clear();
        let mut previous = path[path.len() - 1];
        for &point in path {
            let crosses = (previous.y <= sample_y && point.y > sample_y)
                || (point.y <= sample_y && previous.y > sample_y);
            if crosses {
                let t = (sample_y - previous.y) / (point.y - previous.y);
                crossings.push(previous.x + (point.x - previous.x) * t);
            }
            previous = point;
        }
        if crossings.len() < 2 {
            continue;
        }
        crossings.sort_unstable_by(|a, b| a.total_cmp(b));
        for pair in crossings.chunks_exact(2) {
            let x0 = pixel(pair[0]).min(width);
            let x1 = pixel(pair[1]).min(width).max(x0);
            if x1 > x0 {
                mask[y * width + x0..y * width + x1].fill(1.0);
            }
        }
    }
}

fn rasterize_triangle(mask: &mut [f32], width: usize, [a, b, c]: [Pos2; 3]) {
    let pixel = |pos: f32| (pos - 0.5).ceil().max(0.0) as usize;
    let first_y = pixel(a.y.min(b.y).min(c.y));
    let end_y = pixel(a.y.max(b.y).max(c.y)).min(mask.len() / width);
    for y in first_y..end_y {
        let sample_y = y as f32 + 0.5;
        let mut left = f32::INFINITY;
        let mut right = f32::NEG_INFINITY;
        for (start, end) in [(a, b), (b, c), (c, a)] {
            if sample_y >= start.y.min(end.y) && sample_y < start.y.max(end.y) {
                let x = start.x + (end.x - start.x) * (sample_y - start.y) / (end.y - start.y);
                left = left.min(x);
                right = right.max(x);
            }
        }
        if !left.is_finite() || !right.is_finite() || right <= left {
            continue;
        }
        let x0 = pixel(left).min(width);
        let x1 = pixel(right).min(width).max(x0);
        mask[y * width + x0..y * width + x1].fill(1.0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn svg_transfer_saturates_the_first_sixteenth() {
        assert_eq!(transfer_alpha(0.0), 0.0);
        assert_eq!(transfer_alpha(1.0 / (2.0 * TRANSFER_SCALE)), 0.5);
        assert_eq!(transfer_alpha(1.0 / TRANSFER_SCALE), 1.0);
        assert_eq!(transfer_alpha(1.0), FLOOD_OPACITY);
    }

    fn test_block(id: &str, at: Pos2, color: Color32) -> layout::PlacedBlock {
        let outline = geometry::Outline {
            size: vec2(80.0, 40.0),
            shape: crate::definitions::Shape::Stack,
            mouths: Vec::new(),
            define_hat: false,
            rtl: false,
            scale: rw_addons::theme::ShapeScale::DEFAULT,
            cat_ears: None,
            flatten: geometry::Flatten::CANONICAL,
        };
        let bounds = outline.bounds();
        layout::PlacedBlock {
            id: id.into(),
            at,
            bounds,
            ink: bounds,
            run_range: 0..0,
            image_range: 0..0,
            measure: Arc::new(layout::Measure {
                outline,
                cat_flick_outlines: None,
                colors: [color; 3],
                quaternary: color,
                arrow_color: color,
                empty_color: color,
                decorations: Vec::new(),
                fields: Vec::new(),
                ports: Vec::new(),
                children: Vec::new(),
                empty: Vec::new(),
                stack_height: 40.0,
                stack_width: 80.0,
                tail_has_next: true,
            }),
            tertiary: color,
        }
    }

    #[test]
    fn moving_drag_overlay_reuses_shadow_texture_across_pan_and_zoom() {
        let color = Color32::from_black_alpha(128);
        let block = test_block("block", Pos2::ZERO, color);
        let ctx = egui::Context::default();
        ctx.run_ui(egui::RawInput::default(), |ui| {
            let painter = ui
                .painter()
                .with_clip_rect(Rect::from_min_size(Pos2::ZERO, vec2(800.0, 600.0)));
            let mut cache = None;
            let origin = pos2(100.0, 100.0);
            let view = View { origin, zoom: 1.0 };
            let shape = StackGlow::shape(
                &mut cache,
                &painter,
                view,
                color,
                StackFilter::DragShadow,
                std::iter::once(&block),
                &[],
            )
            .unwrap();
            let rect = shape.visual_bounding_rect();
            let cached = cache.as_mut().unwrap();
            let texture = cached.tiles.values().next().unwrap().texture.id();
            let raster_before = crate::GLOW_RASTERS.with(|count| count.get());
            for frame in 1..=20 {
                let delta = vec2(frame as f32 * 0.5, frame as f32 * 0.5);
                let moved = cached
                    .translated_drag_shape(
                        &painter,
                        View {
                            origin: origin + delta,
                            ..view
                        },
                        color,
                    )
                    .unwrap();
                assert_eq!(texture, cached.tiles.values().next().unwrap().texture.id());
                let moved_rect = moved.visual_bounding_rect();
                let expected = rect.translate(delta);
                assert!(
                    (moved_rect.min - expected.min).length() < 1e-3
                        && (moved_rect.max - expected.max).length() < 1e-3
                );
            }
            // Zooming scales the same local texture instead of re-rasterizing it.
            let zoomed = cached
                .translated_drag_shape(
                    &painter,
                    View { zoom: 2.0, ..view },
                    color,
                )
                .unwrap();
            assert!(zoomed.visual_bounding_rect().width() > rect.width());
            assert_eq!(texture, cached.tiles.values().next().unwrap().texture.id());
            assert_eq!(
                raster_before,
                crate::GLOW_RASTERS.with(|count| count.get()),
                "panning and zooming the drag shadow must reuse its cached tiles"
            );
            assert!(
                cached
                    .translated_drag_shape(&painter, view, Color32::from_black_alpha(64))
                    .is_none()
            );
        })
        .drop_without_applying_deltas();
    }

    #[test]
    fn glow_uses_world_unit_sigma_and_box_blur_matches_gaussian() {
        // The `feGaussianBlur` sits inside the `scale(zoom)`-transformed canvas and
        // `updateStackGlowScale_` (core/workspace_svg.js:1949-1956) has no caller, so its
        // `stdDeviation: 4` (core/colours.js:112) is 4 *workspace* units: the glow is 4 × zoom CSS
        // px wide on screen. The texture is rasterized in those same workspace units, so the
        // sigma in texels equals `sigma × pixels_per_unit` and does not depend on zoom or DPR.
        assert_eq!(StackFilter::Glow.sigma(), SIGMA);
        assert_eq!(StackFilter::DragShadow.sigma(), DRAG_SIGMA);
        let width = 256;
        let mut mask = vec![0.0; width * width];
        for y in [64.0, 128.0] {
            let a = pos2(64.0, y);
            let b = pos2(192.0, y);
            let c = pos2(192.0, y + 64.0);
            let d = pos2(64.0, y + 64.0);
            rasterize_triangle(&mut mask, width, [a, b, c]);
            rasterize_triangle(&mut mask, width, [a, c, d]);
        }
        let sigma = 4.0;
        let mut blurred = mask.clone();
        blur_mask(&mut blurred, width, width, sigma);
        assert_eq!(transfer_alpha(blurred[128 * width + 128]), 1.0);
        // At sigma 4 the blurred left edge (x = 64) passes the SVG alpha transfer's half point a
        // little over 7.5 px out and is still faintly visible at 13.5 px.
        let at = |x: usize| transfer_alpha(blurred[128 * width + x]);
        assert!(at(58) > 0.5);
        assert!(at(56) < 0.5);
        assert!(at(52) > 0.0);
    }

    #[test]
    fn glow_tiles_are_reused_across_scrolling_and_zooming() {
        let color = Color32::from_rgb(0xff, 0xf2, 0x00);
        let blocks: Vec<_> = (0..30)
            .map(|i| test_block(&format!("b{i}"), pos2(0.0, i as f32 * 48.0), color))
            .collect();
        let refs: Vec<&layout::PlacedBlock> = blocks.iter().collect();
        let ctx = egui::Context::default();
        ctx.run_ui(egui::RawInput::default(), |ui| {
            let painter = ui
                .painter()
                .with_clip_rect(Rect::from_min_size(Pos2::ZERO, vec2(800.0, 600.0)));
            let mut cache = None;
            let base = View {
                origin: pos2(0.0, 100.0),
                zoom: 1.0,
            };
            let shape = StackGlow::shape(
                &mut cache,
                &painter,
                base,
                color,
                StackFilter::Glow,
                refs.iter().copied(),
                &[],
            )
            .unwrap();
            assert!(shape.visual_bounding_rect().is_positive());
            let cached = cache.as_mut().unwrap();
            let tiles_before = cached.tiles.len();
            let rasters_before = crate::GLOW_RASTERS.with(|count| count.get());
            assert!(tiles_before > 0 && rasters_before > 0);

            // Small pans and zooming stay inside the prefetched tiles and the local texture
            // grid, so they neither walk nor rasterize anything new.
            for offset in [vec2(40.0, 30.0), vec2(-30.0, 60.0), vec2(10.0, -20.0)] {
                StackGlow::shape(
                    &mut cache,
                    &painter,
                    View {
                        origin: base.origin + offset,
                        ..base
                    },
                    color,
                    StackFilter::Glow,
                    refs.iter().copied(),
                    &[],
                )
                .unwrap();
            }
            let zoomed = StackGlow::shape(
                &mut cache,
                &painter,
                View { zoom: 2.0, ..base },
                color,
                StackFilter::Glow,
                refs.iter().copied(),
                &[],
            )
            .unwrap();
            assert!(zoomed.visual_bounding_rect().is_positive());
            let cached = cache.as_mut().unwrap();
            assert_eq!(cached.tiles.len(), tiles_before);
            assert_eq!(crate::GLOW_RASTERS.with(|count| count.get()), rasters_before);

            // Panning far enough exposes a new tile row; only the newly exposed tiles are built.
            let panned = View {
                origin: pos2(0.0, -400.0),
                ..base
            };
            StackGlow::shape(
                &mut cache,
                &painter,
                panned,
                color,
                StackFilter::Glow,
                refs.iter().copied(),
                &[],
            )
            .unwrap();
            let cached = cache.as_mut().unwrap();
            let tiles_after_pan = cached.tiles.len();
            let rasters_after_pan = crate::GLOW_RASTERS.with(|count| count.get());
            assert!(tiles_after_pan > tiles_before);
            assert!(rasters_after_pan > rasters_before);

            // Returning to the first view reuses those tiles without rasterizing again.
            StackGlow::shape(
                &mut cache,
                &painter,
                base,
                color,
                StackFilter::Glow,
                refs.iter().copied(),
                &[],
            )
            .unwrap();
            let cached = cache.as_mut().unwrap();
            assert_eq!(cached.tiles.len(), tiles_after_pan);
            assert_eq!(
                crate::GLOW_RASTERS.with(|count| count.get()),
                rasters_after_pan
            );
        })
        .drop_without_applying_deltas();
    }

    #[test]
    fn path_glow_keeps_a_sharp_cutout_edge_and_reuses_tiles() {
        let color = Color32::from_rgb(0xff, 0xf2, 0x00);
        let active = test_block("active", Pos2::ZERO, color);
        let occluder = test_block("later", pos2(60.0, -30.0), color);
        // The occluder overlaps the halo above the active block, where the glow is brightest.
        let filter_rect = Rect::from_min_max(pos2(-40.0, -20.0), pos2(120.0, 60.0));
        let ppu = StackFilter::PathGlow.pixels_per_unit(filter_rect);
        assert_eq!(ppu, PIXELS_PER_UNIT_PATH, "a normal block keeps the sharp local grid");
        let (_, uv, image) = rasterize_tile(
            StackFilter::PathGlow,
            color,
            Pos2::ZERO,
            ppu,
            filter_rect,
            &[&active],
            &[&occluder],
        )
        .unwrap();
        assert_eq!(uv, Rect::from_min_max(Pos2::ZERO, pos2(1.0, 1.0)));
        let [w, h] = image.size;
        let sample = |local: Pos2| -> u8 {
            let x = ((local.x - filter_rect.min.x) * ppu).floor() as usize;
            let y = ((local.y - filter_rect.min.y) * ppu).floor() as usize;
            image.pixels[y.clamp(0, h - 1) * w + x.clamp(0, w - 1)].a()
        };
        // Just outside the occluder's 1wu stroke (which starts at x = 59.5) the halo is still
        // bright; one texel inside the stroke the cutout is already fully transparent.
        assert!(sample(pos2(59.0, -5.0)) > 200);
        assert_eq!(sample(pos2(60.0, -5.0)), 0, "the later block cuts the halo out");
        // Inside the active block itself the halo is cut out as well (SourceGraphic over glow).
        assert_eq!(sample(pos2(40.0, 20.0)), 0);

        let ctx = egui::Context::default();
        ctx.run_ui(egui::RawInput::default(), |ui| {
            let painter = ui
                .painter()
                .with_clip_rect(Rect::from_min_size(Pos2::ZERO, vec2(800.0, 600.0)));
            let mut cache = None;
            let view = View {
                origin: pos2(100.0, 100.0),
                zoom: 1.0,
            };
            let shape = StackGlow::shape(
                &mut cache,
                &painter,
                view,
                color,
                StackFilter::PathGlow,
                std::iter::once(&active),
                &[&occluder],
            )
            .unwrap();
            assert!(shape.visual_bounding_rect().is_positive());
            let cached = cache.as_mut().unwrap();
            let raster_before = crate::GLOW_RASTERS.with(|count| count.get());
            let tiles_before = cached.tiles.len();
            let now = painter.ctx().cumulative_frame_nr();
            cached.shape_for_view(view, painter.clip_rect(), now).unwrap();
            let zoomed = View { zoom: 2.0, ..view };
            cached
                .shape_for_view(zoomed, painter.clip_rect(), now)
                .unwrap();
            let panned = View {
                origin: view.origin + vec2(20.0, 10.0),
                ..view
            };
            cached
                .shape_for_view(panned, painter.clip_rect(), now)
                .unwrap();
            assert_eq!(
                raster_before,
                crate::GLOW_RASTERS.with(|count| count.get()),
                "path glow must reuse cached tiles across pan and zoom"
            );
            assert_eq!(tiles_before, cached.tiles.len());
        })
        .drop_without_applying_deltas();
    }
}
