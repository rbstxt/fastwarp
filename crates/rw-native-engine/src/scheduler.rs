// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this file,
// You can obtain one at https://mozilla.org/MPL/2.0/.
//
// Ported from TurboWarp/scratch-vm src/engine/sequencer.js and the thread
// lifecycle parts of src/engine/runtime.js, by way of engine/web/host/scheduler.js.
// Ordering, restarting, yielding, work time, redraw, clone and stop rules follow those files.

//! Threads: which script runs when.
//!
//! The table of threads lies in the runtime's memory, where `pass` (`inject.rs`) goes through it without leaving
//! compiled code. A script of a sprite or clone keeps its record, and with it its frame, from one start to the
//! next; what tells one thread from the one before is the record's generation. Only when a script starts anew
//! while its old thread still has something to do, such as when it restarts itself, does it get another record.

use crate::host::{Cx, Host, TargetId, from_front, io, mem, split, sync_redraw, target_at, update_msecs};
use crate::inject::{self, body, ctl, exit, receivers, state, thread::{LEFT_BEHIND, NOWHERE}, waited};
use crate::values::{Mem, MemMut};
use crate::watch::{self, Watcher};
use std::collections::HashSet;
use wasmtime::{AsContextMut, Result};

/// One start of a script: the address of its record, and the generation that it was.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ThreadId {
    record: u32,
    generation: u32,
}

impl ThreadId {
    /// Both are starts of one script in one sprite or clone.
    pub fn same_record(self, other: ThreadId) -> bool { self.record == other.record }
}

/// A thread in the runtime's memory. `inject::thread` has the offsets.
#[repr(C)]
struct Record {
    func: i32,
    target: u32,
    frame: u32,
    state: u32,
    generation: u32,
    /// In the list, or `NOWHERE` or `LEFT_BEHIND`.
    place: u32,
    /// The innermost frame of the custom blocks that it is in, or its own, and the function to go on with.
    leaf: u32,
    leaf_func: i32,
    /// How often in a row it stopped where it had stopped before.
    streak: u32,
    /// How long such a streak has to be for the host to look into it.
    patience: u32,
    /// What it waited for last, if that is one of the host's things.
    handle: i32,
    /// Size of the frame in 8 bytes.
    words: u32,
    watch: u32,
    run: u32,
    run_epoch: u32,
    /// Memory for the threads that it waits for.
    waited: u32,
    script: u32,
    /// In which pass it was parked last.
    parked: u32,
    spare: [u32; 2],
}

const SIZE: u32 = size_of::<Record>() as u32;
/// Passes that a thread has to have waited in vain before it is looked into; the least and the most.
const PATIENCE: u32 = 8;
const MOST_PATIENCE: u32 = 1024;

impl Record {
    /// A new thread of the same script, that begins with an empty frame.
    #[inline]
    fn begin(&mut self, place: u32) { (self.state, self.place, self.streak) = (state::RUNNING, place, 0); }
}

#[inline]
fn record(m: &mut [u8], at: u32) -> &mut Record {
    let bytes = &mut m[at as usize..][..SIZE as usize];
    debug_assert!((bytes.as_ptr() as usize).is_multiple_of(align_of::<Record>()));
    // SAFETY: as many bytes as a record has, aligned since `take_room` aligns to 16, and any bytes make one.
    unsafe { &mut *bytes.as_mut_ptr().cast() }
}

/// What the scheduler keeps outside the runtime's memory.
#[derive(Default)]
pub struct Table {
    pub ctl: u32,
    /// After "stop all" within a pass: the list that is used from now on.
    fresh: Option<Vec<u32>>,
    /// Records that belong to no sprite any more, but that a pass may still touch.
    left: Vec<u32>,
    /// By script: records that belong to no sprite.
    spare: Vec<Vec<u32>>,
    pub watcher: Watcher,
    /// Where records and frames are taken from.
    records: Room,
    frames: Room,
    /// And clones, and their variables and lists.
    pub clones: Room,
    pub variables: Room,
}

/// Memory that is given out piece by piece and never taken back. As one block for many frames it is also one root for
/// the garbage collector, and the runtime goes through the list of those whenever a custom block stops in the middle.
#[derive(Default)]
pub struct Room {
    at: u32,
    end: u32,
    blocks: u32,
}

/// The scripts that a hat starts, in order, as long as the layout is the same: `inject::receivers` in the runtime's
/// memory.
#[derive(Default)]
pub struct Receivers {
    at: u32,
    room: u32,
    of: Vec<(TargetId, u32)>,
}

pub fn install(cx: &mut Cx, scripts: usize) -> Result<()> {
    let (m, h) = split(cx);
    h.threads.spare = vec![Vec::new(); scripts];
    let (c, mut m) = (h.threads.ctl, MemMut(m));
    m.set_u32(c + ctl::LAYOUT, 1);
    for i in 0..ctl::KNOWN {
        // No value is this.
        m.set_u64(c + ctl::MESSAGES + i * 16, u64::MAX);
    }
    grow(cx, 64)
}

/// Sprites with scripts that others start came, went or changed their order, or a script got another record.
pub fn layout_changed(cx: &mut Cx) {
    let (m, h) = split(cx);
    let at = h.threads.ctl + ctl::LAYOUT;
    let layout = Mem(m).u32(at);
    MemMut(m).set_u32(at, layout.wrapping_add(1));
}

fn grow(cx: &mut Cx, room: u32) -> Result<()> {
    let wasm = cx.data().wasm();
    let (alloc, free) = (wasm.alloc.clone(), wasm.free.clone());
    let new = alloc.call(cx.as_context_mut(), room as i32 * 4)? as u32;
    let (m, h) = split(cx);
    let at = h.threads.ctl;
    MemMut(m).set_u32(at + ctl::ROOM, room);
    let (old, len) = (Mem(m).u32(at + ctl::LIST), Mem(m).u32(at + ctl::LEN));
    m.copy_within(old as usize..(old + len * 4) as usize, new as usize);
    MemMut(m).set_u32(at + ctl::LIST, new);
    if old != 0 { free.call(cx.as_context_mut(), old as i32) } else { Ok(()) }
}

pub fn take_room(cx: &mut Cx, room: fn(&mut Table) -> &mut Room, bytes: u32, root: bool) -> Result<u32> {
    let bytes = bytes.next_multiple_of(16);
    let r = room(&mut cx.data_mut().threads);
    if r.end - r.at < bytes {
        r.blocks += 1;
        let size = (1024 << r.blocks.min(6)).max(bytes);
        let wasm = cx.data().wasm();
        let (alloc, root_add) = (wasm.alloc.clone(), wasm.root_add.clone());
        let at = alloc.call(cx.as_context_mut(), size as i32)? as u32;
        if root {
            root_add.call(cx.as_context_mut(), (at as i32, size as i32))?;
        }
        let r = room(&mut cx.data_mut().threads);
        (r.at, r.end) = (at, at + size);
    }
    let r = room(&mut cx.data_mut().threads);
    r.at += bytes;
    Ok(r.at - bytes)
}

/// A record with a frame that is all zero and known to the garbage collector.
fn new_record(cx: &mut Cx, script: u32, target: u32) -> Result<u32> {
    if let Some(at) = cx.data_mut().threads.spare[script as usize].pop() {
        record(split(cx).0, at).target = target;
        return Ok(at);
    }
    let s = &cx.data().scripts[script as usize];
    let (func, words) = (s.func, s.frame.div_ceil(8));
    let at = take_room(cx, |t| &mut t.records, SIZE, false)?;
    let frame = if words > 0 { take_room(cx, |t| &mut t.frames, words * 8, true)? } else { 0 };
    *record(split(cx).0, at) = Record {
        func,
        target,
        frame,
        state: state::DONE,
        generation: 0,
        place: NOWHERE,
        leaf: frame,
        leaf_func: func,
        streak: 0,
        patience: PATIENCE,
        handle: 0,
        words,
        watch: 0,
        run: 0,
        run_epoch: 0,
        waited: 0,
        script,
        parked: 0,
        spare: [0; 2],
    };
    Ok(at)
}

/// The record of a script of this very sprite or clone.
fn record_of(cx: &mut Cx, target: TargetId, script: u32) -> Result<u32> {
    let h = cx.data();
    let t = h.targets.get(target).expect("only sprites that are there start scripts");
    let at = mem(cx).u32(t.body + body::RECORDS + h.scripts[script as usize].local * 4);
    if at != 0 {
        return Ok(at);
    }
    let ptr = t.ptr;
    let at = new_record(cx, script, ptr)?;
    set_record(cx, target, script, at);
    Ok(at)
}

fn set_record(cx: &mut Cx, target: TargetId, script: u32, at: u32) {
    let (m, h) = split(cx);
    if let Some(target) = h.targets.get(target) {
        MemMut(m).set_u32(target.body + body::RECORDS + h.scripts[script as usize].local * 4, at);
    }
}

/// The thread that runs right now.
pub fn active(cx: &Cx) -> Option<ThreadId> {
    let m = mem(cx);
    let record = m.u32(cx.data().threads.ctl + ctl::ACTIVE);
    (record != 0).then(|| ThreadId { record, generation: m.u32(record + crate::inject::thread::GENERATION) })
}

/// The sprite or clone whose thread runs right now.
pub fn active_target(cx: &Cx) -> Option<TargetId> {
    let target = mem(cx).u32(active(cx)?.record + crate::inject::thread::TARGET);
    target_at(cx, target as i32)
}

/// Whether the running thread has been taken out of the list for a new one of the same script.
pub fn was_replaced(cx: &mut Cx) -> bool { active(cx).is_some_and(|id| record(split(cx).0, id.record).place == NOWHERE) }

/// Passes since the start.
pub fn passes(cx: &Cx) -> u32 { mem(cx).u32(cx.data().threads.ctl + ctl::PASSES) }

/// Notes what the running thread waits for.
pub fn set_handle(cx: &mut Cx, handle: i32) {
    if let Some(id) = active(cx) {
        record(split(cx).0, id.record).handle = handle;
    }
}

/// How many threads there are.
pub fn count(m: &[u8], h: &Host) -> usize { Mem(m).u32(h.threads.ctl + ctl::LEN) as usize }

/// Notes the threads that the running one waits for. Compiled code looks at them itself (`inject::wait`).
pub fn wait_for(cx: &mut Cx, threads: &[ThreadId]) -> Result<i32> {
    let Some(id) = active(cx) else { return Ok(0) };
    let mut at = record(split(cx).0, id.record).waited;
    if at == 0 || mem(cx).u32(at + waited::ROOM) < threads.len() as u32 {
        let wasm = cx.data().wasm();
        let (alloc, free) = (wasm.alloc.clone(), wasm.free.clone());
        if at != 0 {
            free.call(cx.as_context_mut(), at as i32)?;
        }
        let room = threads.len().max(3) as u32;
        at = alloc.call(cx.as_context_mut(), (waited::LIST + room * 8) as i32)? as u32;
        let m = split(cx).0;
        record(m, id.record).waited = at;
        MemMut(m).set_u32(at + waited::ROOM, room);
    }
    let mut m = MemMut(split(cx).0);
    m.set_u32(at + waited::LEN, threads.len() as u32);
    for (i, thread) in threads.iter().enumerate() {
        m.set_u32(at + waited::LIST + i as u32 * 8, thread.record);
        m.set_u32(at + waited::LIST + i as u32 * 8 + 4, thread.generation);
    }
    Ok(at as i32)
}

/// Where `inject::send` left off.
pub fn take_from(cx: &mut Cx) -> u32 {
    let (m, h) = split(cx);
    let at = h.threads.ctl + ctl::FROM;
    let from = Mem(m).u32(at);
    MemMut(m).set_u32(at, 0);
    from
}

/// The threads that it has started so far.
pub fn started_before(cx: &mut Cx, from: u32) -> Vec<ThreadId> {
    let Some(id) = active(cx) else { return Vec::new() };
    let at = record(split(cx).0, id.record).waited;
    let m = mem(cx);
    (0..from).map(|i| at + waited::LIST + i * 8).map(|at| ThreadId { record: m.u32(at), generation: m.u32(at + 4) }).collect()
}

/// Lets `inject::send` start the receivers of this message from now on. `text`: one of the project's own.
pub fn know(cx: &mut Cx, text: i64, starts: u32) {
    let receivers = cx.data().starts(starts).receivers.at;
    if receivers != 0 {
        let (m, h) = split(cx);
        let at = h.threads.ctl + ctl::MESSAGES + ((text as u32 >> 3) & (ctl::KNOWN - 1)) * 16;
        MemMut(m).set_u64(at, text as u64);
        MemMut(m).set_u32(at + 8, receivers);
    }
}

/// Gives back what a thread that is over holds: the frames of custom blocks that it was in go to the runtime, its
/// own stays with the record, all zero.
fn clean(cx: &mut Cx, at: u32) -> Result<()> {
    let r = record(split(cx).0, at);
    let (frame, words, handle) = (r.frame, r.words, std::mem::take(&mut r.handle));
    (r.leaf, r.leaf_func) = (frame, r.func);
    if handle != 0 {
        cx.data_mut().forget_handle(handle);
    }
    if frame == 0 {
        return Ok(());
    }
    // Generated code clears links that it has already released.
    let mut child = mem(cx).u32(frame + 4);
    if child != 0 {
        let wasm = cx.data().wasm();
        let (free, root_remove) = (wasm.free.clone(), wasm.root_remove.clone());
        let mut guard = 1 << 20;
        while child != 0 && guard > 0 {
            let next = mem(cx).u32(child + 4);
            root_remove.call(cx.as_context_mut(), child as i32)?;
            free.call(cx.as_context_mut(), child as i32)?;
            child = next;
            guard -= 1;
        }
    }
    split(cx).0[frame as usize..(frame + words * 8) as usize].fill(0);
    Ok(())
}

/// Ends a thread. It stays in the list until the pass is over.
fn stop(cx: &mut Cx, at: u32) -> Result<()> {
    let (m, h) = split(cx);
    let c = h.threads.ctl;
    let running = Mem(m).u32(c + ctl::ACTIVE) == at;
    let r = record(m, at);
    if r.state == state::PARKED {
        let epoch = Mem(m).u32(c + ctl::EPOCH);
        MemMut(m).set_u32(c + ctl::EPOCH, epoch.wrapping_add(1));
    }
    record(m, at).state = state::DONE;
    // Of the one that runs, `pass` takes care when it returns.
    if running { Ok(()) } else { clean(cx, at) }
}

/// Ends the thread of this record, if it is there.
pub fn stop_record(cx: &mut Cx, at: u32, except: Option<ThreadId>) -> Result<()> {
    if at == 0 || except.is_some_and(|e| e.record == at) || record(split(cx).0, at).place >= LEFT_BEHIND {
        return Ok(());
    }
    stop(cx, at)
}

/// Puts a record that is not in the list at its end, as a new thread.
fn push(cx: &mut Cx, at: u32) -> Result<()> {
    let (m, h) = split(cx);
    let place = match &mut h.threads.fresh {
        Some(list) => {
            list.push(at);
            list.len() as u32 - 1
        }
        None => {
            let len = Mem(m).u32(h.threads.ctl + ctl::LEN);
            if len == Mem(m).u32(h.threads.ctl + ctl::ROOM) {
                grow(cx, len * 2)?;
            }
            let (m, h) = split(cx);
            let c = h.threads.ctl;
            let list = Mem(m).u32(c + ctl::LIST);
            MemMut(m).set_u32(list + len * 4, at);
            MemMut(m).set_u32(c + ctl::LEN, len + 1);
            len
        }
    };
    record(split(cx).0, at).begin(place);
    Ok(())
}

fn put(m: &mut [u8], h: &mut Host, place: u32, at: u32) {
    match &mut h.threads.fresh {
        Some(list) => list[place as usize] = at,
        None => {
            let list = Mem(m).u32(h.threads.ctl + ctl::LIST);
            MemMut(m).set_u32(list + place * 4, at);
        }
    }
}

/// Leaves a record to the pass that may still run it. Its script gets a new one.
fn replace(cx: &mut Cx, at: u32, target: TargetId, script: u32) -> Result<u32> {
    let ptr = record(split(cx).0, at).target;
    let new = new_record(cx, script, ptr)?;
    cx.data_mut().threads.left.push(at);
    set_record(cx, target, script, new);
    layout_changed(cx);
    Ok(new)
}

/// Starts the script of a record that is in use. `None`: it goes on as it is.
fn start_again(cx: &mut Cx, at: u32, restarts: bool, target: TargetId, script: u32) -> Result<Option<u32>> {
    let (m, h) = split(cx);
    let running = Mem(m).u32(h.threads.ctl + ctl::ACTIVE) == at;
    let r = record(m, at);
    let place = r.place;
    if place == LEFT_BEHIND {
        let new = replace(cx, at, target, script)?;
        push(cx, new)?;
        return Ok(Some(new));
    }
    if restarts {
        // Anew in the same place of the list. A script that restarts itself goes on to where it stops next, and if
        // that is not its end, another pass follows as after any other thread.
        let new = if running {
            replace(cx, at, target, script)?
        } else {
            stop(cx, at)?;
            at
        };
        let (m, h) = split(cx);
        let old = record(m, at);
        old.generation = old.generation.wrapping_add(1);
        old.place = NOWHERE;
        record(m, new).begin(place);
        put(m, h, place, new);
        MemMut(m).set_u32(h.threads.ctl + ctl::AGAIN, 1);
        return Ok(Some(new));
    }
    if r.state != state::DONE {
        return Ok(None);
    }
    if running {
        // Over, but not yet out of its script.
        let new = replace(cx, at, target, script)?;
        push(cx, new)?;
        return Ok(Some(new));
    }
    r.generation = r.generation.wrapping_add(1);
    put(m, h, place, 0);
    push(cx, at)?;
    Ok(Some(at))
}

/// `startHats` for hats without an edge: starts the scripts of every sprite and clone, or of one, from front
/// to back. A script that is running already begins anew, but for keys and clones, where it goes on.
pub fn start(cx: &mut Cx, starts: u32, only: Option<TargetId>, started: Option<&mut Vec<ThreadId>>) -> Result<()> { start_from(cx, starts, only, 0, started) }

/// `from`: how many of all receivers have been started already.
pub fn start_from(cx: &mut Cx, starts: u32, only: Option<TargetId>, from: u32, mut started: Option<&mut Vec<ThreadId>>) -> Result<()> {
    let restarts = cx.data().starts(starts).restarts;
    if let Some(target) = only {
        let Some(sprite) = cx.data().targets.get(target).map(|t| t.sprite as usize) else { return Ok(()) };
        for s in 0..cx.data().starts(starts).scripts[sprite].len() {
            let script = cx.data().starts(starts).scripts[sprite][s];
            let at = record_of(cx, target, script)?;
            start_one(cx, at, restarts, target, script, &mut started)?;
        }
        return Ok(());
    }
    let mut to = std::mem::take(&mut cx.data_mut().starts_mut(starts).receivers);
    let done = start_all(cx, starts, &mut to, restarts, from, &mut started);
    cx.data_mut().starts_mut(starts).receivers = to;
    done
}

/// Puts the receivers together anew if the layout has changed.
fn refresh(cx: &mut Cx, starts: u32, to: &mut Receivers) -> Result<()> {
    let layout = mem(cx).u32(cx.data().threads.ctl + ctl::LAYOUT);
    if to.at != 0 && mem(cx).u32(to.at + receivers::LAYOUT) == layout {
        return Ok(());
    }
    to.of.clear();
    let h = cx.data();
    for target in from_front(mem(cx), h) {
        let Some(id) = h.targets.key_at(mem(cx).u32(target + body::SLOT)) else { continue };
        let sprite = h.targets.get(id).map_or(0, |t| t.sprite as usize);
        to.of.extend(h.starts(starts).scripts[sprite].iter().map(|script| (id, *script)));
    }
    let len = to.of.len() as u32;
    if to.at == 0 || to.room < len {
        let wasm = cx.data().wasm();
        let (alloc, free) = (wasm.alloc.clone(), wasm.free.clone());
        if to.at != 0 {
            let (m, h) = split(cx);
            for at in (0..ctl::KNOWN).map(|i| h.threads.ctl + ctl::MESSAGES + i * 16) {
                if Mem(m).u32(at + 8) == to.at {
                    MemMut(m).set_u64(at, u64::MAX);
                }
            }
            free.call(cx.as_context_mut(), to.at as i32)?;
        }
        to.room = len.max(2).next_power_of_two();
        to.at = alloc.call(cx.as_context_mut(), (receivers::LIST + to.room * 4) as i32)? as u32;
    }
    for (i, (id, script)) in to.of.iter().enumerate() {
        let at = record_of(cx, *id, *script)?;
        MemMut(split(cx).0).set_u32(to.at + receivers::LIST + i as u32 * 4, at);
    }
    let mut m = MemMut(split(cx).0);
    m.set_u32(to.at + receivers::LAYOUT, layout);
    m.set_u32(to.at + receivers::LEN, len);
    Ok(())
}

fn start_all(cx: &mut Cx, starts: u32, to: &mut Receivers, restarts: bool, from: u32, started: &mut Option<&mut Vec<ThreadId>>) -> Result<()> {
    if from == 0 {
        refresh(cx, starts, to)?;
    }
    for i in from..to.of.len() as u32 {
        let at = mem(cx).u32(to.at + receivers::LIST + i * 4);
        let (target, script) = to.of[i as usize];
        start_one(cx, at, restarts, target, script, started)?;
    }
    Ok(())
}

fn start_one(cx: &mut Cx, at: u32, restarts: bool, target: TargetId, script: u32, started: &mut Option<&mut Vec<ThreadId>>) -> Result<()> {
    let new = if record(split(cx).0, at).place == NOWHERE {
        push(cx, at)?;
        Some(at)
    } else {
        start_again(cx, at, restarts, target, script)?
    };
    if let (Some(new), Some(started)) = (new, started) {
        started.push(ThreadId { record: new, generation: record(split(cx).0, new).generation });
    }
    Ok(())
}

/// Hats with an edge ("when timer > 10"). Their code compares with the time before: it ends at once, or
/// yields and goes on in the pass that follows.
pub fn start_edge(cx: &mut Cx, starts: u32) -> Result<()> {
    let mut new = Vec::new();
    start(cx, starts, None, Some(&mut new))?;
    for id in new {
        let (m, h) = split(cx);
        let c = h.threads.ctl;
        let r = record(m, id.record);
        if r.generation != id.generation || r.state != state::RUNNING {
            continue;
        }
        let args = (r.func, r.target as i32, r.frame as i32);
        MemMut(m).set_u32(c + ctl::ACTIVE, id.record);
        let run = h.wasm().run.clone().expect("the project is there before it runs");
        let result = crate::lazy::ensure(cx, args.0).map_err(wasmtime::Error::from_anyhow).and_then(|()| run.call(cx.as_context_mut(), args));
        let (m, h) = split(cx);
        MemMut(m).set_u32(c + ctl::ACTIVE, 0);
        let result = result.unwrap_or_else(|error| h.failed(error));
        let r = record(m, id.record);
        match result {
            0 => r.state = state::DONE,
            2 if r.state == state::RUNNING => r.state = state::WAITING,
            _ => {}
        }
        if r.state == state::DONE {
            clean(cx, id.record)?;
        }
    }
    Ok(())
}

pub fn stop_all(cx: &mut Cx) -> Result<()> {
    // Only the script that asked stops at once: the others in the same pass still get their turn, and
    // nothing runs them again.
    let running = active(cx);
    if let Some(running) = running {
        stop(cx, running.record)?;
    }
    let (m, h) = split(cx);
    let c = h.threads.ctl;
    if running.is_some() && h.threads.fresh.is_none() {
        let (list, len) = (Mem(m).u32(c + ctl::LIST), Mem(m).u32(c + ctl::LEN));
        for i in 0..len {
            let at = Mem(m).u32(list + i * 4);
            if at != 0 {
                record(m, at).place = LEFT_BEHIND;
            }
        }
        MemMut(m).set_u32(c + ctl::DETACHED, 1);
        h.threads.fresh = Some(Vec::new());
        return Ok(());
    }
    let old = match &mut h.threads.fresh {
        Some(list) => std::mem::take(list),
        None => take_list(m, c),
    };
    drop_all(cx, old)
}

fn take_list(m: &mut [u8], c: u32) -> Vec<u32> {
    let (list, len) = (Mem(m).u32(c + ctl::LIST), Mem(m).u32(c + ctl::LEN));
    MemMut(m).set_u32(c + ctl::LEN, 0);
    (0..len).map(|i| Mem(m).u32(list + i * 4)).collect()
}

/// Forgets the threads of a list that is no longer in use.
fn drop_all(cx: &mut Cx, list: Vec<u32>) -> Result<()> {
    for at in list.into_iter().filter(|at| *at != 0) {
        let r = record(split(cx).0, at);
        r.state = state::DONE;
        r.place = NOWHERE;
        r.generation = r.generation.wrapping_add(1);
        clean(cx, at)?;
    }
    Ok(())
}

/// Forgets threads that were stopped since the last pass, or in it by a thread behind them. Between two frames those
/// whose promise was kept run again, which "broadcast and wait" can tell before they get their turn.
pub fn sweep(cx: &mut Cx, between_frames: bool) -> Result<()> {
    let (m, h) = split(cx);
    let c = h.threads.ctl;
    let (list, len) = (Mem(m).u32(c + ctl::LIST), Mem(m).u32(c + ctl::LEN));
    let mut kept = 0;
    for i in 0..len {
        let at = Mem(m).u32(list + i * 4);
        if at == 0 {
            continue;
        }
        let r = record(m, at);
        if r.state == state::DONE {
            r.place = NOWHERE;
            r.generation = r.generation.wrapping_add(1);
            continue;
        }
        if between_frames && r.state == state::WAITING && h.wake(r.handle) {
            r.state = state::RUNNING;
        }
        if kept != i {
            r.place = kept;
            MemMut(m).set_u32(list + kept * 4, at);
        }
        kept += 1;
    }
    MemMut(m).set_u32(c + ctl::LEN, kept);
    Ok(())
}

/// After a pass: the list that "stop all" has begun takes the place of the old one, and records that only the pass
/// still knew can be used again.
fn settle(cx: &mut Cx) -> Result<()> {
    if let Some(fresh) = cx.data_mut().threads.fresh.take() {
        let (m, h) = split(cx);
        let c = h.threads.ctl;
        MemMut(m).set_u32(c + ctl::DETACHED, 0);
        let old = take_list(m, c);
        drop_all(cx, old)?;
        let len = fresh.len() as u32;
        if len > mem(cx).u32(c + ctl::ROOM) {
            grow(cx, len.next_power_of_two())?;
        }
        let (m, _) = split(cx);
        let list = Mem(m).u32(c + ctl::LIST);
        for (i, at) in fresh.into_iter().enumerate() {
            MemMut(m).set_u32(list + i as u32 * 4, at);
        }
        MemMut(m).set_u32(c + ctl::LEN, len);
        sweep(cx, false)?;
    }
    for at in std::mem::take(&mut cx.data_mut().threads.left) {
        clean(cx, at)?;
        let (m, h) = split(cx);
        let r = record(m, at);
        r.place = NOWHERE;
        h.threads.spare[r.script as usize].push(at);
    }
    Ok(())
}

/// Lets a thread that keeps stopping at the same place rest until something that it looks at changes, if that is all it does.
fn park(cx: &mut Cx, at: u32) -> Result<()> {
    let (m, h) = split(cx);
    let pass = Mem(m).u32(h.threads.ctl + ctl::PASSES);
    let r = record(m, at);
    r.streak = 0;
    let (leaf_func, target, leaf, frame, words) = (r.leaf_func, r.target, r.leaf, r.frame, r.words);
    // Its own frame, or as much as is known of a custom block's.
    let own = if leaf == frame { frame..frame + words * 8 } else { leaf..leaf + 16 };
    let listed = r.place < LEFT_BEHIND && r.state == state::RUNNING;
    let Some(seen) = listed.then(|| h.threads.watcher.trace(m, leaf_func as u32, target, leaf, own)).flatten() else {
        let r = record(m, at);
        r.patience = (r.patience * 4).min(MOST_PATIENCE * 16);
        return Ok(());
    };
    // One that was woken soon after the last time costs more this way than it saves.
    let r = record(m, at);
    let soon = pass.wrapping_sub(r.parked) < r.patience * 8;
    let watcher = &mut h.threads.watcher;
    let known = match watcher.known(&seen) {
        Some(known) => known,
        None => {
            if watcher.count() >= 512 {
                let used = used_watches(m, h.threads.ctl);
                h.threads.watcher.sweep(&used);
            }
            let new = match h.threads.watcher.take_spare() {
                Some(new) => new,
                None => {
                    let alloc = h.wasm().alloc.clone();
                    alloc.call(cx.as_context_mut(), watch::SIZE as i32)? as u32
                }
            };
            let (m, h) = split(cx);
            let mut m = MemMut(m);
            m.set_u32(new + inject::watch::LEN, seen.len() as u32);
            m.set_u32(new + inject::watch::BRIEF, watch::is_brief(&seen) as u32);
            for (i, (word, bits)) in seen.iter().enumerate() {
                m.set_u32(new + inject::watch::LIST + i as u32 * 16, *word);
                m.set_u64(new + inject::watch::LIST + i as u32 * 16 + 8, *bits);
            }
            h.threads.watcher.learn(seen, new);
            new
        }
    };
    let (m, h) = split(cx);
    let epoch = Mem(m).u32(h.threads.ctl + ctl::EPOCH);
    MemMut(m).set_u32(h.threads.ctl + ctl::EPOCH, epoch.wrapping_add(1));
    let r = record(m, at);
    r.patience = if soon { r.patience * 2 } else { r.patience / 2 }.clamp(PATIENCE, MOST_PATIENCE);
    (r.state, r.watch, r.parked) = (state::PARKED, known, pass);
    Ok(())
}

fn used_watches(m: &mut [u8], c: u32) -> HashSet<u32> {
    let (list, len) = (Mem(m).u32(c + ctl::LIST), Mem(m).u32(c + ctl::LEN));
    let threads: Vec<u32> = (0..len).map(|i| Mem(m).u32(list + i * 4)).filter(|at| *at != 0).collect();
    threads.into_iter().filter_map(|at| (record(m, at).state == state::PARKED).then(|| record(m, at).watch)).collect()
}

/// `Sequencer.stepThreads`: passes over all threads until the time for this frame is used up, the picture
/// changes, or nothing is left to do.
pub fn step_threads(cx: &mut Cx) -> Result<()> {
    update_msecs(cx);
    let start = cx.data().now();
    let (m, h) = split(cx);
    let c = h.threads.ctl;
    let (turbo, redraw) = (h.turbo, h.io + io::REDRAW);
    let end = start + 0.75 * h.step_ms;
    // A recording says how many passes there were.
    let before = Mem(m).u32(c + ctl::PASSES);
    let limit = h.passes.map(|(wanted, _)| before.wrapping_add(wanted));
    if let Some(limit) = limit {
        MemMut(m).set_u32(c + ctl::LIMIT, limit);
    }
    MemMut(m).set_f64(h.io + io::FRAME_START, start);
    MemMut(m).set_i32(c + ctl::FIRST, 1);
    // The last frame was drawn in between, which can give costumes other pictures and puts lines on the pen layer.
    MemMut(m).set_u32(h.look() + crate::ahead::look::VALID, 0);
    let follows = if h.said != 0 { inject::follows::BUBBLES } else if turbo || limit.is_some() { inject::follows::PASSES } else { inject::follows::END };
    MemMut(m).set_u32(c + ctl::FOLLOWS, follows);
    let pass = h.wasm().pass.clone().expect("the project is there before it runs");
    loop {
        let (m, h) = split(cx);
        h.clock.pass();
        let over = match limit {
            Some(limit) => {
                let passes = Mem(m).u32(c + ctl::PASSES);
                h.passes = Some((limit.wrapping_sub(before), passes.wrapping_sub(before)));
                passes == limit
            }
            None => h.now() >= end || (!turbo && Mem(m).i32(redraw) != 0),
        };
        if over || count(m, h) == 0 {
            break;
        }
        let mut resume = 0;
        let code = loop {
            match pass.call(cx.as_context_mut(), (end, resume)) {
                Ok(exit::CLEAN) => {
                    let subject = mem(cx).u32(c + ctl::SUBJECT);
                    clean(cx, subject)?;
                }
                Ok(exit::PARK) => {
                    let subject = mem(cx).u32(c + ctl::SUBJECT);
                    park(cx, subject)?;
                }
                Ok(code) => break code,
                // A script that fails ends, the others go on.
                Err(error) => {
                    let (m, h) = split(cx);
                    let at = Mem(m).u32(c + ctl::ACTIVE);
                    if at == 0 {
                        return Err(error);
                    }
                    h.failed(error);
                    let mut words = MemMut(m);
                    words.set_u32(c + ctl::ACTIVE, 0);
                    words.set_u32(c + ctl::ALONE, 0);
                    // What was counted is lost: one more pass makes up for it.
                    for (word, value) in [(ctl::RUNNING, 1), (ctl::IDLE, 0), (ctl::OVER, 1)] {
                        words.set_u32(c + word, value);
                    }
                    record(m, at).state = state::DONE;
                    clean(cx, at)?;
                }
            }
            resume = 1;
        };
        settle(cx)?;
        sync_redraw(cx);
        if code == exit::REST {
            // The passes that would go the same way count in a recording, as in the engine's own host.
            if let Some(limit) = limit {
                let (m, h) = split(cx);
                MemMut(m).set_u32(c + ctl::PASSES, limit);
                h.passes = h.passes.map(|(wanted, _)| (wanted, wanted));
            }
            break;
        }
    }
    Ok(())
}

impl Host {
    /// Notes why a script failed, and says that it is over.
    fn failed(&mut self, error: wasmtime::Error) -> i32 {
        if self.errors.len() < 100 {
            self.errors.push(format!("{error:#}"));
        }
        0
    }
}
