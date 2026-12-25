//! What the native host adds to a project's module before it is compiled, so that running its scripts seldom leaves
//! compiled code: the loop over the scripts, sending messages, waiting for the scripts that got one, and the clock.
//!
//! `pass` is `Sequencer.stepThreads` over the table of threads that `scheduler.rs` keeps in the runtime's memory;
//! that file has the rules and does everything that is not needed at each step. The scripts themselves are not
//! changed, but for what they call:
//!
//! - Reading the clock is a load of the word that `tick.rs` keeps right, where there is one.
//! - The look at whether a script has run for 500 ms counts down in place, and calls the compiler's function for the rest.
//! - The compiler's branch hints go with the code, as `hints::said`: their section counts bytes.
//! - `throw` in a script itself, which ends the script by way of `run`, is a plain return.
//! - `broadcast` and `busy` try to do without the host (`send`, `wait`).
//! - So do making and deleting clones (`make`, `delete`). All that says which clones there are, how they lie on each other
//!   and what each was made from is in the runtime's memory (`sprite`, `body`), where the host looks it up when it has to know.
//! - A custom block that can stop in the middle is called through `enter`, which notes in its frame which one it is
//!   (at +12, which the compiler leaves alone). `pass` then goes on right in the innermost one, and not from the
//!   script down through all of them. When that one is over it says so with a state of -1, and the script goes on
//!   from the top once: `enter` returns at once for a frame with that state.

use crate::tick::Source;
use anyhow::{Context, Result, bail};
use rayon::prelude::*;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::Ordering::Relaxed;
use wasm_encoder::{BlockType, Catch, Encode, Function, InstructionSink, MemArg, MemArgTarget, ValType};
use wasmparser::{BinaryReader, ElementItems, ElementSectionReader, FunctionBody, ImportSectionReader, Operator, TypeRef};

/// The words that `pass` and the host share.
pub mod ctl {
    /// `Date.now()`, and the same as days since 2000.
    pub const NOW: u32 = 0;
    pub const DAYS: u32 = 8;
    /// The threads in order, as addresses; 0 where one was taken out. How many there are.
    pub const LIST: u32 = 16;
    pub const LEN: u32 = 20;
    /// Place after the thread that runs.
    pub const NEXT: u32 = 24;
    /// The thread that runs, or 0.
    pub const ACTIVE: u32 = 28;
    /// Goes up when a parked thread is no longer one, or a new one is.
    pub const EPOCH: u32 = 32;
    /// Passes since the start.
    pub const PASSES: u32 = 36;
    /// "stop all" ran: the pass goes through a list that is no longer in use.
    pub const DETACHED: u32 = 40;
    /// The thread that the host has to look after.
    pub const SUBJECT: u32 = 44;
    /// What a pass has counted when it stops in the middle.
    pub const RUNNING: u32 = 48;
    pub const IDLE: u32 = 52;
    pub const OVER: u32 = 56;
    /// This is the first pass of the frame.
    pub const FIRST: u32 = 60;
    /// Room for this many threads is in the list.
    pub const ROOM: u32 = 64;
    /// Goes up when sprites with scripts that others start come, go or change their order, or a script gets another record.
    pub const LAYOUT: u32 = 68;
    /// Where `broadcast` goes on after `send` has started the first receivers.
    pub const FROM: u32 = 72;
    /// A thread began anew in its place, which the pass may have left behind already: another one must follow.
    pub const AGAIN: u32 = 76;
    /// Who receives a message, by its text: `KNOWN` entries of the text, 8 bytes, and the address of its receivers.
    pub const MESSAGES: u32 = 80;
    pub const KNOWN: u32 = 64;
    /// Set when the next to ask the host for the time is a script that wants to know whether it took too long.
    pub const LATE: u32 = MESSAGES + KNOWN * 16;
    /// What `PASSES` is when a frame of a recording is over.
    pub const LIMIT: u32 = LATE + 8;
    /// The sprites, `sprite::SIZE` bytes each, and how many there are.
    pub const SPRITES: u32 = LIMIT + 4;
    pub const COUNT: u32 = SPRITES + 4;
    /// How many clones there are, how many there may be, and the number of the last one.
    pub const CLONES: u32 = COUNT + 4;
    pub const MOST: u32 = CLONES + 4;
    pub const CLONE_ID: u32 = MOST + 4;
    /// The bodies at the very back and in front of all.
    pub const BACK: u32 = CLONE_ID + 4;
    pub const FRONT: u32 = BACK + 4;
    /// Goes up when sprites come, go or change their order.
    pub const LAYERS: u32 = FRONT + 4;
    /// Something that can be seen came or went.
    pub const PICTURE: u32 = LAYERS + 4;
    /// 1 while the only thread there is runs in `pass`: it may take its next turn without coming back (see `turn`).
    pub const ALONE: u32 = PICTURE + 4;
    /// What a changed picture means to `pass`: one of `follows`.
    pub const FOLLOWS: u32 = ALONE + 4;
    /// When the passes of this frame end.
    pub const UNTIL: u32 = (FOLLOWS + 4 + 7) / 8 * 8;
    pub const END: u32 = UNTIL + 8;
}

/// What follows when a pass has changed the picture.
pub mod follows {
    /// The frame ends.
    pub const END: u32 = 0;
    /// More passes, in turbo mode and in a recording: once it is known that there is a new picture, nothing else has to be done.
    pub const PASSES: u32 = 1;
    /// The host has bubbles to look after.
    pub const BUBBLES: u32 = 2;
}

/// A sprite of the project with what its clones have in common.
pub mod sprite {
    /// The `body` of the sprite itself, and that of the one which "create clone of" its name means, or 0.
    pub const OWN: u32 = 0;
    pub const CALLED: u32 = 4;
    /// Bytes of its variables, up to where its lists begin; `MIXED` where something comes between or after those.
    pub const VARIABLES: u32 = 8;
    pub const MIXED: u32 = u32::MAX;
    /// How many lists it has, and the address of their places behind the first variable.
    pub const LISTS: u32 = 12;
    pub const LIST_PLACES: u32 = 16;
    pub const SCRIPTS: u32 = 20;
    /// How many scripts start with a clone, and the address of their places in its `body`.
    pub const BORN: u32 = 24;
    pub const BORN_PLACES: u32 = 28;
    /// It has scripts that others start.
    pub const HEARS: u32 = 32;
    /// Clones that are gone, from the first to the last, whose memory is used again. `LAST` counts only if there is a first.
    pub const GONE: u32 = 36;
    pub const LAST: u32 = 40;
    /// The first of them that still holds values.
    pub const LITTER: u32 = 44;
    pub const SIZE: u32 = 48;
}

/// What there is of a sprite or clone besides what the compiler knows. That of a clone lies right behind its target.
pub mod body {
    pub const TARGET: u32 = 0;
    pub const VARS: u32 = 4;
    pub const SPRITE: u32 = 8;
    pub const STATE: u32 = 12;
    /// The next one towards the back and towards the front.
    pub const BEHIND: u32 = 16;
    pub const BEFORE: u32 = 20;
    /// Among those that are gone, and the pass that it went in.
    pub const NEXT: u32 = 24;
    pub const PASS: u32 = 28;
    /// Where the host keeps the rest.
    pub const SLOT: u32 = 32;
    /// The thread of each script of the sprite, or 0 before its first start.
    pub const RECORDS: u32 = 40;

    /// Bits of `STATE`: it is gone; something of the host is about it, so the host has to delete it; the host has more of it than
    /// other clones start with, which clones of it get as well, and which the next one in its memory must not find.
    pub const GONE: u32 = 1;
    pub const KNOWN: u32 = 2;
    pub const SPECIAL: u32 = 4;
}

/// The scripts that a message starts, in order.
pub mod receivers {
    /// `ctl::LAYOUT` when they were put together.
    pub const LAYOUT: u32 = 0;
    pub const LEN: u32 = 4;
    /// Addresses of their threads.
    pub const LIST: u32 = 8;
}

/// The threads that a thread waits for.
pub mod waited {
    pub const LEN: u32 = 0;
    pub const ROOM: u32 = 4;
    /// 8 bytes each: address and generation.
    pub const LIST: u32 = 8;
}

/// The words that a parked thread has read, and what was in them.
pub mod watch {
    pub const LEN: u32 = 0;
    /// Holds only until the next frame.
    pub const BRIEF: u32 = 4;
    /// 16 bytes each: address, 0, 8 bytes that were there.
    pub const LIST: u32 = 8;
}

/// Offsets in a thread, `scheduler::Record`.
pub mod thread {
    pub const FUNC: u32 = 0;
    pub const TARGET: u32 = 4;
    pub const FRAME: u32 = 8;
    pub const STATE: u32 = 12;
    pub const GENERATION: u32 = 16;
    pub const PLACE: u32 = 20;
    /// The innermost frame and the function that it belongs to.
    pub const LEAF: u32 = 24;
    pub const LEAF_FUNC: u32 = 28;
    pub const STREAK: u32 = 32;
    pub const PATIENCE: u32 = 36;
    pub const HANDLE: u32 = 40;
    pub const WORDS: u32 = 44;
    pub const WATCH: u32 = 48;
    pub const RUN: u32 = 52;
    pub const RUN_EPOCH: u32 = 56;
    pub const WAITED: u32 = 60;
    /// `PLACE` of one that is not in the list.
    pub const NOWHERE: u32 = u32::MAX;
    /// Not in the list, but a pass that goes through an older list may still run it.
    pub const LEFT_BEHIND: u32 = u32::MAX - 1;
}

/// Thread states.
pub mod state {
    pub const RUNNING: u32 = 0;
    pub const DONE: u32 = 1;
    /// Waits for something that does not come within this frame (`STATUS_YIELD_TICK`).
    pub const WAITING: u32 = 2;
    /// Would stop where it stopped before, as long as the words of its watch stay as they are.
    pub const PARKED: u32 = 3;
}

/// What `pass` answers.
pub mod exit {
    /// A pass is over; the host sees whether another one follows.
    pub const LOOK: i32 = 0;
    /// A pass is over, and nothing more happens in this frame.
    pub const REST: i32 = 1;
    /// The subject is over and holds something that only the host can give back.
    pub const CLEAN: i32 = 2;
    /// The subject has stopped at the same place for a while.
    pub const PARK: i32 = 3;
}

/// Where the shared words are.
#[derive(Clone, Copy)]
pub struct Places {
    pub ctl: u32,
    pub io: u32,
    pub cmd: u32,
    pub look: u32,
    /// `Memory`: `ctl::NOW` and `ctl::DAYS` are kept right while scripts run.
    pub clock: Source,
}

fn read_leb(bytes: &[u8], pos: &mut usize) -> Result<u32> {
    let mut reader = BinaryReader::new(&bytes[*pos..], 0);
    let v = reader.read_var_u32()?;
    *pos += reader.original_position();
    Ok(v)
}

fn section(out: &mut Vec<u8>, id: u8, data: &[u8]) {
    out.push(id);
    data.len().encode(out);
    out.extend_from_slice(data);
}

/// More items at the end of a section that is a list.
fn append(data: &[u8], more: u32, items: impl FnOnce(&mut Vec<u8>)) -> Result<Vec<u8>> {
    let mut pos = 0;
    let count = read_leb(data, &mut pos)?;
    let mut out = Vec::with_capacity(data.len() + 64);
    (count + more).encode(&mut out);
    out.extend_from_slice(&data[pos..]);
    items(&mut out);
    Ok(out)
}

/// The functions of a module by number, before and after what is added.
struct Numbers {
    /// See `stuck` and `more`.
    stuck: Option<u32>,
    more: Option<u32>,
    now: u32,
    days: Option<u32>,
    broadcast: Option<u32>,
    busy: Option<u32>,
    /// The compiler's functions that ask the wasm scheduler first, which has no threads here, and then those two.
    asks_first: [Option<u32>; 2],
    /// The runtime's functions that make and delete clones for the wasm scheduler, by the number of the sprite, for the one that
    /// asks, and the last. Nothing calls them here, so the first is `rt_list_copy` in the module that `inject` makes.
    clones: [Option<u32>; 3],
    /// The imports that ask for colors, and whether one is called.
    colors: Vec<u32>,
    asks_colors: std::sync::atomic::AtomicBool,
    /// The host's function that tells whether something touches something, and whether there is a block for it.
    touching: Option<u32>,
    asks_touching: std::sync::atomic::AtomicBool,
    /// By their numbers in the table.
    scripts: Vec<u32>,
    /// Custom blocks that can stop in the middle: their functions take and return what those of scripts do.
    blocks: Vec<u32>,
    /// The first function that is added.
    added: u32,
    /// How many functions `part` makes; none where one place is enough.
    parts: u32,
}

impl Numbers {
    /// One function for each of `blocks` comes first.
    fn enter(&self, function: u32) -> Option<u32> { self.blocks.binary_search(&function).ok().map(|i| self.added + i as u32) }
    fn send(&self) -> u32 { self.added + self.blocks.len() as u32 }
    fn wait(&self) -> u32 { self.send() + 1 }
    fn make(&self, myself: bool) -> u32 { self.send() + 2 + myself as u32 }
    fn delete(&self) -> u32 { self.send() + 4 }
    fn changed(&self) -> u32 { self.send() + 5 }
    fn pass(&self) -> u32 { self.send() + 6 }
    fn part(&self, i: u32) -> u32 { self.pass() + 1 + i }
    /// All that `pass` calls, by `thread::LEAF_FUNC`.
    fn all(&self) -> Vec<u32> { self.scripts.iter().chain(&self.blocks).copied().collect() }
}

pub struct Injected {
    pub wasm: Vec<u8>,
    /// The function of each script, then of each custom block that can stop, by `LEAF_FUNC`.
    pub functions: Vec<u32>,
    pub globals: u32,
    /// Some block asks what color is somewhere.
    pub asks_colors: bool,
    pub asks_touching: bool,
    /// For lazy.rs, where the project has scripts.
    pub lazy: Option<LazyPass>,
}

/// `pass` and `run` for code that is compiled as it is needed: calls what `functions` lists by way of a table.
pub struct LazyPass {
    pub body: Vec<u8>,
    /// And `run`.
    pub run: Vec<u8>,
    /// The entry of the table that holds the function which provides others.
    pub need: u32,
    /// The functions that `enter` made, in the order of the custom blocks, whose numbers follow those of the scripts.
    pub enters: std::ops::Range<u32>,
}

/// What `LazyPass` has to know: `LazyPass::need`, the type of that function, and the one of scripts.
#[derive(Clone, Copy)]
struct Lazy {
    need: u32,
    need_type: u32,
    script_type: u32,
}

/// So many are put behind the module's own types.
const TYPES: u32 = 6;

/// The module with `pass(end: f64, resume: i32) -> i32` in it, and its globals exported as `g0`, `g1`, …
pub fn inject(module: &[u8], at: Places) -> Result<Injected> {
    if module.len() < 8 {
        bail!("not a wasm module");
    }
    let mut sections = Vec::new();
    let mut pos = 8;
    while pos < module.len() {
        let id = module[pos];
        pos += 1;
        let size = read_leb(module, &mut pos)? as usize;
        sections.push((id, module.get(pos..pos + size).context("truncated module")?));
        pos += size;
    }
    let find = |id: u8| sections.iter().find(|s| s.0 == id).map(|s| s.1);
    let count = |id| find(id).map_or(Ok(0), |data| read_leb(data, &mut 0));

    let (mut imports, mut known, mut colors, mut touching) = (0u32, [None; 9], Vec::new(), None);
    if let Some(data) = find(2) {
        for import in ImportSectionReader::new(BinaryReader::new(data, 0))?.into_imports() {
            let import = import?;
            if let TypeRef::Func(_) = import.ty {
                if let Some(i) = ["now", "days", "broadcast", "busy"].iter().position(|n| import.module == "h" && import.name == *n) {
                    known[i] = Some(imports);
                }
                if let Some(i) = ["rt_send", "rt_busy", "rt_clone_at", "rt_clone_myself", "rt_delete_clone"].iter().position(|n| import.name == *n) {
                    known[4 + i] = Some(imports);
                }
                if import.module == "h" && import.name == "touching_color" {
                    colors.push(imports);
                }
                if import.module == "h" && import.name == "touching" {
                    touching = Some(imports);
                }
                imports += 1;
            }
        }
    }
    let [now, days, broadcast, busy, rt_send, rt_busy, clones @ ..] = known;
    let now = now.context("the project's module does not know the time")?;
    let mut scripts = Vec::new();
    if let Some(data) = find(9) {
        for element in ElementSectionReader::new(BinaryReader::new(data, 0))? {
            if let ElementItems::Functions(list) = element?.items {
                for f in list {
                    scripts.push(f?);
                }
            }
        }
    }
    // Which functions could be a script's by their type.
    let types: Vec<u32> = wasmparser::FunctionSectionReader::new(BinaryReader::new(find(3).unwrap_or(&[0]), 0))?.into_iter().collect::<Result<_, _>>()?;
    let mut blocks = Vec::new();
    if let Some(ty) = scripts.first().and_then(|s| types.get((s - imports) as usize)) {
        let known: HashSet<u32> = scripts.iter().copied().collect();
        blocks.extend((0..types.len()).filter(|i| types[*i] == *ty).map(|i| imports + i as u32).filter(|f| !known.contains(f)));
    }
    let count_all = scripts.len() + blocks.len();
    let parts = if count_all > GROUP { count_all.div_ceil(GROUP) as u32 } else { 0 };
    let asks_first = [asks_first(find(10), imports, rt_send, broadcast)?, asks_first(find(10), imports, rt_busy, busy)?];
    let hints = branch_hints(sections.iter().filter(|s| s.0 == 0).map(|s| s.1))?;
    let stuck = stuck(find(10), imports)?;
    let more = more(find(10), imports)?;
    let numbers = Numbers { stuck, more, now, days, broadcast, busy, asks_first, clones, colors, asks_colors: Default::default(), touching, asks_touching: Default::default(), scripts, blocks, added: imports + types.len() as u32, parts };
    let globals = count(6)?;
    // The compiler's `run`, by its place among the functions with code.
    let mut old_run = None;
    if !numbers.scripts.is_empty() {
        for export in wasmparser::ExportSectionReader::new(BinaryReader::new(find(7).unwrap_or(&[0]), 0))? {
            let export = export?;
            if export.name == "run" {
                old_run = Some(export.index);
            }
        }
    }

    let first_type = count(1)?;
    let mut code: Vec<(u32, Function)> = numbers.blocks.iter().enumerate().map(|(i, f)| (0, enter((numbers.scripts.len() + i) as u32, *f))).collect();
    code.push((1, send(at, &numbers)));
    code.push((2, wait(&numbers)));
    code.push((2, make(at, &numbers, false)));
    code.push((2, make(at, &numbers, true)));
    code.push((2, delete(at)));
    code.push((2, changed(at)));
    code.push((3, pass(at, &numbers, None)));
    let functions = numbers.all();
    if numbers.parts > 0 {
        code.extend(functions.chunks(GROUP).enumerate().map(|(i, part_)| (4, part(i * GROUP, part_))));
    }

    let lazy = numbers.scripts.first().and_then(|s| types.get((s - imports) as usize)).map(|&script_type| {
        let need = (functions.len() + types.len() + code.len()) as u32;
        let lazy = Some(Lazy { need, need_type: first_type + TYPES, script_type });
        LazyPass { body: pass(at, &numbers, lazy).into_raw_body(), run: run(at, &numbers, lazy).into_raw_body(), need, enters: numbers.added..numbers.send() }
    });

    let mut out = module[..8].to_vec();
    for &(id, data) in &sections {
        let new = match id {
            1 => append(data, TYPES, |out| {
                out.extend_from_slice(&[0x60, 2, 0x7F, 0x7F, 1, 0x7F]); // enter: (i32, i32) -> i32
                out.extend_from_slice(&[0x60, 3, 0x7F, 0x7E, 0x7F, 1, 0x7F]); // send: (i32, i64, i32) -> i32
                out.extend_from_slice(&[0x60, 1, 0x7F, 1, 0x7F]); // wait: i32 -> i32
                out.extend_from_slice(&[0x60, 2, 0x7C, 0x7F, 1, 0x7F]); // pass: (f64, i32) -> i32
                out.extend_from_slice(&[0x60, 3, 0x7F, 0x7F, 0x7F, 1, 0x7F]); // part: (i32, i32, i32) -> i32
                out.extend_from_slice(&[0x60, 2, 0x7F, 0x7F, 0]); // list_copy: (i32, i32) -> ()
            })?,
            2 => copies_lists(data, clones[0], first_type + TYPES - 1)?,
            3 => append(data, code.len() as u32, |out| code.iter().for_each(|(ty, _)| (first_type + ty).encode(out)))?,
            7 => append(data, 1 + globals, |out| {
                "pass".encode(out);
                out.push(0);
                numbers.pass().encode(out);
                for i in 0..globals {
                    format!("g{i}").as_str().encode(out);
                    out.push(3);
                    i.encode(out);
                }
            })?,
            10 => {
                let mut pos = 0;
                let count = read_leb(data, &mut pos)?;
                let mut out = Vec::with_capacity(data.len() + data.len() / 8 + 1024);
                (count + code.len() as u32).encode(&mut out);
                let known: HashSet<u32> = numbers.scripts.iter().copied().collect();
                let mut bodies = Vec::with_capacity(count as usize);
                for i in 0..count {
                    let size = read_leb(data, &mut pos)? as usize;
                    bodies.push((imports + i, &data[pos..pos + size]));
                    pos += size;
                }
                let one = |&(f, body): &(u32, &[u8])| if old_run == Some(f) { Ok(Some(run(at, &numbers, None).into_raw_body())) } else { rewrite(body, known.contains(&f), numbers.stuck.is_none_or(|stuck| stuck == f), at, &numbers, hints.get(&f).map_or(&[], |h| h)) };
                // Worth other threads only where there are many.
                let new: Vec<Option<Vec<u8>>> = if data.len() > 1 << 18 { bodies.par_iter().map(one).collect::<Result<_>>()? } else { bodies.iter().map(one).collect::<Result<_>>()? };
                for ((_, body), new) in bodies.iter().zip(&new) {
                    new.as_deref().unwrap_or(body).encode(&mut out);
                }
                for (_, f) in &code {
                    f.encode(&mut out);
                }
                out
            }
            _ => data.to_vec(),
        };
        section(&mut out, id, &new);
    }
    Ok(Injected { wasm: out, functions, globals, asks_colors: numbers.asks_colors.load(Relaxed), asks_touching: numbers.asks_touching.load(Relaxed), lazy })
}

/// The imports, with `rt_list_copy` in place of the function `place`.
fn copies_lists(data: &[u8], place: Option<u32>, ty: u32) -> Result<Vec<u8>> {
    let (mut functions, mut out, mut copied) = (0, Vec::with_capacity(data.len()), 0);
    let mut imports = ImportSectionReader::new(BinaryReader::new(data, 0))?.into_imports_with_offsets().peekable();
    while let Some(import) = imports.next() {
        let (from, import) = import?;
        if !matches!(import.ty, TypeRef::Func(_)) {
            continue;
        }
        if Some(functions) == place {
            out.extend_from_slice(&data[..from]);
            for name in ["rt", "rt_list_copy"] {
                name.encode(&mut out);
            }
            out.push(0);
            ty.encode(&mut out);
            copied = match imports.peek() {
                Some(Ok((next, _))) => *next,
                _ => data.len(),
            };
        }
        functions += 1;
    }
    out.extend_from_slice(&data[copied..]);
    Ok(out)
}

/// What the compiler says of its branches, by function: where the `if` is in the function's body, and whether it is likely.
fn branch_hints<'a>(customs: impl Iterator<Item = &'a [u8]>) -> Result<HashMap<u32, Vec<(u32, bool)>>> {
    let mut all = HashMap::new();
    for data in customs {
        let Some(mut rest) = data.strip_prefix(b"\x19metadata.code.branch_hint").map(|rest| rest.iter().copied()) else { continue };
        let mut number = || -> Result<u32> {
            let (mut n, mut shift) = (0, 0);
            loop {
                let byte = rest.next().context("truncated branch hints")?;
                n |= u32::from(byte & 127).checked_shl(shift).context("a branch hint that is too long")?;
                shift += 7;
                if byte < 128 {
                    return Ok(n);
                }
            }
        };
        for _ in 0..number()? {
            let function = number()?;
            let mut own = Vec::new();
            for _ in 0..number()? {
                let (at, _, likely) = (number()?, number()?, number()?);
                own.push((at, likely != 0));
            }
            all.insert(function, own);
        }
    }
    Ok(all)
}

/// The compiler's function that each round of a loop without a pause calls, to stop a script after 500 ms. It counts down
/// and seldom does more. It has no parameters and begins with that; `None` where the module has none like it.
fn stuck(code: Option<&[u8]>, imports: u32) -> Result<Option<u32>> {
    let Some(code) = code else { return Ok(None) };
    let mut pos = 0;
    for i in 0..read_leb(code, &mut pos)?.min(64) {
        let size = read_leb(code, &mut pos)? as usize;
        let body = &code[pos..pos + size];
        pos += size;
        let mut reader = FunctionBody::new(BinaryReader::new(body, 0)).get_operators_reader()?;
        let mut first = Vec::new();
        while first.len() < 10 && !reader.eof() {
            first.push(reader.read()?);
        }
        use Operator::*;
        let count = crate::host::io::WARP_COUNT as u64;
        if let [GlobalGet { global_index: 0 }, GlobalGet { global_index: 0 }, I32Load { memarg: a }, I32Const { value: 1 }, I32Sub, LocalTee { local_index: x }, I32Store { memarg: b }, LocalGet { local_index: y }, I32Const { value: 0 }, I32GtS] = &first[..]
            && x == y
            && [a, b].iter().all(|m| m.offset == count)
        {
            return Ok(Some(imports + i));
        }
    }
    Ok(None)
}

/// The compiler's function that a script asks at the end of a round, where it may take another turn without coming back. It
/// begins with whether the picture has changed.
fn more(code: Option<&[u8]>, imports: u32) -> Result<Option<u32>> {
    use crate::host::{cmd, io};
    let Some(code) = code else { return Ok(None) };
    let mut pos = 0;
    for i in 0..read_leb(code, &mut pos)?.min(64) {
        let size = read_leb(code, &mut pos)? as usize;
        let body = &code[pos..pos + size];
        pos += size;
        let mut reader = FunctionBody::new(BinaryReader::new(body, 0)).get_operators_reader()?;
        let mut first = Vec::new();
        while first.len() < 5 && !reader.eof() {
            first.push(reader.read()?);
        }
        use Operator::*;
        if let [GlobalGet { global_index: 0 }, I32Load { memarg: a }, GlobalGet { global_index: 0 }, I32Load { memarg: b }, I32Or] = &first[..]
            && a.offset == io::REDRAW as u64
            && b.offset == (io::PEN + cmd::LINES) as u64
        {
            return Ok(Some(imports + i));
        }
    }
    Ok(None)
}

/// The function among the first ones that calls `own` and then `host`, and nothing else.
fn asks_first(code: Option<&[u8]>, imports: u32, own: Option<u32>, host: Option<u32>) -> Result<Option<u32>> {
    let (Some(code), Some(own), Some(host)) = (code, own, host) else { return Ok(None) };
    let mut pos = 0;
    for i in 0..read_leb(code, &mut pos)?.min(64) {
        let size = read_leb(code, &mut pos)? as usize;
        let body = &code[pos..pos + size];
        pos += size;
        if size > 64 {
            continue;
        }
        let mut calls = Vec::new();
        for operator in FunctionBody::new(BinaryReader::new(body, 0)).get_operators_reader()? {
            if let Operator::Call { function_index } = operator? {
                calls.push(function_index);
            }
        }
        if calls == [own, host] {
            return Ok(Some(imports + i));
        }
    }
    Ok(None)
}

fn arg(offset: u32, align: u32) -> MemArg { MemArg { offset: offset as u64, align, target: MemArgTarget::Memory(0), ordering: None } }

/// Loads one of the words of the clock. Atomic, because it changes behind the back of the compiled code: a plain load
/// could be taken out of a loop that waits for it to change.
fn clock(s: &mut InstructionSink, at: u32) { s.i32_const(at as i32).i64_atomic_load(arg(0, 3)).f64_reinterpret_i64(); }

/// `None`: nothing to change.
/// `counts`: this may be the compiler's function that looks whether 500 ms are over.
fn rewrite(body: &[u8], script: bool, counts: bool, at: Places, numbers: &Numbers, hints: &[(u32, bool)]) -> Result<Option<Vec<u8>>> {
    let Numbers { stuck, more, now, days, broadcast, busy, asks_first, clones, .. } = *numbers;
    let mut hints = hints.iter().peekable();
    if hints.len() == 0 && !body.contains(&0x10) && !(script && body.contains(&0x08)) {
        return Ok(None);
    }
    let mut reader = FunctionBody::new(BinaryReader::new(body, 0)).get_operators_reader()?;
    let (mut out, mut copied) = (Vec::new(), 0);
    // `run` catches what no `try` in the script itself does.
    let mut caught = false;
    // The compiler's function that looks now and then whether 500 ms are over has just counted down.
    let mut counted = false;
    let mut io = false;
    while !reader.eof() {
        let start = reader.original_position();
        let mut new = Vec::new();
        let mut s = InstructionSink::new(&mut new);
        let operator = reader.read()?;
        // The turns that the wasm scheduler lets a lone script take without coming back.
        if matches!(operator, Operator::I32Load { memarg } if io && memarg.offset == crate::host::io::TURNS as u64) {
            s.drop();
            if more.is_some() && at.clock != Source::Host { s.i32_const((at.ctl + ctl::ALONE) as i32).i32_load(arg(0, 2)) } else { s.i32_const(0) };
        }
        io = matches!(operator, Operator::GlobalGet { global_index: 0 });
        counted |= counts && !script && matches!(operator, Operator::I32Store { memarg } if memarg.offset == crate::host::io::WARP_COUNT as u64);
        match operator {
            Operator::Call { function_index: f } => match Some(f) {
                _ if f == now && at.clock == Source::Memory => clock(&mut s, at.ctl + ctl::NOW),
                // Made-up time moves on with that question.
                _ if f == now && matches!(at.clock, Source::Host | Source::Recorded) && std::mem::take(&mut counted) => _ = s.i32_const((at.ctl + ctl::LATE) as i32).i32_const(1).i32_store(arg(0, 2)).call(f),
                // Counts down here, and once more there.
                f if f == stuck && f.is_some() => {
                    let count = arg(crate::host::io::WARP_COUNT, 2);
                    s.global_get(0).global_get(0).i32_load(count).i32_const(1).i32_sub().i32_store(count);
                    s.global_get(0).i32_load(count).i32_const(0).i32_gt_s().if_(BlockType::Result(ValType::I32)).i32_const(0).else_().call(f.unwrap()).end();
                }
                f if f == more && f.is_some() && at.clock != Source::Host => turn(&mut s, at, numbers),
                f if f == days && at.clock == Source::Memory => clock(&mut s, at.ctl + ctl::DAYS),
                f if f == broadcast || f == asks_first[0] => _ = s.call(numbers.send()),
                f if f == busy || f == asks_first[1] => _ = s.call(numbers.wait()),
                f if f == clones[0] => _ = s.call(numbers.make(false)),
                f if f == clones[1] => _ = s.call(numbers.make(true)),
                f if f == clones[2] => _ = s.call(numbers.delete()),
                Some(f) if numbers.colors.contains(&f) => numbers.asks_colors.store(true, Relaxed),
                Some(f) if numbers.touching == Some(f) => numbers.asks_touching.store(true, Relaxed),
                _ => _ = numbers.enter(f).map(|f| s.call(f)),
            },
            Operator::Try { .. } | Operator::TryTable { .. } => caught = true,
            Operator::Throw { tag_index: 0 } if script && !caught => _ = s.i32_const(0).return_(),
            _ => {}
        }
        if let Some(&(_, likely)) = hints.next_if(|h| h.0 as usize == start) {
            new = crate::hints::said(likely);
            new.extend_from_slice(&body[start..reader.original_position()]);
        }
        if !new.is_empty() {
            out.extend_from_slice(&body[copied..start]);
            out.extend_from_slice(&new);
            copied = reader.original_position();
        }
    }
    if copied == 0 {
        return Ok(None);
    }
    out.extend_from_slice(&body[copied..]);
    Ok(Some(out))
}

const EMPTY: BlockType = BlockType::Empty;

/// As `enter`, for any custom block, whose number is a third argument.
pub fn enter_any(script_type: u32, check: &[u8]) -> Vec<u8> {
    let mut f = Function::new([]);
    let mut c = f.instructions();
    c.local_get(1).i32_load(arg(0, 2)).i32_const(-1).i32_eq().if_(EMPTY);
    c.i32_const(0).return_();
    c.end();
    c.local_get(1).local_get(2).i32_store(arg(12, 2));
    f.raw(check.iter().copied());
    let mut c = f.instructions();
    c.local_get(0).local_get(1).local_get(2).call_indirect(0, script_type);
    c.end();
    f.into_raw_body()
}

/// Calls a custom block that can stop in the middle, or knows that it is over already.
fn enter(id: u32, function: u32) -> Function {
    let mut f = Function::new([]);
    let mut c = f.instructions();
    c.local_get(1).i32_load(arg(0, 2)).i32_const(-1).i32_eq().if_(EMPTY);
    c.i32_const(0).return_();
    c.end();
    c.local_get(1).i32_const(id as i32).i32_store(arg(12, 2));
    c.local_get(0).local_get(1).call(function);
    c.end();
    f
}

/// Makes a thread start from the top the next time, with an empty frame. `q` and `e` are locals to use.
fn rewind(c: &mut InstructionSink, p: u32, q: u32, e: u32) {
    c.local_get(p).local_get(p).i32_load(arg(thread::FUNC, 2)).i32_store(arg(thread::LEAF_FUNC, 2));
    c.local_get(p).local_get(p).i32_load(arg(thread::FRAME, 2)).local_tee(q).i32_store(arg(thread::LEAF, 2));
    c.local_get(q).if_(EMPTY);
    c.local_get(q).local_get(p).i32_load(arg(thread::WORDS, 2)).i32_const(3).i32_shl().i32_add().local_set(e);
    c.loop_(EMPTY);
    c.local_get(q).i64_const(0).i64_store(arg(0, 3));
    c.local_get(q).i32_const(8).i32_add().local_tee(q).local_get(e).i32_ne().br_if(0);
    c.end();
    c.end();
}

/// `broadcast(target, message, wait)` for messages that are known, as long as each receiver is not running or needs
/// nothing but to begin anew (`scheduler::start_all`). From the first that needs more the host goes on.
fn send(at: Places, numbers: &Numbers) -> Function {
    let [target, message, waits] = [0, 1, 2];
    let [list, len, p, q, e, i, n, to] = std::array::from_fn(|n| n as u32 + 3);
    let mut f = Function::new([(8, ValType::I32)]);
    let mut c = f.instructions();
    let Some(host) = numbers.broadcast else {
        c.unreachable().end();
        return f;
    };
    let base = at.ctl as i32;
    macro_rules! ctl { ($word:ident) => { c.i32_const(base).i32_load(arg(ctl::$word, 2)) }; }
    macro_rules! get { ($of:ident, $word:ident) => { c.local_get($of).i32_load(arg(thread::$word, 2)) }; }
    c.block(EMPTY); // host
    // Texts of the project itself have places of their own.
    c.local_get(message).i32_wrap_i64().i32_const(1).i32_shl().i32_const(((ctl::KNOWN - 1) * 16) as i32).i32_and();
    c.i32_const((at.ctl + ctl::MESSAGES) as i32).i32_add().local_tee(q).i64_load(arg(0, 3)).local_get(message).i64_ne().br_if(0);
    c.local_get(q).i32_load(arg(8, 2)).local_tee(q).i32_load(arg(receivers::LAYOUT, 2));
    ctl!(LAYOUT).i32_ne().br_if(0);
    ctl!(DETACHED).br_if(0);
    c.local_get(q).i32_load(arg(receivers::LEN, 2)).local_set(n);
    c.local_get(q).i32_const(receivers::LIST as i32).i32_add().local_set(list);
    ctl!(LEN).local_tee(len).local_get(n).i32_add();
    ctl!(ROOM).i32_gt_u().br_if(0);
    c.local_get(waits).if_(EMPTY);
    {
        ctl!(ACTIVE).i32_load(arg(thread::WAITED, 2)).local_tee(to).i32_eqz().br_if(1);
        c.local_get(to).i32_load(arg(waited::ROOM, 2)).local_get(n).i32_lt_u().br_if(1);
    }
    c.end();
    c.block(EMPTY); // some
    c.loop_(EMPTY); // next
    c.local_get(i).local_get(n).i32_ge_u().if_(EMPTY);
    {
        c.i32_const(base).local_get(len).i32_store(arg(ctl::LEN, 2));
        c.local_get(waits).i32_eqz().local_get(n).i32_eqz().i32_or().if_(EMPTY);
        c.i32_const(0).return_();
        c.end();
        c.local_get(to).local_get(n).i32_store(arg(waited::LEN, 2));
        c.local_get(to).return_();
    }
    c.end();
    c.local_get(list).local_get(i).i32_const(2).i32_shl().i32_add().i32_load(arg(0, 2)).local_set(p);
    get!(p, PLACE).i32_const(thread::NOWHERE as i32).i32_eq().if_(EMPTY);
    {
        ctl!(LIST).local_get(len).i32_const(2).i32_shl().i32_add().local_get(p).i32_store(arg(0, 2));
        c.local_get(p).local_get(len).i32_store(arg(thread::PLACE, 2));
        c.local_get(len).i32_const(1).i32_add().local_set(len);
    }
    c.else_();
    {
        get!(p, PLACE).i32_const(thread::LEFT_BEHIND as i32).i32_eq().br_if(2); // some
        c.local_get(p);
        ctl!(ACTIVE).i32_eq().br_if(2);
        get!(p, HANDLE).br_if(2);
        get!(p, FRAME).local_tee(q).if_(EMPTY);
        c.local_get(q).i32_load(arg(4, 2)).br_if(3);
        rewind(&mut c, p, q, e);
        c.end();
        get!(p, STATE).i32_const(state::PARKED as i32).i32_eq().if_(EMPTY);
        c.i32_const(base);
        ctl!(EPOCH).i32_const(1).i32_add().i32_store(arg(ctl::EPOCH, 2));
        c.end();
        c.local_get(p);
        get!(p, GENERATION).i32_const(1).i32_add().i32_store(arg(thread::GENERATION, 2));
        c.i32_const(base).i32_const(1).i32_store(arg(ctl::AGAIN, 2));
    }
    c.end();
    c.local_get(p).i32_const(state::RUNNING as i32).i32_store(arg(thread::STATE, 2));
    c.local_get(p).i32_const(0).i32_store(arg(thread::STREAK, 2));
    c.local_get(waits).if_(EMPTY);
    c.local_get(to).local_get(i).i32_const(3).i32_shl().i32_add().local_tee(q).local_get(p).i32_store(arg(waited::LIST, 2));
    c.local_get(q);
    get!(p, GENERATION).i32_store(arg(waited::LIST + 4, 2));
    c.end();
    c.local_get(i).i32_const(1).i32_add().local_set(i);
    c.br(0); // next
    c.end();
    c.end(); // some
    c.i32_const(base).local_get(len).i32_store(arg(ctl::LEN, 2));
    c.i32_const(base).local_get(i).i32_store(arg(ctl::FROM, 2));
    c.end(); // host
    c.local_get(target).local_get(message).local_get(waits).call(host);
    c.end();
    f
}

/// `busy(handle)`: threads that are waited for are looked at here (`scheduler::look`). Other handles are odd numbers.
fn wait(numbers: &Numbers) -> Function {
    let [handle, q, e, p, any] = [0, 1, 2, 3, 4];
    let mut f = Function::new([(4, ValType::I32)]);
    let mut c = f.instructions();
    let Some(host) = numbers.busy else {
        c.unreachable().end();
        return f;
    };
    c.local_get(handle).i32_const(1).i32_and().if_(EMPTY);
    c.local_get(handle).call(host).return_();
    c.end();
    c.local_get(handle).i32_eqz().if_(EMPTY);
    c.i32_const(0).return_();
    c.end();
    c.local_get(handle).i32_const(waited::LIST as i32).i32_add().local_tee(q);
    c.local_get(handle).i32_load(arg(waited::LEN, 2)).i32_const(3).i32_shl().i32_add().local_set(e);
    c.block(EMPTY); // all
    c.loop_(EMPTY); // next
    c.local_get(q).local_get(e).i32_eq().br_if(1); // all
    c.local_get(q).i32_load(arg(0, 2)).local_set(p);
    c.local_get(q).i32_const(8).i32_add().local_tee(q).i32_const(4).i32_sub().i32_load(arg(0, 2));
    c.local_get(p).i32_load(arg(thread::GENERATION, 2)).i32_ne().br_if(0); // next
    c.local_get(p).i32_load(arg(thread::PLACE, 2)).i32_const(thread::LEFT_BEHIND as i32).i32_ge_u().br_if(0); // next
    c.i32_const(2).local_set(any);
    // Running or parked.
    c.local_get(p).i32_load(arg(thread::STATE, 2)).local_tee(p).i32_eqz();
    c.local_get(p).i32_const(state::PARKED as i32).i32_eq().i32_or().i32_eqz().br_if(0); // next
    c.i32_const(1).return_();
    c.end();
    c.end();
    c.local_get(any);
    c.end();
    f
}

/// Leaves the address of the word of `list` with the number that `i` leaves.
fn entry(c: &mut InstructionSink, list: impl Fn(&mut InstructionSink), i: impl Fn(&mut InstructionSink)) {
    list(c);
    i(c);
    c.i32_const(2).i32_shl().i32_add();
}

/// Something that can be seen came or went: the picture is drawn anew, and no other pass follows in this frame (`host::request_redraw`).
fn seen(c: &mut InstructionSink, at: Places, target: u32) {
    c.local_get(target).i32_load(arg(crate::host::at::VISIBLE, 2)).if_(EMPTY);
    c.i32_const(at.io as i32).i32_const(1).i32_store(arg(crate::host::io::REDRAW, 2));
    c.i32_const(at.ctl as i32).i32_const(1).i32_store(arg(ctl::PICTURE, 2));
    c.end();
}

/// `clone_at(sprite)` or `clone_myself(target)` as in `host::make_clone`, where there is memory of a clone that is gone and what
/// the clone is made from has nothing that only the host knows. Answers 0, or 1 if the host has to do it.
fn make(at: Places, numbers: &Numbers, myself: bool) -> Function {
    let from = 0;
    let [source, sprite, old, new, vars, target, behind, list, len, born, places, i, p, q] = std::array::from_fn(|n| n as u32 + 1);
    let mut f = Function::new([(14, ValType::I32)]);
    let mut c = f.instructions();
    let Some(list_copy) = numbers.clones[0] else {
        c.i32_const(1).end();
        return f;
    };
    let base = at.ctl as i32;
    macro_rules! ctl { ($word:ident) => { c.i32_const(base).i32_load(arg(ctl::$word, 2)) }; }
    macro_rules! get { ($of:ident, $kind:ident :: $word:ident) => { c.local_get($of).i32_load(arg($kind::$word, 2)) }; }
    macro_rules! more { ($word:ident) => { c.i32_const(base); ctl!($word).i32_const(1).i32_add().i32_store(arg(ctl::$word, 2)); }; }
    use crate::host::at as own;
    c.block(EMPTY); // host
    if myself {
        c.local_get(from).i32_load(arg(own::CLONE_ID, 2)).if_(BlockType::Result(ValType::I32));
        c.local_get(from).i32_const(own::END as i32).i32_add();
        c.else_();
        ctl!(SPRITES).local_get(from).i32_load(arg(own::SPRITE, 2)).i32_const(sprite::SIZE as i32).i32_mul().i32_add().i32_load(arg(sprite::OWN, 2));
        c.end();
    } else {
        c.local_get(from);
        ctl!(COUNT).i32_ge_u().br_if(0);
        ctl!(SPRITES).local_get(from).i32_const(sprite::SIZE as i32).i32_mul().i32_add().i32_load(arg(sprite::CALLED, 2));
    }
    c.local_tee(source).i32_eqz().br_if(0);
    // One that is gone makes no clones, though its script may go on for a while.
    get!(source, body::STATE).i32_const((body::GONE | body::SPECIAL) as i32).i32_and().br_if(0);
    ctl!(CLONES);
    ctl!(MOST).i32_ge_u().if_(EMPTY);
    c.i32_const(0).return_();
    c.end();
    ctl!(DETACHED).br_if(0);
    get!(source, body::SPRITE).local_tee(sprite).i32_load(arg(sprite::GONE, 2)).local_tee(new).i32_eqz().br_if(0);
    // A script of one that went in this pass may still be running.
    get!(new, body::PASS);
    ctl!(PASSES).i32_eq().br_if(0);
    get!(new, body::STATE).i32_const(body::SPECIAL as i32).i32_and().br_if(0);
    get!(sprite, sprite::VARIABLES).local_tee(q).i32_const(sprite::MIXED as i32).i32_eq().br_if(0);
    get!(source, body::BEHIND).local_tee(behind).i32_eqz().br_if(0);
    ctl!(LEN).local_tee(len);
    get!(sprite, sprite::BORN).local_tee(born).i32_add();
    ctl!(ROOM).i32_gt_u().br_if(0);
    get!(sprite, sprite::BORN_PLACES).local_set(places);
    macro_rules! each_born { ($body:block) => {
        c.local_get(born).if_(EMPTY);
        c.i32_const(0).local_set(i);
        c.loop_(EMPTY);
        entry(&mut c, |c| _ = c.local_get(places), |c| _ = c.local_get(i));
        c.i32_load(arg(0, 2)).local_get(new).i32_add().i32_load(arg(0, 2)).local_set(p);
        $body
        c.local_get(i).i32_const(1).i32_add().local_tee(i).local_get(born).i32_lt_u().br_if(0);
        c.end();
        c.end();
    }; }
    each_born!({
        c.local_get(p).i32_eqz().br_if(2);
        get!(p, thread::PLACE).i32_const(thread::NOWHERE as i32).i32_ne().br_if(2);
    });

    c.local_get(sprite);
    get!(new, body::NEXT).local_tee(p).i32_store(arg(sprite::GONE, 2));
    get!(sprite, sprite::LITTER).local_get(new).i32_eq().if_(EMPTY);
    c.local_get(sprite).local_get(p).i32_store(arg(sprite::LITTER, 2));
    c.end();
    get!(source, body::TARGET).local_set(old);
    get!(new, body::TARGET).local_set(target);
    for offset in (0..own::END).step_by(16) {
        c.local_get(target).local_get(old).v128_load(arg(offset, 3)).v128_store(arg(offset, 3));
    }
    c.i32_const(base);
    ctl!(CLONE_ID).i32_const(1).i32_add().local_tee(p).i32_store(arg(ctl::CLONE_ID, 2));
    c.local_get(target).local_get(p).i32_store(arg(own::CLONE_ID, 2));
    get!(target, own::DRAGGABLE).i32_const(1).i32_and().local_set(p);
    c.local_get(target).local_get(p).i32_store(arg(own::DRAGGABLE, 2));
    // As in RenderedTarget.makeClone the volume is not copied.
    c.local_get(target).f64_const(100.0.into()).f64_store(arg(own::VOLUME, 3));
    c.local_get(target);
    get!(new, body::VARS).local_tee(vars).i32_store(arg(own::VARS, 2));
    get!(source, body::VARS).local_set(old);
    c.local_get(q).if_(EMPTY);
    {
        // From the last to the first.
        c.loop_(EMPTY);
        c.local_get(q).i32_const(8).i32_sub().local_tee(q).local_get(vars).i32_add();
        c.local_get(q).local_get(old).i32_add().i64_load(arg(0, 3)).i64_store(arg(0, 3));
        c.local_get(q).br_if(0);
        c.end();
    }
    c.end();
    get!(sprite, sprite::LISTS).local_tee(i).if_(EMPTY);
    {
        get!(sprite, sprite::LIST_PLACES).local_set(list);
        c.loop_(EMPTY);
        c.local_get(list).i32_load(arg(0, 2)).local_tee(p).local_get(vars).i32_add().local_set(q);
        c.local_get(p).local_get(old).i32_add().local_set(p);
        // Nothing to copy, and nothing to give back.
        c.local_get(p).i32_load(arg(4, 2)).local_get(q).i32_load(arg(0, 2)).i32_or().if_(EMPTY);
        c.local_get(q).local_get(p).call(list_copy);
        c.else_();
        c.local_get(q).local_get(p).i32_load(arg(12, 2)).i32_const(1).i32_and().i32_store(arg(12, 2));
        c.end();
        c.local_get(list).i32_const(4).i32_add().local_set(list);
        c.local_get(i).i32_const(1).i32_sub().local_tee(i).br_if(0);
        c.end();
    }
    c.end();

    c.local_get(new).i32_const(0).i32_store(arg(body::STATE, 2));
    // Just behind the one it was made from.
    for (of, word, to) in [(new, body::BEHIND, behind), (new, body::BEFORE, source), (behind, body::BEFORE, new), (source, body::BEHIND, new)] {
        c.local_get(of).local_get(to).i32_store(arg(word, 2));
    }
    more!(CLONES);
    more!(LAYERS);
    forget(&mut c, at);
    get!(sprite, sprite::HEARS).if_(EMPTY);
    more!(LAYOUT);
    c.end();
    seen(&mut c, at, target);
    ctl!(LIST).local_set(list);
    each_born!({
        entry(&mut c, |c| _ = c.local_get(list), |c| _ = c.local_get(len));
        c.local_get(p).i32_store(arg(0, 2));
        c.local_get(p).local_get(len).i32_store(arg(thread::PLACE, 2));
        c.local_get(p).i32_const(state::RUNNING as i32).i32_store(arg(thread::STATE, 2));
        c.local_get(p).i32_const(0).i32_store(arg(thread::STREAK, 2));
        c.local_get(len).i32_const(1).i32_add().local_set(len);
    });
    c.i32_const(base).local_get(len).i32_store(arg(ctl::LEN, 2));
    c.i32_const(0).return_();
    c.end(); // host
    c.i32_const(1);
    c.end();
    f
}

/// `delete_clone(target)` as in `host::dispose`, for a clone that the host knows nothing of: 1 where the script that asks for it
/// ends here, 0 where it goes on, or -1 if the host has to do it.
fn delete(at: Places) -> Function {
    let target = 0;
    let [clone, sprite, active, p, q, e, k, behind, before] = std::array::from_fn(|n| n as u32 + 1);
    let mut f = Function::new([(9, ValType::I32)]);
    let mut c = f.instructions();
    let base = at.ctl as i32;
    macro_rules! ctl { ($word:ident) => { c.i32_const(base).i32_load(arg(ctl::$word, 2)) }; }
    macro_rules! get { ($of:ident, $kind:ident :: $word:ident) => { c.local_get($of).i32_load(arg($kind::$word, 2)) }; }
    macro_rules! count { ($word:ident, $n:literal) => { c.i32_const(base); ctl!($word).i32_const($n).i32_add().i32_store(arg(ctl::$word, 2)); }; }
    use crate::host::at as own;
    c.block(EMPTY); // host
    c.block(EMPTY); // stays
    get!(target, own::CLONE_ID).i32_eqz().br_if(0);
    c.local_get(target).i32_const(own::END as i32).i32_add().local_set(clone);
    get!(clone, body::STATE).local_tee(p).i32_const(body::GONE as i32).i32_and().br_if(0);
    c.local_get(p).i32_const(body::KNOWN as i32).i32_and().br_if(1);
    ctl!(DETACHED).br_if(1);
    ctl!(ACTIVE).local_tee(active).i32_eqz().br_if(1);
    get!(clone, body::SPRITE).local_set(sprite);

    // Its other scripts end.
    c.local_get(clone).i32_const(body::RECORDS as i32).i32_add().local_tee(q);
    entry(&mut c, |_| (), |c| _ = c.local_get(sprite).i32_load(arg(sprite::SCRIPTS, 2)));
    c.local_set(e);
    c.block(EMPTY); // all
    c.loop_(EMPTY); // one
    c.local_get(q).local_get(e).i32_eq().br_if(1); // all
    c.local_get(q).i32_load(arg(0, 2)).local_set(p);
    c.local_get(q).i32_const(4).i32_add().local_set(q);
    c.local_get(p).i32_eqz().br_if(0); // one
    c.local_get(p).local_get(active).i32_eq().br_if(0); // one
    get!(p, thread::PLACE).i32_const(thread::LEFT_BEHIND as i32).i32_ge_u().br_if(0); // one
    get!(p, thread::STATE).i32_const(state::DONE as i32).i32_eq().br_if(0); // one
    get!(p, thread::HANDLE).br_if(3); // host
    get!(p, thread::FRAME).local_tee(k).if_(EMPTY);
    c.local_get(k).i32_load(arg(4, 2)).br_if(4); // host
    c.end();
    get!(p, thread::STATE).i32_const(state::PARKED as i32).i32_eq().if_(EMPTY);
    count!(EPOCH, 1);
    c.end();
    rewind(&mut c, p, k, before);
    c.local_get(p).i32_const(state::DONE as i32).i32_store(arg(thread::STATE, 2));
    c.br(0); // one
    c.end();
    c.end(); // all

    get!(clone, body::BEHIND).local_set(behind);
    get!(clone, body::BEFORE).local_set(before);
    for (of, word, last, to) in [(behind, body::BEFORE, ctl::BACK, before), (before, body::BEHIND, ctl::FRONT, behind)] {
        c.local_get(of).if_(EMPTY);
        c.local_get(of).local_get(to).i32_store(arg(word, 2));
        c.else_();
        c.i32_const(base).local_get(to).i32_store(arg(last, 2));
        c.end();
    }
    count!(CLONES, -1);
    count!(LAYERS, 1);
    forget(&mut c, at);
    get!(sprite, sprite::HEARS).if_(EMPTY);
    count!(LAYOUT, 1);
    c.end();
    c.local_get(clone);
    get!(clone, body::STATE).i32_const(body::GONE as i32).i32_or().i32_store(arg(body::STATE, 2));
    c.local_get(clone);
    ctl!(PASSES).i32_store(arg(body::PASS, 2));
    c.local_get(clone).i32_const(0).i32_store(arg(body::NEXT, 2));
    get!(sprite, sprite::GONE).if_(EMPTY);
    get!(sprite, sprite::LAST).local_get(clone).i32_store(arg(body::NEXT, 2));
    c.else_();
    c.local_get(sprite).local_get(clone).i32_store(arg(sprite::GONE, 2));
    c.end();
    c.local_get(sprite).local_get(clone).i32_store(arg(sprite::LAST, 2));
    get!(sprite, sprite::LITTER).i32_eqz().if_(EMPTY);
    c.local_get(sprite).local_get(clone).i32_store(arg(sprite::LITTER, 2));
    c.end();
    seen(&mut c, at, target);
    // A script that has restarted itself is no longer among those that end here: it goes on to where it stops next.
    get!(active, thread::PLACE).i32_const(thread::NOWHERE as i32).i32_ne().return_();
    c.end(); // stays
    c.i32_const(0).return_();
    c.end(); // host
    c.i32_const(-1);
    c.end();
    f
}

/// So many functions are called from one place at the most: the compiler's memory grows faster than such a function.
const GROUP: usize = 64;

/// Calls one of `functions`, all of a script's type, with the values of `args`: that of number `which`, a value that
/// `which` leaves. Then puts what it returns into `r` and leaves `out` blocks more.
fn choose(c: &mut InstructionSink, functions: &[u32], which: impl Fn(&mut InstructionSink), args: impl Fn(&mut InstructionSink), r: u32, out: u32) {
    let last = functions.len().saturating_sub(1) as u32;
    for _ in functions {
        c.block(EMPTY);
    }
    which(c);
    c.br_table((0..last).collect::<Vec<_>>(), last);
    for (i, function) in functions.iter().enumerate() {
        c.end();
        args(c);
        c.call(*function).local_set(r);
        c.br(last - i as u32 + out);
    }
}

/// `(leaf_func, target, frame)`: calls one of a part of the functions, which begins at `first`.
fn part(first: usize, functions: &[u32]) -> Function {
    let mut f = Function::new([(1, ValType::I32)]);
    let mut c = f.instructions();
    c.block(EMPTY);
    choose(&mut c, functions, |c| _ = c.local_get(0).i32_const(first as i32).i32_sub(), |c| _ = c.local_get(1).local_get(2), 3, 0);
    c.end();
    c.local_get(3);
    c.end();
    f
}

/// Calls function `leaf_func` of all that can stop with what `args` leaves, and puts what it returns into `r`. One that ends by
/// an exception runs what the caller puts next; any other leaves the block around that.
fn dispatch(c: &mut InstructionSink, at: Places, numbers: &Numbers, lazy: Option<Lazy>, leaf_func: u32, args: impl Fn(&mut InstructionSink), r: u32) {
    // As the compiler's `run` does: this turn has not come to a block without screen refresh yet.
    c.i32_const(at.io as i32).i32_const(0).i32_store(arg(crate::host::io::WARP_CLOCK, 2));
    c.block(EMPTY); // caught
    c.try_table(EMPTY, [Catch::One { tag: 0, label: 0 }]);
    if let Some(Lazy { need, need_type, script_type }) = lazy {
        c.local_get(leaf_func).table_get(0).ref_is_null().if_(EMPTY);
        c.local_get(leaf_func).i32_const(need as i32).call_indirect(0, need_type);
        c.end();
        args(c);
        c.local_get(leaf_func).call_indirect(0, script_type).local_set(r).br(2);
    } else if numbers.parts == 0 {
        choose(c, &numbers.all(), |c| _ = c.local_get(leaf_func), args, r, 2);
    } else {
        let parts: Vec<u32> = (0..numbers.parts).map(|i| numbers.part(i)).collect();
        let which = |c: &mut InstructionSink| _ = c.local_get(leaf_func).i32_const(GROUP.ilog2() as i32).i32_shr_u();
        choose(c, &parts, which, |c| { c.local_get(leaf_func); args(c); }, r, 2);
    }
    c.end();
    c.end(); // caught
}

/// As `dispatch` for a thread. A script that ends itself from inside a custom block leaves `leaf` as `frame`, as if it had
/// come to its end.
fn call_any(c: &mut InstructionSink, at: Places, numbers: &Numbers, lazy: Option<Lazy>, [p, leaf, leaf_func, r]: [u32; 4]) {
    c.block(EMPTY); // out
    dispatch(c, at, numbers, lazy, leaf_func, |c| _ = c.local_get(p).i32_load(arg(thread::TARGET, 2)).local_get(leaf), r);
    c.i32_const(0).local_set(r);
    c.local_get(p).i32_load(arg(thread::FRAME, 2)).local_set(leaf);
    c.end(); // out
}

/// `run(script, target, frame)`, in place of the compiler's own, which needs a table of all scripts. Each function in a table
/// costs a second one, by which the host could call it.
fn run(at: Places, numbers: &Numbers, lazy: Option<Lazy>) -> Function {
    let mut f = Function::new([(1, ValType::I32)]);
    let mut c = f.instructions();
    c.block(EMPTY);
    dispatch(&mut c, at, numbers, lazy, 0, |c| _ = c.local_get(1).local_get(2), 3);
    c.i32_const(0).local_set(3);
    c.end();
    c.local_get(3);
    c.end();
    f
}

/// What `pass` does between two turns of the only thread there is, right in its script: leaves 1 if the next turn has begun,
/// and 0 if the script has to come back.
fn turn(c: &mut InstructionSink, at: Places, numbers: &Numbers) {
    let base = at.ctl as i32;
    let load = |c: &mut InstructionSink, word: u32| _ = c.i32_const(base).i32_load(arg(word, 2));
    let of_thread = |c: &mut InstructionSink, word: u32| { load(c, ctl::ACTIVE); c.i32_load(arg(word, 2)); };
    picture(c, at, numbers);
    load(c, ctl::DETACHED);
    c.i32_or();
    load(c, ctl::LEN);
    c.i32_const(1).i32_xor().i32_or();
    // Nobody has stopped it or started it anew.
    of_thread(c, thread::STATE);
    c.i32_or();
    of_thread(c, thread::PLACE);
    c.i32_or().i32_eqz();
    if at.clock == Source::Recorded {
        load(c, ctl::PASSES);
        c.i32_const(1).i32_add();
        load(c, ctl::LIMIT);
        c.i32_ne();
    } else {
        if at.clock == Source::Memory { clock(c, at.ctl + ctl::NOW) } else { _ = c.call(numbers.now) }
        c.i32_const(base).f64_load(arg(ctl::UNTIL, 3)).f64_lt();
    }
    c.i32_and().if_(BlockType::Result(ValType::I32));
    c.i32_const(base).i32_const(0).i32_store(arg(ctl::FIRST, 2));
    c.i32_const(base);
    load(c, ctl::PASSES);
    c.i32_const(1).i32_add().i32_store(arg(ctl::PASSES, 2));
    load(c, ctl::ACTIVE);
    c.i32_const(0).i32_store(arg(thread::STREAK, 2));
    c.i32_const(at.io as i32).i32_const(0).i32_store(arg(crate::host::io::WARP_CLOCK, 2));
    c.i32_const(1).else_().i32_const(0).end();
}

/// As `ahead::forget`.
fn forget(c: &mut InstructionSink, at: Places) { c.i32_const(at.look as i32).i32_const(0).i32_store(arg(crate::ahead::look::VALID, 2)); }

/// Leaves 0 unless the picture has changed and the host has to know.
fn picture(c: &mut InstructionSink, at: Places, numbers: &Numbers) {
    use crate::host::{cmd, io};
    c.i32_const(at.io as i32).i32_load(arg(io::REDRAW, 2));
    for word in [cmd::LINES, cmd::STAMPS, cmd::RUNS, cmd::CLEARED, cmd::ANY_DIRTY] {
        c.i32_const(at.cmd as i32).i32_load(arg(word, 2)).i32_or();
    }
    c.if_(BlockType::Result(ValType::I32)).i32_const(at.cmd as i32).call(numbers.changed()).else_().i32_const(0).end();
}

/// `changed(cmd)`: something has marked the picture as changed; is it news, and one that can be seen? As `host::sync_redraw`, which
/// takes far longer than a short pass, often only to find that a hidden sprite has moved or that there is a new picture already.
fn changed(at: Places) -> Function {
    use crate::host::{at as target, cmd, io};
    let (cmds, body, t) = (0, 1, 2);
    let mut f = Function::new([(2, ValType::I32)]);
    let mut c = f.instructions();
    let follows = |c: &mut InstructionSink| _ = c.i32_const(at.ctl as i32).i32_load(arg(ctl::FOLLOWS, 2));
    c.i32_const(at.io as i32).i32_load(arg(io::REDRAW, 2)).if_(EMPTY);
    follows(&mut c);
    c.i32_const(follows::PASSES as i32).i32_ne().return_();
    c.end();
    follows(&mut c);
    c.i32_const(follows::BUBBLES as i32).i32_eq();
    for word in [cmd::LINES, cmd::STAMPS, cmd::RUNS, cmd::CLEARED] {
        c.local_get(cmds).i32_load(arg(word, 2)).i32_or();
    }
    c.if_(EMPTY).i32_const(1).return_().end();
    // The rest is about sprites.
    c.i32_const(at.ctl as i32).i32_load(arg(ctl::FRONT, 2)).local_set(body);
    c.block(EMPTY).loop_(EMPTY);
    c.local_get(body).i32_eqz().br_if(1);
    c.local_get(body).i32_load(arg(body::TARGET, 2)).local_tee(t).i32_load(arg(target::DIRTY, 2)).if_(EMPTY);
    c.local_get(t).i32_load(arg(target::VISIBLE, 2)).local_get(t).i32_load(arg(target::IS_STAGE, 2)).i32_or();
    c.if_(EMPTY).i32_const(1).return_().end();
    c.end();
    c.local_get(body).i32_load(arg(body::BEHIND, 2)).local_set(body);
    c.br(0).end().end();
    // It is set again when one of the hidden ones is shown.
    c.local_get(cmds).i32_const(0).i32_store(arg(cmd::ANY_DIRTY, 2));
    c.i32_const(0);
    c.end();
    f
}

/// The passes over all threads. Goes on by itself while nothing needs the host: no picture to draw, no thread
/// that leaves something behind, and `end` not reached. `resume`: goes on in the middle of a pass, after `ctl::NEXT`.
fn pass(at: Places, numbers: &Numbers, lazy: Option<Lazy>) -> Function {
    let [end, resume] = [0, 1];
    let [i, p, s, r, active, idle, over, clean, w, q, k, e, list, turn, same] = std::array::from_fn(|n| n as u32 + 2);
    let [leaf, leaf_func, time, last] = [17, 18, 19, 20];
    let mut f = Function::new([(17, ValType::I32), (2, ValType::F64)]);
    let mut c = f.instructions();
    let base = at.ctl as i32;
    macro_rules! ctl { ($word:ident) => { c.i32_const(base).i32_load(arg(ctl::$word, 2)) }; }
    macro_rules! get { ($of:ident, $word:ident) => { c.local_get($of).i32_load(arg(thread::$word, 2)) }; }
    let time_now = |c: &mut InstructionSink| match at.clock {
        Source::Memory => clock(c, at.ctl + ctl::NOW),
        _ => _ = c.call(numbers.now),
    };
    // Labels are counted from the inside; the comments name them.

    c.i32_const(base).local_get(end).f64_store(arg(ctl::UNTIL, 3));
    c.local_get(resume).if_(EMPTY);
    for (local, word) in [(i, ctl::NEXT), (active, ctl::RUNNING), (idle, ctl::IDLE), (over, ctl::OVER)] {
        c.i32_const(base).i32_load(arg(word, 2)).local_set(local);
    }
    c.end();
    c.loop_(EMPTY); // passes
    c.block(EMPTY); // pass
    c.loop_(EMPTY); // next
    c.local_get(i);
    ctl!(LEN).i32_ge_u().br_if(1); // pass
    ctl!(LIST).local_get(i).i32_const(2).i32_shl().i32_add().i32_load(arg(0, 2)).local_set(p);
    c.local_get(i).i32_const(1).i32_add().local_set(i);
    c.local_get(p).i32_eqz().if_(EMPTY);
    c.i32_const(1).local_set(over).br(1); // next
    c.end();
    get!(p, STATE).local_set(s);
    c.block(EMPTY); // run
    c.local_get(s).i32_eqz().br_if(0); // run
    c.local_get(s).i32_const(state::PARKED as i32).i32_eq().if_(EMPTY);
    {
        get!(p, WATCH).local_set(w);
        c.local_get(w).local_get(clean).i32_ne().if_(EMPTY);
        {
            // Are its words as they were?
            c.local_get(w).i32_const(watch::LIST as i32).i32_add().local_set(q);
            c.local_get(q).local_get(w).i32_load(arg(watch::LEN, 2)).i32_const(4).i32_shl().i32_add().local_set(e);
            c.block(EMPTY); // same
            c.block(EMPTY); // not
            ctl!(FIRST).local_get(w).i32_load(arg(watch::BRIEF, 2)).i32_and().br_if(0); // not
            c.loop_(EMPTY);
            c.local_get(q).local_get(e).i32_eq().br_if(2); // same
            c.local_get(q).i32_load(arg(0, 2)).i64_load(arg(0, 3)).local_get(q).i64_load(arg(8, 3)).i64_eq().if_(EMPTY);
            c.local_get(q).i32_const(16).i32_add().local_set(q).br(1);
            c.end();
            c.end();
            c.end(); // not
            c.local_get(p).i32_const(state::RUNNING as i32).i32_store(arg(thread::STATE, 2));
            c.local_get(p).i32_const(0).i32_store(arg(thread::STREAK, 2));
            c.i32_const(base);
            ctl!(EPOCH).i32_const(1).i32_add().i32_store(arg(ctl::EPOCH, 2));
            c.br(3); // run
            c.end();
            c.local_get(w).local_set(clean);
        }
        c.end();
        // All that follow and wait for the same go the same way.
        get!(p, RUN_EPOCH);
        ctl!(EPOCH).i32_ne().if_(EMPTY);
        {
            c.i32_const(1).local_set(k);
            ctl!(LIST).local_get(i).i32_const(2).i32_shl().i32_add().local_set(q);
            ctl!(LIST);
            ctl!(LEN).i32_const(2).i32_shl().i32_add().local_set(e);
            c.block(EMPTY); // different
            c.loop_(EMPTY);
            c.local_get(q).local_get(e).i32_ge_u().br_if(1);
            c.local_get(q).i32_load(arg(0, 2)).local_tee(s).i32_eqz().br_if(1);
            get!(s, STATE).i32_const(state::PARKED as i32).i32_ne().br_if(1);
            get!(s, WATCH).local_get(w).i32_ne().br_if(1);
            c.local_get(q).i32_const(4).i32_add().local_set(q);
            c.local_get(k).i32_const(1).i32_add().local_set(k);
            c.br(0);
            c.end();
            c.end();
            c.local_get(p).local_get(k).i32_store(arg(thread::RUN, 2));
            c.local_get(p);
            ctl!(EPOCH).i32_store(arg(thread::RUN_EPOCH, 2));
        }
        c.end();
        get!(p, RUN).local_set(k);
        c.local_get(i).local_get(k).i32_add().i32_const(1).i32_sub().local_set(i);
        c.local_get(active).local_get(k).i32_add().local_set(active);
        c.local_get(idle).local_get(k).i32_add().local_set(idle);
        c.br(2); // next
    }
    c.end();
    c.local_get(s).i32_const(state::WAITING as i32).i32_eq().if_(EMPTY);
    ctl!(FIRST).i32_eqz().br_if(2); // next
    c.local_get(p).i32_const(state::RUNNING as i32).i32_store(arg(thread::STATE, 2));
    c.br(1); // run
    c.end();
    c.i32_const(1).local_set(over).br(1); // next
    c.end(); // run

    c.i32_const(base).local_get(i).i32_store(arg(ctl::NEXT, 2));
    c.i32_const(base).local_get(p).i32_store(arg(ctl::ACTIVE, 2));
    c.loop_(EMPTY); // alone
    get!(p, LEAF).local_set(leaf);
    get!(p, LEAF_FUNC).local_set(leaf_func);
    if at.clock != Source::Host {
        c.i32_const(base);
        ctl!(LEN).i32_const(1).i32_xor();
        get!(p, PLACE).i32_or().i32_eqz().i32_store(arg(ctl::ALONE, 2));
    }
    c.loop_(EMPTY); // whole
    call_any(&mut c, at, numbers, lazy, [p, leaf, leaf_func, r]);
    c.local_get(r).if_(EMPTY);
    {
        // It stopped: go on where it did. A block that calls itself stops with the frame for the call ready, but `enter`
        // has not been there yet and the function is missing: it is the caller that goes on.
        c.loop_(EMPTY);
        c.local_get(leaf).i32_load(arg(4, 2)).local_tee(q).if_(EMPTY);
        c.local_get(q).i32_load(arg(12, 2)).if_(EMPTY);
        c.local_get(q).local_set(leaf);
        c.local_get(p).local_get(leaf).i32_store(arg(thread::LEAF, 2));
        c.local_get(p).local_get(leaf).i32_load(arg(12, 2)).i32_store(arg(thread::LEAF_FUNC, 2));
        c.br(2);
        c.end();
        c.end();
        c.end();
    }
    c.else_();
    get!(p, FRAME).local_tee(q).local_get(leaf).i32_ne().if_(EMPTY);
    {
        // A custom block is over, and the script goes on after it at once.
        c.local_get(leaf).i32_const(-1).i32_store(arg(0, 2));
        c.local_get(q).local_set(leaf);
        get!(p, FUNC).local_set(leaf_func);
        c.local_get(p).local_get(leaf).i32_store(arg(thread::LEAF, 2));
        c.local_get(p).local_get(leaf_func).i32_store(arg(thread::LEAF_FUNC, 2));
        c.br(2); // whole
    }
    c.end();
    c.end();
    c.end();
    c.i32_const(0).local_set(clean);
    get!(p, STATE).local_tee(s).local_get(r).i32_const(1).i32_xor().i32_or().i32_eqz().if_(EMPTY);
    c.local_get(p).i32_const(0).i32_store(arg(thread::STREAK, 2));
    if at.clock != Source::Host {
        // The only one there is: no need to look for the next, as long as another pass follows. One that has restarted
        // itself is no longer in the list.
        ctl!(LEN).i32_const(1).i32_xor();
        get!(p, PLACE).i32_or().i32_eqz().if_(EMPTY);
        picture(&mut c, at, numbers);
        ctl!(DETACHED).i32_or().i32_eqz();
        if at.clock == Source::Recorded {
            ctl!(PASSES).i32_const(1).i32_add();
            ctl!(LIMIT).i32_ne();
        } else {
            time_now(&mut c);
            c.local_get(end).f64_lt();
        }
        c.i32_and().if_(EMPTY);
        c.i32_const(base).i32_const(0).i32_store(arg(ctl::FIRST, 2));
        c.i32_const(base);
        ctl!(PASSES).i32_const(1).i32_add().i32_store(arg(ctl::PASSES, 2));
        c.br(3); // alone
        c.end();
        c.end();
    }
    c.local_get(active).i32_const(1).i32_add().local_set(active);
    c.br(2); // next
    c.end();
    c.end(); // alone
    let leave = |c: &mut InstructionSink, code: i32| {
        for (local, word) in [(active, ctl::RUNNING), (idle, ctl::IDLE), (over, ctl::OVER), (p, ctl::SUBJECT)] {
            c.i32_const(base).local_get(local).i32_store(arg(word, 2));
        }
        c.i32_const(base).i32_const(0).i32_store(arg(ctl::ACTIVE, 2));
    c.i32_const(base).i32_const(0).i32_store(arg(ctl::ALONE, 2));
        c.i32_const(code).return_();
    };
    c.local_get(s).i32_eqz().if_(EMPTY); // nobody stopped it meanwhile
    {
        // 3, or 4 when the compiler knows which variables the thread waits for; `watch.rs` finds that out itself.
        c.local_get(r).i32_const(3).i32_ge_s().if_(EMPTY);
        c.local_get(active).i32_const(1).i32_add().local_set(active);
        c.local_get(idle).i32_const(1).i32_add().local_set(idle);
        c.local_get(p);
        get!(p, STREAK).i32_const(1).i32_add().local_tee(k).i32_store(arg(thread::STREAK, 2));
        c.local_get(k);
        get!(p, PATIENCE).i32_lt_u().br_if(2); // next
        leave(&mut c, exit::PARK);
        c.end();
        c.local_get(r).i32_const(2).i32_eq().if_(EMPTY);
        c.local_get(p).i32_const(state::WAITING as i32).i32_store(arg(thread::STATE, 2));
        // It may have changed something on its way there, so one that stood still before may not do so again.
        c.i32_const(1).local_set(over);
        c.br(2); // next
        c.end();
        c.local_get(p).i32_const(state::DONE as i32).i32_store(arg(thread::STATE, 2));
    }
    c.end();
    c.i32_const(1).local_set(over);
    get!(p, HANDLE).if_(EMPTY);
    leave(&mut c, exit::CLEAN);
    c.end();
    get!(p, FRAME).local_tee(q).i32_eqz().br_if(0); // next
    c.local_get(q).i32_load(arg(4, 2)).if_(EMPTY);
    leave(&mut c, exit::CLEAN);
    c.end();
    rewind(&mut c, p, q, e);
    c.br(0); // next
    c.end();
    c.end(); // pass

    c.i32_const(base).i32_const(0).i32_store(arg(ctl::ACTIVE, 2));
    c.i32_const(base).i32_const(0).i32_store(arg(ctl::ALONE, 2));
    c.i32_const(base).i32_const(0).i32_store(arg(ctl::FIRST, 2));
    c.i32_const(base);
    ctl!(PASSES).i32_const(1).i32_add().i32_store(arg(ctl::PASSES, 2));
    // Where every thread that is not waiting stopped where it had stopped before, neither the time, the input nor any
    // variable is different in the next pass, so it would go the same way. scratch-vm repeats it until the time for
    // this frame has run out.
    c.local_get(active).i32_eqz();
    c.local_get(over);
    ctl!(AGAIN).i32_or().i32_eqz().local_get(active).local_get(idle).i32_eq().i32_and().i32_or().local_set(r);
    c.i32_const(base).i32_const(0).i32_store(arg(ctl::AGAIN, 2));
    ctl!(DETACHED).if_(EMPTY);
    c.local_get(r).return_();
    c.end();
    c.local_get(over).if_(EMPTY);
    {
        // Takes out those that are over.
        ctl!(LIST).local_tee(list).local_set(q);
        c.local_get(q);
        ctl!(LEN).i32_const(2).i32_shl().i32_add().local_set(e);
        c.i32_const(0).local_set(k);
        c.block(EMPTY); // all
        c.loop_(EMPTY); // one
        c.local_get(q).local_get(e).i32_eq().br_if(1); // all
        c.local_get(q).i32_load(arg(0, 2)).local_set(p);
        c.local_get(q).i32_const(4).i32_add().local_set(q);
        c.local_get(p).i32_eqz().br_if(0); // one
        get!(p, STATE).i32_const(state::DONE as i32).i32_eq().if_(EMPTY);
        c.local_get(p).i32_const(-1).i32_store(arg(thread::PLACE, 2));
        c.local_get(p);
        get!(p, GENERATION).i32_const(1).i32_add().i32_store(arg(thread::GENERATION, 2));
        c.br(1); // one
        c.end();
        c.local_get(p).local_get(k).i32_store(arg(thread::PLACE, 2));
        c.local_get(list).local_get(k).i32_const(2).i32_shl().i32_add().local_get(p).i32_store(arg(0, 2));
        c.local_get(k).i32_const(1).i32_add().local_set(k);
        c.br(0); // one
        c.end();
        c.end();
        c.i32_const(base).local_get(k).i32_store(arg(ctl::LEN, 2));
    }
    c.end();
    c.local_get(r).if_(EMPTY);
    c.i32_const(exit::REST).return_();
    c.end();
    picture(&mut c, at, numbers);
    ctl!(LEN).i32_eqz().i32_or().if_(EMPTY);
    c.i32_const(exit::LOOK).return_();
    c.end();
    for local in [i, active, idle, over, clean] {
        c.i32_const(0).local_set(local);
    }
    if at.clock == Source::Recorded {
        ctl!(PASSES);
        ctl!(LIMIT).i32_ne().br_if(0); // passes
    } else if at.clock != Source::Host {
        time_now(&mut c);
        c.local_get(end).f64_lt().br_if(0); // passes
    } else {
        // Asking the host for the time takes longer than a short pass. Once eight in a row ended in the same
        // millisecond, only every eighth looks, and all do again when eight took two milliseconds or more.
        c.local_get(turn).i32_const(1).i32_add().local_tee(turn).i32_const(7).i32_and().i32_const(0).i32_ne();
        c.local_get(same).i32_const(8).i32_ge_s().i32_and().br_if(0); // passes
        c.call(numbers.now).local_set(time);
        c.local_get(same).i32_const(1).i32_add();
        c.local_get(same).i32_const(0);
        c.local_get(same).i32_const(8).i32_ge_s().local_get(time).local_get(last).f64_sub().f64_const(2.0.into()).f64_lt().i32_and().select();
        c.local_get(time).local_get(last).f64_eq().select().local_set(same);
        c.local_get(time).local_tee(last).local_get(end).f64_lt().br_if(0); // passes
    }
    c.end(); // passes
    c.i32_const(exit::LOOK);
    c.end();
    f
}
