// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this file,
// You can obtain one at https://mozilla.org/MPL/2.0/.
//
// Ported from TurboWarp/scratch-vm src/engine/sequencer.js and the thread
// lifecycle parts of src/engine/runtime.js, by way of engine/web/host/scheduler.js.
// Ordering, restarting, yielding, work time, redraw, clone and stop rules follow those files.

//! Threads: which script runs when.

use crate::host::{Cx, Host, TargetId, cmd, io, mem, split, sync_redraw, update_msecs};
use crate::slab::Key;
use crate::values::{Mem, MemMut};
use wasmtime::{AsContextMut, Result};

pub type ThreadId = Key<Thread>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Running,
    /// Waits for something that does not come within this pass (`STATUS_YIELD_TICK`).
    Waiting,
    Done,
}

pub struct Thread {
    pub script: u32,
    pub target: TargetId,
    target_ptr: u32,
    func: i32,
    frame: u32,
    pub status: Status,
    killed: bool,
    executing: bool,
    /// It is in the list of threads, at `place`.
    pub listed: bool,
    place: u32,
    /// The last rest of a tune: when it should have ended, and in which step it did.
    pub rest: Option<(f64, f64)>,
    /// What it waited for last.
    pub handle: i32,
}

impl Thread {
    #[inline]
    pub fn alive(&self) -> bool { self.status != Status::Done && !self.killed }
}

/// A frame for the script, all zero and known to the garbage collector.
fn new_frame(cx: &mut Cx, script: u32) -> Result<u32> {
    let s = &mut cx.data_mut().scripts[script as usize];
    let size = s.frame;
    if size == 0 {
        return Ok(0);
    }
    if let Some(frame) = s.spare.pop() {
        return Ok(frame);
    }
    let wasm = cx.data().wasm();
    let (alloc, root_add) = (wasm.alloc.clone(), wasm.root_add.clone());
    let frame = alloc.call(cx.as_context_mut(), size as i32)?;
    root_add.call(cx.as_context_mut(), (frame, size as i32))?;
    Ok(frame as u32)
}

fn new_thread(cx: &mut Cx, script: u32, target: TargetId) -> Result<ThreadId> {
    let frame = new_frame(cx, script)?;
    let (m, h) = split(cx);
    MemMut(m).set_i32(h.cmd + cmd::THREADS, 1);
    let func = h.scripts[script as usize].func;
    let local = h.scripts[script as usize].local as usize;
    let target_ptr = h.targets.get(target).map_or(0, |t| t.ptr);
    let id = h.threads.insert(Thread { script, target, target_ptr, func, frame, status: Status::Running, killed: false, executing: false, listed: false, place: 0, rest: None, handle: 0 });
    if let Some(slot) = h.targets.get_mut(target).and_then(|t| t.running.get_mut(local)) {
        *slot = id;
    }
    Ok(id)
}

fn push(cx: &mut Cx, script: u32, target: TargetId) -> Result<ThreadId> {
    let id = new_thread(cx, script, target)?;
    let h = cx.data_mut();
    let place = h.list.len() as u32;
    let thread = h.threads.get_mut(id).unwrap();
    (thread.listed, thread.place) = (true, place);
    h.list.push(id);
    Ok(id)
}

/// Gives back the frames of a thread that is over: its own for the next thread of the script, those of
/// custom blocks that it was in to the runtime.
fn free_frames(cx: &mut Cx, id: ThreadId) -> Result<()> {
    let Some(thread) = cx.data_mut().threads.get_mut(id) else { return Ok(()) };
    if thread.executing {
        return Ok(());
    }
    let (frame, script, handle) = (std::mem::take(&mut thread.frame), thread.script, std::mem::take(&mut thread.handle));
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
    let (m, h) = split(cx);
    let script = &mut h.scripts[script as usize];
    m[frame as usize..(frame + script.frame) as usize].fill(0);
    script.spare.push(frame);
    Ok(())
}

pub fn stop(cx: &mut Cx, id: ThreadId) -> Result<()> {
    let (m, h) = split(cx);
    let Some(thread) = h.threads.get_mut(id) else { return Ok(()) };
    thread.killed = true;
    thread.status = Status::Done;
    MemMut(m).set_i32(h.cmd + cmd::THREADS, 1);
    free_frames(cx, id)
}

/// Forgets a thread that is over and no longer in the list.
fn drop_thread(cx: &mut Cx, id: ThreadId) -> Result<()> {
    free_frames(cx, id)?;
    let h = cx.data_mut();
    let Some(thread) = h.threads.get_mut(id) else { return Ok(()) };
    thread.listed = false;
    // The one that is running right now is forgotten when it returns.
    if thread.executing {
        return Ok(());
    }
    let (script, target) = (thread.script, thread.target);
    let local = h.scripts[script as usize].local as usize;
    if let Some(slot) = h.targets.get_mut(target).and_then(|t| t.running.get_mut(local))
        && *slot == id
    {
        *slot = ThreadId::NONE;
    }
    h.threads.remove(id);
    Ok(())
}

fn restart(cx: &mut Cx, old: ThreadId) -> Result<ThreadId> {
    let thread = cx.data().threads.get(old).unwrap();
    let (script, target, place) = (thread.script, thread.target, thread.place);
    let new = new_thread(cx, script, target)?;
    stop(cx, old)?;
    let h = cx.data_mut();
    h.list[place as usize] = new;
    let thread = h.threads.get_mut(new).unwrap();
    (thread.listed, thread.place) = (true, place);
    drop_thread(cx, old)?;
    Ok(new)
}

/// `startHats` for hats without an edge: starts the scripts of every sprite and clone, or of one, from front
/// to back. A script that is running already begins anew, but for keys and clones, where it goes on.
pub fn start(cx: &mut Cx, starts: u32, only: Option<TargetId>, mut started: Option<&mut Vec<ThreadId>>) -> Result<()> {
    let restarts = cx.data().restarts(starts);
    let mut i = if only.is_some() { 1 } else { cx.data().layers.len() };
    while i > 0 {
        i -= 1;
        let h = cx.data();
        let Some(id) = only.or_else(|| h.layers.get(i).copied()) else { continue };
        let Some(target) = h.targets.get(id).filter(|t| !t.disposed) else { continue };
        let sprite = target.sprite as usize;
        for s in 0..h.starts(starts).scripts[sprite].len() {
            let h = cx.data();
            let script = h.starts(starts).scripts[sprite][s];
            let local = h.scripts[script as usize].local as usize;
            let existing = h.targets.get(id).and_then(|t| t.running.get(local)).copied().filter(|t| h.threads.get(*t).is_some_and(|t| t.listed));
            let new = match existing {
                Some(old) if restarts => restart(cx, old)?,
                Some(old) if cx.data().threads.get(old).is_some_and(|t| t.status != Status::Done) => continue,
                _ => push(cx, script, id)?,
            };
            if let Some(started) = &mut started {
                started.push(new);
            }
        }
    }
    Ok(())
}

/// Hats with an edge ("when timer > 10"). Their code compares with the time before: it ends at once, or
/// yields and goes on in the pass that follows.
pub fn start_edge(cx: &mut Cx, starts: u32) -> Result<()> {
    let mut new = Vec::new();
    start(cx, starts, None, Some(&mut new))?;
    for id in new {
        step_thread(cx, id, 0.0)?;
    }
    Ok(())
}

pub fn stop_all(cx: &mut Cx) -> Result<()> {
    // Only the script that asked stops at once: the others in the same pass still get their turn, and
    // nothing runs them again.
    if let Some(active) = cx.data().active {
        stop(cx, active)?;
    }
    let old = std::mem::take(&mut cx.data_mut().list);
    let h = cx.data_mut();
    for id in &old {
        if let Some(thread) = h.threads.get_mut(*id) {
            thread.listed = false;
        }
    }
    if h.in_pass && h.detached.is_none() {
        h.detached = Some(old);
        return Ok(());
    }
    for id in old {
        if let Some(thread) = cx.data_mut().threads.get_mut(id) {
            thread.killed = true;
            thread.status = Status::Done;
        }
        drop_thread(cx, id)?;
    }
    Ok(())
}

/// Forgets threads that were stopped between two frames, or by a thread behind them in the last pass.
pub fn remove_killed(cx: &mut Cx) -> Result<()> {
    let h = cx.data();
    if h.list.iter().any(|t| h.threads.get(*t).is_none_or(|t| t.killed)) { compact(cx, |t| t.killed) } else { Ok(()) }
}

fn compact(cx: &mut Cx, over: impl Fn(&Thread) -> bool) -> Result<()> {
    let mut kept = 0;
    let mut i = 0;
    while i < cx.data().list.len() {
        let h = cx.data_mut();
        let id = h.list[i];
        match h.threads.get_mut(id) {
            Some(thread) if !over(thread) => {
                thread.place = kept as u32;
                h.list[kept] = id;
                kept += 1;
            }
            _ => drop_thread(cx, id)?,
        }
        i += 1;
    }
    cx.data_mut().list.truncate(kept);
    Ok(())
}

/// Runs a thread until it yields. `until`: when to return at the latest if it is the only one, or 0.
#[inline]
fn step_thread(cx: &mut Cx, id: ThreadId, until: f64) -> Result<Status> {
    let (m, h) = split(cx);
    let Some(thread) = h.threads.get_mut(id) else { return Ok(Status::Done) };
    if !thread.alive() || h.targets.get(thread.target).is_none_or(|t| t.disposed) {
        thread.status = Status::Done;
        free_frames(cx, id)?;
        return Ok(Status::Done);
    }
    thread.executing = true;
    let args = (thread.func, thread.target_ptr as i32, thread.frame as i32);
    let wasm = h.wasm.as_ref().unwrap();
    // Passes with nothing else to do between them need not come back here.
    let result = match &wasm.spin {
        Some(spin) if until != 0.0 && h.list.len() == 1 => {
            let (spin, cmd) = (spin.clone(), h.cmd as i32);
            MemMut(m).set_i32(h.cmd + cmd::THREADS, 0);
            spin.call(cx.as_context_mut(), (args.0, args.1, args.2, cmd, until))
        }
        _ => {
            let run = wasm.run.clone().expect("the project is there before it runs");
            run.call(cx.as_context_mut(), args)
        }
    };
    let h = cx.data_mut();
    let result = result.unwrap_or_else(|error| {
        // A script that fails ends, the others go on.
        if h.errors.len() < 100 {
            h.errors.push(format!("{error:#}"));
        }
        0
    });
    // 3: it stopped where it had stopped before, and changed nothing on the way there.
    h.idle += (result == 3) as u32;
    let thread = h.threads.get_mut(id).unwrap();
    thread.executing = false;
    if thread.alive() {
        thread.status = match result {
            0 => Status::Done,
            2 => Status::Waiting,
            _ => Status::Running,
        };
    }
    let status = thread.status;
    if status == Status::Done {
        let listed = thread.listed;
        free_frames(cx, id)?;
        // A script that restarted itself has lost its place to the new thread.
        if !listed && cx.data().detached.is_none() {
            drop_thread(cx, id)?;
        }
    }
    Ok(status)
}

/// `Sequencer.stepThreads`: passes over all threads until the time for this frame is used up, the picture
/// changes, or nothing is left to do.
pub fn step_threads(cx: &mut Cx) -> Result<()> {
    update_msecs(cx);
    let start = cx.data().now();
    let h = cx.data();
    let (end, turbo, frame_start) = (start + 0.75 * h.step_ms, h.turbo, h.io + io::FRAME_START);
    crate::host::mem_mut(cx).set_f64(frame_start, start);
    // Made-up clocks stand still while a script spins.
    let until = if cx.data().clock.is_real() && !turbo { end } else { 0.0 };
    let mut first = true;
    let mut passes = 0;
    loop {
        let h = cx.data();
        if h.list.is_empty() || h.now() >= end || (!turbo && mem(cx).i32(h.io + io::REDRAW) != 0) {
            break;
        }
        let mut active = 0;
        let mut any_over = false;
        let mut i = 0;
        let h = cx.data_mut();
        h.idle = 0;
        h.in_pass = true;
        loop {
            let h = cx.data_mut();
            let list = h.detached.as_ref().unwrap_or(&h.list);
            let Some(&id) = list.get(i) else { break };
            i += 1;
            let Some(thread) = h.threads.get_mut(id) else {
                any_over = true;
                continue;
            };
            if !thread.alive() {
                any_over = true;
                continue;
            }
            if thread.status == Status::Waiting {
                if !first {
                    continue;
                }
                thread.status = Status::Running;
            }
            h.active = Some(id);
            match step_thread(cx, id, until)? {
                Status::Running => active += 1,
                Status::Done => any_over = true,
                Status::Waiting => {}
            }
        }
        first = false;
        let h = cx.data_mut();
        h.active = None;
        h.in_pass = false;
        if let Some(old) = h.detached.take() {
            for id in old {
                if let Some(thread) = cx.data_mut().threads.get_mut(id) {
                    thread.killed = true;
                }
                drop_thread(cx, id)?;
            }
        }
        sync_redraw(cx);
        if any_over {
            compact(cx, |t| !t.alive())?;
        }
        // Where every thread that is not waiting stopped where it had stopped before, neither the time, the
        // input nor any variable is different in the next pass, so it would go the same way. scratch-vm
        // repeats it until the time for this frame has run out.
        if active == 0 || !any_over && active == cx.data().idle {
            break;
        }
        // A made-up clock does not move by itself.
        if until == 0.0 && !cx.data().clock.is_real() {
            passes += 1;
            if passes >= cx.data().pass_budget {
                break;
            }
        }
    }
    Ok(())
}

impl Host {
    fn restarts(&self, starts: u32) -> bool { self.starts(starts).restarts }
    /// How often the only thread went round in the last `spin` without a look at the clock.
    pub fn unclocked(&self, mem: &[u8]) -> i32 { Mem(mem).i32(self.cmd + cmd::UNCLOCKED) }
}
