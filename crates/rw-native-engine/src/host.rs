//! What a running project sees of the world: sprites and clones, their order, questions, sounds and the
//! picture (`engine/web/host/runtime.js` and `targets.js`). The scheduler is in `scheduler.rs`, the functions
//! that compiled code calls in `imports.rs`.
//!
//! Everything lives in the store's data. Functions take the store's context because most of them call the
//! runtime (`rt.wasm`) or read its memory.

use crate::audio::Audio;
use crate::extensions::{Extensions, SpriteState};
use crate::info::Info;
use crate::inject::{body, ctl, sprite};
use crate::input::Input;
use crate::project::{Clock, Random};
use crate::render::{Bounds, Renderer};
use crate::scheduler::{Receivers, Table, ThreadId};
use crate::slab::{Key, Slab};
use crate::tick::Ticker;
use crate::values::{Mem, MemMut, Name, STRING_TAG, TAG_MASK, Value};
use std::collections::HashMap;
use wasmtime::{AsContextMut, Memory, Result, StoreContextMut, TypedFunc};

pub type Cx<'a> = StoreContextMut<'a, Host>;
pub type TargetId = Key<Target>;

/// Offsets in the target struct.
pub mod at {
    pub const X: u32 = 0;
    pub const Y: u32 = 8;
    pub const DIRECTION: u32 = 16;
    pub const SIZE: u32 = 24;
    pub const VOLUME: u32 = 32;
    pub const COSTUME: u32 = 96;
    pub const VISIBLE: u32 = 100;
    pub const DRAGGABLE: u32 = 104;
    pub const ROTATION_STYLE: u32 = 108;
    /// The number of the sprite.
    pub const SPRITE: u32 = 112;
    /// 0 for the sprite itself.
    pub const CLONE_ID: u32 = 116;
    pub const IS_STAGE: u32 = 124;
    pub const PEN_COLOR: u32 = 136;
    pub const VARS: u32 = 184;
    pub const DIRTY: u32 = 196;
    pub const PEN_SET: u32 = 256;
    /// Bytes of the whole struct.
    pub const END: u32 = 272;
}

/// Offsets in the IO block.
pub mod io {
    pub const MOUSE_X: u32 = 0;
    pub const MOUSE_Y: u32 = 8;
    pub const MOUSE_DOWN: u32 = 16;
    pub const REDRAW: u32 = 20;
    pub const TIMER: u32 = 24;
    pub const STAGE_WIDTH: u32 = 32;
    pub const STAGE_HEIGHT: u32 = 40;
    pub const FENCING: u32 = 48;
    pub const MISC_LIMITS: u32 = 52;
    pub const HQ_PEN: u32 = 56;
    pub const TURBO: u32 = 60;
    pub const USERNAME: u32 = 64;
    pub const ANSWER: u32 = 72;
    pub const MSECS: u32 = 88;
    pub const FRAME_START: u32 = 96;
    pub const LIST_LIMIT: u32 = 104;
    pub const KEYS: u32 = 128;
    /// How often a script still goes on before it looks at the clock again, for the limit below.
    pub const WARP_COUNT: u32 = 384;
    /// 0 when a turn of a thread starts, for the half-second limit on blocks without screen refresh.
    pub const WARP_CLOCK: u32 = 388;
    /// How many turns a script may take without coming back, which the scheduler in wasm sets.
    pub const TURNS: u32 = 416;
    /// The pen command buffer lies so far behind.
    pub const PEN: u32 = 512;
}

/// Offsets in the pen command buffer.
pub mod cmd {
    pub const LINES: u32 = 4;
    pub const STAMPS: u32 = 16;
    pub const RUNS: u32 = 28;
    pub const CLEARED: u32 = 36;
    pub const ANY_DIRTY: u32 = 44;
}

/// The list limit of official Scratch.
pub const LIST_LIMIT: u32 = 200_000;

/// The memory and the functions of `rt.wasm` that the host calls itself, and those of the project.
#[derive(Clone)]
pub struct Wasm {
    pub memory: Memory,
    pub alloc: TypedFunc<i32, i32>,
    pub free: TypedFunc<i32, ()>,
    pub str_: TypedFunc<i32, i64>,
    pub string: TypedFunc<i64, i64>,
    pub num: TypedFunc<i64, f64>,
    pub root_add: TypedFunc<(i32, i32), ()>,
    pub root_remove: TypedFunc<i32, ()>,
    pub list_root: TypedFunc<i32, ()>,
    pub list_copy: TypedFunc<(i32, i32), ()>,
    pub cmd_reset: TypedFunc<(), ()>,
    pub gc_maybe: TypedFunc<(), ()>,
    pub goto: TypedFunc<(i32, f64, f64), ()>,
    /// Also moves a sprite that is being dragged.
    pub goto_forced: TypedFunc<(i32, f64, f64), ()>,
    pub dir: TypedFunc<(i32, f64), ()>,
    pub costume: TypedFunc<(i32, i64), ()>,
    pub costume_index: TypedFunc<(i32, f64), ()>,
    pub effects_clear: TypedFunc<i32, ()>,
    pub pen_param: TypedFunc<(i32, i32, f64), ()>,
    pub pen_param_change: TypedFunc<(i32, i32, f64), ()>,
    /// JavaScript's `undefined` as text, in engines that have it.
    pub undefined: Option<TypedFunc<(), i64>>,
    pub look_keep: Option<TypedFunc<(i32, i32), ()>>,
    pub run: Option<TypedFunc<(i32, i32, i32), i32>>,
    /// The passes over all threads (`inject.rs`).
    pub pass: Option<TypedFunc<(f64, i32), i32>>,
}

/// What does not change while a project runs, but for the memory kept for later.
#[derive(Default)]
pub struct Sprite {
    pub name: String,
    pub costumes: Vec<String>,
    pub sounds: Vec<Sound>,
    /// Which sound a text of the project itself means here.
    pub sound_names: Addresses<Option<usize>>,
    pub variables: Vec<(String, u32)>,
    /// Offsets of the list headers in the block of variables.
    pub lists: Vec<u32>,
    pub list_names: Vec<String>,
    pub vars: u32,
    vars_size: u32,
    /// Global numbers of its scripts, in order.
    pub scripts: Vec<u32>,
    /// Addresses of the sprite itself and its clones, and `ctl::LAYERS` when they were put together.
    family: (u32, Vec<u32>),
}

pub struct Sound {
    pub name: String,
    pub there: bool,
    pub seconds: f64,
}

pub struct Script {
    pub sprite: u32,
    /// Its place among the scripts of the sprite.
    pub local: u32,
    pub func: i32,
    pub frame: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Hat {
    Flag,
    Key,
    Broadcast,
    Clone,
    Click,
    Backdrop,
    Greater,
    Touching,
}

impl Hat {
    const NAMES: [(&'static str, Hat); 8] = [
        ("flag", Hat::Flag),
        ("key", Hat::Key),
        ("broadcast", Hat::Broadcast),
        ("clone", Hat::Clone),
        ("click", Hat::Click),
        ("backdrop", Hat::Backdrop),
        ("greater", Hat::Greater),
        ("touching", Hat::Touching),
    ];
}

/// The scripts under one hat, or under a hat with one argument, sprite by sprite.
#[derive(Default)]
pub struct Starts {
    /// A script that is running already begins anew.
    pub restarts: bool,
    /// By sprite; empty for those without such a script.
    pub scripts: Vec<Vec<u32>>,
    pub receivers: Receivers,
}

/// A sprite or clone. Compiled code makes and deletes clones too (`inject::make`, `inject::delete`), so what there is of them
/// is in the runtime's memory (`inject::body`); this one stays when a clone is gone, for the next that gets its memory.
/// Until then it holds nothing of what a clone starts without, or else `body::SPECIAL` says so.
pub struct Target {
    pub sprite: u32,
    pub ptr: u32,
    pub vars: u32,
    /// Address of its `inject::body`.
    pub body: u32,
    pub is_original: bool,
    pub is_stage: bool,
    pub dragging: bool,
    pub pitch: f64,
    pub pan: f64,
    pub extension: SpriteState,
    pub bubble: Bubble,
}

pub struct Ask {
    pub id: u32,
    pub target: TargetId,
    pub question: String,
    /// The sprite was visible, so it says the question itself.
    pub said: bool,
}

/// What a sprite says or thinks (`BubbleState` of scratch-vm's looks blocks).
#[derive(Default)]
pub struct Bubble {
    /// It stays when the sprite hides, and comes back with it.
    text: String,
    think: bool,
    shown: bool,
    /// Which "say" it is from.
    usage: u32,
}

/// What a waiting block looks at again and again.
pub enum Handle {
    Promise(Promise),
    /// A promise that was kept between two frames, the only time when scratch-vm's scripts hear of it.
    Kept,
    /// A rest is looked at in each pass, and again within the frame that it began in: one of no length ends there.
    Rest { until: f64, first: bool },
}

pub enum Promise {
    Sound(u32),
    Ask(u32),
    Time(f64),
}

pub struct Host {
    pub wasm: Option<Wasm>,
    pub io: u32,
    pub cmd: u32,
    look: u32,
    pub ahead: crate::ahead::Ahead,
    pub gc: crate::gc::Gc,
    pub random: Random,
    pub clock: Clock,
    pub renderer: Box<dyn Renderer>,
    pub audio: Audio,
    pub input: Input,
    pub extensions: Extensions,
    /// Keeps the functions of direct.rs alive.
    pub leaves: crate::direct::Records,
    pub sprites: Vec<Sprite>,
    pub scripts: Vec<Script>,
    starts: Vec<Starts>,
    /// Lists of scripts by hat alone.
    by_hat: [Option<u32>; Hat::NAMES.len()],
    /// By hat and argument, whose case does not count.
    by_name: HashMap<(Hat, String), u32>,
    /// What texts of the project itself, which never move, stand for as messages.
    messages: Addresses<Option<u32>>,
    /// The same for texts that name sprites.
    named: Addresses<Option<TargetId>>,
    /// And for those that name what a sprite may touch.
    touched: Addresses<Touched>,
    /// The project's own data, which stays where it is.
    pub image: (u32, u32),
    names: HashMap<String, TargetId, std::hash::BuildHasherDefault<NameHasher>>,
    pub targets: Slab<Target>,
    /// The sprites themselves, by number.
    originals: Vec<TargetId>,
    /// Addresses of all targets from back to front, and `ctl::LAYERS` when they were put together.
    pub(crate) pointers: (u32, Vec<u32>),
    pub stage: TargetId,
    /// Address of a list without items.
    nothing: u32,
    /// The runtime keeps its lists as gc.rs knows it.
    knows_roots: bool,
    pub threads: Table,
    /// While not all of the project's code is compiled.
    pub parts: Option<Box<crate::lazy::Parts>>,
    handles: Slab<Handle>,
    /// The last rest of a tune by thread: when it should have ended, and in which step it did.
    pub rests: Vec<(ThreadId, f64, f64)>,
    /// Keeps the clock in memory right while scripts run.
    pub ticker: Option<Ticker>,
    asks: Vec<Ask>,
    ask_ids: u32,
    /// How often anything was said.
    pub(crate) said: u32,
    /// Ends of "say for 2 seconds": when, who, and the `usage` of the bubble to take away.
    unsay: Vec<(f64, TargetId, u32)>,
    /// Visibility changes from `h.monitor` since the host last drained them.
    monitor_changes: Vec<(String, bool)>,
    /// When this frame began. What scratch-vm waits for with a promise ends only between two frames.
    frame_start: f64,
    pub errors: Vec<String>,
    /// Called for imports that this host does not know.
    pub missing: std::collections::BTreeMap<String, u64>,
    pub width: f64,
    pub height: f64,
    pub step_ms: f64,
    /// In a replay, how many passes over the scripts the next frame makes, and how many the last one made.
    pub passes: Option<(u32, u32)>,
    pub turbo: bool,
    misc_limits: bool,
    max_clones: u32,
    pub timer_start: f64,
    pub msecs: f64,
    picture_changed: bool,
}

/// For the names of a project's sprites, of which there are few.
#[derive(Default)]
pub struct NameHasher(u64);

impl std::hash::Hasher for NameHasher {
    fn finish(&self) -> u64 { self.0 }
    fn write(&mut self, bytes: &[u8]) {
        for part in bytes.chunks(8) {
            let mut word = [0; 8];
            word[..part.len()].copy_from_slice(part);
            self.0 = (self.0.rotate_left(23) ^ u64::from_le_bytes(word)).wrapping_mul(0x9E37_79B9_7F4A_7C15);
            self.0 ^= self.0 >> 32;
        }
    }
}

pub type Addresses<T> = HashMap<u32, T, std::hash::BuildHasherDefault<AddressHasher>>;

/// Addresses are well spread once their low bits are gone.
#[derive(Default)]
pub struct AddressHasher(u64);

impl std::hash::Hasher for AddressHasher {
    fn finish(&self) -> u64 { self.0 }
    fn write(&mut self, _: &[u8]) { unreachable!("only addresses") }
    fn write_u32(&mut self, n: u32) { self.0 = (n as u64 >> 3).wrapping_mul(0x9E37_79B9_7F4A_7C15) }
}

#[inline]
pub fn split<'a>(cx: &'a mut Cx<'_>) -> (&'a mut [u8], &'a mut Host) {
    let memory = cx.data().wasm().memory;
    memory.data_and_store_mut(cx.as_context_mut())
}

#[inline]
pub fn mem<'a>(cx: &'a Cx<'_>) -> Mem<'a> { Mem(cx.data().wasm().memory.data(cx)) }

#[inline]
pub fn mem_mut<'a>(cx: &'a mut Cx<'_>) -> MemMut<'a> { MemMut(split(cx).0) }

/// The UTF-16 units of `String(value)`.
pub fn units(cx: &mut Cx, bits: i64) -> Result<Vec<u16>> {
    let bits = if bits as u64 & TAG_MASK == STRING_TAG {
        bits
    } else {
        let string = cx.data().wasm().string.clone();
        string.call(cx.as_context_mut(), bits)?
    };
    Ok(match Value::from_bits(bits as u64) {
        Value::Str(ptr) => mem(cx).units(ptr),
        _ => Vec::new(),
    })
}

pub fn text(cx: &mut Cx, bits: i64) -> Result<String> { Ok(String::from_utf16_lossy(&units(cx, bits)?)) }

/// `text` for names, which are looked up over and over.
pub fn name(cx: &mut Cx, bits: i64) -> Result<Name> {
    Ok(match Value::from_bits(bits as u64) {
        Value::Str(ptr) => mem(cx).name(ptr),
        _ => Name::Long(text(cx, bits)?),
    })
}

/// A new text in the runtime's memory.
pub fn new_text(cx: &mut Cx, units: &[u16]) -> Result<i64> {
    let str_ = cx.data().wasm().str_.clone();
    let bits = str_.call(cx.as_context_mut(), units.len() as i32)?;
    if let Value::Str(ptr) = Value::from_bits(bits as u64) {
        mem_mut(cx).set_units(ptr + 16, units);
    }
    Ok(bits)
}

pub fn new_string(cx: &mut Cx, text: &str) -> Result<i64> { new_text(cx, &text.encode_utf16().collect::<Vec<_>>()) }

pub struct Settings {
    pub list_limit: bool,
    pub turbo: bool,
    pub username: String,
}

impl Default for Settings {
    fn default() -> Self { Settings { list_limit: true, turbo: false, username: String::new() } }
}

impl Host {
    pub fn new(random: Random, clock: Clock, renderer: Box<dyn Renderer>) -> Host {
        Host {
            wasm: None,
            io: 0,
            cmd: 0,
            look: 0,
            ahead: Default::default(),
            gc: Default::default(),
            random,
            clock,
            renderer,
            audio: Audio::default(),
            input: Input::default(),
            extensions: Extensions::default(),
            parts: None,
            leaves: Default::default(),
            sprites: Vec::new(),
            scripts: Vec::new(),
            starts: Vec::new(),
            by_hat: Default::default(),
            by_name: HashMap::new(),
            messages: Addresses::default(),
            named: Addresses::default(),
            touched: Default::default(),
            image: (0, 0),
            names: HashMap::default(),
            targets: Slab::default(),
            originals: Vec::new(),
            pointers: Default::default(),
            stage: TargetId::NONE,
            nothing: 0,
            knows_roots: false,
            threads: Table::default(),
            handles: Slab::numbered(),
            rests: Vec::new(),
            ticker: None,
            asks: Vec::new(),
            ask_ids: 0,
            said: 0,
            unsay: Vec::new(),
            monitor_changes: Vec::new(),
            frame_start: 0.0,
            errors: Vec::new(),
            missing: Default::default(),
            width: 480.0,
            height: 360.0,
            step_ms: 1000.0 / 30.0,
            passes: None,
            turbo: false,
            misc_limits: true,
            max_clones: 300,
            timer_start: 0.0,
            msecs: 0.0,
            picture_changed: true,
        }
    }

    #[inline]
    pub fn look(&self) -> u32 { self.look }
    #[inline]
    pub fn wasm(&self) -> &Wasm { self.wasm.as_ref().expect("the runtime is there before anything runs") }
    pub fn now(&self) -> f64 { self.clock.now() }

    pub fn list_named(&self, name: &str) -> Option<u32> {
        self.sprites.iter().find_map(|s| s.list_names.iter().position(|n| n == name).map(|i| s.vars + s.lists[i]))
    }
    pub fn target_named(&self, name: &str) -> Option<TargetId> { self.names.get(name).copied() }

    pub fn starts(&self, index: u32) -> &Starts { &self.starts[index as usize] }
    pub fn starts_mut(&mut self, index: u32) -> &mut Starts { &mut self.starts[index as usize] }
    pub fn hat(&self, hat: Hat) -> Option<u32> { self.by_hat[hat as usize] }
    pub fn hat_named(&self, hat: Hat, argument: &str) -> Option<u32> { self.by_name.get(&(hat, argument.to_uppercase())).copied() }

    pub fn forget_handle(&mut self, id: i32) { self.handles.remove(handle_key(id)); }

    pub fn has_misc_limits(&self) -> bool { self.misc_limits }

    /// Records a show/hide monitor block call for the player UI to apply.
    pub fn set_monitor_visible(&mut self, id: String, visible: bool) { self.monitor_changes.push((id, visible)); }
    pub fn take_monitor_changes(&mut self) -> Vec<(String, bool)> { std::mem::take(&mut self.monitor_changes) }
    /// Whether any timed "say/think for N seconds" bubble is still waiting to expire.
    pub fn has_pending_unsay(&self) -> bool { !self.unsay.is_empty() }
}

fn handle_key(id: i32) -> Key<Handle> { Key::from_number((id as u32 >> 1) as i32) }

/// For compiled code, which knows it by an odd number. Even ones stand for threads (`scheduler::wait_for`).
pub fn new_handle(cx: &mut Cx, handle: Handle) -> i32 {
    let id = cx.data_mut().handles.insert(handle).number() << 1 | 1;
    crate::scheduler::set_handle(cx, id);
    id
}

/// Volume and sound effect blocks return `Promise.resolve()` in scratch-vm, which costs one frame.
/// Without the misc limits they only ask for a redraw.
pub fn next_frame(cx: &mut Cx) -> i32 {
    if cx.data().misc_limits {
        return new_handle(cx, Handle::Promise(Promise::Time(f64::NEG_INFINITY)));
    }
    request_redraw(cx);
    0
}

/// Takes over what the compiler says about the project. The image is in place, no script has run.
pub fn install(cx: &mut Cx, info: Info, settings: &Settings, there: &dyn Fn(&str) -> bool) -> Result<()> {
    let wasm = cx.data().wasm().clone();
    let c = &info.config;
    let framerate = if c.framerate > 250.0 { 250.0 } else if c.framerate < 0.0 { 1.0 } else { c.framerate };
    {
        let h = cx.data_mut();
        h.width = if c.width > 0.0 { c.width } else { 480.0 };
        h.height = if c.height > 0.0 { c.height } else { 360.0 };
        h.step_ms = if framerate == 0.0 { 1000.0 / 60.0 } else { 1000.0 / framerate };
        h.turbo = c.turbo || settings.turbo;
        h.misc_limits = c.misc_limits;
        h.max_clones = c.max_clones.clamp(0.0, u32::MAX as f64) as u32;
        h.input = Input::new(h.width, h.height);
        h.extensions = Extensions::new(info.targets.iter().find(|t| t.is_stage).map_or(60.0, |t| t.tempo));
        h.timer_start = h.now();
        h.msecs = h.timer_start;
    }
    let username = new_string(cx, &settings.username)?;
    let empty = new_string(cx, "")?;
    {
        let (m, h) = split(cx);
        let mut m = MemMut(m);
        let at = h.io;
        m.set_f64(at + io::STAGE_WIDTH, h.width);
        m.set_f64(at + io::STAGE_HEIGHT, h.height);
        m.set_i32(at + io::FENCING, c.fencing as i32);
        m.set_i32(at + io::MISC_LIMITS, c.misc_limits as i32);
        m.set_i32(at + io::HQ_PEN, c.hq as i32);
        m.set_i32(at + io::TURBO, h.turbo as i32);
        m.set_u32(at + io::LIST_LIMIT, if settings.list_limit { LIST_LIMIT } else { u32::MAX });
        m.set_u64(at + io::USERNAME, username as u64);
        m.set_u64(at + io::ANSWER, empty as u64);
        // The limit works through the capacity: appending only compares the length with that.
        if settings.list_limit {
            for list in info.targets.iter().flat_map(|t| &t.lists) {
                if m.u32(list.addr + 8) > LIST_LIMIT {
                    m.set_u32(list.addr + 8, LIST_LIMIT);
                }
            }
        }
    }

    // The runtime can collect garbage as soon as a script runs: name all that must stay.
    for t in &info.targets {
        if t.vars != 0 && t.vars_size != 0 {
            wasm.root_add.call(cx.as_context_mut(), (t.vars as i32, t.vars_size as i32))?;
        }
        for list in &t.lists {
            wasm.list_root.call(cx.as_context_mut(), list.addr as i32)?;
            let known = mem(cx).u32(mem(cx).u32(crate::gc::LIST_ROOTS) + 4) == list.addr;
            cx.data_mut().knows_roots = known;
        }
    }

    let c = cx.data().threads.ctl;
    let mut layers = Vec::new();
    let count = info.targets.len();
    let sprites = wasm.alloc.call(cx.as_context_mut(), (count as u32 * sprite::SIZE + 16) as i32)? as u32;
    cx.data_mut().nothing = sprites + count as u32 * sprite::SIZE;
    for (i, t) in info.targets.into_iter().enumerate() {
        let sprite = Sprite {
            name: t.name,
            costumes: t.costumes.into_iter().map(|c| c.name).collect(),
            sounds: t.sounds.into_iter().map(|s| Sound { there: there(&s.md5ext), seconds: if s.rate > 0.0 { s.sample_count / s.rate } else { 0.0 }, name: s.name }).collect(),
            sound_names: Addresses::default(),
            lists: t.lists.iter().map(|l| l.addr.wrapping_sub(t.vars)).collect(),
            list_names: t.lists.into_iter().map(|l| l.name).collect(),
            variables: t.variables.into_iter().map(|v| (v.name, v.addr)).collect(),
            vars: t.vars,
            vars_size: t.vars_size,
            scripts: Vec::new(),
            family: Default::default(),
        };
        let (_, h) = split(cx);
        let id = h.targets.insert(Target {
            sprite: i as u32,
            ptr: t.ptr,
            vars: t.vars,
            body: 0,
            is_original: true,
            is_stage: t.is_stage,
            dragging: false,
            pitch: 0.0,
            pan: 0.0,
            extension: SpriteState::default(),
            bubble: Bubble::default(),
        });
        if t.is_stage && h.stage == TargetId::NONE {
            h.stage = id;
        }
        if !t.is_stage {
            h.names.entry(sprite.name.clone()).or_insert(id);
        }
        h.originals.push(id);
        layers.push((!t.is_stage, t.layer_order, id));
        h.sprites.push(sprite);
    }
    layers.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.total_cmp(&b.1)));

    let h = cx.data_mut();
    if h.stage == TargetId::NONE {
        h.stage = h.originals.first().copied().unwrap_or(TargetId::NONE);
    }
    // Sprites with scripts that something else than a new clone starts.
    let mut hear = vec![false; count];
    for (index, s) in info.scripts.into_iter().enumerate() {
        let index = index as u32;
        let Some(sprite) = h.sprites.get_mut(s.target as usize) else { continue };
        let local = sprite.scripts.len() as u32;
        sprite.scripts.push(index);
        h.scripts.push(Script { sprite: s.target, local, func: s.func, frame: s.frame });
        let Some(hat) = Hat::NAMES.iter().find(|n| n.0 == s.hat).map(|n| n.1) else { continue };
        hear[s.target as usize] |= hat != Hat::Clone;
        let starts = &mut h.starts;
        let mut fresh = || {
            starts.push(Starts { restarts: matches!(hat, Hat::Flag | Hat::Broadcast | Hat::Click | Hat::Backdrop), scripts: vec![Vec::new(); count], receivers: Receivers::default() });
            starts.len() as u32 - 1
        };
        let all = *h.by_hat[hat as usize].get_or_insert_with(&mut fresh);
        let named = *h.by_name.entry((hat, s.arg.to_uppercase())).or_insert_with(&mut fresh);
        for list in [all, named] {
            h.starts[list as usize].scripts[s.target as usize].push(index);
        }
    }
    h.extensions.edges = info.edges;
    for (i, hears) in hear.into_iter().enumerate() {
        install_sprite(cx, i as u32, sprites + i as u32 * sprite::SIZE, hears)?;
    }
    let (m, h) = split(cx);
    let mut m = MemMut(m);
    m.set_u32(h.nothing + 12, 1);
    for (word, value) in [(ctl::SPRITES, sprites), (ctl::COUNT, count as u32), (ctl::MOST, h.max_clones), (ctl::LAYERS, 1)] {
        m.set_u32(c + word, value);
    }
    // Names lead to the first sprite of many.
    for (i, name) in h.sprites.iter().map(|s| &s.name).enumerate() {
        let called = h.target_named(name).and_then(|id| h.targets.get(id)).map_or(0, |t| t.body);
        m.set_u32(sprites + i as u32 * sprite::SIZE + sprite::CALLED, called);
    }
    let layers: Vec<u32> = layers.into_iter().filter_map(|l| h.targets.get(l.2)).map(|t| t.body).collect();
    put_in_layers(&mut m, c, &layers);
    let scripts = h.scripts.len();
    crate::scheduler::install(cx, scripts)
}

/// How many clones there may be from now on.
pub fn set_max_clones(cx: &mut Cx, most: u32) {
    let (m, h) = split(cx);
    h.max_clones = most;
    MemMut(m).set_u32(h.threads.ctl + ctl::MOST, most);
}

/// Tells compiled code what clones of a sprite are like.
fn install_sprite(cx: &mut Cx, i: u32, at: u32, hears: bool) -> Result<()> {
    let h = cx.data();
    let kind = &h.sprites[i as usize];
    let (scripts, id) = (kind.scripts.len() as u32, h.originals[i as usize]);
    let born: Vec<u32> = h.hat(Hat::Clone).map_or(&[][..], |starts| &h.starts(starts).scripts[i as usize]).iter().map(|s| body::RECORDS + h.scripts[*s as usize].local * 4).collect();
    let lists = kind.lists.clone();
    let end = lists.iter().copied().min().unwrap_or(kind.vars_size);
    let mixed = end % 8 != 0 || end + lists.len() as u32 * 16 != kind.vars_size;
    let alloc = h.wasm().alloc.clone();
    let places = alloc.call(cx.as_context_mut(), ((lists.len() + born.len()).max(1) * 4) as i32)? as u32;
    let own = alloc.call(cx.as_context_mut(), (body::RECORDS + scripts * 4) as i32)? as u32;
    let (m, h) = split(cx);
    let mut m = MemMut(m);
    lists.iter().chain(&born).enumerate().for_each(|(i, place)| m.set_u32(places + i as u32 * 4, *place));
    let target = h.targets.get_mut(id).unwrap();
    target.body = own;
    let (lists, count) = (lists.len() as u32, born.len() as u32);
    for (word, value) in [(sprite::OWN, own), (sprite::VARIABLES, if mixed { sprite::MIXED } else { end }), (sprite::LISTS, lists), (sprite::LIST_PLACES, places), (sprite::SCRIPTS, scripts), (sprite::BORN, count), (sprite::BORN_PLACES, places + lists * 4), (sprite::HEARS, hears as u32)] {
        m.set_u32(at + word, value);
    }
    // No clone is made of the stage.
    let state = if target.is_stage { body::SPECIAL } else { 0 };
    for (word, value) in [(body::TARGET, target.ptr), (body::VARS, target.vars), (body::SPRITE, at), (body::SLOT, id.slot()), (body::STATE, state)] {
        m.set_u32(own + word, value);
    }
    Ok(())
}

/// The address of a text of the project itself.
pub fn own_text(cx: &Cx, bits: i64) -> Option<u32> {
    match Value::from_bits(bits as u64) {
        Value::Str(ptr) if (cx.data().image.0..cx.data().image.1).contains(&ptr) => Some(ptr),
        _ => None,
    }
}

/// What a message stands for, whatever its case.
pub fn message(cx: &mut Cx, bits: i64) -> Result<Option<u32>> {
    let own = own_text(cx, bits);
    if let Some(known) = own.and_then(|ptr| cx.data().messages.get(&ptr)) {
        return Ok(*known);
    }
    let name = text(cx, bits)?;
    let found = cx.data().hat_named(Hat::Broadcast, &name);
    if let Some(ptr) = own {
        cx.data_mut().messages.insert(ptr, found);
    }
    Ok(found)
}

/// The sprite that "create clone of" means, asked for by `this`.
pub fn to_clone(cx: &mut Cx, this: TargetId, bits: i64) -> Result<Option<TargetId>> {
    let own = own_text(cx, bits);
    if let Some(known) = own.and_then(|ptr| cx.data().named.get(&ptr)) {
        return Ok(*known);
    }
    let name = text(cx, bits)?;
    if name == "_myself_" {
        return Ok(Some(this));
    }
    // Sprites come and go only with the project.
    let found = cx.data().target_named(&name);
    if let Some(ptr) = own {
        cx.data_mut().named.insert(ptr, found);
    }
    Ok(found)
}

// Targets

pub fn f64_of(cx: &Cx, id: TargetId, offset: u32) -> f64 { cx.data().targets.get(id).map_or(0.0, |t| mem(cx).f64(t.ptr + offset)) }
pub fn i32_of(cx: &Cx, id: TargetId, offset: u32) -> i32 { cx.data().targets.get(id).map_or(0, |t| mem(cx).i32(t.ptr + offset)) }

/// The costume in use, or the first one.
pub fn costume_name(cx: &Cx, id: TargetId) -> String {
    let index = i32_of(cx, id, at::COSTUME);
    let Some(target) = cx.data().targets.get(id) else { return String::new() };
    let costumes = &cx.data().sprites[target.sprite as usize].costumes;
    costumes.get(index as usize).or(costumes.first()).cloned().unwrap_or_default()
}

/// The address of a variable of this very sprite or clone.
pub fn variable(h: &Host, id: TargetId, name: &str) -> Option<u32> {
    let target = h.targets.get(id)?;
    let sprite = &h.sprites[target.sprite as usize];
    let addr = sprite.variables.iter().find(|v| v.0 == name)?.1;
    Some(target.vars.wrapping_add(addr.wrapping_sub(sprite.vars)))
}

/// The sprite or clone with this address, if it is still there.
#[inline]
pub fn target_at(cx: &Cx, ptr: i32) -> Option<TargetId> {
    let (m, h, ptr) = (mem(cx), cx.data(), ptr as u32);
    let own = || m.u32(m.u32(h.threads.ctl + ctl::SPRITES) + m.u32(ptr + at::SPRITE) * sprite::SIZE + sprite::OWN);
    let body = if m.u32(ptr + at::CLONE_ID) != 0 { ptr + at::END } else { own() };
    (m.u32(body + body::STATE) & body::GONE == 0).then(|| h.targets.key_at(m.u32(body + body::SLOT))).flatten()
}

/// The bodies of all sprites and clones, from front to back.
pub fn from_front<'a>(m: Mem<'a>, h: &Host) -> impl Iterator<Item = u32> + use<'a> {
    let first = m.u32(h.threads.ctl + ctl::FRONT);
    std::iter::successors(Some(first), move |body| Some(m.u32(body + body::BEHIND))).take_while(|body| *body != 0)
}

/// Puts these bodies on each other, from back to front.
fn put_in_layers(m: &mut MemMut, c: u32, all: &[u32]) {
    let at = |i: usize| all.get(i).copied().unwrap_or(0);
    for (i, body) in all.iter().enumerate() {
        m.set_u32(body + body::BEHIND, at(i.wrapping_sub(1)));
        m.set_u32(body + body::BEFORE, at(i + 1));
    }
    m.set_u32(c + ctl::BACK, at(0));
    m.set_u32(c + ctl::FRONT, all.last().copied().unwrap_or(0));
}

/// Takes a body out of the layers.
fn unlink(m: &mut MemMut, c: u32, body: u32) {
    let (behind, before) = (m.u32(body + body::BEHIND), m.u32(body + body::BEFORE));
    m.set_u32(if behind == 0 { c + ctl::BACK } else { behind + body::BEFORE }, before);
    m.set_u32(if before == 0 { c + ctl::FRONT } else { before + body::BEHIND }, behind);
}

/// Puts a body just before another one, or behind all.
fn link(m: &mut MemMut, c: u32, body: u32, behind: u32) {
    let after = if behind == 0 { c + ctl::BACK } else { behind + body::BEFORE };
    let before = m.u32(after);
    m.set_u32(after, body);
    m.set_u32(if before == 0 { c + ctl::FRONT } else { before + body::BEHIND }, body);
    m.set_u32(body + body::BEHIND, behind);
    m.set_u32(body + body::BEFORE, before);
}

fn count(m: &mut MemMut, word: u32) -> u32 {
    let n = m.u32(word).wrapping_add(1);
    m.set_u32(word, n);
    n
}

/// Notes that something of the host is about a sprite or clone. Compiled code then leaves it to the host to delete that.
pub fn know(cx: &mut Cx, id: TargetId) { set_state(cx, id, |_| (body::KNOWN, true)); }

/// Notes whether a clone of it gets something that only the host has. After each change of what `make_clone` copies of a `Target`.
pub fn effects_changed(cx: &mut Cx, id: TargetId) { set_state(cx, id, |t| (body::SPECIAL, t.is_stage || (t.pitch, t.pan) != (0.0, 0.0) || t.extension != SpriteState::default())); }

fn set_state(cx: &mut Cx, id: TargetId, bit: impl Fn(&Target) -> (u32, bool)) {
    let (m, h) = split(cx);
    let Some(target) = h.targets.get(id) else { return };
    let (mut m, word, (bit, on)) = (MemMut(m), target.body + body::STATE, bit(target));
    m.set_u32(word, m.u32(word) & !bit | if on { bit } else { 0 });
}

/// `inject::make` does the same where nothing of it needs the host.
pub fn make_clone(cx: &mut Cx, source: TargetId) -> Result<()> {
    let (m, h) = split(cx);
    let (mut m, c) = (MemMut(m), h.threads.ctl);
    let Some(from) = h.targets.get(source) else { return Ok(()) };
    if from.is_stage || m.u32(c + ctl::CLONES) >= h.max_clones {
        return Ok(());
    }
    let (pitch, pan, extension) = (from.pitch, from.pan, from.extension.clone());
    let (number, from, from_vars, from_body) = (from.sprite, from.ptr, from.vars, from.body);
    // The memory of one that went before this pass, if there is any: a script of it may still be running.
    let kind = m.u32(from_body + body::SPRITE);
    let spare = m.u32(kind + sprite::GONE);
    let body = if spare != 0 && m.u32(spare + body::PASS) != m.u32(c + ctl::PASSES) {
        let next = m.u32(spare + body::NEXT);
        m.set_u32(kind + sprite::GONE, next);
        if m.u32(kind + sprite::LITTER) == spare {
            m.set_u32(kind + sprite::LITTER, next);
        }
        spare
    } else {
        new_body(cx, number, kind, from_vars)?
    };
    let (m, h) = split(cx);
    let id = h.targets.key_at(Mem(m).u32(body + body::SLOT)).expect("a body has its target");
    let clone = h.targets.get_mut(id).unwrap();
    (clone.pitch, clone.pan, clone.extension) = (pitch, pan, extension);
    let (ptr, vars) = (clone.ptr, clone.vars);
    m.copy_within(from as usize..(from + at::END) as usize, ptr as usize);
    let size = h.sprites[number as usize].vars_size;
    if size > 0 {
        // The lists in between keep what they have until they are copied.
        let mut start = 0;
        for list in in_place(&h.sprites[number as usize].lists).chain([size]) {
            m.copy_within((from_vars + start) as usize..(from_vars + list) as usize, (vars + start) as usize);
            start = list + 16;
        }
    }
    let mut m = MemMut(m);
    let clone_id = count(&mut m, c + ctl::CLONE_ID);
    m.set_u32(ptr + at::CLONE_ID, clone_id);
    m.set_i32(ptr + at::DRAGGABLE, m.i32(ptr + at::DRAGGABLE) & 1);
    m.set_i32(ptr + at::IS_STAGE, 0);
    // As in RenderedTarget.makeClone the volume is not copied.
    m.set_f64(ptr + at::VOLUME, 100.0);
    m.set_u32(ptr + at::VARS, vars);
    m.set_u32(body + body::STATE, 0);
    effects_changed(cx, id);
    let list_copy = cx.data().wasm().list_copy.clone();
    for i in 0..cx.data().sprites[number as usize].lists.len() {
        let list = cx.data().sprites[number as usize].lists[i];
        list_copy.call(cx.as_context_mut(), ((vars + list) as i32, (from_vars + list) as i32))?;
    }
    // Just behind the one it was made from, but never behind all.
    let (m, _) = split(cx);
    let mut m = MemMut(m);
    let behind = m.u32(from_body + body::BEHIND);
    link(&mut m, c, body, if behind == 0 { from_body } else { behind });
    count(&mut m, c + ctl::CLONES);
    layers_changed(cx, body);
    // As updateAllDrawableProperties does: a loop that makes clones goes round once in a frame.
    if mem(cx).i32(ptr + at::VISIBLE) != 0 {
        request_redraw(cx);
    }
    if let Some(starts) = cx.data().hat(Hat::Clone) {
        crate::scheduler::start(cx, starts, Some(id), None)?;
    }
    Ok(())
}

/// Memory for a clone. One that has no variables shares the block of the sprite, which it never looks into.
fn new_body(cx: &mut Cx, number: u32, kind: u32, sprite_vars: u32) -> Result<u32> {
    let h = cx.data();
    let own = &h.sprites[number as usize];
    let (size, lists, scripts) = (own.vars_size, own.lists.clone(), own.scripts.len() as u32);
    let records = (at::END + body::RECORDS + scripts * 4).next_multiple_of(16);
    let ptr = crate::scheduler::take_room(cx, |t| &mut t.clones, records + lists.len() as u32 * 16, false)?;
    let vars = if size > 0 { crate::scheduler::take_room(cx, |t| &mut t.variables, size, true)? } else { sprite_vars };
    let (m, h) = split(cx);
    let mut m = MemMut(m);
    // As rt_list_root does, but that goes through all lists there are.
    for (i, list) in lists.iter().enumerate().filter(|_| h.knows_roots) {
        let root = ptr + records + i as u32 * 16;
        m.set_u32(root, m.u32(crate::gc::LIST_ROOTS));
        m.set_u32(root + 4, vars + list);
        m.set_u32(crate::gc::LIST_ROOTS, root);
    }
    let body = ptr + at::END;
    let id = h.targets.insert(Target { sprite: number, ptr, vars, body, is_original: false, is_stage: false, dragging: false, pitch: 0.0, pan: 0.0, extension: SpriteState::default(), bubble: Bubble::default() });
    for (word, value) in [(body::TARGET, ptr), (body::VARS, vars), (body::SPRITE, kind), (body::SLOT, id.slot())] {
        m.set_u32(body + word, value);
    }
    if !h.knows_roots {
        let list_root = h.wasm().list_root.clone();
        for list in lists {
            list_root.call(cx.as_context_mut(), (vars + list) as i32)?;
        }
    }
    Ok(body)
}

/// Takes a clone away. Its memory goes to the next clone after this pass, since a script of it may still be running.
/// `inject::delete` does the same for one that the host has nothing of.
pub fn dispose(cx: &mut Cx, id: TargetId, except: Option<ThreadId>) -> Result<()> {
    let Some(target) = cx.data().targets.get(id).filter(|t| !t.is_original) else { return Ok(()) };
    let (ptr, body) = (target.ptr, target.body);
    if mem(cx).u32(body + body::STATE) & body::GONE != 0 {
        return Ok(());
    }
    stop_scripts_of(cx, id, except)?;
    let visible = mem(cx).i32(ptr + at::VISIBLE) != 0;
    say(cx, id, "", false);
    let (m, h) = split(cx);
    let (mut m, c) = (MemMut(m), h.threads.ctl);
    // Nothing finds it by its old name.
    if let Some(target) = h.targets.rename(id).and_then(|id| h.targets.get_mut(id)) {
        (target.pitch, target.pan, target.extension, target.bubble, target.dragging) = (0.0, 0.0, SpriteState::default(), Bubble::default(), false);
    }
    unlink(&mut m, c, body);
    m.set_u32(c + ctl::CLONES, m.u32(c + ctl::CLONES) - 1);
    let kind = m.u32(body + body::SPRITE);
    for (word, value) in [(body::STATE, body::GONE), (body::PASS, m.u32(c + ctl::PASSES)), (body::NEXT, 0)] {
        m.set_u32(body + word, value);
    }
    let last = if m.u32(kind + sprite::GONE) == 0 { kind + sprite::GONE } else { m.u32(kind + sprite::LAST) + body::NEXT };
    m.set_u32(last, body);
    m.set_u32(kind + sprite::LAST, body);
    if m.u32(kind + sprite::LITTER) == 0 {
        m.set_u32(kind + sprite::LITTER, body);
    }
    h.picture_changed = true;
    layers_changed(cx, body);
    if visible {
        request_redraw(cx);
    }
    Ok(())
}

/// Between two frames, clones that are gone let go of their values. The next clones may well get them in the same frame.
fn drop_litter(cx: &mut Cx) -> Result<()> {
    let sprites = mem(cx).u32(cx.data().threads.ctl + ctl::SPRITES);
    for number in 0..cx.data().sprites.len() {
        let (m, h) = split(cx);
        let mut m = MemMut(m);
        let word = sprites + number as u32 * sprite::SIZE + sprite::LITTER;
        let mut body = m.u32(word);
        if body == 0 {
            continue;
        }
        m.set_u32(word, 0);
        let kind = &h.sprites[number];
        if kind.vars_size == 0 {
            continue;
        }
        let (list_copy, nothing) = (h.wasm().list_copy.clone(), h.nothing);
        while body != 0 {
            let vars = mem(cx).u32(body + body::VARS);
            for i in 0..cx.data().sprites[number].lists.len() {
                let list = vars + cx.data().sprites[number].lists[i];
                if mem(cx).u32(list) != 0 {
                    list_copy.call(cx.as_context_mut(), (list as i32, nothing as i32))?;
                }
            }
            let (m, h) = split(cx);
            let kind = &h.sprites[number];
            let mut start = 0;
            for list in in_place(&kind.lists).chain([kind.vars_size]) {
                m[(vars + start) as usize..(vars + list) as usize].fill(0);
                start = list + 16;
            }
            body = Mem(m).u32(body + body::NEXT);
        }
    }
    Ok(())
}

pub fn stop_scripts_of(cx: &mut Cx, id: TargetId, except: Option<ThreadId>) -> Result<()> {
    if let Some(target) = cx.data().targets.get(id) {
        let (records, scripts) = (target.body + body::RECORDS, cx.data().sprites[target.sprite as usize].scripts.len() as u32);
        for i in 0..scripts {
            let record = mem(cx).u32(records + i * 4);
            crate::scheduler::stop_record(cx, record, except)?;
        }
    }
    let h = cx.data_mut();
    h.audio.stop_target(id);
    let asking = h.asks.first().is_some_and(|ask| ask.target == id);
    h.asks.retain(|ask| ask.target != id);
    if asking {
        say(cx, id, "", false);
        say_question(cx);
    }
    Ok(())
}

impl Host {
    /// Addresses of all targets from back to front.
    fn refresh_pointers(&mut self, m: &[u8]) {
        let layers = Mem(m).u32(self.threads.ctl + ctl::LAYERS);
        if self.pointers.0 != layers {
            let (m, mut all) = (Mem(m), std::mem::take(&mut self.pointers.1));
            all.clear();
            all.extend(from_front(m, self).map(|body| m.u32(body + body::TARGET)));
            all.reverse();
            self.pointers = (layers, all);
        }
    }

    /// Addresses of a sprite and its clones.
    fn family(&mut self, m: &[u8], number: u32) -> &[u32] {
        let (m, c) = (Mem(m), self.threads.ctl);
        let layers = m.u32(c + ctl::LAYERS);
        if self.sprites[number as usize].family.0 != layers {
            let kind = m.u32(c + ctl::SPRITES) + number * sprite::SIZE;
            let mut all = std::mem::take(&mut self.sprites[number as usize].family.1);
            all.clear();
            all.extend(from_front(m, self).filter(|body| m.u32(body + body::SPRITE) == kind).map(|body| m.u32(body + body::TARGET)));
            self.sprites[number as usize].family = (layers, all);
        }
        &self.sprites[number as usize].family.1
    }

}

/// `mode` 0: to the front, 1: to the back, else `amount` layers. It is the new place that loses its fraction, so half a
/// layer down is one, and half a layer up none.
pub fn layer(cx: &mut Cx, id: TargetId, mode: i32, amount: f64) {
    let (m, h) = split(cx);
    let Some(body) = h.targets.get(id).filter(|t| !t.is_stage).map(|t| t.body) else { return };
    let (mut m, c) = (MemMut(m), h.threads.ctl);
    let next = |m: &MemMut, body: u32| m.u32(body + body::BEHIND);
    // The one that it comes to lie on.
    let mut under = next(&m, body);
    let first = m.u32(c + ctl::BACK);
    let on_stage = if m.i32(m.u32(first + body::TARGET) + at::IS_STAGE) != 0 { first } else { 0 };
    unlink(&mut m, c, body);
    match mode {
        0 => under = m.u32(c + ctl::FRONT),
        1 => under = on_stage,
        _ => {
            let amount = if amount.is_nan() { 0.0 } else { amount };
            // The place counts only where adding it could round the fraction away.
            let rest = amount - amount.floor();
            let up = if rest == 0.0 || (1e-6..1.0 - 1e-6).contains(&rest) {
                amount.floor()
            } else {
                let old = std::iter::successors(Some(under), |body| Some(next(&m, *body))).take_while(|body| *body != 0).count() as f64;
                (old + amount).max(0.0).trunc() - old
            };
            let mut left = up.abs();
            while left > 0.0 && up < 0.0 && under != 0 {
                (under, left) = (next(&m, under), left - 1.0);
            }
            while left > 0.0 && up > 0.0 {
                let before = m.u32(if under == 0 { c + ctl::BACK } else { under + body::BEFORE });
                if before == 0 {
                    break;
                }
                (under, left) = (before, left - 1.0);
            }
            if under == 0 {
                under = on_stage;
            }
        }
    }
    link(&mut m, c, body, under);
    // Drawn at the end of the frame, but like in scratch-vm it does not end the pass.
    h.picture_changed = true;
    layers_changed(cx, body);
}

/// A sprite or clone came, went or got another place.
fn layers_changed(cx: &mut Cx, body: u32) {
    let (m, h) = split(cx);
    let mut m = MemMut(m);
    count(&mut m, h.threads.ctl + ctl::LAYERS);
    m.set_u32(h.look + crate::ahead::look::VALID, 0);
    if m.u32(m.u32(body + body::SPRITE) + sprite::HEARS) != 0 {
        crate::scheduler::layout_changed(cx);
    }
}

/// Sprites and clones in the order they came in.
pub fn in_order(m: Mem, h: &Host) -> Vec<TargetId> {
    let mut all: Vec<(u32, u32)> = from_front(m, h).map(|body| (m.u32(m.u32(body + body::TARGET) + at::CLONE_ID), body)).filter(|t| t.0 != 0).collect();
    all.sort_unstable();
    h.originals.iter().copied().chain(all.into_iter().filter_map(|t| h.targets.key_at(m.u32(t.1 + body::SLOT)))).collect()
}

/// Offsets of lists from the first to the last.
fn in_place(lists: &[u32]) -> impl Iterator<Item = u32> + use<> {
    let mut lists = lists.to_vec();
    lists.sort_unstable();
    lists.into_iter()
}

// The picture

pub fn request_redraw(cx: &mut Cx) {
    let (m, h) = split(cx);
    h.picture_changed = true;
    MemMut(m).set_i32(h.io + io::REDRAW, 1);
}

/// `rt.wasm` notes changes in `dirty` and in the pen commands; scratch-vm asks for a redraw at once. Doing
/// that after each pass is what keeps a loop from going round more than once in a frame.
pub fn sync_redraw(cx: &mut Cx) -> bool {
    let (m, h) = split(cx);
    let mut m = MemMut(m);
    let seen = h.threads.ctl + ctl::PICTURE;
    h.picture_changed |= m.u32(seen) != 0;
    m.set_u32(seen, 0);
    let c = h.cmd;
    let mut redraw = m.i32(c + cmd::LINES) | m.i32(c + cmd::STAMPS) | m.i32(c + cmd::RUNS) | m.i32(c + cmd::CLEARED) != 0;
    // Set along with the word of any target. When only hidden ones changed it can go: it is set again when
    // one is shown.
    if m.i32(c + cmd::ANY_DIRTY) != 0 {
        m.set_i32(c + cmd::ANY_DIRTY, 0);
        if h.said != 0 {
            redraw |= follow_bubbles(&m, h);
        }
        redraw = redraw || targets(Mem(m.0), h).any(|t| m.i32(t + at::DIRTY) != 0 && (m.i32(t + at::VISIBLE) != 0 || m.i32(t + at::IS_STAGE) != 0));
    }
    if redraw {
        h.picture_changed = true;
        m.set_i32(h.io + io::REDRAW, 1);
        return true;
    }
    m.i32(h.io + io::REDRAW) != 0
}

/// "Hide" takes the bubble along and "show" brings it back. Answers whether one went.
fn follow_bubbles(m: &MemMut, h: &mut Host) -> bool {
    let mut gone = false;
    let all: Vec<u32> = from_front(Mem(m.0), h).filter(|body| m.u32(body + body::STATE) & body::KNOWN != 0).map(|body| m.u32(body + body::SLOT)).collect();
    for slot in all {
        let Some(target) = h.targets.key_at(slot).and_then(|id| h.targets.get_mut(id)).filter(|t| !t.bubble.text.is_empty()) else { continue };
        let visible = m.i32(target.ptr + at::VISIBLE) != 0;
        if visible != target.bubble.shown {
            target.bubble.shown = visible;
            h.renderer.set_bubble(target.ptr, visible.then_some(&target.bubble.text), target.bubble.think);
            gone |= !visible;
        }
    }
    gone
}

/// `_updateBubble`: an empty text takes the bubble away.
pub fn say(cx: &mut Cx, id: TargetId, text: &str, think: bool) {
    let (m, h) = split(cx);
    let Some(target) = h.targets.get_mut(id).filter(|t| !(text.is_empty() && t.bubble.text.is_empty())) else { return };
    h.said += 1;
    MemMut(m).set_u32(h.threads.ctl + ctl::FOLLOWS, crate::inject::follows::BUBBLES);
    let (was, bubble) = (target.bubble.shown, &mut target.bubble);
    bubble.shown = !text.is_empty() && Mem(m).i32(target.ptr + at::VISIBLE) != 0;
    (bubble.text.clear(), bubble.text.push_str(text));
    (bubble.think, bubble.usage) = (think, h.said);
    if was || bubble.shown {
        h.renderer.set_bubble(target.ptr, bubble.shown.then_some(text), think);
        request_redraw(cx);
    }
    know(cx, id);
}

/// "Say for 2 seconds" takes back what it said even if the script was stopped in between, but not what was said since.
pub fn say_until(h: &mut Host, id: TargetId, until: f64) {
    if let Some(target) = h.targets.get(id) {
        h.unsay.push((until, id, target.bubble.usage));
    }
}

fn unsay(cx: &mut Cx) {
    let mut i = 0;
    while let Some(&(until, id, usage)) = cx.data().unsay.get(i) {
        if cx.data().frame_start < until {
            i += 1;
            continue;
        }
        cx.data_mut().unsay.remove(i);
        if cx.data().targets.get(id).is_some_and(|t| t.bubble.usage == usage) {
            say(cx, id, "", false);
        }
    }
}

/// The addresses of all sprites and clones, from front to back.
fn targets<'a>(m: Mem<'a>, h: &Host) -> impl Iterator<Item = u32> + use<'a> { from_front(m, h).map(move |body| m.u32(body + body::TARGET)) }

fn needs_draw(cx: &mut Cx) -> bool {
    sync_redraw(cx);
    let (m, h) = split(cx);
    let m = Mem(m);
    h.picture_changed || h.renderer.stale() || targets(m, h).any(|t| m.i32(t + at::DIRTY) != 0)
}

fn clear_dirty(cx: &mut Cx) {
    let (m, h) = split(cx);
    let mut m = MemMut(m);
    let mut body = m.u32(h.threads.ctl + ctl::FRONT);
    while body != 0 {
        m.set_i32(m.u32(body + body::TARGET) + at::DIRTY, 0);
        body = m.u32(body + body::BEHIND);
    }
}

fn draw(cx: &mut Cx) -> Result<()> {
    let (m, h) = split(cx);
    h.picture_changed = false;
    h.refresh_pointers(m);
    h.renderer.draw_frame(m, h.cmd, &h.pointers.1);
    let reset = h.wasm().cmd_reset.clone();
    reset.call(cx.as_context_mut(), ())?;
    clear_dirty(cx);
    Ok(())
}

/// One frame (`runtime._step`).
pub fn step(cx: &mut Cx) -> Result<()> {
    let here = 0usize;
    cx.data_mut().gc.bottom = std::hint::black_box(&raw const here) as usize;
    let done = frame(cx);
    cx.data_mut().gc.bottom = 0;
    done
}

#[inline(never)]
fn frame(cx: &mut Cx) -> Result<()> {
    cx.data_mut().frame_start = cx.data().now();
    unsay(cx);
    start_clock(cx)?;
    let done = run_scripts(cx);
    if let Some(ticker) = &cx.data().ticker {
        ticker.stop();
    }
    done?;
    drop_litter(cx)?;
    if needs_draw(cx) {
        draw(cx)?;
    }
    let collect = cx.data().wasm().gc_maybe.clone();
    collect.call(cx.as_context_mut(), ())?;
    let (m, h) = split(cx);
    h.gc.settle(m);
    Ok(())
}

/// Has the clock in memory follow the time.
fn start_clock(cx: &mut Cx) -> Result<()> {
    let (m, h) = split(cx);
    let Some(ticker) = &mut h.ticker else { return Ok(()) };
    let words = &mut m[h.threads.ctl as usize..][..crate::inject::ctl::END as usize];
    // SAFETY: the memory has all of its address space from the start, so it grows where it is, and the scheduler
    // does not touch the words of the clock.
    if unsafe { ticker.start(words.as_mut_ptr()) } { Ok(()) } else { Err(wasmtime::Error::msg("the system has no timer for this thread")) }
}

fn run_scripts(cx: &mut Cx) -> Result<()> {
    crate::scheduler::sweep(cx, true)?;
    for hat in [Hat::Touching, Hat::Greater] {
        if let Some(starts) = cx.data().hat(hat) {
            crate::scheduler::start_edge(cx, starts)?;
        }
    }
    // What changed before the scripts run, such as effects cleared by the green flag, is drawn but does not
    // end their first pass.
    if needs_draw(cx) {
        cx.data_mut().picture_changed = true;
        clear_dirty(cx);
    }
    let (m, h) = split(cx);
    MemMut(m).set_i32(h.io + io::REDRAW, 0);
    crate::scheduler::step_threads(cx)
}

pub fn update_msecs(cx: &mut Cx) {
    let (m, h) = split(cx);
    h.msecs = h.now();
    let mut m = MemMut(m);
    m.set_f64(h.io + io::MSECS, h.msecs);
    // The timer uses this clock too, which stands still during a step.
    m.set_f64(h.io + io::TIMER, ((h.msecs - h.timer_start) / 1000.0).max(0.0));
}

pub fn reset_timer(cx: &mut Cx) {
    let (m, h) = split(cx);
    h.timer_start = h.msecs;
    MemMut(m).set_f64(h.io + io::TIMER, 0.0);
}

pub fn green_flag(cx: &mut Cx) -> Result<()> {
    stop_all(cx)?;
    update_msecs(cx);
    reset_timer(cx);
    for i in 0..cx.data().extensions.edges.len() {
        let edge = cx.data().extensions.edges[i];
        mem_mut(cx).set_f64(edge, 0.0);
    }
    let answer = new_string(cx, "")?;
    let (m, h) = split(cx);
    MemMut(m).set_u64(h.io + io::ANSWER, answer as u64);
    if let Some(starts) = cx.data().hat(Hat::Flag) {
        crate::scheduler::start(cx, starts, None, None)?;
    }
    Ok(())
}

pub fn stop_all(cx: &mut Cx) -> Result<()> {
    let h = cx.data_mut();
    h.audio.stop_all();
    h.asks.clear();
    let clear = h.wasm().effects_clear.clone();
    for id in in_order(mem(cx), cx.data()) {
        let Some(target) = cx.data_mut().targets.get_mut(id) else { continue };
        if target.is_original {
            target.pitch = 0.0;
            target.pan = 0.0;
            let ptr = target.ptr;
            effects_changed(cx, id);
            clear.call(cx.as_context_mut(), ptr as i32)?;
            say(cx, id, "", false);
        } else {
            dispose(cx, id, None)?;
        }
    }
    crate::scheduler::stop_all(cx)
}

// Waiting

impl Host {
    /// Between two frames: whether a waiting script can go on.
    pub fn wake(&mut self, handle: i32) -> bool {
        let Some(handle) = self.handles.get_mut(handle_key(handle)) else { return false };
        let kept = match handle {
            Handle::Promise(Promise::Time(until)) => self.frame_start >= *until,
            Handle::Promise(Promise::Sound(player)) => self.audio.finished(*player, self.frame_start),
            Handle::Promise(Promise::Ask(ask)) => !self.asks.iter().any(|a| a.id == *ask),
            Handle::Kept | Handle::Rest { .. } => return true,
        };
        if kept {
            *handle = Handle::Kept;
        }
        kept
    }
}

/// The status that a waiting script returns: 0 over, 1 go on in this frame, 2 a wait like a promise.
pub fn busy(cx: &mut Cx, id: i32) -> i32 {
    let active = crate::scheduler::active(cx);
    let h = cx.data_mut();
    let Some(handle) = h.handles.get_mut(handle_key(id)) else { return 0 };
    let status = match handle {
        Handle::Promise(_) => 2,
        Handle::Kept => 0,
        Handle::Rest { until, first } => {
            if std::mem::take(first) {
                return 1;
            }
            if h.clock.now() < *until {
                2
            } else {
                if let Some(thread) = active {
                    h.rests.retain(|r| !r.0.same_record(thread));
                    h.rests.push((thread, *until, h.msecs));
                }
                0
            }
        }
    };
    if status == 0 {
        h.forget_handle(id);
        crate::scheduler::set_handle(cx, 0);
    }
    status
}

pub fn ask(cx: &mut Cx, target: TargetId, question: String) -> i32 {
    let said = i32_of(cx, target, at::VISIBLE) != 0 && target != cx.data().stage;
    let h = cx.data_mut();
    h.ask_ids += 1;
    let id = h.ask_ids;
    h.asks.push(Ask { id, target, question, said });
    let first = h.asks.len() == 1;
    know(cx, target);
    if first {
        say_question(cx);
    }
    new_handle(cx, Handle::Promise(Promise::Ask(id)))
}

fn say_question(cx: &mut Cx) {
    if let Some(ask) = cx.data().asks.first().filter(|ask| ask.said) {
        let (target, question) = (ask.target, ask.question.clone());
        say(cx, target, bubble_text(&question.encode_utf16().collect::<Vec<_>>()).as_str(), false);
    }
}

/// As much as a bubble shows.
pub fn bubble_text(units: &[u16]) -> String { String::from_utf16_lossy(&units[..units.len().min(330)]) }

impl Host {
    /// The question that waits for an answer.
    pub fn question(&self) -> Option<&Ask> { self.asks.first() }
}

pub fn answer(cx: &mut Cx, text: &str) -> Result<()> {
    let bits = new_string(cx, text)?;
    let (m, h) = split(cx);
    MemMut(m).set_u64(h.io + io::ANSWER, bits as u64);
    if !h.asks.is_empty() {
        let ask = h.asks.remove(0);
        if ask.said {
            say(cx, ask.target, "", false);
        }
        say_question(cx);
    }
    Ok(())
}

// Looking at the picture

pub fn touching(cx: &mut Cx, id: TargetId, object: i64) -> Result<bool> {
    let own = own_text(cx, object);
    let what = match own.and_then(|text| cx.data().touched.get(&text)) {
        Some(known) => *known,
        None => {
            let name = name(cx, object)?;
            let what = match &*name {
                "_mouse_" => Touched::Mouse,
                "_edge_" => Touched::Edge,
                name => Touched::Sprite(cx.data().names.get(name).copied()),
            };
            if let Some(text) = own {
                cx.data_mut().touched.insert(text, what);
            }
            what
        }
    };
    let (m, h) = split(cx);
    let Some(target) = h.targets.get(id).filter(|t| !t.is_stage) else { return Ok(false) };
    Ok(match what {
        Touched::Mouse => h.renderer.touching_point(m, target.ptr, h.input.pointer.0, h.input.pointer.1),
        Touched::Edge => {
            let (w, t) = (h.width / 2.0, h.height / 2.0);
            h.renderer.touch_bounds(m, target.ptr).is_some_and(|b| b.left < -w || b.right > w || b.top > t || b.bottom < -t)
        }
        Touched::Sprite(first) => {
            let Some(first) = first.and_then(|t| h.targets.get(t)) else { return Ok(false) };
            let (ptr, number) = (target.ptr, first.sprite);
            // The second bit: it is being dragged.
            let others: Vec<u32> = h.family(m, number).iter().copied().filter(|t| Mem(m).u32(t + at::DRAGGABLE) & 2 == 0).collect();
            h.renderer.touching_targets(m, ptr, &others)
        }
    })
}

/// What "touching" asks about.
#[derive(Clone, Copy)]
pub enum Touched {
    Mouse,
    Edge,
    Sprite(Option<TargetId>),
}

/// For both color questions: `rt_saw` has noted which colors are asked for.
pub fn touching_color(cx: &mut Cx, ptr: i32) -> Result<bool> {
    use crate::ahead::look;
    let (m, h) = split(cx);
    let pen = {
        let m = Mem(m);
        m.i32(h.cmd + cmd::LINES) | m.i32(h.cmd + cmd::STAMPS) | m.i32(h.cmd + cmd::RUNS) | m.i32(h.cmd + cmd::CLEARED) != 0
    };
    if pen {
        h.renderer.flush_pen(m, h.cmd);
        // Emptying the buffer would hide these pen changes from sync_redraw.
        request_redraw(cx);
        let reset = cx.data().wasm().cmd_reset.clone();
        reset.call(cx.as_context_mut(), ())?;
    }
    let (m, h) = split(cx);
    h.refresh_pointers(m);
    let look = h.look;
    MemMut(m).set_u32(look + look::VALID, 0);
    let (color, mask) = (Mem(m).u32(look + look::ASKED), Mem(m).u32(look + look::ASKED_MASK));
    let query = crate::render::ColorQuery { cmd: h.cmd, target: ptr as u32, color, mask: (mask != u32::MAX).then_some(mask), targets: &h.pointers.1 };
    let answer = h.renderer.touching_color(m, &query);
    crate::ahead::look_ahead(cx, ptr as u32, (color, mask))?;
    Ok(answer)
}

/// `motion_ifonedgebounce` and `keepInFence`, which measure the visible outline.
pub fn bounce(cx: &mut Cx, id: TargetId) -> Result<()> {
    let bounds = |cx: &mut Cx| -> Option<Bounds> {
        let (m, h) = split(cx);
        h.renderer.touch_bounds(m, h.targets.get(id)?.ptr)
    };
    let Some(b) = bounds(cx) else { return Ok(()) };
    let (w, t) = (cx.data().width / 2.0, cx.data().height / 2.0);
    let gaps = [w + b.left, t - b.top, w - b.right, t + b.bottom].map(|gap| gap.max(0.0));
    let nearest = gaps.iter().copied().fold(f64::INFINITY, f64::min);
    if !(nearest <= 0.0) {
        return Ok(());
    }
    use crate::jsmath::{atan2, cos, sin};
    use std::f64::consts::PI;
    let radians = (90.0 - f64_of(cx, id, at::DIRECTION)) * PI / 180.0;
    let (mut dx, mut dy) = (cos(radians), -sin(radians));
    match gaps.iter().position(|gap| *gap == nearest) {
        Some(0) => dx = dx.abs().max(0.2),
        Some(1) => dy = dy.abs().max(0.2),
        Some(2) => dx = 0.0 - dx.abs().max(0.2),
        _ => dy = 0.0 - dy.abs().max(0.2),
    }
    let wasm = cx.data().wasm().clone();
    let ptr = cx.data().targets.get(id).unwrap().ptr as i32;
    wasm.dir.call(cx.as_context_mut(), (ptr, (atan2(dy, dx) * 180.0 / PI) + 90.0))?;
    let Some(b) = bounds(cx) else { return Ok(()) };
    let (mut x, mut y) = (0.0, 0.0);
    if b.left < -w {
        x += -w - b.left;
    }
    if b.right > w {
        x += w - b.right;
    }
    if b.top > t {
        y += t - b.top;
    }
    if b.bottom < -t {
        y += -t - b.bottom;
    }
    let to = (ptr, f64_of(cx, id, at::X) + x, f64_of(cx, id, at::Y) + y);
    wasm.goto.call(cx.as_context_mut(), to)
}

/// Where a "go to" menu leads.
pub fn place_of(cx: &mut Cx, name: &str) -> Option<(f64, f64)> {
    match name {
        "_mouse_" => {
            let at = cx.data().io;
            Some((mem(cx).f64(at + io::MOUSE_X), mem(cx).f64(at + io::MOUSE_Y)))
        }
        "_random_" => {
            let h = cx.data_mut();
            let x = crate::jsmath::js_round(h.width * (h.random.next() - 0.5));
            Some((x, crate::jsmath::js_round(h.height * (h.random.next() - 0.5))))
        }
        _ => {
            let other = cx.data().target_named(name)?;
            Some((f64_of(cx, other, at::X), f64_of(cx, other, at::Y)))
        }
    }
}

impl Host {
    pub fn attach(&mut self, wasm: Wasm, io: u32, cmd: u32, look: u32) {
        self.wasm = Some(wasm);
        self.io = io;
        self.cmd = cmd;
        self.look = look;
    }
}

/// The topmost sprite under the pointer, or the stage.
pub fn pick(cx: &mut Cx) -> TargetId {
    let (m, h) = split(cx);
    h.refresh_pointers(m);
    let index = h.renderer.pick(m, h.input.pointer.0, h.input.pointer.1, &h.pointers.1);
    let (picked, stage) = (h.pointers.1.get(index as usize).copied(), h.stage);
    picked.and_then(|ptr| target_at(cx, ptr as i32)).unwrap_or(stage)
}
