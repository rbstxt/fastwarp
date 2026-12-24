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

use crate::host::{Cx, Host, TargetId, io, mem, split, sync_redraw, update_msecs};
use crate::inject::{ctl, exit, state};
use crate::values::{Mem, MemMut};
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
pub struct Record {
    func: i32,
    target: u32,
    frame: u32,
    state: u32,
    generation: u32,
    /// In the list, or `NOWHERE`.
    place: u32,
    /// Size of the frame in 8 bytes.
    words: u32,
    watch: u32,
    streak: u32,
    run: u32,
    run_epoch: u32,
    /// What it waited for last.
    handle: i32,
    patience: u32,
    script: u32,
    spare: [u32; 2],
}

const SIZE: u32 = size_of::<Record>() as u32;
const NOWHERE: u32 = u32::MAX;
/// Not in the list, but a pass that goes through an older list may still run it. Its script gets a new record.
const LEFT_BEHIND: u32 = u32::MAX - 1;

#[inline]
fn record(m: &mut [u8], at: u32) -> &mut Record {
    let bytes = &mut m[at as usize..][..SIZE as usize];
    debug_assert!((bytes.as_ptr() as usize).is_multiple_of(align_of::<Record>()));
    // SAFETY: as many bytes as a record has, aligned since rt_alloc aligns to 16, and any bytes make one.
    unsafe { &mut *bytes.as_mut_ptr().cast() }
}

/// What the scheduler keeps outside the runtime's memory.
#[derive(Default)]
pub struct Table {
    pub ctl: u32,
    room: u32,
    /// After "stop all" within a pass: the list that is used from now on.
    fresh: Option<Vec<u32>>,
    /// Records that belong to no sprite any more, but that a pass may still touch.
    left: Vec<u32>,
    /// By script: records that belong to no sprite.
    spare: Vec<Vec<u32>>,
    /// Goes up when sprites come, go or change their order, or a script gets another record.
    pub layout: u32,
}

/// The scripts that a hat starts, in order, as long as the layout is the same.
#[derive(Default)]
pub struct Receivers {
    layout: u32,
    records: Vec<u32>,
    of: Vec<(TargetId, u32)>,
}

pub fn install(cx: &mut Cx, scripts: usize) -> Result<()> {
    let threads = &mut cx.data_mut().threads;
    threads.spare = vec![Vec::new(); scripts];
    threads.layout = 1;
    grow(cx, 64)
}

fn grow(cx: &mut Cx, room: u32) -> Result<()> {
    let wasm = cx.data().wasm();
    let (alloc, free) = (wasm.alloc.clone(), wasm.free.clone());
    let new = alloc.call(cx.as_context_mut(), room as i32 * 4)? as u32;
    let (m, h) = split(cx);
    let at = h.threads.ctl;
    h.threads.room = room;
    let (old, len) = (Mem(m).u32(at + ctl::LIST), Mem(m).u32(at + ctl::LEN));
    m.copy_within(old as usize..(old + len * 4) as usize, new as usize);
    MemMut(m).set_u32(at + ctl::LIST, new);
    if old != 0 { free.call(cx.as_context_mut(), old as i32) } else { Ok(()) }
}

/// A record with a frame that is all zero and known to the garbage collector.
fn new_record(cx: &mut Cx, script: u32, target: u32) -> Result<u32> {
    if let Some(at) = cx.data_mut().threads.spare[script as usize].pop() {
        record(split(cx).0, at).target = target;
        return Ok(at);
    }
    let s = &cx.data().scripts[script as usize];
    let (func, words) = (s.func, s.frame.div_ceil(8));
    let wasm = cx.data().wasm();
    let (alloc, root_add) = (wasm.alloc.clone(), wasm.root_add.clone());
    let at = alloc.call(cx.as_context_mut(), (SIZE + words * 8) as i32)? as u32;
    let frame = if words > 0 { at + SIZE } else { 0 };
    if words > 0 {
        root_add.call(cx.as_context_mut(), (frame as i32, words as i32 * 8))?;
    }
    *record(split(cx).0, at) = Record { func, target, frame, state: state::DONE, generation: 0, place: NOWHERE, words, watch: 0, streak: 0, run: 0, run_epoch: 0, handle: 0, patience: u32::MAX, script, spare: [0; 2] };
    Ok(at)
}

/// The record of a script of this very sprite or clone.
fn record_of(cx: &mut Cx, target: TargetId, script: u32) -> Result<u32> {
    let h = cx.data();
    let local = h.scripts[script as usize].local as usize;
    let t = h.targets.get(target).expect("only sprites that are there start scripts");
    let at = t.records[local];
    if at != 0 {
        return Ok(at);
    }
    let ptr = t.ptr;
    let at = new_record(cx, script, ptr)?;
    set_record(cx.data_mut(), target, script, at);
    Ok(at)
}

fn set_record(h: &mut Host, target: TargetId, script: u32, at: u32) {
    let local = h.scripts[script as usize].local as usize;
    if let Some(target) = h.targets.get_mut(target) {
        target.records[local] = at;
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
    cx.data().target_at(target as i32)
}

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

/// Whether any of these is still there, and whether all of those are only waiting.
pub fn look(m: &mut [u8], threads: &[ThreadId]) -> (bool, bool) {
    let mut any = false;
    for id in threads {
        let r = record(m, id.record);
        if r.generation == id.generation && r.place < LEFT_BEHIND {
            any = true;
            if r.state == state::RUNNING || r.state == state::PARKED {
                return (true, false);
            }
        }
    }
    (any, true)
}

/// Gives back what a thread that is over holds: the frames of custom blocks that it was in go to the runtime, its
/// own stays with the record, all zero.
fn clean(cx: &mut Cx, at: u32) -> Result<()> {
    let r = record(split(cx).0, at);
    let (frame, words, handle) = (r.frame, r.words, std::mem::take(&mut r.handle));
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
            if len == h.threads.room {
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
    let r = record(split(cx).0, at);
    (r.state, r.place, r.streak) = (state::RUNNING, place, 0);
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
    let h = cx.data_mut();
    h.threads.left.push(at);
    h.threads.layout = h.threads.layout.wrapping_add(1);
    set_record(h, target, script, new);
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
        let r = record(m, new);
        (r.state, r.place, r.streak) = (state::RUNNING, place, 0);
        put(m, h, place, new);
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
pub fn start(cx: &mut Cx, starts: u32, only: Option<TargetId>, mut started: Option<&mut Vec<ThreadId>>) -> Result<()> {
    let restarts = cx.data().starts(starts).restarts;
    if let Some(target) = only {
        let Some(sprite) = cx.data().targets.get(target).filter(|t| !t.disposed).map(|t| t.sprite as usize) else { return Ok(()) };
        for s in 0..cx.data().starts(starts).scripts[sprite].len() {
            let script = cx.data().starts(starts).scripts[sprite][s];
            let at = record_of(cx, target, script)?;
            start_one(cx, at, restarts, target, script, &mut started)?;
        }
        return Ok(());
    }
    let mut to = std::mem::take(&mut cx.data_mut().starts_mut(starts).receivers);
    let done = start_all(cx, starts, &mut to, restarts, &mut started);
    cx.data_mut().starts_mut(starts).receivers = to;
    done
}

fn start_all(cx: &mut Cx, starts: u32, to: &mut Receivers, restarts: bool, started: &mut Option<&mut Vec<ThreadId>>) -> Result<()> {
    if to.layout != cx.data().threads.layout {
        to.layout = cx.data().threads.layout;
        to.records.clear();
        to.of.clear();
        for i in (0..cx.data().layers.len()).rev() {
            let h = cx.data();
            let id = h.layers[i];
            let Some(sprite) = h.targets.get(id).filter(|t| !t.disposed).map(|t| t.sprite as usize) else { continue };
            for s in 0..h.starts(starts).scripts[sprite].len() {
                let script = cx.data().starts(starts).scripts[sprite][s];
                to.of.push((id, script));
                let at = record_of(cx, id, script)?;
                to.records.push(at);
            }
        }
    }
    let mut i = 0;
    while i < to.records.len() {
        let (m, h) = split(cx);
        if h.threads.fresh.is_none() {
            // Those that are not running yet, which is most of them.
            let c = h.threads.ctl;
            let (list, first) = (Mem(m).u32(c + ctl::LIST), Mem(m).u32(c + ctl::LEN));
            let mut len = first;
            for &at in to.records[i..].iter().take((h.threads.room - len) as usize) {
                let r = record(m, at);
                if r.place != NOWHERE {
                    break;
                }
                (r.state, r.place, r.streak) = (state::RUNNING, len, 0);
                let generation = r.generation;
                if let Some(started) = started {
                    started.push(ThreadId { record: at, generation });
                }
                MemMut(m).set_u32(list + len * 4, at);
                len += 1;
            }
            MemMut(m).set_u32(c + ctl::LEN, len);
            i += (len - first) as usize;
        }
        if let Some(&at) = to.records.get(i) {
            let (target, script) = to.of[i];
            start_one(cx, at, restarts, target, script, started)?;
            i += 1;
        }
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
        let result = run.call(cx.as_context_mut(), args);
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
        if between_frames && r.state == state::WAITING && h.promise_kept(r.handle) {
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
        if len > cx.data().threads.room {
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

/// `Sequencer.stepThreads`: passes over all threads until the time for this frame is used up, the picture
/// changes, or nothing is left to do.
pub fn step_threads(cx: &mut Cx) -> Result<()> {
    update_msecs(cx);
    let start = cx.data().now();
    let (m, h) = split(cx);
    let c = h.threads.ctl;
    let (end, turbo, redraw) = (start + 0.75 * h.step_ms, h.turbo, h.io + io::REDRAW);
    MemMut(m).set_f64(h.io + io::FRAME_START, start);
    MemMut(m).set_i32(c + ctl::FIRST, 1);
    // A made-up clock moves with the passes, so each of them has to come back here.
    let many = h.clock.is_real() as i32;
    let pass = h.wasm().pass.clone().expect("the project is there before it runs");
    loop {
        let (m, h) = split(cx);
        h.clock.pass();
        if count(m, h) == 0 || h.now() >= end || (!turbo && Mem(m).i32(redraw) != 0) {
            break;
        }
        let mut resume = 0;
        let code = loop {
            match pass.call(cx.as_context_mut(), (end, many, resume)) {
                Ok(exit::CLEAN) => {
                    let subject = mem(cx).u32(c + ctl::SUBJECT);
                    clean(cx, subject)?;
                }
                Ok(exit::PARK) => {}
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
