//! What the native host adds to a project's module before it is compiled: the loop that runs the scripts, so that
//! going from one script to the next does not leave compiled code, and the clock as a word in memory.
//!
//! `pass` is `Sequencer.stepThreads` over the table of threads that `scheduler.rs` keeps in the runtime's memory;
//! that file has the rules and does everything that is not needed at each step. The scripts themselves are not
//! changed, but for two things that mean the same: reading the clock is a load of the word that `tick.rs` keeps
//! right, and `throw` in a script itself, which ends the script by way of `run`, is a plain return.

use anyhow::{Context, Result, bail};
use std::collections::HashSet;
use wasm_encoder::{BlockType, Encode, Function, InstructionSink, MemArg, MemArgTarget, ValType};
use wasmparser::{BinaryReader, ElementItems, ElementSectionReader, ExternalKind, FunctionBody, ImportSectionReader, Operator, TypeRef};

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
    pub const END: u32 = 64;
}

/// Offsets in a thread, `scheduler::Record`.
pub mod thread {
    pub const FUNC: u32 = 0;
    pub const TARGET: u32 = 4;
    pub const FRAME: u32 = 8;
    pub const STATE: u32 = 12;
    pub const GENERATION: u32 = 16;
    pub const PLACE: u32 = 20;
    pub const WORDS: u32 = 24;
    pub const WATCH: u32 = 28;
    pub const STREAK: u32 = 32;
    pub const RUN: u32 = 36;
    pub const RUN_EPOCH: u32 = 40;
    pub const HANDLE: u32 = 44;
    pub const PATIENCE: u32 = 48;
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
    /// `ctl::NOW` and `ctl::DAYS` are kept right while scripts run.
    pub clock: bool,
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

/// One more item at the end of a section that is a list. Returns its number.
fn append(data: &[u8], item: &[u8]) -> Result<(Vec<u8>, u32)> {
    let mut pos = 0;
    let count = read_leb(data, &mut pos)?;
    let mut out = Vec::with_capacity(data.len() + item.len() + 4);
    (count + 1).encode(&mut out);
    out.extend_from_slice(&data[pos..]);
    out.extend_from_slice(item);
    Ok((out, count))
}

/// The module with `pass(end: f64, many: i32, resume: i32) -> i32` in it.
pub fn inject(module: &[u8], at: Places) -> Result<Vec<u8>> {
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

    let (mut imports, mut now, mut days) = (0u32, None, None);
    if let Some(data) = find(2) {
        for import in ImportSectionReader::new(BinaryReader::new(data, 0))?.into_imports() {
            let import = import?;
            if let TypeRef::Func(_) = import.ty {
                match (import.module, import.name) {
                    ("h", "now") => now = Some(imports),
                    ("h", "days") => days = Some(imports),
                    _ => {}
                }
                imports += 1;
            }
        }
    }
    let mut run = None;
    if let Some(data) = find(7) {
        for export in wasmparser::ExportSectionReader::new(BinaryReader::new(data, 0))? {
            let export = export?;
            if export.name == "run" && export.kind == ExternalKind::Func {
                run = Some(export.index);
            }
        }
    }
    let run = run.context("the project's module exports no run")?;
    let now = now.context("the project's module does not know the time")?;
    let mut scripts = HashSet::new();
    if let Some(data) = find(9) {
        for element in ElementSectionReader::new(BinaryReader::new(data, 0))? {
            if let ElementItems::Functions(list) = element?.items {
                for f in list {
                    scripts.insert(f?);
                }
            }
        }
    }

    let count = |id| find(id).map_or(Ok(0), |data| read_leb(data, &mut 0));
    let (type_index, index) = (count(1)?, imports + count(3)?);
    let mut out = module[..8].to_vec();
    for &(id, data) in &sections {
        let new = match id {
            // (f64, i32, i32) -> i32
            1 => append(data, &[0x60, 3, 0x7C, 0x7F, 0x7F, 1, 0x7F])?.0,
            3 => append(data, &{
                let mut v = Vec::new();
                type_index.encode(&mut v);
                v
            })?
            .0,
            7 => append(data, &{
                let mut v = Vec::new();
                "pass".encode(&mut v);
                v.push(0);
                index.encode(&mut v);
                v
            })?
            .0,
            10 => {
                let mut pos = 0;
                let count = read_leb(data, &mut pos)?;
                let mut out = Vec::with_capacity(data.len() + 1024);
                (count + 1).encode(&mut out);
                for i in 0..count {
                    let size = read_leb(data, &mut pos)? as usize;
                    let body = &data[pos..pos + size];
                    pos += size;
                    match rewrite(body, scripts.contains(&(imports + i)), at, now, days)? {
                        Some(new) => new.as_slice().encode(&mut out),
                        None => body.encode(&mut out),
                    }
                }
                pass(at, run, now).encode(&mut out);
                out
            }
            _ => data.to_vec(),
        };
        section(&mut out, id, &new);
    }
    Ok(out)
}

fn arg(offset: u32, align: u32) -> MemArg { MemArg { offset: offset as u64, align, target: MemArgTarget::Memory(0), ordering: None } }

/// Loads one of the words of the clock. Atomic, because it changes behind the back of the compiled code: a plain load
/// could be taken out of a loop that waits for it to change.
fn clock(s: &mut InstructionSink, at: u32) { s.i32_const(at as i32).i64_atomic_load(arg(0, 3)).f64_reinterpret_i64(); }

/// `None`: nothing to change.
fn rewrite(body: &[u8], script: bool, at: Places, now: u32, days: Option<u32>) -> Result<Option<Vec<u8>>> {
    let call = |index: u32| {
        let mut v = vec![0x10];
        index.encode(&mut v);
        v
    };
    let has = |bytes: &[u8]| body.windows(bytes.len()).any(|w| w == bytes);
    let reads = at.clock && (has(&call(now)) || days.is_some_and(|d| has(&call(d))));
    if !reads && !(script && has(&[0x08, 0x00])) {
        return Ok(None);
    }
    let mut reader = FunctionBody::new(BinaryReader::new(body, 0)).get_operators_reader()?;
    let (mut out, mut copied) = (Vec::with_capacity(body.len() + 64), 0);
    // `run` catches what no `try` in the script itself does.
    let mut caught = false;
    while !reader.eof() {
        let start = reader.original_position();
        let mut new = Vec::new();
        match reader.read()? {
            Operator::Call { function_index } if at.clock && function_index == now => clock(&mut InstructionSink::new(&mut new), at.ctl + ctl::NOW),
            Operator::Call { function_index } if at.clock && Some(function_index) == days => clock(&mut InstructionSink::new(&mut new), at.ctl + ctl::DAYS),
            Operator::Try { .. } | Operator::TryTable { .. } => caught = true,
            Operator::Throw { tag_index: 0 } if script && !caught => {
                InstructionSink::new(&mut new).i32_const(0).return_();
            }
            _ => {}
        }
        if !new.is_empty() {
            out.extend_from_slice(&body[copied..start]);
            out.extend_from_slice(&new);
            copied = reader.original_position();
        }
    }
    out.extend_from_slice(&body[copied..]);
    Ok(Some(out))
}

/// The passes over all threads. Goes on by itself while nothing needs the host: no picture to draw, no thread
/// that leaves something behind, and `end` not reached. `many`: whether more than one pass may run.
/// `resume`: goes on in the middle of a pass, after `ctl::NEXT`.
fn pass(at: Places, run: u32, now: u32) -> Function {
    const EMPTY: BlockType = BlockType::Empty;
    let [end, many, resume] = [0, 1, 2];
    let [i, p, s, r, active, idle, over, clean, w, q, k, e, list, turn, same] = std::array::from_fn(|n| n as u32 + 3);
    let [time, last] = [18, 19];
    let mut f = Function::new([(15, ValType::I32), (2, ValType::F64)]);
    let mut c = f.instructions();
    let base = at.ctl as i32;
    macro_rules! ctl { ($word:ident) => { c.i32_const(base).i32_load(arg(ctl::$word, 2)) }; }
    macro_rules! get { ($of:ident, $word:ident) => { c.local_get($of).i32_load(arg(thread::$word, 2)) }; }
    // Labels are counted from the inside; the comments name them.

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
            c.local_get(w).i32_const(8).i32_add().local_set(q);
            c.local_get(q).local_get(w).i32_load(arg(0, 2)).i32_const(4).i32_shl().i32_add().local_set(e);
            c.block(EMPTY); // same
            c.loop_(EMPTY);
            c.local_get(q).local_get(e).i32_eq().br_if(1); // same
            c.local_get(q).i32_load(arg(0, 2)).i64_load(arg(0, 0)).local_get(q).i64_load(arg(8, 3)).i64_eq().if_(EMPTY);
            c.local_get(q).i32_const(16).i32_add().local_set(q).br(1);
            c.end();
            c.end();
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
    get!(p, FUNC);
    get!(p, TARGET);
    get!(p, FRAME).call(run).local_set(r);
    c.i32_const(base).i32_const(0).i32_store(arg(ctl::ACTIVE, 2));
    c.i32_const(0).local_set(clean);
    get!(p, STATE).local_tee(s).local_get(r).i32_const(1).i32_xor().i32_or().i32_eqz().if_(EMPTY);
    c.local_get(active).i32_const(1).i32_add().local_set(active);
    c.local_get(p).i32_const(0).i32_store(arg(thread::STREAK, 2));
    c.br(1); // next
    c.end();
    let leave = |c: &mut InstructionSink, code: i32| {
        for (local, word) in [(active, ctl::RUNNING), (idle, ctl::IDLE), (over, ctl::OVER), (p, ctl::SUBJECT)] {
            c.i32_const(base).local_get(local).i32_store(arg(word, 2));
        }
        c.i32_const(code).return_();
    };
    c.local_get(s).i32_eqz().if_(EMPTY); // nobody stopped it meanwhile
    {
        c.local_get(r).i32_const(3).i32_eq().if_(EMPTY);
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
    c.local_get(q);
    get!(p, WORDS).i32_const(3).i32_shl().i32_add().local_set(e);
    c.loop_(EMPTY);
    c.local_get(q).i64_const(0).i64_store(arg(0, 3));
    c.local_get(q).i32_const(8).i32_add().local_tee(q).local_get(e).i32_ne().br_if(0);
    c.end();
    c.br(0); // next
    c.end();
    c.end(); // pass

    c.i32_const(base).i32_const(0).i32_store(arg(ctl::FIRST, 2));
    c.i32_const(base);
    ctl!(PASSES).i32_const(1).i32_add().i32_store(arg(ctl::PASSES, 2));
    // Where every thread that is not waiting stopped where it had stopped before, neither the time, the input nor any
    // variable is different in the next pass, so it would go the same way. scratch-vm repeats it until the time for
    // this frame has run out.
    c.local_get(active).i32_eqz();
    c.local_get(over).i32_eqz().local_get(active).local_get(idle).i32_eq().i32_and().i32_or().local_set(r);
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
    c.local_get(many).i32_eqz().if_(EMPTY);
    c.i32_const(exit::LOOK).return_();
    c.end();
    // A picture that has changed, or may have.
    use crate::host::{cmd, io};
    c.i32_const(at.io as i32).i32_load(arg(io::REDRAW, 2));
    for word in [cmd::LINES, cmd::STAMPS, cmd::RUNS, cmd::CLEARED, cmd::ANY_DIRTY] {
        c.i32_const(at.cmd as i32).i32_load(arg(word, 2)).i32_or();
    }
    ctl!(LEN).i32_eqz().i32_or().if_(EMPTY);
    c.i32_const(exit::LOOK).return_();
    c.end();
    for local in [i, active, idle, over, clean] {
        c.i32_const(0).local_set(local);
    }
    if at.clock {
        clock(&mut c, at.ctl + ctl::NOW);
        c.local_get(end).f64_lt().br_if(0); // passes
    } else {
        // Asking the host for the time takes longer than a short pass. Once eight in a row ended in the same
        // millisecond, only every eighth looks, and all do again when eight took two milliseconds or more.
        c.local_get(turn).i32_const(1).i32_add().local_tee(turn).i32_const(7).i32_and().i32_const(0).i32_ne();
        c.local_get(same).i32_const(8).i32_ge_s().i32_and().br_if(0); // passes
        c.call(now).local_set(time);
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
