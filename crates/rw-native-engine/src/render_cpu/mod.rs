//! A renderer without a screen: it answers what projects ask about pictures (touching, colors, sizes) and
//! draws nothing, or a still picture when asked for one.
//!
//! The answers are those that scratch-render computes on the CPU (RenderWebGL.js, Drawable.js, Silhouette.js
//! of TurboWarp/scratch-render, MPL-2.0; the browser's renderer in `engine/web/render` ports the same code).
//! Unlike there, large areas of color are never handed to a GPU, whose answers differ at the edges.
//!
//! Everything waits until it is needed: adding a costume only measures it, a question about its shape makes
//! one bit per texel, and only a question about colors keeps its pixels. The pen layer is painted when a
//! color question looks at it, or beside the scripts when too many commands have come together.

mod costume;
mod effects;
mod jpeg;
mod math;
mod outline;
mod painter;
mod pen;
mod pictures;
mod svg;

use crate::render::{Bounds, ColorQuery, CostumeSpec, Metrics, Renderer};
use costume::{Costume, Kind, Picture};
pub use costume::Picture as DecodedPicture;
pub use effects::convert as convert_effects;
use effects::{convert, transform_color, transform_point, GHOST, PIXELATE, SHAPE};
pub use math::{Affine, Pose};
use math::{ceil, clamp, clamp_u8, floor, floor_i32, intersection, meets, snap, union};
use outline::{Columns, Hull, Outline, Reach};
use painter::{Painter, Stage};
use pictures::{Files, Pictures};
pub use svg::Fonts;
use std::cell::Cell;
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::time::Instant;

/// Addresses are multiples of 16 and spread well enough with one multiplication.
#[derive(Clone, Copy, Default)]
struct AddressHasher(u64);

impl std::hash::Hasher for AddressHasher {
    fn finish(&self) -> u64 { self.0 }
    fn write(&mut self, _: &[u8]) { unreachable!("only addresses are hashed") }
    fn write_u32(&mut self, v: u32) { self.0 = (v as u64).wrapping_mul(0x9E3779B97F4A7C15).rotate_left(26) }
}

impl std::hash::BuildHasher for AddressHasher {
    type Hasher = AddressHasher;
    fn build_hasher(&self) -> AddressHasher { AddressHasher(0) }
}

/// The words of a target that decide how it looks (engine/docs/architecture.md, "Target struct").
#[derive(Clone, Copy)]
struct Look {
    x: f64,
    y: f64,
    direction: f64,
    size: f64,
    effects: [f64; 7],
    costume: u32,
    style: i32,
    visible: bool,
}

/// How a sprite looked when it left a stamp.
fn stamp_look(s: &[f32]) -> Look {
    Look {
        x: s[1] as f64,
        y: s[2] as f64,
        direction: s[3] as f64,
        size: s[4] as f64,
        effects: std::array::from_fn(|k| s[6 + k] as f64),
        costume: s[0].round() as u32,
        style: s[5] as i32,
        visible: true,
    }
}

impl Look {
    #[inline]
    fn read(mem: &[u8], target: u32) -> Look {
        let t: &[u8; 192] = mem[target as usize..][..192].try_into().unwrap();
        let f = |at: usize| f64::from_le_bytes(t[at..at + 8].try_into().unwrap());
        let i = |at: usize| i32::from_le_bytes(t[at..at + 4].try_into().unwrap());
        Look {
            x: f(0),
            y: f(8),
            direction: f(16),
            size: f(24),
            effects: [f(40), f(48), f(56), f(64), f(72), f(80), f(88)],
            costume: i(188).wrapping_add(i(96)) as u32,
            style: i(108),
            visible: i(100) != 0,
        }
    }
}

fn is_visible(mem: &[u8], target: u32) -> bool { mem[target as usize + 100..][..4] != [0; 4] }
fn is_stage(mem: &[u8], target: u32) -> bool { mem[target as usize + 124..][..4] != [0; 4] }

/// What was worked out for a target, kept until what it came from changes.
#[derive(Clone)]
struct State {
    look: Look,
    /// Counts the changes that anybody can see.
    version: u32,
    fx: [f64; 7],
    mask: u32,
    affine: Affine,
    /// `getAABB`
    aabb: Bounds,
    /// Points of the visible part once "touching edge" has measured them. From then on scratch-render uses
    /// the smaller box around them for every question, until the shape changes.
    hull: Option<Hull>,
    /// `getFastBounds`, and the same with whole numbers.
    fast: Bounds,
    snapped: Bounds,
    /// `useNearest`
    nearest: bool,
    revision: u32,
    outline: Option<Arc<Outline>>,
    /// Outside of this box nothing touches; empty when nothing ever does. Valid with an outline.
    reach: Bounds,
    reach_set: bool,
}

/// Direction and scale as drawn (`RenderedTarget._getRenderedDirectionAndScale`).
fn pose(look: &Look, costume: &Costume) -> Pose {
    let direction = if look.style == 0 { look.direction } else { 90.0 };
    let sx = if look.style == 1 && look.direction < 0.0 { -look.size } else { look.size };
    Pose { direction, scale: [sx, look.size], size: costume.size, center: costume.center }
}

/// `useNearest` of the skins. Sizes are the same on both axes but for the sign.
fn use_nearest(costume: &Costume, size: f64, direction: f64, mask: u32) -> bool {
    match costume.kind {
        Kind::Svg { .. } => mask & SHAPE == 0 && direction % 90.0 == 0.0 && size.abs() > 99.0 && size.abs() < 101.0,
        _ => true,
    }
}

impl State {
    fn new(look: Look, costume: &Costume, exact: bool) -> State {
        let pose = pose(&look, costume);
        let (fx, mask) = convert(&look.effects);
        let mut state = State {
            look,
            version: 0,
            fx,
            mask,
            affine: Affine::new(look.x, look.y, &pose, exact),
            aabb: Bounds::default(),
            hull: None,
            fast: Bounds::default(),
            snapped: Bounds::default(),
            nearest: use_nearest(costume, look.size, pose.direction, mask),
            revision: 0,
            outline: None,
            reach: Bounds::default(),
            reach_set: false,
        };
        state.moved();
        state
    }

    /// After every change of the matrix or the hull.
    fn moved(&mut self) {
        self.reach_set = false;
        self.aabb = self.affine.aabb();
        self.fast = match &self.hull {
            Some(points) if !points.is_empty() => {
                let m = &self.affine;
                let mut b = Bounds { left: f64::INFINITY, right: f64::NEG_INFINITY, top: f64::NEG_INFINITY, bottom: f64::INFINITY };
                for (px, py) in points.iter().map(|p| (p.0 as f64, p.1 as f64)) {
                    let x = (px * m.m0 + py * m.m4 + m.m12) as f32 as f64;
                    let y = (px * m.m1 + py * m.m5 + m.m13) as f32 as f64;
                    b = Bounds { left: b.left.min(x), right: b.right.max(x), top: b.top.max(y), bottom: b.bottom.min(y) };
                }
                b
            }
            _ => self.aabb,
        };
        self.snapped = snap(self.fast);
    }

    fn set_reach(&mut self) {
        if self.reach_set {
            return;
        }
        self.reach_set = true;
        const NOWHERE: Bounds = Bounds { left: f64::INFINITY, right: f64::NEG_INFINITY, top: f64::NEG_INFINITY, bottom: f64::INFINITY };
        self.reach = match self.local_reach() {
            None => NOWHERE,
            Some(r) if r.iter().all(|v| v.is_finite()) => {
                let [l, r, t, b] = r;
                let corners = [(l, t), (r, t), (l, b), (r, b)].map(|(u, v)| self.affine.stage(u, v));
                let mut out = NOWHERE;
                for (x, y) in corners {
                    // Generous, because everything in here is rounded.
                    out = union(&out, &Bounds { left: x - 0.5, right: x + 0.5, top: y + 0.5, bottom: y - 0.5 });
                }
                out
            }
            Some(_) => Bounds { left: f64::NEG_INFINITY, right: f64::INFINITY, top: f64::INFINITY, bottom: f64::NEG_INFINITY },
        };
    }

    fn local_reach(&self) -> Option<Reach> {
        if !self.affine.is_finite() {
            return None;
        }
        self.outline.as_ref()?.reach(self.nearest, self.mask & SHAPE != 0)
    }

    /// `getLocalPosition`
    #[inline]
    fn local(&self, size: [f64; 2], x: f64, y: f64) -> [f32; 2] {
        let p = self.affine.local(x, y);
        if self.mask & SHAPE != 0 && p.iter().all(|v| (0.0..1.0).contains(v)) { transform_point(&self.fx, self.mask, size, p) } else { p }
    }

    /// `isTouching`
    #[inline]
    fn touching(&self, size: [f64; 2], x: f64, y: f64) -> bool {
        self.outline.as_ref().is_some_and(|o| o.touching(self.local(size, x, y), self.nearest))
    }

    /// Sets the bits of the points on a row that touch, from `x0` to `x1`, which are numbered from `base`.
    fn touching_row(&self, size: [f64; 2], reach: &Reach, y: i32, x0: i32, x1: i32, base: i32, out: &mut [u64]) {
        let Some(outline) = &self.outline else { return };
        let (m, fy) = (&self.affine, y as f64);
        let (mut from, mut to) = (x0 as f64, x1 as f64);
        // Solve for the columns that can be in reach, a pixel more on each side.
        for (step, start, low, high) in [
            (-m.i0, 0.5 - fy * m.i4 - m.i12, reach[0], reach[1]),
            (m.i1, 0.5 + fy * m.i5 + m.i13, reach[2], reach[3]),
        ] {
            if step.abs() < 1e-9 {
                if start < low - 1e-4 || start > high + 1e-4 {
                    return;
                }
            } else {
                let (a, b) = ((low - start) / step, (high - start) / step);
                from = from.max(floor(a.min(b)) - 1.0);
                to = to.min(ceil(a.max(b)) + 1.0);
            }
        }
        if !(from <= to) {
            return;
        }
        let (from, to) = (from as i32, to as i32);
        if self.mask & SHAPE == 0 {
            outline.touching_row(m, self.nearest, fy, from, to, base, out);
        } else {
            for x in from..=to {
                let k = (x - base) as usize;
                out[k >> 6] |= (outline.touching(self.local(size, x as f64, fy), self.nearest) as u64) << (k & 63);
            }
        }
    }
}

/// `Drawable.sampleColor4b`
#[inline]
fn sample(state: &State, picture: &Picture, size: [f64; 2], mask: u32, x: f64, y: f64) -> [u8; 4] {
    let p = state.local(size, x, y);
    // Written so that NaN goes on, as in the original.
    if p.iter().any(|v| *v < 0.0 || *v > 1.0) {
        return [0; 4];
    }
    let (w, h) = picture.size();
    let texel = |v: f32, n: usize| {
        let v = v as f64 * (n - 1) as f64;
        // The original's integer maths turns NaN into the last texel.
        if v.is_nan() { n - 1 } else { floor_i32(v).clamp(0, n as i32 - 1) as usize }
    };
    let c = picture.at(texel(p[0], w), texel(p[1], h));
    if mask == 0 { c } else { transform_color(&state.fx, mask, c) }
}

/// Gives a costume's file again, by its global id.
pub use crate::render::Source;

/// Read-only view of a project's costumes and lazy asset source, shared with the GPU renderer.
#[derive(Clone)]
pub struct CostumeCatalog {
    all: Arc<[Option<Costume>]>,
    files: Arc<Files>,
}

impl CostumeCatalog {
    pub fn len(&self) -> usize { self.all.len() }
    pub fn is_empty(&self) -> bool { self.all.is_empty() }

    /// Size and rotation centre in Scratch units.
    pub fn metrics(&self, id: u32) -> Option<([f64; 2], [f64; 2])> {
        let c = self.all.get(id as usize)?.as_ref()?;
        Some((c.size, c.center))
    }

    pub fn is_svg(&self, id: u32) -> bool {
        self.all.get(id as usize).and_then(|c| c.as_ref()).is_some_and(|c| matches!(c.kind, Kind::Svg { .. }))
    }

    pub fn is_empty_costume(&self, id: u32) -> bool {
        self.all.get(id as usize).and_then(|c| c.as_ref()).is_none_or(|c| matches!(c.kind, Kind::Empty))
    }

    /// Mip scale for drawing this costume at `size_percent` (e.g. `sprite.size * stage_pixel_ratio`).
    pub fn scale_for(&self, id: u32, size_percent: f64) -> Option<f64> {
        let c = self.all.get(id as usize)?.as_ref()?;
        if matches!(c.kind, Kind::Empty) {
            return None;
        }
        c.scale_for(size_percent)
    }

    /// Whether scratch-render samples this costume with nearest-neighbour filtering.
    pub fn use_nearest(&self, id: u32, size_percent: f64, direction: f64, mask: u32) -> bool {
        self.all.get(id as usize).and_then(|c| c.as_ref()).is_none_or(|c| use_nearest(c, size_percent, direction, mask))
    }

    /// Decodes a bitmap or rasterizes an SVG at `scale`, reading lazily from `Source` when available.
    pub fn decode(&self, id: u32, scale: f64) -> Option<Arc<DecodedPicture>> {
        let c = self.all.get(id as usize)?.as_ref()?;
        self.files.picture(id, c, scale)
    }

    /// The project's and Scratch's bundled fonts, for speech bubbles and SVG text.
    pub fn fonts(&self) -> &Fonts { &self.files.fonts }

    /// Whether a lazy `Source` is attached instead of keeping copies of costume files in memory.
    pub fn has_source(&self) -> bool { self.files.source.lock().unwrap_or_else(|e| e.into_inner()).is_some() }

    /// Total bytes of raw costume files kept in memory (0 when all valid costumes come from `Source`).
    pub fn kept_bytes(&self) -> usize {
        self.all.iter().flatten().filter_map(|c| c.bytes.as_ref()).map(|b| b.len()).sum()
    }
}

/// Encodes RGBA8 pixels (top row first) as a PNG.
pub fn encode_png(width: u32, height: u32, rgba: &[u8]) -> anyhow::Result<Vec<u8>> {
    let mut out = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut out, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header()?;
        writer.write_image_data(rgba)?;
    }
    Ok(out)
}

/// So much memory may be needed for a while to decode pictures that somebody will likely ask for.
const SPARE: usize = 384 << 20;

#[derive(Default)]
struct Costumes {
    all: Vec<Option<Costume>>,
    outlines: HashMap<u32, (u32, Option<Arc<Outline>>), AddressHasher>,
    pictures: Pictures,
    files: Arc<Files>,
    /// Counts how often a question began to read another picture of a costume.
    changes: u32,
    /// A color question has come: pictures are kept from now on.
    colors: bool,
    /// The last large picture that was not there yet.
    lacked: Option<u32>,
}

impl Costumes {
    fn get(&self, id: u32) -> Option<&Costume> { self.all.get(id as usize)?.as_ref() }
    fn get_mut(&mut self, id: u32) -> Option<&mut Costume> { self.all.get_mut(id as usize)?.as_mut() }

    fn picture(&mut self, id: u32, scale: f64, keep: bool) -> Option<Arc<Picture>> {
        if let Some(known) = self.pictures.get(id, scale) {
            return known;
        }
        let costume = self.all.get(id as usize)?.as_ref()?;
        // Where large ones are wanted one after the other, the next can be made ready until it is asked for: at once if there
        // is memory for two, or when this one is done.
        let next = (costume.heavy && self.lacked.replace(id).is_some_and(|last| last + 1 == id)).then_some(id + 1);
        self.decode_beside(next, scale, true, false);
        let costume = self.all.get(id as usize)?.as_ref()?;
        let picture = self.files.picture(id, costume, scale);
        self.decode_beside(next, scale, false, false);
        // One that cannot be decoded is noted, or it would be tried for every question.
        if keep || picture.is_none() {
            self.pictures.put(id, scale, picture.clone());
        }
        picture
    }

    /// The picture that questions about colors read. `others`: whose are read for the same question afterwards.
    fn asked_picture(&mut self, id: u32, others: impl Iterator<Item = u32>) -> Option<Arc<Picture>> {
        let costume = self.get(id)?;
        let scale = costume.asked_scale()?;
        if costume.heavy {
            if let Some(known) = self.pictures.get(id, scale) {
                return known;
            }
            self.decode_beside(others, 0.0, true, false);
        }
        self.picture(id, scale, true)
    }

    fn outline(&mut self, id: u32) -> Option<Arc<Outline>> {
        let costume = self.get(id)?;
        let (revision, scale) = (costume.revision, costume.asked_scale()?);
        if let Some((known, outline)) = self.outlines.get(&id) {
            if *known == revision {
                return outline.clone();
            }
        }
        let outline = if costume.photo && !self.pictures.has(id, scale) {
            self.files.outline(id, costume, scale)
        } else {
            self.picture(id, scale, self.colors).map(|picture| Arc::new(Outline::new(&picture)))
        };
        self.outlines.insert(id, (revision, outline.clone()));
        outline
    }

    /// The same costumes for another thread, which keeps pictures of its own.
    fn for_stamps(&self) -> Costumes { Costumes { all: self.all.clone(), files: self.files.clone(), ..Costumes::default() } }

    /// Decodes large pictures that are not there yet on another thread: as they were shown, or at least at this scale.
    /// `spare`: only as far as that takes no more memory than the project has needed before, or little for a while.
    /// `outlines`: those of drawings with photos, and not the pictures.
    fn decode_beside(&self, wanted: impl IntoIterator<Item = u32>, least: f64, spare: bool, outlines: bool) {
        let mut wanted: Vec<_> = wanted.into_iter().filter_map(|id| {
            let costume = self.get(id).filter(|costume| costume.heavy)?;
            let scale = costume.asked_scale().unwrap_or(0.0).max(costume.scale_for(least * 100.0).unwrap_or(0.0));
            let known = if outlines {
                !costume.photo || matches!(costume.kind, Kind::Bitmap { .. }) || self.outlines.get(&id).is_some_and(|o| o.0 == costume.revision)
            } else {
                self.pictures.has(id, scale)
            };
            (scale > 0.0 && !known).then(|| (id, costume.clone(), scale))
        }).collect();
        if spare && !wanted.is_empty() {
            let (Some(now), Some(most)) = crate::engine::rss_mb() else { return };
            let mut room = (((most - now) * 1e6) as usize).saturating_sub(4 << 20).max(SPARE);
            // On the way there are a few copies of the pixels, of which a photo has five or so in each byte.
            let need = |costume: &Costume| costume.length * 40 + (costume.size[0] * costume.size[1]) as usize * 32;
            wanted.sort_by_key(|(_, costume, _)| need(costume));
            wanted.retain(|(_, costume, _)| {
                let fits = need(costume) < room;
                room -= if fits { need(costume) / 3 } else { 0 };
                fits
            });
        }
        self.files.ahead(wanted, outlines);
    }
}

/// The words of a target struct that `Look` reads, with what else is in them.
type RawLook = [u64; 14];

#[inline(always)]
fn raw_word(t: &[u8; 192], i: usize) -> u64 {
    // Position to size, effects to rotation style, and the first costume of the sprite.
    let at = if i < 4 { i * 8 } else if i < 13 { i * 8 + 8 } else { 184 };
    u64::from_le_bytes(t[at..at + 8].try_into().unwrap())
}

#[inline(always)]
fn raw_look(mem: &[u8], target: u32) -> RawLook {
    let t: &[u8; 192] = mem[target as usize..][..192].try_into().unwrap();
    std::array::from_fn(|i| raw_word(t, i))
}

/// Without a branch for each word.
#[inline(always)]
fn same_look(mem: &[u8], target: u32, raw: &RawLook) -> bool {
    let t: &[u8; 192] = mem[target as usize..][..192].try_into().unwrap();
    let mut odd = 0;
    for (i, word) in raw.iter().enumerate() {
        odd |= raw_word(t, i) ^ word;
    }
    odd == 0
}

/// A sprite as the last color question found it: the next one, a pixel further, mostly finds it unchanged.
struct Seen {
    target: u32,
    place: u32,
    version: u32,
    /// Belongs to a snapped box that is smaller than the costume's.
    hull: bool,
    raw: RawLook,
    snapped: Bounds,
}

/// Colors behind one sprite, kept as long as nothing else on the stage changes.
#[derive(Default)]
struct Scene {
    asker: u32,
    pen: u32,
    changes: u32,
    /// The other targets in the picture, with the version they were seen in.
    others: Vec<(u32, u32)>,
    /// 0xAARRGGBB, where AA tells in which scene the color was worked out.
    cells: Vec<u32>,
    age: u32,
    /// Another one for each scene.
    number: u32,
    /// The last question found it unchanged, and came from a small sprite.
    settled: bool,
}

/// Points of the sprite that last asked for a color, because projects ask for one color after the other.
#[derive(Default)]
struct Asker {
    /// State, its version, the costume's revision and the box in question.
    key: (usize, u32, u32, [i32; 4]),
    /// One bit per point; rows are filled when they are needed.
    rows: Vec<u64>,
    done: Vec<bool>,
    columns: Columns,
    /// `columns` holds for all rows.
    straight: bool,
}

/// Something that a color question can see.
struct Layer {
    /// Index into the states; `usize::MAX` is the pen layer.
    state: usize,
    size: [f64; 2],
    picture: Option<Arc<Picture>>,
    /// Outside of it the layer is transparent.
    area: [i32; 4],
}

const PEN: usize = usize::MAX;

/// So many points may a sprite cover that gets its answers in advance, with an edge around it. As in rt.blood.
const SMALL: f64 = 64.0;

fn is_small(b: &Bounds) -> bool { (b.right - b.left + 1.0) * (b.top - b.bottom + 1.0) <= SMALL }

/// All that can be seen behind a sprite.
struct Behind<'a> {
    states: &'a [State],
    layers: Vec<Layer>,
    pen: &'a [u8],
    pen_state: &'a State,
    pen_size: (usize, usize),
}

impl Behind<'_> {
    /// The color of a point, put together from the topmost layer down: 0xRRGGBB.
    #[inline]
    fn color(&self, x: i32, y: i32) -> u32 {
        let (fx, fy) = (x as f64, y as f64);
        let mut color = [0u8; 3];
        let mut alpha = 1.0;
        for layer in &self.layers {
            if alpha == 0.0 {
                break;
            }
            let [l, r, b, t] = layer.area;
            if x < l || x > r || y < b || y > t {
                continue;
            }
            let c = match &layer.picture {
                Some(picture) => sample(&self.states[layer.state], picture, layer.size, self.states[layer.state].mask, fx, fy),
                None => {
                    let p = self.pen_state.affine.local(fx, fy);
                    if p.iter().any(|v| *v < 0.0 || *v > 1.0) {
                        continue;
                    }
                    let texel = |v: f32, n: usize| floor_i32(v as f64 * (n - 1) as f64).clamp(0, n as i32 - 1) as usize;
                    let at = (texel(p[1], self.pen_size.1) * self.pen_size.0 + texel(p[0], self.pen_size.0)) * 4;
                    self.pen.get(at..at + 4).map_or([0; 4], |px| px.try_into().unwrap())
                }
            };
            // Rounded each time, because the original adds up in a Uint8ClampedArray.
            for k in 0..3 {
                color[k] = clamp_u8(color[k] as f64 + c[k] as f64 * alpha);
            }
            alpha *= 1.0 - c[3] as f64 / 255.0;
        }
        let [r, g, b] = color.map(|c| clamp_u8(c as f64 + 255.0 * alpha) as u32);
        r << 16 | g << 8 | b
    }
}

pub struct CpuRenderer {
    width: f64,
    height: f64,
    /// High quality pen: positions keep their fractions.
    exact: bool,
    /// False: nobody will ask for colors or a snapshot, so pen commands can be thrown away.
    keeps_pen: bool,
    costumes: Costumes,
    states: Vec<State>,
    places: HashMap<u32, usize, AddressHasher>,
    pen: pen::Pen,
    painter: Painter,
    pen_state: State,
    scene: Scene,
    asker: Asker,
    /// Rows of the asking sprite, one bit per point.
    rows: Vec<u64>,
    rows_done: Vec<bool>,
    other_row: Vec<u64>,
    /// (state, its box within the asker's)
    near: Vec<(usize, Bounds)>,
    /// By their place among the targets.
    seen: Vec<Option<Seen>>,
    /// Large costumes that were shown, and prepared beside the scripts if there was memory.
    prepared: Vec<u32>,
    asks_touching: bool,
}

impl Default for CpuRenderer {
    fn default() -> Self { CpuRenderer::new(480.0, 360.0) }
}

/// The pen layer as a drawable: as large as the stage, in its middle.
fn pen_state(width: f64, height: f64) -> State {
    let look = Look { x: 0.0, y: 0.0, direction: 90.0, size: 100.0, effects: [0.0; 7], costume: u32::MAX, style: 0, visible: true };
    let costume = Costume::new(Kind::Empty, [width, height], [width / 2.0, height / 2.0]);
    State::new(look, &costume, true)
}

impl CpuRenderer {
    pub fn new(width: f64, height: f64) -> CpuRenderer {
        CpuRenderer {
            width,
            height,
            exact: false,
            keeps_pen: true,
            costumes: Costumes::default(),
            states: Vec::new(),
            places: HashMap::default(),
            pen: pen::Pen::new(width, height),
            painter: Painter::default(),
            pen_state: pen_state(width, height),
            scene: Scene::default(),
            asker: Asker::default(),
            rows: Vec::new(),
            rows_done: Vec::new(),
            other_row: Vec::new(),
            near: Vec::new(),
            seen: Vec::new(),
            prepared: Vec::new(),
            asks_touching: false,
        }
    }

    /// Asks `source` for a costume's file when its pixels are needed, instead of keeping a copy of every
    /// file. Call it after `reset`, which forgets it like the costumes, and before `add_costume`.
    pub fn set_source(&mut self, source: Source) { *self.costumes.files.source.lock().unwrap() = Some(source); }

    /// Tells that the project has no block that looks at colors. The pen layer is then not kept at all.
    pub fn never_reads_pen(&mut self) { self.keeps_pen = false; }

    /// A font the project brings along, for drawings with text.
    pub fn add_font(&mut self, family: &str, data: Vec<u8>) { self.costumes.files.fonts.add(family, data); }

    /// The "high quality pen" setting: sprites are no longer moved to whole pixels.
    pub fn set_high_quality(&mut self, on: bool) {
        if self.exact != on {
            self.exact = on;
            self.states.clear();
            self.seen.clear();
            self.places.clear();
            self.scene.others.clear();
            self.scene.asker = 0;
            self.asker.done.clear();
        }
    }

    /// Snapshot of all costumes measured so far, sharing the lazy `Source` and decoded pictures.
    pub fn catalog(&self) -> CostumeCatalog {
        CostumeCatalog { all: Arc::from(self.costumes.all.as_slice()), files: self.costumes.files.clone() }
    }

    /// Number of pen floats currently logged in the CPU pen buffer (0 when `colors_are_never_asked`).
    pub fn pen_log_len(&self) -> usize { self.pen.log.lines.len() + self.pen.log.stamps.len() }

    /// Projects read pictures by asking for every pixel, so states are kept and only what changed since the
    /// last question is worked out again. `None` without a costume.
    #[inline]
    fn prepare(&mut self, mem: &[u8], target: u32) -> Option<usize> {
        let look = Look::read(mem, target);
        let costume = self.costumes.get(look.costume)?;
        let place = match self.places.get(&target) {
            Some(place) => *place,
            None => {
                self.states.push(State::new(look, costume, self.exact));
                self.places.insert(target, self.states.len() - 1);
                self.states.len() - 1
            }
        };
        let state = &mut self.states[place];
        let old = state.look;
        if old.costume != look.costume || old.direction != look.direction || old.size != look.size || old.style != look.style || old.effects != look.effects {
            let shape = old.costume == look.costume && old.visible == look.visible && old.effects[1..5] == look.effects[1..5];
            let hull = state.hull.take().filter(|_| shape);
            let outline = state.outline.take().filter(|_| old.costume == look.costume);
            let (version, revision) = (state.version + 1, state.revision);
            *state = State { version, revision, outline, hull, ..State::new(look, costume, self.exact) };
            if state.hull.is_some() {
                state.moved();
            }
        } else if old.x != look.x || old.y != look.y || old.visible != look.visible {
            state.version += 1;
            state.look = look;
            state.affine.place(look.x, look.y, self.exact);
            if old.visible != look.visible {
                state.hull = None;
            }
            state.moved();
        }
        Some(place)
    }

    /// Whether a target is too far away to touch anything in a box, whichever way it is turned, so that
    /// nothing has to be worked out for it. Not said of those that change the pictures by being asked about.
    #[inline]
    fn is_far(&self, mem: &[u8], target: u32, asked: &Bounds) -> bool {
        let t: &[u8; 192] = mem[target as usize..][..192].try_into().unwrap();
        let f = |at: usize| f64::from_le_bytes(t[at..at + 8].try_into().unwrap());
        let i = |at: usize| i32::from_le_bytes(t[at..at + 4].try_into().unwrap());
        let Some(costume) = self.costumes.get(i(188).wrapping_add(i(96)) as u32) else { return true };
        let (x, y, scale) = (f(0), f(8), f(24).abs() / 100.0);
        if !costume.is_shown(scale) || f(64) != 0.0 {
            return false;
        }
        // From the center to the farthest corner, with room for all rounding.
        let reach = costume.radius * scale + 3.0;
        x + reach < asked.left || x - reach > asked.right || y + reach < asked.bottom || y - reach > asked.top
    }

    /// `updateCPURenderAttributes`: Scratch makes sure of a picture for the target's size here. It can only
    /// change what questions read by being the largest one so far.
    fn show(&mut self, place: usize) {
        let state = &self.states[place];
        if let Some(costume) = self.costumes.get_mut(state.look.costume) {
            // Nearly always, and to be told without a logarithm.
            if state.mask & PIXELATE == 0 && costume.is_shown(state.look.size.abs() / 100.0) {
                return;
            }
            let mut changed = costume.show(state.look.size);
            if state.mask & PIXELATE != 0 {
                // EffectTransform.transformPoint asks for the skin's uniforms, and so for a picture at 100%.
                changed |= costume.show(100.0);
            }
            self.costumes.changes += changed as u32;
        }
    }

    /// Makes the outline that `State::touching` reads.
    fn outline(&mut self, place: usize) {
        self.show(place);
        let state = &mut self.states[place];
        // Other targets may have asked for a larger picture of the same costume.
        let revision = self.costumes.get(state.look.costume).map_or(0, |c| c.revision);
        if state.outline.is_none() || state.revision != revision {
            state.outline = self.costumes.outline(state.look.costume);
            state.reach_set = false;
            state.revision = revision;
        }
        state.set_reach();
    }

    fn size_of(&self, place: usize) -> [f64; 2] { self.costumes.get(self.states[place].look.costume).map_or([0.0; 2], |c| c.size) }

    /// `_touchingBounds`: the whole points a question about this target looks at.
    fn asked_box(&mut self, place: usize) -> Option<Bounds> {
        let state = &self.states[place];
        let costume = self.costumes.get_mut(state.look.costume)?;
        // It makes sure of a picture at 100% first, which small drawings are then judged by.
        if !costume.has_texels() {
            return None;
        }
        let changed = !costume.is_shown(1.0) && costume.show(100.0);
        self.costumes.changes += changed as u32;
        let b = snap(clamp(state.fast, self.width / 2.0, self.height / 2.0));
        // A NaN in here means that nothing can be looked at.
        (b.right - b.left != 0.0 && b.top - b.bottom != 0.0 && [b.left, b.right, b.top, b.bottom].iter().all(|v| v.is_finite())).then_some(b)
    }

    /// The pictures of what is in `near`.
    fn layers(&mut self, area: &Bounds) -> Vec<Layer> {
        if self.near.iter().any(|n| n.0 == PEN) {
            // The columns and rows that `Behind::color` reads for the corners, and one more for its rounding.
            let (a, b) = (self.pen_state.affine.local(area.left, area.bottom), self.pen_state.affine.local(area.right, area.top));
            let ends = |k: usize, n: usize| {
                let (low, high) = (a[k].min(b[k]) as f64 * (n - 1) as f64, a[k].max(b[k]) as f64 * (n - 1) as f64);
                ((floor(low) - 1.0).max(0.0) as usize, (floor(high) + 2.0).clamp(0.0, n as f64) as usize)
            };
            let ((left, right), (top, bottom)) = (ends(0, self.pen.width), ends(1, self.pen.height));
            self.paint_pen(pen::Rect { left, right, top, bottom });
        }
        let mut layers = Vec::with_capacity(self.near.len());
        for i in 0..self.near.len() {
            let place = self.near[i].0;
            if place == PEN {
                layers.push(Layer { state: PEN, size: [self.width, self.height], picture: None, area: [i32::MIN, i32::MAX, i32::MIN, i32::MAX] });
                continue;
            }
            let state = &self.states[place];
            // Casting stops at the ends of i32.
            let area = [floor(state.aabb.left) as i32, ceil(state.aabb.right) as i32, floor(state.aabb.bottom) as i32, ceil(state.aabb.top) as i32];
            let Some(picture) = self.costumes.asked_picture(state.look.costume, self.near[i + 1..].iter().filter(|n| n.0 != PEN).map(|n| self.states[n.0].look.costume)) else { continue };
            layers.push(Layer { state: place, size: self.size_of(place), picture: Some(picture), area });
        }
        layers
    }

    fn stage(&self) -> Stage { Stage { width: self.width, height: self.height, exact: self.exact } }

    /// Makes a part of the pen layer show all commands.
    fn paint_pen(&mut self, asked: pen::Rect) {
        self.painter.fetch(&mut self.pen);
        let stage = self.stage();
        painter::paint(&mut self.pen, &mut self.costumes, stage, asked, &AtomicBool::new(false));
    }

    /// Draws a sprite as it looks on a stage of its own size.
    fn draw(&mut self, layer: &mut [u8], look: Look, part: pen::Rect) {
        let stage = self.stage();
        painter::sprite(layer, (self.pen.width, self.pen.height), &mut self.costumes, stage, look, part);
    }

    /// The stage as it looks now, without bubbles: width, height and RGBA from the top left. For debugging.
    /// Pen commands still in the buffer at `cmd` are taken out, as in `draw_frame`.
    pub fn snapshot(&mut self, mem: &[u8], cmd: u32, targets: &[u32]) -> (u32, u32, Vec<u8>) {
        self.flush_pen(mem, cmd);
        self.paint_pen(self.pen.all());
        let mut out = vec![255; self.pen.width * self.pen.height * 4];
        let mut pen_shown = self.pen.empty || self.pen.layer.is_empty();
        let show_pen = |out: &mut Vec<u8>, pen: &pen::Pen| {
            for (d, s) in out.chunks_exact_mut(4).zip(pen.layer.chunks_exact(4)) {
                for k in 0..4 {
                    d[k] = clamp_u8(s[k] as f64 + d[k] as f64 * (1.0 - s[3] as f64 / 255.0));
                }
            }
        };
        for &target in targets {
            if !pen_shown && !is_stage(mem, target) {
                pen_shown = true;
                show_pen(&mut out, &self.pen);
            }
            if is_visible(mem, target) || is_stage(mem, target) {
                self.draw(&mut out, Look::read(mem, target), self.pen.all());
            }
        }
        if !pen_shown {
            show_pen(&mut out, &self.pen);
        }
        (self.pen.width as u32, self.pen.height as u32, out)
    }

    /// Ends a color question that finds nothing to look at. When the list of the others has changed, the
    /// colors known so far belong to no scene any more.
    fn leave_scene(&mut self, same: bool) -> bool {
        if !same {
            self.scene.asker = 0;
        }
        false
    }

    /// The answer to a color question, if the known points of the scene tell it.
    fn known_color(&mut self, asker: usize, query: &ColorQuery<'_>, want: u32, area: &Bounds, cell_of: impl Fn(i32, i32) -> usize) -> Option<bool> {
        let Some([left, right, bottom, top]) = whole(area) else { return Some(false) };
        let age = self.scene.age << 24;
        let mut hidden = true;
        for y in bottom..=top {
            let differs = |cell: &u32| (cell & 0xFF000000 == age) & ((cell ^ want) & 0xF8F8F0 != 0);
            hidden &= self.scene.cells[cell_of(left, y)..=cell_of(right, y)].iter().fold(true, |all, cell| all & differs(cell));
            if !hidden {
                break;
            }
        }
        if hidden {
            return Some(false);
        }
        if query.mask.is_some() || (right - left + 1) * (top - bottom + 1) > 64 {
            return None;
        }
        self.outline(asker);
        let (state, size) = (&self.states[asker], self.size_of(asker));
        for y in bottom..=top {
            for x in left..=right {
                let cell = self.scene.cells[cell_of(x, y)];
                let known = cell & 0xFF000000 == age;
                if (!known || (cell ^ want) & 0xF8F8F0 == 0) && state.touching(size, x as f64, y as f64) {
                    return known.then_some(true);
                }
            }
        }
        Some(false)
    }

    /// Starts a new page of `rows` for the points of `area` where the asker can touch.
    fn begin_rows(&mut self, area: &Bounds) {
        let height = (area.top - area.bottom) as usize + 1;
        let stride = ((area.right - area.left) as usize + 1).div_ceil(64);
        self.rows.clear();
        self.rows.resize(height * stride, 0);
        self.rows_done.clear();
        self.rows_done.resize(height, false);
    }
}

/// The whole points of two boxes that both reach, as first and last column and row.
fn whole(a: &Bounds) -> Option<[i32; 4]> {
    // Never larger than the stage, so the numbers are small.
    (a.left <= a.right && a.bottom <= a.top).then(|| [ceil(a.left) as i32, floor(a.right) as i32, ceil(a.bottom) as i32, floor(a.top) as i32])
        .filter(|[l, r, b, t]| l <= r && b <= t)
}

impl Renderer for CpuRenderer {
    fn reset(&mut self, stage_width: f64, stage_height: f64) {
        let CpuRenderer { exact, keeps_pen, asks_touching, .. } = *self;
        *self = CpuRenderer { exact, keeps_pen, asks_touching, ..CpuRenderer::new(stage_width, stage_height) };
    }

    fn add_costume(&mut self, global_id: u32, spec: &CostumeSpec<'_>) -> Metrics {
        let costumes = &mut self.costumes;
        let costume = Costume::measure(spec, &costumes.files.fonts, costumes.files.source.lock().unwrap().is_none());
        let metrics = costume.metrics();
        if costumes.all.len() <= global_id as usize {
            costumes.all.resize_with(global_id as usize + 1, || None);
        }
        if costumes.all[global_id as usize].replace(costume).is_some() {
            // Another picture under a known number: forget all that came from the old one.
            costumes.outlines.remove(&global_id);
            costumes.pictures = Pictures::default();
            self.painter.forget_costumes();
            self.states.clear();
            self.seen.clear();
            self.places.clear();
            self.scene.asker = 0;
            self.asker.done.clear();
        }
        metrics
    }

    fn read_later(&mut self, source: Source) { self.set_source(source); }
    fn colors_are_never_asked(&mut self) { self.never_reads_pen(); }
    fn touching_is_asked(&mut self) { self.asks_touching = true; }

    /// `getBounds`: the hull is measured at the first question and kept until the shape changes.
    fn touch_bounds(&mut self, mem: &[u8], target: u32) -> Option<Bounds> {
        let place = self.prepare(mem, target)?;
        if self.states[place].hull.as_ref().is_none_or(|hull| hull.is_empty()) && self.states[place].look.visible {
            self.outline(place);
            let size = self.size_of(place);
            let state = &mut self.states[place];
            if let Some(outline) = &state.outline {
                state.hull = Some(outline.hull(size, &state.fx, state.mask));
                state.moved();
                // The box that other questions see has become smaller.
                state.version += 1;
            }
        }
        Some(self.states[place].fast)
    }

    fn touching_point(&mut self, mem: &[u8], target: u32, x: f64, y: f64) -> bool {
        let Some(place) = self.prepare(mem, target) else { return false };
        if !meets(&self.states[place].snapped, &Bounds { left: x, right: x, top: y, bottom: y }) {
            return false;
        }
        self.outline(place);
        self.states[place].touching(self.size_of(place), x, y)
    }

    fn touching_targets(&mut self, mem: &[u8], target: u32, others: &[u32]) -> bool {
        if !is_visible(mem, target) {
            return false;
        }
        let Some(asker) = self.prepare(mem, target) else { return false };
        let Some(asked) = self.asked_box(asker) else { return false };
        self.near.clear();
        for &other in others {
            if other == target || !is_visible(mem, other) || self.is_far(mem, other, &asked) {
                continue;
            }
            let Some(place) = self.prepare(mem, other) else { continue };
            self.show(place);
            let snapped = self.states[place].snapped;
            if meets(&asked, &snapped) {
                self.near.push((place, intersection(&asked, &snapped)));
            }
        }
        // The original looks at all points of the box around every overlap, for each of the others.
        let Some(all) = self.near.iter().map(|n| n.1).reduce(|a, b| union(&a, &b)) else { return false };
        self.outline(asker);
        let Some(reach) = self.states[asker].local_reach() else { return false };
        let area = intersection(&all, &self.states[asker].reach);
        let Some([left, right, bottom, top]) = whole(&area) else { return false };
        self.begin_rows(&Bounds { left: left as f64, right: right as f64, bottom: bottom as f64, top: top as f64 });
        let stride = self.rows.len() / self.rows_done.len();
        let size = self.size_of(asker);
        let mut other_row = std::mem::take(&mut self.other_row);
        other_row.resize(stride, 0);
        let mut found = false;
        'others: for i in 0..self.near.len() {
            let place = self.near[i].0;
            self.outline(place);
            let (state, other_size) = (&self.states[place], self.size_of(place));
            let Some(other_reach) = state.local_reach() else { continue };
            let Some([l, r, b, t]) = whole(&intersection(&area, &state.reach)) else { continue };
            // From the middle outwards: that is where sprites that overlap touch first.
            let middle = b + (t - b) / 2;
            for step in 0..=(t - b) {
                let y = if step & 1 == 0 { middle - step / 2 } else { middle + step / 2 + 1 };
                if y < b || y > t {
                    continue;
                }
                let k = (y - bottom) as usize;
                let row = &mut self.rows[k * stride..][..stride];
                if !self.rows_done[k] {
                    self.rows_done[k] = true;
                    self.states[asker].touching_row(size, &reach, y, left, right, left, row);
                }
                // Only where the asker is.
                let Some(first) = row.iter().position(|w| *w != 0) else { continue };
                let last = row.iter().rposition(|w| *w != 0).unwrap();
                let from = l.max(left + first as i32 * 64 + row[first].trailing_zeros() as i32);
                let to = r.min(left + last as i32 * 64 + 63 - row[last].leading_zeros() as i32);
                if from > to {
                    continue;
                }
                other_row.fill(0);
                state.touching_row(other_size, &other_reach, y, from, to, left, &mut other_row);
                if row.iter().zip(&other_row).any(|(a, b)| a & b != 0) {
                    found = true;
                    break 'others;
                }
            }
        }
        self.other_row = other_row;
        found
    }

    /// `isTouchingColor`. Commands still in the buffer at `query.cmd` are taken out like in `flush_pen`, so
    /// the host has to call `rt_cmd_reset` afterwards, or better before with a `flush_pen` of its own.
    fn changes(&self) -> u32 { self.costumes.changes }

    fn settled(&self) -> Option<u32> { self.scene.settled.then_some(self.scene.number) }

    fn ahead(&mut self, mem: &[u8], query: &ColorQuery<'_>, places: &[(f64, f64)], seen: &mut Vec<u32>, ends: &mut Vec<usize>) {
        let Some(asker) = self.prepare(mem, query.target) else { return };
        self.outline(asker);
        let mut probe = self.states[asker].clone();
        let (exact, half_width, half_height) = (self.exact, self.width / 2.0, self.height / 2.0);
        // As `prepare` and `asked_box` for a sprite that only moves.
        let go = |probe: &mut State, (x, y): (f64, f64)| -> Option<Bounds> {
            (probe.look.x, probe.look.y) = (x, y);
            probe.affine.place(x, y, exact);
            probe.moved();
            let b = snap(clamp(probe.fast, half_width, half_height));
            (b.right - b.left != 0.0 && b.top - b.bottom != 0.0 && [b.left, b.right, b.top, b.bottom].iter().all(|v| v.is_finite()) && is_small(&b)).then_some(b)
        };
        let mut moves = Vec::with_capacity(places.len());
        let mut boxes: Vec<Bounds> = Vec::with_capacity(places.len());
        for place in places {
            let Some(asked) = go(&mut probe, *place) else { break };
            moves.push((probe.affine, probe.aabb));
            boxes.push(asked);
        }
        // What there is behind all of them. The last question has made sure of the other sprites.
        self.near.clear();
        let Some(mut all) = boxes.iter().copied().reduce(|a, b| union(&a, &b)) else { return };
        for (i, now) in self.seen.iter().enumerate().take(query.targets.len()).rev() {
            if i == 0 && !self.pen.empty {
                self.near.push((PEN, all));
            }
            let other = query.targets[i];
            let Some(now) = now.as_ref().filter(|now| now.target == other && other != query.target && is_visible(mem, other)) else { continue };
            if now.hull {
                // It is left out where only its larger box is met, and then what is there holds for that place alone.
                let large = snap(self.states[now.place as usize].aabb);
                if let Some(end) = boxes.iter().position(|b| meets(b, &large) && !meets(b, &now.snapped)) {
                    boxes.truncate(end);
                    let Some(rest) = boxes.iter().copied().reduce(|a, b| union(&a, &b)) else { return };
                    all = rest;
                }
            }
            if meets(&all, &now.snapped) {
                self.near.push((now.place as usize, intersection(&all, &now.snapped)));
            }
        }
        let layers = self.layers(&all);
        // Asking for a picture may have made a larger one, and what is known is about the smaller ones.
        if self.scene.changes != self.costumes.changes {
            return;
        }
        let picture = match query.mask {
            Some(_) => match self.costumes.asked_picture(probe.look.costume, std::iter::empty()) {
                Some(picture) => Some(picture),
                None => return,
            },
            None => None,
        };
        let (middle_x, middle_y) = (ceil(self.width / 2.0) as i32 + 1, ceil(self.height / 2.0) as i32 + 1);
        let (across, age, size) = (middle_x as usize * 2 + 1, self.scene.age << 24, self.size_of(asker));
        let behind = Behind { states: &self.states, layers, pen: &self.pen.layer, pen_state: &self.pen_state, pen_size: (self.pen.width, self.pen.height) };
        // Where the matrix comes out the same, so does all else: positions are rounded to whole pixels.
        let mut last = None;
        for ((affine, aabb), asked) in moves.iter().zip(&boxes) {
            (probe.affine, probe.aabb) = (*affine, *aabb);
            let here = Some((affine.m12, affine.m13));
            if last == here {
                let from = ends.len().checked_sub(2).map_or(0, |k| ends[k]);
                seen.extend_from_within(from..);
                ends.push(seen.len());
                continue;
            }
            last = here;
            let area = if query.mask.is_some() { intersection(asked, &snap(probe.aabb)) } else { *asked };
            let [left, right, bottom, top] = whole(&area).unwrap_or([0, -1, 0, -1]);
            let covered = |x: i32, y: i32| match (&picture, query.mask) {
                (Some(picture), Some(mask)) => {
                    let c = sample(&probe, picture, size, probe.mask & !GHOST, x as f64, y as f64);
                    c[3] > 0 && (((c[0] as u32) << 16 | (c[1] as u32) << 8 | c[2] as u32) ^ mask) & 0xFCFCFC == 0
                }
                _ => probe.touching(size, x as f64, y as f64),
            };
            let row = |y: i32| (y + middle_y) as usize * across + (left + middle_x) as usize;
            let width = (right - left + 1).max(0) as usize;
            // Mostly it is all the same color, and one point of it is enough.
            let color = if width > 0 { self.scene.cells[row(bottom)] } else { 0 };
            let same = |cells: &[u32]| cells.iter().fold(0, |odd, cell| odd | (cell ^ color)) & 0xFFF8F8F0 == 0;
            if color & 0xFF000000 == age && (bottom..=top).all(|y| same(&self.scene.cells[row(y)..][..width])) {
                if covered((left + right) / 2, (bottom + top) / 2) || (bottom..=top).any(|y| (left..=right).any(|x| covered(x, y))) {
                    seen.push(color & 0xF8F8F0);
                }
                ends.push(seen.len());
                continue;
            }
            let first = seen.len();
            for y in bottom..=top {
                for x in left..=right {
                    let cell = &mut self.scene.cells[(y + middle_y) as usize * across + (x + middle_x) as usize];
                    if *cell & 0xFF000000 != age {
                        *cell = age | behind.color(x, y);
                    }
                    let color = *cell & 0xF8F8F0;
                    if !seen[first..].contains(&color) && covered(x, y) {
                        seen.push(color);
                    }
                }
            }
            ends.push(seen.len());
        }
    }

    fn touching_color(&mut self, mem: &[u8], query: &ColorQuery<'_>) -> bool {
        if query.cmd != 0 {
            self.flush_pen(mem, query.cmd);
        }
        self.costumes.colors = true;
        self.scene.settled = false;
        let Some(asker) = self.prepare(mem, query.target) else { return false };
        let Some(asked) = self.asked_box(asker) else { return false };

        // Topmost first: sprites, then the pen layer just above the backdrop. The scene is what everybody
        // sees; `near` is what matters to this question.
        self.near.clear();
        let mut same = self.scene.asker == query.target && self.scene.pen == self.pen.revision;
        let (mut seen, mut whole_scene) = (0, true);
        self.seen.resize_with(query.targets.len(), || None);
        for (i, &other) in query.targets.iter().enumerate().rev() {
            if i == 0 && !self.pen.empty {
                self.near.push((PEN, asked));
            }
            if other == query.target || !is_visible(mem, other) {
                continue;
            }
            let known = self.seen[i].as_ref().filter(|s| s.target == other && same_look(mem, other, &s.raw) && self.states.get(s.place as usize).is_some_and(|state| state.version == s.version));
            if known.is_none() {
                self.seen[i] = None;
                let Some(place) = self.prepare(mem, other) else { continue };
                self.show(place);
                let state = &self.states[place];
                self.seen[i] = Some(Seen { target: other, place: place as u32, version: state.version, hull: state.hull.is_some(), raw: raw_look(mem, other), snapped: state.snapped });
            }
            let Some(now) = &self.seen[i] else { continue };
            let (place, entry) = (now.place as usize, (now.place, now.version));
            if self.scene.others.get(seen) != Some(&entry) {
                same = false;
                self.scene.others.truncate(seen);
                self.scene.others.push(entry);
            }
            seen += 1;
            if meets(&asked, &now.snapped) {
                self.near.push((place, intersection(&asked, &now.snapped)));
            } else if now.hull && meets(&asked, &snap(self.states[place].aabb)) {
                // Left out because its hull is smaller than its box: that holds for this asker's place only.
                whole_scene = false;
            }
        }
        // White is the background: it shows wherever nothing else is.
        let want = query.color & 0xF8F8F0;
        same &= self.scene.others.len() == seen;
        self.scene.others.truncate(seen);
        let (middle_x, middle_y) = (ceil(self.width / 2.0) as i32 + 1, ceil(self.height / 2.0) as i32 + 1);
        let across = middle_x as usize * 2 + 1;
        let cells = across * (middle_y as usize * 2 + 1);
        self.scene.settled = same && whole_scene && is_small(&asked) && self.scene.changes == self.costumes.changes && self.scene.cells.len() == cells;
        if want != 0xF8F8F0 && self.near.is_empty() {
            return self.leave_scene(same);
        }
        let around = self.near.iter().map(|n| n.1).reduce(|a, b| union(&a, &b));
        let area = if want == 0xF8F8F0 { asked } else { around.unwrap_or(asked) };

        self.show(asker);
        // A small sprite that feels its way through a scene that stands still: mostly the last questions have found out all
        // that is behind it. Then neither pictures nor the asker's outline are needed.
        if same && whole_scene && self.scene.changes == self.costumes.changes && self.scene.cells.len() == cells
            && let Some(answer) = self.known_color(asker, query, want, &intersection(&asked, &area), |x, y| (y + middle_y) as usize * across + (x + middle_x) as usize)
        {
            return answer;
        }
        if query.mask.is_none() {
            self.outline(asker);
        }
        let layers = self.layers(&area);

        let scene = &mut self.scene;
        same &= scene.changes == self.costumes.changes;
        if scene.cells.len() != cells {
            scene.cells = vec![0; cells];
            scene.age = 0;
            same = false;
        }
        if !same {
            scene.age += 1;
            if scene.age == 256 {
                scene.cells.fill(0);
                scene.age = 1;
            }
            scene.asker = query.target;
            scene.pen = self.pen.revision;
            scene.number = scene.number.wrapping_add(1);
            scene.changes = self.costumes.changes;
        }
        let age = scene.age << 24;

        let size = self.costumes.get(self.states[asker].look.costume).map_or([0.0; 2], |c| c.size);
        // The color a point shows, from what is known already or put together now.
        let behind = Behind { states: &self.states, layers, pen: &self.pen.layer, pen_state: &self.pen_state, pen_size: (self.pen.width, self.pen.height) };
        let cells = Cell::from_mut(&mut self.scene.cells[..]).as_slice_of_cells();
        let cell_of = |x: i32, y: i32| (y + middle_y) as usize * across + (x + middle_x) as usize;
        // Whether all points from `x0` to `x1` are known to show other colors. Without a branch for each point.
        let shows_not = |x0: i32, x1: i32, y: i32| {
            let differs = |cell: &Cell<u32>| (cell.get() & 0xFF000000 == age) & ((cell.get() ^ want) & 0xF8F8F0 != 0);
            cells[cell_of(x0, y)..=cell_of(x1, y)].iter().fold(true, |all, cell| all & differs(cell))
        };
        let shows = |x: i32, y: i32| {
            let cell = &cells[cell_of(x, y)];
            if whole_scene && cell.get() & 0xFF000000 == age {
                return (cell.get() ^ want) & 0xF8F8F0 == 0;
            }
            let rgb = behind.color(x, y);
            if whole_scene {
                cell.set(age | rgb);
            }
            (rgb ^ want) & 0xF8F8F0 == 0
        };

        if let Some(mask) = query.mask {
            // Points of the asker with this color. Its ghost effect does not count.
            let Some(picture) = self.costumes.asked_picture(self.states[asker].look.costume, std::iter::empty()) else { return false };
            let state = &self.states[asker];
            let effects = state.mask & !GHOST;
            let Some([left, right, bottom, top]) = whole(&intersection(&area, &snap(state.aabb))) else { return false };
            for y in bottom..=top {
                for x in left..=right {
                    let c = sample(state, &picture, size, effects, x as f64, y as f64);
                    let rgb = (c[0] as u32) << 16 | (c[1] as u32) << 8 | c[2] as u32;
                    if c[3] > 0 && (rgb ^ mask) & 0xFCFCFC == 0 && shows(x, y) {
                        return true;
                    }
                }
            }
            return false;
        }
        let state = &self.states[asker];
        let Some(reach) = state.local_reach() else { return false };
        let Some(all @ [left, right, bottom, top]) = whole(&intersection(&asked, &state.reach)) else { return false };
        let Some([from, to, low, high]) = whole(&intersection(&area, &state.reach)) else { return false };
        let points = &mut self.asker;
        let stride = ((right - left) as usize + 1).div_ceil(64);
        let key = (asker, state.version, state.revision, all);
        if points.key != key || points.done.is_empty() {
            points.key = key;
            points.done.clear();
            points.done.resize((top - bottom) as usize + 1, false);
            points.rows.clear();
            points.rows.resize(points.done.len() * stride, 0);
            points.straight = state.mask & SHAPE == 0
                && state.outline.as_ref().is_some_and(|o| o.columns(&state.affine, state.nearest, all, &mut points.columns));
        }
        for y in low..=high {
            let k = (y - bottom) as usize;
            let row = &mut points.rows[k * stride..][..stride];
            if !points.done[k] {
                points.done[k] = true;
                match &state.outline {
                    Some(outline) if points.straight => outline.touching_columns(&state.affine, state.nearest, y as f64, left, &points.columns, row),
                    _ => state.touching_row(size, &reach, y, left, right, left, row),
                }
            }
            for (i, word) in row.iter().enumerate() {
                let (mut word, first) = (*word, left + i as i32 * 64);
                // The next color of several, or a question again after nothing happened, finds the points behind it known.
                if whole_scene && word.count_ones() >= 8 {
                    let (x0, x1) = ((first + word.trailing_zeros() as i32).max(from), (first + 63 - word.leading_zeros() as i32).min(to));
                    if x0 > x1 || shows_not(x0, x1, y) {
                        continue;
                    }
                }
                while word != 0 {
                    let x = first + word.trailing_zeros() as i32;
                    if x >= from && x <= to && shows(x, y) {
                        return true;
                    }
                    word &= word - 1;
                }
            }
        }
        false
    }

    fn pick(&mut self, mem: &[u8], x: f64, y: f64, targets: &[u32]) -> i32 {
        for (i, &target) in targets.iter().enumerate().rev() {
            if !is_visible(mem, target) {
                continue;
            }
            let Some(place) = self.prepare(mem, target) else { continue };
            let state = &self.states[place];
            if state.fx[6] == 0.0 || !meets(&state.fast, &Bounds { left: x, right: x, top: y, bottom: y }) {
                continue;
            }
            self.outline(place);
            if self.states[place].touching(self.size_of(place), x, y) {
                return i as i32;
            }
        }
        -1
    }

    fn flush_pen(&mut self, mem: &[u8], cmd: u32) {
        if !self.keeps_pen {
            return;
        }
        let away = self.pen.away;
        let full = self.pen.take(mem, cmd);
        if away && !self.pen.away {
            self.painter.give_up();
        }
        if full {
            let stage = self.stage();
            self.painter.paint(&mut self.pen, &mut self.costumes, stage);
        }
    }

    fn rest(&mut self, until: Instant) {
        self.painter.rest(until);
        self.costumes.files.rest(until);
    }

    /// Nothing is painted. What is drawn still counts: the outline of a drawing is read from the largest
    /// picture that Scratch has made of it.
    fn draw_frame(&mut self, mem: &[u8], cmd: u32, targets: &[u32]) {
        self.flush_pen(mem, cmd);
        let mut large = Vec::new();
        for &target in targets {
            if is_visible(mem, target) || is_stage(mem, target) {
                let look = Look::read(mem, target);
                if let Some(costume) = self.costumes.get_mut(look.costume) {
                    let changed = costume.show(look.size);
                    if costume.heavy && (changed || !self.prepared.contains(&look.costume)) {
                        large.push(look.costume);
                    }
                    self.costumes.changes += changed as u32;
                }
            }
        }
        // Where scripts can ask for colors or whether something touches, they will likely do so of these.
        if !large.is_empty() {
            self.prepared.extend(&large);
            if self.asks_touching {
                self.costumes.decode_beside(large.iter().copied(), 0.0, true, true);
            }
            if self.keeps_pen {
                self.costumes.decode_beside(large, 0.0, true, false);
            }
        }
    }
}

#[cfg(test)]
mod tests;
