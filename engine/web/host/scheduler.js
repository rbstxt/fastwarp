// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this file,
// You can obtain one at https://mozilla.org/MPL/2.0/.
//
// Ported from TurboWarp/scratch-vm src/engine/sequencer.js and the thread
// lifecycle parts of src/engine/runtime.js. The executable representation is
// different (a compiled wasm entry point and one immutable frame per thread),
// but ordering, restarting, yielding, work-time, redraw, clone and stop rules
// intentionally follow those files.

export const STATUS_RUNNING = 0;
export const STATUS_PROMISE_WAIT = 1;
export const STATUS_YIELD = 2;
export const STATUS_YIELD_TICK = 3;
export const STATUS_DONE = 4;

// Returned when no hat starts and when no script finishes; callers only read it.
const NOTHING = Object.freeze([]);
const HAT_RESTART = {restartExistingThreads: true};
const HAT_ADD = {restartExistingThreads: false};
const HAT_EDGE = {restartExistingThreads: false, edgeActivated: true};

// Thread table and descriptor words shared with the generated `threads` export.
// Kept in wasm memory so the generated loop can walk threads and let host
// imports change the list or a thread's status without returning to JS between
// threads.
const S_TABLE = 0; // u32: pointer to descriptor pointers
const S_COUNT = 4; // u32: valid entries
const S_CAP = 8; // u32
const S_FIRST = 12; // i32: ranFirstTick
const S_ACTIVE = 16; // i32: threads still runnable
const S_IDLE = 20; // i32: threads that returned status 3
const S_STOPPED = 24; // i32: some thread finished or was stopped
const S_CURRENT = 28; // i32: descriptor of the thread running right now
const S_NEXT = 32; // i32: where the pass goes on; past the running thread while it runs
const S_GEN = 36; // i32: changes whenever a run of waiting threads may no longer be one
const S_WORDS = 11; // the last: bits of the variables written in the pass before
const S_BYTES = S_WORDS * 4;

const DESC_FUNC = 0;
const DESC_TARGET = 4;
const DESC_FRAME = 8;
const DESC_STATUS = 12;
const DESC_FLAGS = 16;
// Word 5 is the slot. A thread that only waits for variables to change has their bits here; the
// generated loop leaves it alone until one is written. Words 7 to 9 describe the waiting threads
// that follow it in the table, for S_GEN as it was then.
const DESC_WATCH = 24;
const DESC_BYTES = 40;
const FLAG_KILLED = 1;
const FLAG_EXECUTING = 2;

export class CompiledThread {
    constructor (scheduler, script, target, opts = {}, recyclable = false) {
        this.scheduler = scheduler;
        this._setup(script, target, opts, recyclable);
    }

    _setup (script, target, opts, recyclable) {
        this.script = script;
        this.topBlock = script.id ?? script.index;
        this.func = script.func;
        this.frameSize = script.frame;
        this.target = target;
        this.stackClick = !!opts.stackClick;
        this.updateMonitor = !!opts.updateMonitor;
        this.cleanedUp = false;
        this.detached = false;
        this.inThreads = false;
        this.recyclable = !!recyclable;
        this._status = STATUS_RUNNING;
        this._flags = 0;
        this.held = false;
        this.waitsFor = null;
        this._id = undefined;
        this.descPtr = this.scheduler.acquireDesc();
        this.framePtr = this.frameSize ? this.scheduler.acquireFrame(this.frameSize) : 0;
    }

    get id () {
        if (this._id === undefined) this._id = `${this.target.id}&${this.topBlock}`;
        return this._id;
    }
    set id (value) {
        this._id = value;
    }

    _read (offset) {
        if (this.detached) return 0;
        const values = this.scheduler.runtime.values;
        values.refresh();
        return values.i32[(this.descPtr >> 2) + (offset >> 2)];
    }

    _write (offset, value) {
        if (this.detached) return;
        const values = this.scheduler.runtime.values;
        values.refresh();
        values.i32[(this.descPtr >> 2) + (offset >> 2)] = value | 0;
        this.scheduler._changed();
    }

    _detach () {
        if (this.detached) return;
        this._status = this._read(DESC_STATUS);
        this._flags = this._read(DESC_FLAGS);
        this.detached = true;
    }

    get status () {
        return this.detached ? this._status : this._read(DESC_STATUS);
    }
    set status (value) {
        value |= 0;
        if (this.detached) this._status = value;
        else this._write(DESC_STATUS, value);
    }

    get isKilled () {
        return ((this.detached ? this._flags : this._read(DESC_FLAGS)) & FLAG_KILLED) !== 0;
    }
    set isKilled (value) {
        if (this.detached) {
            this._flags = value ? (this._flags | FLAG_KILLED) : (this._flags & ~FLAG_KILLED);
        } else {
            const flags = this._read(DESC_FLAGS);
            this._write(DESC_FLAGS, value ? (flags | FLAG_KILLED) : (flags & ~FLAG_KILLED));
        }
    }

    get executing () {
        if (this.detached) return (this._flags & FLAG_EXECUTING) !== 0;
        // The generated loop only notes which thread it is at.
        return (this._read(DESC_FLAGS) & FLAG_EXECUTING) !== 0 || this.scheduler._isCurrent(this.descPtr);
    }
    set executing (value) {
        if (this.detached) {
            this._flags = value ? (this._flags | FLAG_EXECUTING) : (this._flags & ~FLAG_EXECUTING);
        } else {
            const flags = this._read(DESC_FLAGS);
            this._write(DESC_FLAGS, value ? (flags | FLAG_EXECUTING) : (flags & ~FLAG_EXECUTING));
        }
    }

    get alive () {
        return this.status !== STATUS_DONE && !this.isKilled;
    }
}

class StepTimer {
    constructor (runtime) {
        this.runtime = runtime;
        this.startTime = 0;
    }
    start () {
        this.startTime = this.runtime.dateNow();
        this.runtime.values.writeF64(this.runtime.ioPtr + 96, this.startTime);
    }
    timeElapsed () { return this.runtime.dateNow() - this.startTime; }
}

export class Scheduler {
    constructor (runtime) {
        this.abandoned = [];
        this.runtime = runtime;
        this.timer = new StepTimer(runtime);
        this._activeThread = null;
        this.inThreads = false;
        this.idle = 0; // threads of this pass that are only waiting, or far below 0: see mustPassAgain
        this.unclocked = 0; // passes after which spin did not look at the clock
        // Passes that a frame takes, for replays of a recording. 0: as many as there is time for.
        this.passLimit = 0;
        this.passes = 0; // of the last frame with a limit
        this.slotThreads = [undefined];
        this.nextSlot = 1;
        this.threadPool = [];
        this.descPool = [];
        this.deferredDescs = [];
        this.framePools = new Map();
        this.holdTable = false;
        this.pendingCleanup = [];
        this._initThreadTable();
    }

    static get WARP_TIME () { return 500; }

    /** False where the time is made up, for comparing. */
    get inRealTime () { return this.timer.timeElapsed === StepTimer.prototype.timeElapsed; }

    get activeThread () {
        if (!this.inThreads) return this._activeThread;
        const values = this.runtime.values;
        values.refresh();
        const desc = values.i32[(this.statePtr >> 2) + (S_CURRENT >> 2)] >>> 0;
        if (!desc) return null;
        const slot = values.i32[(desc >> 2) + 5] >>> 0;
        return this.slotThreads[slot] || null;
    }
    set activeThread (thread) {
        this._activeThread = thread;
    }

    _initThreadTable () {
        const rt = this.runtime.rt;
        this.statePtr = rt.rt_alloc(S_BYTES) >>> 0;
        this.tableCap = 16;
        this.tablePtr = rt.rt_alloc(this.tableCap * 4) >>> 0;
        const values = this.runtime.values;
        values.refresh();
        const si = this.statePtr >> 2;
        values.u32[si] = this.tablePtr;
        values.u32[si + 1] = 0;
        values.u32[si + 2] = this.tableCap;
        values.i32[si + 3] = 0;
        values.i32[si + 4] = 0;
        values.i32[si + 5] = 0;
        values.i32[si + 6] = 0;
        values.i32[si + 7] = 0;
        values.i32[si + 8] = 0;
        values.i32[si + 9] = 1;
        values.i32[si + 10] = 0;
    }

    _isCurrent (desc) {
        return this.inThreads && this.runtime.values.i32[(this.statePtr + S_CURRENT) >> 2] === (desc | 0);
    }

    // The table or a thread in it is not as the generated loop left it.
    _changed () {
        this.runtime.values.i32[(this.statePtr + S_GEN) >> 2]++;
    }

    acquireDesc () {
        if (this.descPool.length) return this.descPool.pop();
        const ptr = this.runtime.rt.rt_alloc(DESC_BYTES) >>> 0;
        const values = this.runtime.values;
        values.refresh();
        const slot = this.nextSlot++;
        values.i32[(ptr >> 2) + 5] = slot;
        this.slotThreads[slot] = undefined;
        return ptr;
    }

    releaseDesc (ptr) {
        if (!ptr) return;
        if (this.descPool.length < 4096) this.descPool.push(ptr);
        else this.runtime.rt.rt_free(ptr);
    }

    _flushDeferred () {
        if (!this.deferredDescs.length) return;
        for (const desc of this.deferredDescs.splice(0)) this.releaseDesc(desc);
    }

    acquireFrame (size) {
        if (!size) return 0;
        const rt = this.runtime.rt;
        let ptr = 0;
        const pool = this.framePools.get(size);
        if (pool && pool.length) {
            ptr = pool.pop();
            const values = this.runtime.values;
            values.refresh();
            values.u8.fill(0, ptr, ptr + (size | 0));
        } else {
            ptr = rt.rt_alloc(size | 0) >>> 0;
        }
        if (ptr && rt.rt_root_add) rt.rt_root_add(ptr, size | 0);
        return ptr;
    }

    releaseFrame (ptr, size) {
        if (!ptr) return;
        let pool = this.framePools.get(size);
        if (!pool) this.framePools.set(size, pool = []);
        if (pool.length < 2048) pool.push(ptr);
        else this.runtime.rt.rt_free(ptr);
    }

    initDesc (thread) {
        const values = this.runtime.values;
        values.refresh();
        const at = thread.descPtr >> 2;
        values.i32[at + (DESC_FUNC >> 2)] = thread.func | 0;
        values.i32[at + (DESC_TARGET >> 2)] = thread.target.ptr | 0;
        values.i32[at + (DESC_FRAME >> 2)] = thread.framePtr | 0;
        values.i32[at + (DESC_STATUS >> 2)] = STATUS_RUNNING;
        values.i32[at + (DESC_FLAGS >> 2)] = 0;
        values.i32[at + (DESC_WATCH >> 2)] = 0;
    }

    _ensureTable (need) {
        if (need <= this.tableCap) return;
        let cap = this.tableCap;
        while (cap < need) cap *= 2;
        const rt = this.runtime.rt;
        const oldPtr = this.tablePtr;
        const newPtr = rt.rt_alloc(cap * 4) >>> 0;
        const values = this.runtime.values;
        values.refresh();
        const count = values.u32[(this.statePtr >> 2) + (S_COUNT >> 2)];
        if (count) values.u8.copyWithin(newPtr, oldPtr, oldPtr + count * 4);
        rt.rt_free(oldPtr);
        this.tablePtr = newPtr;
        this.tableCap = cap;
        values.refresh();
        values.u32[(this.statePtr >> 2) + (S_TABLE >> 2)] = newPtr;
        values.u32[(this.statePtr >> 2) + (S_CAP >> 2)] = cap;
    }

    _tableSet (index, desc) {
        if (this.holdTable) return;
        if (index >= this.tableCap) this._ensureTable(index + 1);
        const values = this.runtime.values;
        values.refresh();
        const base = this.tablePtr >> 2;
        values.u32[base + index] = desc >>> 0;
        this._changed();
        const countAt = (this.statePtr >> 2) + (S_COUNT >> 2);
        if (index + 1 > values.u32[countAt]) values.u32[countAt] = index + 1;
    }

    _tableAppend (desc) {
        if (this.holdTable) return;
        const values = this.runtime.values;
        values.refresh();
        const si = this.statePtr >> 2;
        const index = values.u32[si + (S_COUNT >> 2)] >>> 0;
        if (index >= this.tableCap) this._ensureTable(index + 1);
        const base = this.tablePtr >> 2;
        values.u32[base + index] = desc >>> 0;
        values.u32[si + (S_COUNT >> 2)] = index + 1;
    }

    syncThreads () {
        this.holdTable = false;
        const threads = this.runtime.threads;
        const n = threads.length;
        this._ensureTable(n);
        const values = this.runtime.values;
        values.refresh();
        const base = this.tablePtr >> 2;
        for (let i = 0; i < n; i++) {
            const thread = threads[i];
            values.u32[base + i] = thread && thread.descPtr ? thread.descPtr >>> 0 : 0;
        }
        const si = this.statePtr >> 2;
        values.u32[si + (S_COUNT >> 2)] = n;
        this._changed();
        if (!this.inThreads) this._flushDeferred();
    }

    clearThreads () {
        this.holdTable = false;
        const values = this.runtime.values;
        values.refresh();
        values.u32[(this.statePtr >> 2) + (S_COUNT >> 2)] = 0;
        this._flushDeferred();
    }

    _mapAdd (thread) {
        if (!thread || thread.stackClick || thread.updateMonitor) return;
        const target = thread.target;
        const script = thread.script;
        if (!target || !script) return;
        let slots = target._threadSlots;
        if (!slots) target._threadSlots = slots = [];
        slots[script.index] = thread;
    }

    _mapDelete (thread) {
        if (!thread) return;
        const target = thread.target;
        const script = thread.script;
        if (!target || !script) return;
        const slots = target._threadSlots;
        if (slots && slots[script.index] === thread) slots[script.index] = undefined;
    }

    _mapGet (target, index) {
        const slots = target && target._threadSlots;
        return slots ? slots[index] : undefined;
    }

    clearThreadMap () {
        for (const target of this.runtime.targets) target._threadSlots = undefined;
        for (const target of this.runtime.executableTargets) target._threadSlots = undefined;
    }

    threadDone (thread) {
        return thread.status === STATUS_DONE || thread.isKilled;
    }

    cleanupThread (thread) {
        if (!thread || thread.cleanedUp) return;
        const rt = this.runtime.rt;
        const values = this.runtime.values;
        values.refresh();
        if (thread.executing) return;
        thread.cleanedUp = true;
        thread.waitsFor = null;
        if (thread.framePtr) {
            this._freeCalled(thread.framePtr);
            if (rt.rt_root_remove) rt.rt_root_remove(thread.framePtr);
            this.releaseFrame(thread.framePtr, thread.frameSize);
            thread.framePtr = 0;
        }
        const desc = thread.descPtr;
        if (desc) {
            const at = desc >> 2;
            thread._status = values.i32[at + (DESC_STATUS >> 2)];
            thread._flags = values.i32[at + (DESC_FLAGS >> 2)];
            thread.detached = true;
            thread.descPtr = 0;
            const slot = values.i32[at + 5] >>> 0;
            if (this.slotThreads[slot] === thread) this.slotThreads[slot] = undefined;
            // The table may still point here until it is written again; used for
            // another thread before that, it would run that thread twice.
            this.deferredDescs.push(desc);
        }
    }

    // Frames of custom blocks still running are linked at +4. Generated code zeroes links it has
    // already released; a script stopped from outside can still have a live chain. Each of them
    // can be a GC root, so it stops being one first.
    _freeCalled (framePtr) {
        const {rt, values} = this.runtime;
        let ptr = values.i32[(framePtr + 4) >> 2] >>> 0;
        let guard = 1024;
        while (ptr && guard-- > 0) {
            const child = values.i32[(ptr + 4) >> 2] >>> 0;
            if (rt.rt_root_remove) rt.rt_root_remove(ptr);
            rt.rt_free(ptr);
            ptr = child;
        }
    }

    _poolThread (thread) {
        if (!thread.recyclable || thread.held || this.threadPool.length >= 4096) return;
        thread.recyclable = false;
        thread.held = false;
        thread.script = null;
        thread.target = null;
        thread.topBlock = 0;
        thread.func = 0;
        thread.frameSize = 0;
        thread.stackClick = false;
        thread.updateMonitor = false;
        thread.inThreads = false;
        thread._id = undefined;
        this.threadPool.push(thread);
    }

    _newThread (script, target, opts = {}, recyclable = false) {
        const pool = this.threadPool;
        if (pool.length) {
            const thread = pool.pop();
            thread._setup(script, target, opts, recyclable);
            return thread;
        }
        return new CompiledThread(this, script, target, opts, recyclable);
    }

    retireThread (thread) {
        if (!thread) return;
        thread.status = STATUS_DONE;
        if (!thread.executing) this.cleanupThread(thread);
    }

    // Threads dropped by "stop all". Their memory can go only after the pass that may still run them.
    abandon (threads) {
        for (const thread of threads) this.abandoned.push(thread);
        if (!this.activeThread) this.sweep();
    }

    sweep () {
        for (const thread of this.abandoned.splice(0)) this.cleanupThread(thread);
    }

    _stopThread (thread) {
        thread.isKilled = true;
        this.runtime.values.writeI32(this.runtime.cmdPtr + 48, 1);
        this.retireThread(thread);
        // Stopping the executing thread or restarting it defers cleanup until
        // its wasm call returns; keep it so the host can clean it afterwards.
        if (!thread.cleanedUp && thread.executing) this.pendingCleanup.push(thread);
    }

    _flushPendingCleanup () {
        if (!this.pendingCleanup.length) return;
        for (const thread of this.pendingCleanup.splice(0)) {
            if (!thread.cleanedUp && !thread.executing) this.cleanupThread(thread);
        }
    }

    _pushThread (script, target, opts = {}) {
        const thread = new CompiledThread(this, script, target, opts);
        this._pushThreads([thread]);
        return thread;
    }

    _pushThreads (created) {
        if (!created.length) return;
        const runtime = this.runtime;
        const values = runtime.values;
        const threads = runtime.threads;
        const baseIndex = threads.length;
        if (!this.holdTable) this._ensureTable(baseIndex + created.length);
        values.refresh();
        const i32 = values.i32;
        const stateBase = this.statePtr >> 2;
        const tableBase = this.tablePtr >> 2;
        let count = values.u32[stateBase + (S_COUNT >> 2)] >>> 0;
        for (let k = 0; k < created.length; k++) {
            const thread = created[k];
            const desc = thread.descPtr;
            const at = desc >> 2;
            i32[at + (DESC_FUNC >> 2)] = thread.func | 0;
            i32[at + (DESC_TARGET >> 2)] = thread.target.ptr | 0;
            i32[at + (DESC_FRAME >> 2)] = thread.framePtr | 0;
            i32[at + (DESC_STATUS >> 2)] = STATUS_RUNNING;
            i32[at + (DESC_FLAGS >> 2)] = 0;
            i32[at + (DESC_WATCH >> 2)] = 0;
            const slot = i32[at + 5] >>> 0;
            this.slotThreads[slot] = thread;
            threads.push(thread);
            thread.inThreads = true;
            if (!this.holdTable) values.u32[tableBase + count] = desc >>> 0;
            count++;
            if (!thread.stackClick && !thread.updateMonitor) {
                const target = thread.target;
                const script = thread.script;
                if (target && script) {
                    let slots = target._threadSlots;
                    if (!slots) target._threadSlots = slots = [];
                    slots[script.index] = thread;
                }
            }
        }
        if (!this.holdTable) values.u32[stateBase + (S_COUNT >> 2)] = count;
        i32[(runtime.cmdPtr + 48) >> 2] = 1;
    }

    _restartThread (thread) {
        const runtime = this.runtime;
        this.mustPassAgain(); // it may be past its place
        if (thread.recyclable && !thread.held && thread.inThreads && !thread.cleanedUp && !thread.executing) {
            // Nobody holds the old run, so the new one can take its place with the same parts.
            const {values} = runtime;
            values.refresh();
            if (thread.framePtr) {
                this._freeCalled(thread.framePtr);
                values.u8.fill(0, thread.framePtr, thread.framePtr + thread.frameSize);
            }
            const {i32} = values;
            i32[(thread.descPtr + DESC_STATUS) >> 2] = STATUS_RUNNING;
            i32[(thread.descPtr + DESC_FLAGS) >> 2] = 0;
            i32[(thread.descPtr + DESC_WATCH) >> 2] = 0;
            if (thread.waitsFor) thread.waitsFor = null;
            this._changed();
            i32[(runtime.cmdPtr + 48) >> 2] = 1;
            return thread;
        }
        return this._replaceThread(thread);
    }

    // The next pass will differ from this one, however many threads only wait.
    mustPassAgain () { this.idle = -0x20000000; }

    _replaceThread (thread) {
        const runtime = this.runtime;
        const index = runtime.threads.indexOf(thread);
        const script = thread.script;
        const target = thread.target;
        const id = thread.id;
        const recyclable = thread.recyclable;
        const opts = {stackClick: thread.stackClick, updateMonitor: thread.updateMonitor};
        // A script that restarts itself goes on until it waits or ends, and counts in this pass like any other,
        // but it has left the list.
        if (thread.executing && index !== -1) {
            this.pendingCleanup.push(thread);
            runtime.values.writeI32(runtime.cmdPtr + 48, 1);
        } else this._stopThread(thread);
        const replacement = this._newThread(script, target, opts, recyclable);
        this.initDesc(replacement);
        {
            const values = runtime.values;
            values.refresh();
            this.slotThreads[values.i32[(replacement.descPtr >> 2) + 5] >>> 0] = replacement;
        }
        replacement.id = id;
        this._mapAdd(replacement);
        if (index !== -1) {
            runtime.threads[index] = replacement;
            replacement.inThreads = true;
            thread.inThreads = false;
            this._tableSet(index, replacement.descPtr);
            if (recyclable && thread.cleanedUp && !thread.executing) this._poolThread(thread);
            return replacement;
        }
        // This odd fallback is deliberate runtime.js behaviour.
        runtime.threads.push(thread);
        thread.inThreads = true;
        this._tableAppend(thread.descPtr);
        runtime.values.writeI32(runtime.cmdPtr + 48, 1);
        return thread;
    }

    isActiveThread (thread) {
        return thread.alive && thread.inThreads;
    }

    isWaitingThread (thread) {
        return thread.status === STATUS_PROMISE_WAIT || thread.status === STATUS_YIELD_TICK || !this.isActiveThread(thread);
    }

    // startHats, including the target order and restart rules of runtime.js.
    // Hat names are the compact names in the compiler's info JSON.
    startHats (requestedHat, argument = null, optTarget = null, recyclable = false) {
        const runtime = this.runtime;
        const sprites = runtime.planFor(requestedHat, argument);
        if (!sprites) return NOTHING;
        const hatMeta = Scheduler.hatMeta(requestedHat);
        if (!hatMeta) return NOTHING;
        const newThreads = [];
        const created = [];
        const startingThreadListLength = runtime.threads.length;
        const targets = optTarget ? [optTarget] : runtime.executableTargets;

        for (let ti = targets.length - 1; ti >= 0; ti--) {
            const target = targets[ti];
            if (!target || target.disposed) continue;
            const scripts = sprites[target.infoIndex];
            if (!scripts) continue;
            for (let si = 0; si < scripts.length; si++) {
                const script = scripts[si];

                if (hatMeta.restartExistingThreads) {
                    const existing = this._mapGet(target, script.index);
                    if (existing) {
                        if (created.length) {
                            this._pushThreads(created);
                            created.length = 0;
                        }
                        newThreads.push(this._restartThread(existing));
                        continue;
                    }
                } else if (requestedHat !== 'clone') { // nothing of a new clone runs yet
                    let alreadyRunning = false;
                    for (let j = 0; j < startingThreadListLength; j++) {
                        const other = runtime.threads[j];
                        if (other && other.target === target && other.script === script && !other.stackClick && other.status !== STATUS_DONE) {
                            alreadyRunning = true;
                            break;
                        }
                    }
                    if (alreadyRunning) continue;
                }
                const thread = this._newThread(script, target, {}, recyclable);
                created.push(thread);
                newThreads.push(thread);
            }
        }
        if (created.length) this._pushThreads(created);

        // Scratch evaluates edge-triggered hat predicates immediately after the
        // hats have been collected, before the ordinary sequencer pass. In the
        // compiled representation HAT_EDGE owns the previous-value state: when
        // the edge is inactive it retires here; when it fires it yields once and
        // the body is then run by the normal pass.
        if (hatMeta.edgeActivated) {
            for (const thread of newThreads) this.stepThread(thread);
        }
        return newThreads;
    }

    static hatMeta (hat) {
        switch (hat) {
        case 'flag': return HAT_RESTART;
        case 'key': return HAT_ADD;
        case 'broadcast': return HAT_RESTART;
        case 'clone': return HAT_ADD;
        case 'click': return HAT_RESTART;
        case 'backdrop': return HAT_RESTART;
        case 'greater': return HAT_EDGE;
        case 'touching': return HAT_EDGE;
        default: return null;
        }
    }

    stepThread (thread, until = 0) {
        const values = this.runtime.values;
        values.refresh();
        const desc = thread.descPtr;
        const at = desc >> 2;
        if (desc) {
            const status = values.i32[at + (DESC_STATUS >> 2)];
            const flags = values.i32[at + (DESC_FLAGS >> 2)];
            if (status === STATUS_DONE || (flags & FLAG_KILLED) !== 0) {
                this.retireThread(thread);
                return;
            }
        } else if (!thread.alive) {
            this.retireThread(thread);
            return;
        }
        if (!thread.target || thread.target.disposed) {
            this.retireThread(thread);
            return;
        }
        if (desc) {
            values.i32[at + (DESC_FLAGS >> 2)] |= FLAG_EXECUTING;
            values.i32[at + (DESC_WATCH >> 2)] = 0;
            this._changed();
        }
        else thread.executing = true;
        let result = 0;
        try {
            const {projectExports, threads, cmdPtr} = this.runtime;
            if (until && threads.length === 1) {
                // Passes with nothing else to do between them need not come back here.
                values.writeI32(cmdPtr + 48, 0);
                result = projectExports.spin(thread.func | 0, thread.target.ptr | 0, thread.framePtr | 0, cmdPtr | 0, until) | 0;
                this.unclocked += values.readI32(cmdPtr + 52);
            } else result = projectExports.run(thread.func | 0, thread.target.ptr | 0, thread.framePtr | 0) | 0;
            // 3 and 4: it stopped where it had stopped before, and changed nothing on the way there.
            if (result >= 3) this.idle++;
        } catch (error) {
            this.runtime.errors.push(`${thread.target.name}: ${error && error.stack || error}`);
            result = 0;
        } finally {
            values.refresh();
            if (desc) values.i32[at + (DESC_FLAGS >> 2)] = values.i32[at + (DESC_FLAGS >> 2)] & ~FLAG_EXECUTING;
            else thread.executing = false;
        }

        if (desc) {
            values.refresh();
            const status = values.i32[at + (DESC_STATUS >> 2)];
            const flags = values.i32[at + (DESC_FLAGS >> 2)];
            if (status !== STATUS_DONE && (flags & FLAG_KILLED) === 0) {
                let next;
                if (result === 0) next = STATUS_DONE;
                else if (result === 2) next = STATUS_YIELD_TICK;
                else next = STATUS_RUNNING;
                values.i32[at + (DESC_STATUS >> 2)] = next;
                if (next === STATUS_DONE) this.cleanupThread(thread);
            } else if (status === STATUS_DONE) this.cleanupThread(thread);
        } else {
            if (thread.status !== STATUS_DONE && !thread.isKilled) {
                if (result === 0) thread.status = STATUS_DONE;
                else if (result === 2) thread.status = STATUS_YIELD_TICK;
                else thread.status = STATUS_RUNNING;
            }
            if (thread.status === STATUS_DONE) this.cleanupThread(thread);
        }
    }

    // Ends the thread the generated loop was running when it threw. False if there was none.
    _failCurrent (error) {
        const {runtime} = this, {values} = runtime;
        values.refresh();
        const at = (this.statePtr + S_CURRENT) >> 2;
        const desc = values.i32[at] >>> 0;
        const thread = this.activeThread;
        runtime.errors.push(`${thread ? thread.target.name : 'threads'}: ${error && error.stack || error}`);
        values.i32[at] = 0;
        if (!desc) return false;
        values.i32[(desc + DESC_FLAGS) >> 2] &= ~FLAG_EXECUTING;
        values.i32[(desc + DESC_STATUS) >> 2] = STATUS_DONE;
        return true;
    }

    stepThreads () {
        const runtime = this.runtime;
        const WORK_TIME = 0.75 * runtime.currentStepTime;
        runtime.updateCurrentMSecs();
        this.timer.start();
        // Measurements that count the passes replace timeElapsed.
        const limit = this.passLimit;
        let until = this.inRealTime && !runtime.turboMode ? this.timer.startTime + WORK_TIME : 0;
        this.passes = 0;
        let numActiveThreads = Infinity;
        let ranFirstTick = false;
        let doneScripts = null;

        while (runtime.threads.length > 0 &&
               numActiveThreads > 0 &&
               (limit ? this.passes < limit : this.timer.timeElapsed() < WORK_TIME &&
               (runtime.turboMode || !runtime.redrawRequested))) {
            numActiveThreads = this.idle = 0;
            if (limit) until = this.passes - limit;
            const alone = this.unclocked;
            let stoppedThread = false;
            const threads = runtime.threads;
            const values = runtime.values;
            const runner = runtime.projectExports.threads;
            let from = 0;
            if (!runner || threads.length === 1) {
                for (; from < threads.length; from++) {
                    // Started by the first script: the generated loop goes on with them.
                    if (from && runner && threads === runtime.threads) break;
                    const activeThread = this.activeThread = threads[from];
                    if (!activeThread) continue;
                    if (this.threadDone(activeThread)) {
                        stoppedThread = true;
                        continue;
                    }
                    if (activeThread.status === STATUS_YIELD_TICK && !ranFirstTick) {
                        activeThread.status = STATUS_RUNNING;
                    }
                    if (activeThread.status === STATUS_RUNNING || activeThread.status === STATUS_YIELD) {
                        this.stepThread(activeThread, until);
                    }
                    if (activeThread.status === STATUS_RUNNING) numActiveThreads++;
                    if (this.threadDone(activeThread)) stoppedThread = true;
                }
            }
            if (from < threads.length) {
                // Walk the whole thread list in generated code. Threads added,
                // restarted or stopped by host imports during the pass update the
                // table in place, so the order matches the JavaScript loop below.
                values.refresh();
                const si = this.statePtr >> 2;
                const state = values.i32;
                state[si + (S_FIRST >> 2)] = ranFirstTick ? 1 : 0;
                state[si + (S_ACTIVE >> 2)] = 0;
                state[si + (S_IDLE >> 2)] = 0;
                state[si + (S_STOPPED >> 2)] = 0;
                state[si + (S_CURRENT >> 2)] = 0;
                state[si + (S_NEXT >> 2)] = from;
                let failed = false;
                this.inThreads = true;
                try {
                    for (;;) {
                        try {
                            runner(this.statePtr | 0);
                            break;
                        } catch (error) {
                            // Only the thread that failed ends; the ones after it still get their turn.
                            failed = true;
                            if (!this._failCurrent(error)) break;
                        }
                    }
                } finally {
                    this.inThreads = false;
                }
                values.refresh();
                values.i32[si + (S_CURRENT >> 2)] = 0;
                numActiveThreads += values.i32[si + (S_ACTIVE >> 2)] | 0;
                this.idle += values.i32[si + (S_IDLE >> 2)] | 0;
                if (values.i32[si + (S_STOPPED >> 2)] !== 0) stoppedThread = true;
                if (failed) {
                    // The counts cover only the part of the pass after the failure.
                    stoppedThread = true;
                    numActiveThreads++;
                }
            }
            ranFirstTick = true;
            this.activeThread = null;
            this.passes += 1 + this.unclocked - alone;
            runtime.syncVisualRedraw();
            if (this.idle < 0 && this.pendingCleanup.length) {
                this._flushPendingCleanup();
                stoppedThread = true;
            }

            if (stoppedThread) {
                let nextActiveThread = 0;
                const live = runtime.threads;
                // Threads started while the old table was held for a running pass
                // need room before their entries are written here.
                if (this.holdTable) this._ensureTable(live.length);
                values.refresh();
                const i32 = values.i32;
                const stateBase = this.statePtr >> 2;
                const tableBase = this.tablePtr >> 2;
                let rewrite = this.holdTable;
                for (let i = 0; i < live.length; i++) {
                    const thread = live[i];
                    const desc = thread.descPtr;
                    let done;
                    if (desc) {
                        const at = desc >> 2;
                        done = i32[at + (DESC_STATUS >> 2)] === STATUS_DONE ||
                            (i32[at + (DESC_FLAGS >> 2)] & FLAG_KILLED) !== 0;
                    } else done = this.threadDone(thread);
                    if (!done) {
                        live[nextActiveThread] = thread;
                        if (rewrite) values.u32[tableBase + nextActiveThread] = desc >>> 0;
                        nextActiveThread++;
                        continue;
                    }
                    rewrite = true;
                    thread.inThreads = false;
                    const target = thread.target;
                    const script = thread.script;
                    if (target && script) {
                        const slots = target._threadSlots;
                        if (slots && slots[script.index] === thread) slots[script.index] = undefined;
                    }
                    if (!thread.cleanedUp) {
                        if (!thread.framePtr && desc && (i32[(desc >> 2) + (DESC_FLAGS >> 2)] & FLAG_EXECUTING) === 0) {
                            thread.cleanedUp = true;
                            const at = desc >> 2;
                            thread._status = i32[at + (DESC_STATUS >> 2)];
                            thread._flags = i32[at + (DESC_FLAGS >> 2)];
                            thread.detached = true;
                            thread.descPtr = 0;
                            const slot = i32[at + 5] >>> 0;
                            if (this.slotThreads[slot] === thread) this.slotThreads[slot] = undefined;
                            this.deferredDescs.push(desc);
                            this._poolThread(thread);
                        } else {
                            this.cleanupThread(thread);
                        }
                    } else if (thread.recyclable) {
                        this._poolThread(thread);
                    }
                    // The thread object may already serve another script.
                    if (script) (doneScripts || (doneScripts = [])).push(script);
                }
                live.length = nextActiveThread;
                values.u32[stateBase + (S_COUNT >> 2)] = nextActiveThread;
                this._changed();
                this.holdTable = false;
                this._flushDeferred();
            } else if (numActiveThreads === this.idle) {
                // Neither the time, the input nor any variable is different in the next pass, so it would
                // go the same way. scratch-vm repeats it until the time for this frame has run out.
                this.passes = Math.max(this.passes, limit);
                break;
            }
        }

        this.activeThread = null;
        this.sweep();
        this._flushPendingCleanup();
        return doneScripts || NOTHING;
    }
}

export default Scheduler;
