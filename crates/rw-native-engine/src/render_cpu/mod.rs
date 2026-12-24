//! A renderer without a screen: it answers what projects ask about pictures (touching, colors, sizes) and
//! draws nothing, or a still picture when asked for one.
//!
//! The answers are those that scratch-render computes on the CPU (RenderWebGL.js, Drawable.js, Silhouette.js
//! of TurboWarp/scratch-render, MPL-2.0; the browser's renderer in `engine/web/render` ports the same code).
//! Unlike there, large areas of color are never handed to a GPU, whose answers differ at the edges.
//!
//! Everything waits until it is needed: adding a costume only measures it, a question about its shape makes
//! one bit per texel, and only a question about colors keeps its pixels. The pen layer is painted when a
//! color question looks at it.

mod costume;
mod effects;
mod jpeg;
mod math;
mod outline;
mod pen;
mod svg;

use crate::render::{Bounds, ColorQuery, CostumeSpec, Metrics, Renderer};
use costume::{Costume, Kind, Picture};
use effects::{convert, transform_color, transform_point, GHOST, PIXELATE, SHAPE};
use math::{clamp, clamp_u8, floor_i32, intersection, meets, snap, union, Affine, Pose};
use outline::{Hull, Outline, Reach};
use std::collections::HashMap;
use std::sync::Arc;

/// Bytes of decoded pictures to keep. The least recently used go first; they can be decoded again.
const PICTURE_BUDGET: usize = 64 << 20;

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
                from = from.max(math::floor(a.min(b)) - 1.0);
                to = to.min(math::ceil(a.max(b)) + 1.0);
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

/// Decoded pictures, found by costume and scale.
#[derive(Default)]
struct Pictures {
    kept: Vec<Kept>,
    /// Where in `kept` a costume was found last.
    hints: Vec<u32>,
    bytes: usize,
    time: u64,
}

struct Kept {
    costume: u32,
    scale: f64,
    picture: Option<Arc<Picture>>,
    used: u64,
}

impl Pictures {
    fn get(&mut self, costume: u32, scale: f64) -> Option<Option<Arc<Picture>>> {
        self.time += 1;
        let is_it = |k: &Kept| k.costume == costume && k.scale == scale;
        let hint = self.hints.get(costume as usize).map_or(usize::MAX, |i| *i as usize);
        let at = if self.kept.get(hint).is_some_and(is_it) { hint } else { self.kept.iter().position(is_it)? };
        if at != hint {
            if self.hints.len() <= costume as usize {
                self.hints.resize(costume as usize + 1, u32::MAX);
            }
            self.hints[costume as usize] = at as u32;
        }
        let kept = &mut self.kept[at];
        kept.used = self.time;
        Some(kept.picture.clone())
    }
    fn put(&mut self, costume: u32, scale: f64, picture: Option<Arc<Picture>>) {
        self.bytes += picture.as_ref().map_or(0, |p| p.rgba.len());
        self.kept.push(Kept { costume, scale, picture, used: self.time });
        while self.bytes > PICTURE_BUDGET && self.kept.len() > 1 {
            // The one just added is the newest.
            let old = (0..self.kept.len() - 1).min_by_key(|i| self.kept[*i].used).unwrap();
            self.bytes -= self.kept.swap_remove(old).picture.map_or(0, |p| p.rgba.len());
        }
    }
}

/// Gives a costume's file again, by its global id.
pub use crate::render::Source;

#[derive(Default)]
struct Costumes {
    all: Vec<Option<Costume>>,
    outlines: HashMap<u32, (u32, Option<Arc<Outline>>), AddressHasher>,
    pictures: Pictures,
    fonts: svg::Fonts,
    source: Option<Source>,
    /// Counts how often a question began to read another picture of a costume.
    changes: u32,
    /// A color question has come: pictures are kept from now on.
    colors: bool,
}

impl Costumes {
    fn get(&self, id: u32) -> Option<&Costume> { self.all.get(id as usize)?.as_ref() }
    fn get_mut(&mut self, id: u32) -> Option<&mut Costume> { self.all.get_mut(id as usize)?.as_mut() }

    fn picture(&mut self, id: u32, scale: f64, keep: bool) -> Option<Arc<Picture>> {
        if let Some(known) = self.pictures.get(id, scale) {
            return known;
        }
        let costume = self.all.get(id as usize)?.as_ref()?;
        let fetched;
        let bytes: Option<&[u8]> = match &costume.bytes {
            Some(bytes) => Some(bytes),
            None => {
                fetched = self.source.as_mut().and_then(|source| source(id));
                fetched.as_deref()
            }
        };
        let picture = bytes.and_then(|bytes| costume.decode(bytes, scale, &mut self.fonts)).map(Arc::new);
        // One that cannot be decoded is noted, or it would be tried for every question.
        if keep || picture.is_none() {
            self.pictures.put(id, scale, picture.clone());
        }
        picture
    }

    /// The picture that questions about colors read.
    fn asked_picture(&mut self, id: u32) -> Option<Arc<Picture>> {
        let scale = self.get(id)?.asked_scale()?;
        self.colors = true;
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
        let outline = self.picture(id, scale, self.colors).map(|picture| Arc::new(Outline::new(&picture)));
        self.outlines.insert(id, (revision, outline.clone()));
        outline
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
}

/// Points of the sprite that last asked for a color, because projects ask for one color after the other.
#[derive(Default)]
struct Asker {
    /// State, its version, the costume's revision and the box in question.
    key: (usize, u32, u32, [i32; 4]),
    /// One bit per point; rows are filled when they are needed.
    rows: Vec<u64>,
    done: Vec<bool>,
    columns: Vec<i32>,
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
}

impl Default for CpuRenderer {
    fn default() -> Self { CpuRenderer::new(480.0, 360.0) }
}

/// The pen layer as a drawable: as large as the stage, in its middle.
fn pen_state(width: f64, height: f64) -> State {
    let look = Look { x: 0.0, y: 0.0, direction: 90.0, size: 100.0, effects: [0.0; 7], costume: u32::MAX, style: 0, visible: true };
    let costume = Costume { kind: Kind::Empty, size: [width, height], center: [width / 2.0, height / 2.0], radius: 0.0, bytes: None, revision: 0 };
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
            pen_state: pen_state(width, height),
            scene: Scene::default(),
            asker: Asker::default(),
            rows: Vec::new(),
            rows_done: Vec::new(),
            other_row: Vec::new(),
            near: Vec::new(),
            seen: Vec::new(),
        }
    }

    /// Asks `source` for a costume's file when its pixels are needed, instead of keeping a copy of every
    /// file. Call it after `reset`, which forgets it like the costumes, and before `add_costume`.
    pub fn set_source(&mut self, source: Source) { self.costumes.source = Some(source); }

    /// Tells that the project has no block that looks at colors. The pen layer is then not kept at all.
    pub fn never_reads_pen(&mut self) { self.keeps_pen = false; }

    /// A font the project brings along, for drawings with text.
    pub fn add_font(&mut self, family: &str, data: Vec<u8>) { self.costumes.fonts.add(family, data); }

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

    fn pen_stats(&self, asked: pen::Rect) {
        use std::io::Write;
        static N: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let n = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        if n > 200 && n % 1000 != 0 { return; }
        let mut h = std::collections::BTreeMap::new();
        for l in self.pen.log.lines.chunks_exact(pen::LINE) {
            *h.entry((l[4].to_bits(), l[3].to_bits(), l[..3].iter().all(|v| *v == 0.0), l[9] == 0.0)).or_insert(0usize) += 1;
        }
        let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open("/tmp/pen-stats") else { return };
        let _ = writeln!(f, "paint {n} {asked:?} {}x{} runs {} lines {} stamps {} kinds {} by (thickness, alpha, black, level) {:?}", self.pen.width, self.pen.height, self.pen.log.runs.len(), self.pen.log.lines.len() / pen::LINE, self.pen.log.stamps.len() / pen::STAMP, h.len(), { let mut v: Vec<_> = h.iter().map(|(k, n)| (*n, f32::from_bits(k.0), f32::from_bits(k.1), k.2, k.3)).collect(); v.sort_by_key(|x| std::cmp::Reverse(x.0)); v.truncate(12); v });
    }

    /// Makes a part of the pen layer show all commands.
    fn paint_pen(&mut self, asked: pen::Rect) {
        self.pen_stats(asked);
        for (first, part) in self.pen.begin(asked) {
            if self.pen.by_square(first, part) {
                let (width, height, costumes, exact) = (self.width, self.height, &mut self.costumes, self.exact);
                let (columns, rows) = (self.pen.width, self.pen.height);
                self.pen.fill_bins(|stamp| {
                    let look = stamp_look(stamp);
                    let costume = costumes.get(look.costume)?;
                    let b = snap(clamp(State::new(look, costume, exact).aabb, width / 2.0, height / 2.0));
                    // The clip is in Scratch units from the middle; one more pixel on each side for the rounding.
                    let (left, right) = (b.left + width / 2.0 - 1.0, b.right + width / 2.0 + 1.0);
                    let (top, bottom) = (height / 2.0 - b.top - 1.0, height / 2.0 - b.bottom + 1.0);
                    (b.right > b.left && b.top > b.bottom).then(|| pen::Rect {
                        left: left.max(0.0) as usize,
                        right: (right as usize).min(columns),
                        top: top.max(0.0) as usize,
                        bottom: (bottom as usize).min(rows),
                    })
                });
                for (square, at, from) in self.pen.squares(first, part) {
                    let mut i = from;
                    while let Some(command) = self.pen.command(at, i) {
                        self.paint(command, square);
                        i += 1;
                    }
                }
                continue;
            }
            let commands: usize = self.pen.log.runs[first..].iter().map(|run| run.count).sum();
            let (width, height) = (self.pen.width, self.pen.height);
            if part.large() && commands >= 256 && let Some(cover) = pen::Cover::new(&self.pen.log, first, part, width, height) {
                let mut number = 0;
                let start = std::time::Instant::now();
                let (mut skipped, mut painted) = (0usize, 0usize);
                for i in first..self.pen.log.runs.len() {
                    let run = self.pen.log.runs[i];
                    for k in cover.first.saturating_sub(number).min(run.count)..run.count {
                        let at = run.first + k;
                        if run.stamps {
                            self.paint(pen::Command::Stamp(at), part);
                        } else if let Some(open) = cover.open(number + k, &self.pen.log.lines[at * pen::LINE..][..pen::LINE], width, height) {
                            painted += (open.right - open.left) * (open.bottom - open.top);
                            self.paint(pen::Command::Line(at), open);
                        } else {
                            skipped += 1;
                        }
                    }
                    number += run.count;
                }
                if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open("/tmp/pen-stats") {
                    use std::io::Write;
                    let _ = writeln!(f, "paint cover commands {commands} first {} skipped {skipped} painted {painted} in {:?} {}", cover.first, start.elapsed(), cover.map());
                }
                continue;
            }
            for i in first..self.pen.log.runs.len() {
                let run = self.pen.log.runs[i];
                for at in run.first..run.first + run.count {
                    self.paint(if run.stamps { pen::Command::Stamp(at) } else { pen::Command::Line(at) }, part);
                }
            }
        }
    }

    #[inline(always)]
    fn paint(&mut self, command: pen::Command, part: pen::Rect) {
        match command {
            pen::Command::Line(at) => {
                let pen = &mut self.pen;
                pen::line(&mut pen.layer, pen.width, pen.height, part, &pen.log.lines[at * pen::LINE..][..pen::LINE]);
            }
            pen::Command::Stamp(at) => {
                let look = stamp_look(&self.pen.log.stamps[at * pen::STAMP..][..pen::STAMP]);
                let mut layer = std::mem::take(&mut self.pen.layer);
                self.draw(&mut layer, look, part);
                self.pen.layer = layer;
            }
        }
    }

    /// Draws a sprite as it looks on a stage of its own size.
    fn draw(&mut self, layer: &mut [u8], look: Look, part: pen::Rect) {
        let Some(costume) = self.costumes.get(look.costume) else { return };
        let Some(scale) = costume.scale_for(look.size) else { return };
        let (state, size) = (State::new(look, costume, self.exact), costume.size);
        if state.mask & GHOST != 0 && state.fx[6] == 0.0 {
            return;
        }
        let clip = snap(clamp(state.aabb, self.width / 2.0, self.height / 2.0));
        if !(clip.right > clip.left && clip.top > clip.bottom) {
            return;
        }
        let Some(picture) = self.costumes.picture(look.costume, scale, true) else { return };
        let paint = pen::Paint { affine: &state.affine, picture: &picture, size, fx: &state.fx, mask: state.mask, nearest: state.nearest, clip, part };
        pen::sprite(layer, self.pen.width, self.pen.height, &paint);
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
    (a.left <= a.right && a.bottom <= a.top).then(|| [a.left.ceil() as i32, a.right.floor() as i32, a.bottom.ceil() as i32, a.top.floor() as i32])
        .filter(|[l, r, b, t]| l <= r && b <= t)
}

impl Renderer for CpuRenderer {
    fn reset(&mut self, stage_width: f64, stage_height: f64) {
        let (exact, keeps_pen) = (self.exact, self.keeps_pen);
        *self = CpuRenderer { exact, keeps_pen, ..CpuRenderer::new(stage_width, stage_height) };
    }

    fn add_costume(&mut self, global_id: u32, spec: &CostumeSpec<'_>) -> Metrics {
        let costumes = &mut self.costumes;
        let costume = Costume::measure(spec, &mut costumes.fonts, costumes.source.is_none());
        let metrics = costume.metrics();
        if let (Some(dir), Some(bytes)) = (std::env::var_os("FASTWARP_PICTURES"), spec.bytes) {
            let picture = costume.scale_for(100.0).and_then(|scale| costume.decode(bytes, scale, &mut costumes.fonts));
            let (w, h) = picture.as_ref().map_or((0, 0), |p| p.size());
            let shift = picture.as_ref().map_or(0, |p| p.shift);
            let head = format!("{} {} {} {} {w} {h}\n", metrics.width, metrics.height, metrics.center_x, metrics.center_y);
            let mut out = head.into_bytes();
            if let Some(picture) = &picture {
                for y in 0..h {
                    let row = picture.row(y >> shift);
                    (0..w).for_each(|x| out.extend_from_slice(&row[(x >> shift) * 4..][..4]));
                }
            }
            let _ = std::fs::write(std::path::Path::new(&dir).join(global_id.to_string()), out);
        }
        if costumes.all.len() <= global_id as usize {
            costumes.all.resize_with(global_id as usize + 1, || None);
        }
        if costumes.all[global_id as usize].replace(costume).is_some() {
            // Another picture under a known number: forget all that came from the old one.
            costumes.outlines.remove(&global_id);
            costumes.pictures = Pictures::default();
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
    fn touching_color(&mut self, mem: &[u8], query: &ColorQuery<'_>) -> bool {
        if query.cmd != 0 {
            self.flush_pen(mem, query.cmd);
        }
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
        if want != 0xF8F8F0 && self.near.is_empty() {
            return self.leave_scene(same);
        }
        let around = self.near.iter().map(|n| n.1).reduce(|a, b| union(&a, &b));
        let area = if want == 0xF8F8F0 { asked } else { around.unwrap_or(asked) };

        if query.mask.is_none() { self.outline(asker) } else { self.show(asker) }
        // The pictures of what is near.
        if self.near.iter().any(|n| n.0 == PEN) {
            // The columns and rows that `shows` reads for the corners, and one more for its rounding.
            let (a, b) = (self.pen_state.affine.local(area.left, area.bottom), self.pen_state.affine.local(area.right, area.top));
            let ends = |k: usize, n: usize| {
                let (low, high) = (a[k].min(b[k]) as f64 * (n - 1) as f64, a[k].max(b[k]) as f64 * (n - 1) as f64);
                ((low.floor() - 1.0).max(0.0) as usize, (high.floor() + 2.0).clamp(0.0, n as f64) as usize)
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
            let area = [state.aabb.left.floor() as i32, state.aabb.right.ceil() as i32, state.aabb.bottom.floor() as i32, state.aabb.top.ceil() as i32];
            let Some(picture) = self.costumes.asked_picture(state.look.costume) else { continue };
            layers.push(Layer { state: place, size: self.size_of(place), picture: Some(picture), area });
        }

        let scene = &mut self.scene;
        same &= scene.changes == self.costumes.changes;
        let (middle_x, middle_y) = ((self.width / 2.0).ceil() as i32 + 1, (self.height / 2.0).ceil() as i32 + 1);
        let across = middle_x as usize * 2 + 1;
        let cells = across * (middle_y as usize * 2 + 1);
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
            scene.changes = self.costumes.changes;
        }
        let age = scene.age << 24;

        let size = self.costumes.get(self.states[asker].look.costume).map_or([0.0; 2], |c| c.size);
        // The color a point shows, from what is known already or put together now.
        let (states, pen_layer, pen_state, pen_size) = (&self.states, &self.pen.layer, &self.pen_state, (self.pen.width, self.pen.height));
        let cells = &mut self.scene.cells;
        let mut shows = |x: i32, y: i32| {
            let cell = &mut cells[(y + middle_y) as usize * across + (x + middle_x) as usize];
            if whole_scene && *cell & 0xFF000000 == age {
                return (*cell ^ want) & 0xF8F8F0 == 0;
            }
            let (fx, fy) = (x as f64, y as f64);
            let mut color = [0u8; 3];
            let mut alpha = 1.0;
            for layer in &layers {
                if alpha == 0.0 {
                    break;
                }
                let [l, r, b, t] = layer.area;
                if x < l || x > r || y < b || y > t {
                    continue;
                }
                let c = match &layer.picture {
                    Some(picture) => sample(&states[layer.state], picture, layer.size, states[layer.state].mask, fx, fy),
                    None => {
                        let p = pen_state.affine.local(fx, fy);
                        if p.iter().any(|v| *v < 0.0 || *v > 1.0) {
                            continue;
                        }
                        let texel = |v: f32, n: usize| floor_i32(v as f64 * (n - 1) as f64).clamp(0, n as i32 - 1) as usize;
                        let at = (texel(p[1], pen_size.1) * pen_size.0 + texel(p[0], pen_size.0)) * 4;
                        pen_layer.get(at..at + 4).map_or([0; 4], |px| px.try_into().unwrap())
                    }
                };
                // Rounded each time, because the original adds up in a Uint8ClampedArray.
                for k in 0..3 {
                    color[k] = clamp_u8(color[k] as f64 + c[k] as f64 * alpha);
                }
                alpha *= 1.0 - c[3] as f64 / 255.0;
            }
            let [r, g, b] = color.map(|c| clamp_u8(c as f64 + 255.0 * alpha) as u32);
            let rgb = r << 16 | g << 8 | b;
            if whole_scene {
                *cell = age | rgb;
            }
            (rgb ^ want) & 0xF8F8F0 == 0
        };

        if let Some(mask) = query.mask {
            // Points of the asker with this color. Its ghost effect does not count.
            let Some(picture) = self.costumes.asked_picture(self.states[asker].look.costume) else { return false };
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
        if self.keeps_pen && self.pen.take(mem, cmd) {
            self.paint_pen(self.pen.all());
            self.pen.trim();
        }
    }

    /// Nothing is painted. What is drawn still counts: the outline of a drawing is read from the largest
    /// picture that Scratch has made of it.
    fn draw_frame(&mut self, mem: &[u8], cmd: u32, targets: &[u32]) {
        self.flush_pen(mem, cmd);
        for &target in targets {
            if is_visible(mem, target) || is_stage(mem, target) {
                let look = Look::read(mem, target);
                if let Some(costume) = self.costumes.get_mut(look.costume) {
                    let changed = costume.show(look.size);
                    self.costumes.changes += changed as u32;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests;
