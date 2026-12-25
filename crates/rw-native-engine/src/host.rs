//! What a running project sees of the world: sprites and clones, their order, questions, sounds and the
//! picture (`engine/web/host/runtime.js` and `targets.js`). The scheduler is in `scheduler.rs`, the functions
//! that compiled code calls in `imports.rs`.
//!
//! Everything lives in the store's data. Functions take the store's context because most of them call the
//! runtime (`rt.wasm`) or read its memory.

use crate::audio::Audio;
use crate::extensions::{Extensions, SpriteState};
use crate::info::Info;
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
    pub list_drop: TypedFunc<i32, ()>,
    pub cmd_reset: TypedFunc<(), ()>,
    pub cmd_seal: TypedFunc<(), ()>,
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
    pub variables: Vec<(String, u32)>,
    /// Offsets of the list headers in the block of variables.
    pub lists: Vec<u32>,
    pub list_names: Vec<String>,
    pub vars: u32,
    vars_size: u32,
    /// Global numbers of its scripts, in order.
    pub scripts: Vec<u32>,
    /// Clones that are gone, with their memory and their threads' records.
    spare: Vec<TargetId>,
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

pub struct Target {
    pub sprite: u32,
    pub ptr: u32,
    pub vars: u32,
    pub original: TargetId,
    pub is_original: bool,
    pub is_stage: bool,
    pub disposed: bool,
    pub dragging: bool,
    /// The sprite itself and its clones; only the original has them.
    pub family: Vec<TargetId>,
    pub pitch: f64,
    pub pan: f64,
    pub extension: SpriteState,
    pub bubble: Bubble,
    /// Where the thread of each script of the sprite is, or 0 before its first start.
    pub records: Vec<u32>,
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
    /// The project's own data, which stays where it is.
    pub image: (u32, u32),
    names: HashMap<String, TargetId, std::hash::BuildHasherDefault<NameHasher>>,
    pub targets: Slab<Target>,
    /// In the order they came in.
    order: Vec<TargetId>,
    /// From back to front.
    pub layers: Vec<TargetId>,
    pointers: Vec<u32>,
    pointers_old: bool,
    by_ptr: Addresses<TargetId>,
    pub stage: TargetId,
    /// Clones that are gone, and the pass in which they went.
    gone: std::collections::VecDeque<(TargetId, u32)>,
    clones: u32,
    clone_ids: i32,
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
    said: u32,
    /// Ends of "say for 2 seconds": when, who, and the `usage` of the bubble to take away.
    unsay: Vec<(f64, TargetId, u32)>,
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

type Addresses<T> = HashMap<u32, T, std::hash::BuildHasherDefault<AddressHasher>>;

/// Addresses are well spread once their low bits are gone.
#[derive(Default)]
struct AddressHasher(u64);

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
            image: (0, 0),
            names: HashMap::default(),
            targets: Slab::default(),
            order: Vec::new(),
            layers: Vec::new(),
            pointers: Vec::new(),
            pointers_old: true,
            by_ptr: HashMap::default(),
            stage: TargetId::NONE,
            gone: Default::default(),
            clones: 0,
            clone_ids: 0,
            threads: Table::default(),
            handles: Slab::numbered(),
            rests: Vec::new(),
            ticker: None,
            asks: Vec::new(),
            ask_ids: 0,
            said: 0,
            unsay: Vec::new(),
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

    #[inline]
    pub fn target_at(&self, ptr: i32) -> Option<TargetId> { self.by_ptr.get(&(ptr as u32)).copied() }
    pub fn list_named(&self, name: &str) -> Option<u32> {
        self.sprites.iter().find_map(|s| s.list_names.iter().position(|n| n == name).map(|i| s.vars + s.lists[i]))
    }
    /// Sprites and clones in the order they came in.
    pub fn in_order(&self) -> &[TargetId] { &self.order }
    pub fn target_named(&self, name: &str) -> Option<TargetId> { self.names.get(name).copied() }

    pub fn starts(&self, index: u32) -> &Starts { &self.starts[index as usize] }
    pub fn starts_mut(&mut self, index: u32) -> &mut Starts { &mut self.starts[index as usize] }
    pub fn hat(&self, hat: Hat) -> Option<u32> { self.by_hat[hat as usize] }
    pub fn hat_named(&self, hat: Hat, argument: &str) -> Option<u32> { self.by_name.get(&(hat, argument.to_uppercase())).copied() }

    pub fn forget_handle(&mut self, id: i32) { self.handles.remove(handle_key(id)); }

    pub fn has_misc_limits(&self) -> bool { self.misc_limits }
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
        }
    }

    let mut layers = Vec::new();
    let count = info.targets.len();
    for (i, t) in info.targets.into_iter().enumerate() {
        let sprite = Sprite {
            name: t.name,
            costumes: t.costumes.into_iter().map(|c| c.name).collect(),
            sounds: t.sounds.into_iter().map(|s| Sound { there: there(&s.md5ext), seconds: if s.rate > 0.0 { s.sample_count / s.rate } else { 0.0 }, name: s.name }).collect(),
            lists: t.lists.iter().map(|l| l.addr.wrapping_sub(t.vars)).collect(),
            list_names: t.lists.into_iter().map(|l| l.name).collect(),
            variables: t.variables.into_iter().map(|v| (v.name, v.addr)).collect(),
            vars: t.vars,
            vars_size: t.vars_size,
            scripts: Vec::new(),
            spare: Vec::new(),
        };
        let h = cx.data_mut();
        let id = h.targets.insert(Target {
            sprite: i as u32,
            ptr: t.ptr,
            vars: t.vars,
            original: TargetId::NONE,
            is_original: true,
            is_stage: t.is_stage,
            disposed: false,
            dragging: false,
            family: Vec::new(),
            pitch: 0.0,
            pan: 0.0,
            extension: SpriteState::default(),
            bubble: Bubble::default(),
            records: Vec::new(),
        });
        let target = h.targets.get_mut(id).unwrap();
        target.original = id;
        target.family.push(id);
        if t.is_stage && h.stage == TargetId::NONE {
            h.stage = id;
        }
        if !t.is_stage {
            h.names.entry(sprite.name.clone()).or_insert(id);
        }
        h.order.push(id);
        h.by_ptr.insert(t.ptr, id);
        layers.push((!t.is_stage, t.layer_order, id));
        h.sprites.push(sprite);
    }
    layers.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.total_cmp(&b.1)));

    let h = cx.data_mut();
    h.layers = layers.into_iter().map(|l| l.2).collect();
    if h.stage == TargetId::NONE {
        h.stage = h.order.first().copied().unwrap_or(TargetId::NONE);
    }
    for (index, s) in info.scripts.into_iter().enumerate() {
        let index = index as u32;
        let Some(sprite) = h.sprites.get_mut(s.target as usize) else { continue };
        let local = sprite.scripts.len() as u32;
        sprite.scripts.push(index);
        h.scripts.push(Script { sprite: s.target, local, func: s.func, frame: s.frame });
        let Some(hat) = Hat::NAMES.iter().find(|n| n.0 == s.hat).map(|n| n.1) else { continue };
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
    for id in h.order.clone() {
        let target = h.targets.get_mut(id).unwrap();
        target.records = vec![0; h.sprites[target.sprite as usize].scripts.len()];
    }
    h.extensions.edges = info.edges;
    let scripts = h.scripts.len();
    crate::scheduler::install(cx, scripts)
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

pub fn make_clone(cx: &mut Cx, source: TargetId) -> Result<()> {
    let h = cx.data();
    let Some(from) = h.targets.get(source) else { return Ok(()) };
    if from.is_stage || h.clones >= h.max_clones {
        return Ok(());
    }
    if !h.gone.is_empty() {
        free_disposed(cx, false)?;
    }
    let h = cx.data_mut();
    let from = h.targets.get(source).unwrap();
    let (pitch, pan, extension) = (from.pitch, from.pan, from.extension.clone());
    let (sprite, from, from_vars, original) = (from.sprite, from.ptr, from.vars, from.original);
    let kind = &mut h.sprites[sprite as usize];
    let (size, has_lists) = (kind.vars_size, !kind.lists.is_empty());
    let id = match kind.spare.pop() {
        Some(spare) => spare,
        None => new_clone(cx, sprite, from_vars)?,
    };
    let (m, h) = split(cx);
    h.clone_ids += 1;
    let clone_id = h.clone_ids;
    let clone = h.targets.get_mut(id).unwrap();
    (clone.original, clone.disposed, clone.dragging) = (original, false, false);
    (clone.pitch, clone.pan, clone.extension) = (pitch, pan, extension);
    let (ptr, vars) = (clone.ptr, clone.vars);
    m.copy_within(from as usize..(from + at::END) as usize, ptr as usize);
    if size > 0 {
        m.copy_within(from_vars as usize..(from_vars + size) as usize, vars as usize);
        for &list in &h.sprites[sprite as usize].lists {
            m[(vars + list) as usize..(vars + list) as usize + 16].fill(0);
        }
    }
    {
        let mut m = MemMut(m);
        m.set_i32(ptr + at::CLONE_ID, clone_id);
        m.set_i32(ptr + at::DRAGGABLE, m.i32(ptr + at::DRAGGABLE) & 1);
        m.set_i32(ptr + at::IS_STAGE, 0);
        // As in RenderedTarget.makeClone the volume is not copied.
        m.set_f64(ptr + at::VOLUME, 100.0);
        m.set_u32(ptr + at::VARS, vars);
    }
    if has_lists {
        let (list_root, list_copy) = (h.wasm().list_root.clone(), h.wasm().list_copy.clone());
        for i in 0..cx.data().sprites[sprite as usize].lists.len() {
            let list = cx.data().sprites[sprite as usize].lists[i];
            list_root.call(cx.as_context_mut(), (vars + list) as i32)?;
            list_copy.call(cx.as_context_mut(), ((vars + list) as i32, (from_vars + list) as i32))?;
        }
    }
    let h = cx.data_mut();
    h.clones += 1;
    if let Some(original) = h.targets.get_mut(original) {
        original.family.push(id);
    }
    h.order.push(id);
    h.by_ptr.insert(ptr, id);
    // Just behind the one it was made from.
    let place = h.layers.iter().rposition(|t| *t == source).unwrap_or(h.layers.len());
    h.layers.insert(place.max(1).min(h.layers.len()), id);
    layers_changed(cx);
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
fn new_clone(cx: &mut Cx, sprite: u32, sprite_vars: u32) -> Result<TargetId> {
    let h = cx.data();
    let (alloc, root_add) = (h.wasm().alloc.clone(), h.wasm().root_add.clone());
    let (size, scripts) = (h.sprites[sprite as usize].vars_size, h.sprites[sprite as usize].scripts.len());
    let ptr = alloc.call(cx.as_context_mut(), at::END as i32)? as u32;
    let mut vars = sprite_vars;
    if size > 0 {
        vars = alloc.call(cx.as_context_mut(), size as i32)? as u32;
        // Known to the collector before anything is copied: copying a list can allocate.
        root_add.call(cx.as_context_mut(), (vars as i32, size as i32))?;
    }
    Ok(cx.data_mut().targets.insert(Target {
        sprite,
        ptr,
        vars,
        original: TargetId::NONE,
        is_original: false,
        is_stage: false,
        disposed: false,
        dragging: false,
        family: Vec::new(),
        pitch: 0.0,
        pan: 0.0,
        extension: SpriteState::default(),
        bubble: Bubble::default(),
        records: vec![0; scripts],
    }))
}

/// Takes a clone away. Its memory goes to the next clone after this pass, since a script of it may still be running.
pub fn dispose(cx: &mut Cx, id: TargetId, except: Option<ThreadId>) -> Result<()> {
    let Some(target) = cx.data_mut().targets.get_mut(id) else { return Ok(()) };
    if target.disposed || target.is_original {
        return Ok(());
    }
    target.disposed = true;
    let (ptr, original) = (target.ptr, target.original);
    stop_scripts_of(cx, id, except)?;
    let visible = mem(cx).i32(ptr + at::VISIBLE) != 0;
    say(cx, id, "", false);
    let pass = crate::scheduler::passes(cx);
    let h = cx.data_mut();
    remove_last(&mut h.layers, id);
    remove_last(&mut h.order, id);
    h.by_ptr.remove(&ptr);
    if let Some(original) = h.targets.get_mut(original) {
        remove_last(&mut original.family, id);
    }
    h.clones -= 1;
    h.gone.push_back((id, pass));
    h.picture_changed = true;
    layers_changed(cx);
    if visible {
        request_redraw(cx);
    }
    Ok(())
}

fn remove_last<T: PartialEq>(list: &mut Vec<T>, item: T) {
    if let Some(i) = list.iter().rposition(|x| *x == item) {
        list.remove(i);
    }
}

/// Clones that went before this pass, or, between two frames, `all` of them make room for new ones.
fn free_disposed(cx: &mut Cx, all: bool) -> Result<()> {
    let pass = crate::scheduler::passes(cx);
    while let Some(&(id, gone)) = cx.data().gone.front()
        && (all || gone != pass)
    {
        let h = cx.data_mut();
        h.gone.pop_front();
        // Nothing finds it by its old name.
        let Some(id) = h.targets.rename(id) else { continue };
        let target = h.targets.get(id).unwrap();
        let vars = target.vars;
        let kind = &h.sprites[target.sprite as usize];
        if !kind.lists.is_empty() {
            let drop = h.wasm().list_drop.clone();
            for list in kind.lists.clone() {
                drop.call(cx.as_context_mut(), (vars + list) as i32)?;
            }
        }
        let (m, h) = split(cx);
        let kind = &mut h.sprites[h.targets.get(id).unwrap().sprite as usize];
        if kind.vars_size > 0 {
            // Still known to the collector, and empty to it.
            m[vars as usize..(vars + kind.vars_size) as usize].fill(0);
        }
        kind.spare.push(id);
    }
    Ok(())
}

pub fn stop_scripts_of(cx: &mut Cx, id: TargetId, except: Option<ThreadId>) -> Result<()> {
    for i in 0..cx.data().targets.get(id).map_or(0, |t| t.records.len()) {
        let record = cx.data().targets.get(id).map_or(0, |t| t.records[i]);
        crate::scheduler::stop_record(cx, record, except)?;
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
    /// Moves a sprite so many layers up, or down. It is the new place that loses its fraction, so half a layer down
    /// is one, and half a layer up none.
    fn move_layer(&mut self, id: TargetId, delta: f64) {
        let Some(old) = self.layers.iter().position(|t| *t == id) else { return };
        self.layers.remove(old);
        let place = old as f64 + delta;
        let mut new = if place > self.layers.len() as f64 { self.layers.len() } else if place > 0.0 { place as usize } else { 0 };
        if new == 0 {
            new = self.layers.first().and_then(|t| self.targets.get(*t)).is_some_and(|t| t.is_stage) as usize;
        }
        self.layers.insert(new, id);
    }

    /// Addresses of all targets from back to front.
    fn refresh_pointers(&mut self) {
        if self.pointers_old {
            self.pointers.clear();
            self.pointers.extend(self.layers.iter().filter_map(|t| self.targets.get(*t)).map(|t| t.ptr));
            self.pointers_old = false;
        }
    }
}

/// `mode` 0: to the front, 1: to the back, else `amount` layers.
pub fn layer(cx: &mut Cx, id: TargetId, mode: i32, amount: f64) {
    let h = cx.data_mut();
    if h.targets.get(id).is_none_or(|t| t.is_stage) {
        return;
    }
    h.move_layer(id, match mode {
        0 => f64::INFINITY,
        1 => f64::NEG_INFINITY,
        _ => if amount.is_nan() { 0.0 } else { amount },
    });
    // Drawn at the end of the frame, but like in scratch-vm it does not end the pass.
    h.picture_changed = true;
    layers_changed(cx);
}

fn layers_changed(cx: &mut Cx) {
    cx.data_mut().pointers_old = true;
    crate::scheduler::layout_changed(cx);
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
    let c = h.cmd;
    let mut redraw = m.i32(c + cmd::LINES) | m.i32(c + cmd::STAMPS) | m.i32(c + cmd::RUNS) | m.i32(c + cmd::CLEARED) != 0;
    // Set along with the word of any target. When only hidden ones changed it can go: it is set again when
    // one is shown.
    if m.i32(c + cmd::ANY_DIRTY) != 0 {
        m.set_i32(c + cmd::ANY_DIRTY, 0);
        if h.said != 0 {
            redraw |= follow_bubbles(&m, h);
        }
        redraw = redraw || h.order.iter().filter_map(|t| h.targets.get(*t)).any(|t| m.i32(t.ptr + at::DIRTY) != 0 && (m.i32(t.ptr + at::VISIBLE) != 0 || t.is_stage));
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
    for id in &h.order {
        let Some(target) = h.targets.get_mut(*id).filter(|t| !t.bubble.text.is_empty()) else { continue };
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
    let (was, bubble) = (target.bubble.shown, &mut target.bubble);
    bubble.shown = !text.is_empty() && Mem(m).i32(target.ptr + at::VISIBLE) != 0;
    (bubble.text.clear(), bubble.text.push_str(text));
    (bubble.think, bubble.usage) = (think, h.said);
    if was || bubble.shown {
        h.renderer.set_bubble(target.ptr, bubble.shown.then_some(text), think);
        request_redraw(cx);
    }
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

fn needs_draw(cx: &mut Cx) -> bool {
    sync_redraw(cx);
    let (m, h) = split(cx);
    let m = Mem(m);
    h.picture_changed || h.renderer.stale() || h.order.iter().filter_map(|t| h.targets.get(*t)).any(|t| m.i32(t.ptr + at::DIRTY) != 0)
}

fn clear_dirty(cx: &mut Cx) {
    let (m, h) = split(cx);
    let mut m = MemMut(m);
    for t in h.order.iter().filter_map(|t| h.targets.get(*t)) {
        m.set_i32(t.ptr + at::DIRTY, 0);
    }
}

fn draw(cx: &mut Cx) -> Result<()> {
    let seal = cx.data().wasm().cmd_seal.clone();
    seal.call(cx.as_context_mut(), ())?;
    let (m, h) = split(cx);
    h.picture_changed = false;
    h.refresh_pointers();
    h.renderer.draw_frame(m, h.cmd, &h.pointers);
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
    free_disposed(cx, true)?;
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
    for id in h.order.clone() {
        let Some(target) = cx.data_mut().targets.get_mut(id) else { continue };
        if target.is_original {
            target.pitch = 0.0;
            target.pan = 0.0;
            let ptr = target.ptr;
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
    if h.asks.len() == 1 {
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

pub fn touching(cx: &mut Cx, id: TargetId, object: &str) -> bool {
    let (m, h) = split(cx);
    let Some(target) = h.targets.get(id).filter(|t| !t.is_stage) else { return false };
    match object {
        "_mouse_" => h.renderer.touching_point(m, target.ptr, h.input.pointer.0, h.input.pointer.1),
        "_edge_" => {
            let (w, t) = (h.width / 2.0, h.height / 2.0);
            h.renderer.touch_bounds(m, target.ptr).is_some_and(|b| b.left < -w || b.right > w || b.top > t || b.bottom < -t)
        }
        _ => {
            let Some(first) = h.names.get(object).and_then(|t| h.targets.get(*t)) else { return false };
            let others: Vec<u32> = first.family.iter().filter_map(|t| h.targets.get(*t)).filter(|t| !t.dragging).map(|t| t.ptr).collect();
            h.renderer.touching_targets(m, target.ptr, &others)
        }
    }
}

/// For both color questions: `rt_saw` has noted which colors are asked for.
pub fn touching_color(cx: &mut Cx, ptr: i32) -> Result<bool> {
    let (m, h) = split(cx);
    let pen = {
        let m = Mem(m);
        m.i32(h.cmd + cmd::LINES) | m.i32(h.cmd + cmd::STAMPS) | m.i32(h.cmd + cmd::RUNS) | m.i32(h.cmd + cmd::CLEARED) != 0
    };
    if pen {
        let seal = cx.data().wasm().cmd_seal.clone();
        seal.call(cx.as_context_mut(), ())?;
        let (m, h) = split(cx);
        h.renderer.flush_pen(m, h.cmd);
        // Emptying the buffer would hide these pen changes from sync_redraw.
        request_redraw(cx);
        let reset = cx.data().wasm().cmd_reset.clone();
        reset.call(cx.as_context_mut(), ())?;
    }
    let (m, h) = split(cx);
    h.refresh_pointers();
    let look = h.look;
    MemMut(m).set_u32(look, 0);
    let (color, mask) = (Mem(m).u32(look + 28), Mem(m).u32(look + 32));
    let query = crate::render::ColorQuery { cmd: h.cmd, target: ptr as u32, color, mask: (mask != u32::MAX).then_some(mask), targets: &h.pointers };
    Ok(h.renderer.touching_color(m, &query))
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
    h.refresh_pointers();
    let index = h.renderer.pick(m, h.input.pointer.0, h.input.pointer.1, &h.pointers);
    h.pointers.get(index as usize).and_then(|ptr| h.by_ptr.get(ptr)).copied().unwrap_or(h.stage)
}
