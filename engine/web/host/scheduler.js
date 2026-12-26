//# allFunctionsCalledOnLoad
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this file,
// You can obtain one at https://mozilla.org/MPL/2.0/.
//
// Ported from TurboWarp/scratch-vm src/engine/sequencer.js and the thread
// lifecycle parts of src/engine/runtime.js. The executable representation is
// different (a compiled wasm entry point and one immutable frame per thread),
// but ordering, restarting, yielding, work-time, redraw, clone and stop rules
// intentionally follow those files.
//
// The threads lie in wasm memory. A script of a sprite or clone keeps its place there, and with it its
// frame, from one start to the next; what tells one thread from the one before is its generation. Only
// when a script starts over while its old thread still has something to do, such as when it starts itself
// over, does it get another place. So compiled code can send messages, wait, end and take turns without
// this file: rt_send, rt_busy, rt_sweep, rt_pass and rt_tick in rt.blood, and the compiler's `threads`.

import {
    BODY_BYTES, B_TARGET, B_VARS, B_SPRITE, B_FLAGS, B_PREV, B_NEXT, B_FREE_NEXT,
    B_LIVE_THREADS, B_FIRST_THREAD, B_HAT_THREADS,
    B_ORIGINAL, B_MATERIALIZED, B_DISPOSED, B_DIRTY_VARS, B_JS_OWNED, variableLayout
} from './targets.js';

export const STATUS_RUNNING = 0;
export const STATUS_PROMISE_WAIT = 1;
export const STATUS_YIELD = 2;
export const STATUS_YIELD_TICK = 3;
export const STATUS_DONE = 4;

const NOTHING = Object.freeze([]);
// Hats that start a running script over, and those that leave it alone. The last two are asked every frame.
const RESTARTS = {flag: true, broadcast: true, click: true, backdrop: true, key: false, clone: false, greater: false, touching: false};

// The words shared with compiled code, by their place among 4-byte words. rt.blood describes them too.
const S_TABLE = 0; // where the addresses of the threads are, in order; 0 for one that was taken out
const S_COUNT = 1;
const S_CAP = 2;
const S_FIRST = 3; // 0 in the first pass of a frame
const S_ACTIVE = 4; // threads still runnable
const S_IDLE = 5; // threads that only wait
const S_STOPPED = 6; // 1: some thread was found to be over and has to leave the table; 2: the next pass will differ
const S_CURRENT = 7; // the thread running right now
const S_NEXT = 8; // where the pass goes on; past the running thread while it runs
const S_GEN = 9; // changes whenever a run of waiting threads may no longer be one
const S_LAYOUT = 11; // changes when a message may have other receivers than before
const S_AGAIN = 12; // the next pass will differ from this one, however many threads only wait
const S_DETACHED = 13; // the host has to clean up after this pass, and until then only it starts scripts
const S_PASSES = 14; // of this frame
const S_EVERY = 15; // passes for each look at the clock
const S_LEFT = 16; // -1: time is up
const S_SAME = 17;
const S_LAST = 18; // f64: the time of the last look
const S_MESSAGES = 20; // KNOWN entries: the text of a message, 8 bytes, and where its receivers are
const S_ENDED = 21; // the scripts that ended since the host last asked, linked by T_ENDED; 1 at the end
export const S_SPRITES = 22;
export const S_SPRITE_COUNT = 23;
export const S_CLONE_COUNT = 24;
export const S_MAX_CLONES = 25;
export const S_NEXT_CLONE_ID = 26;
export const S_UNMAT = 27;
export const S_LAYER_HEAD = 28;
export const S_LAYER_TAIL = 29;
export const S_PICTURE = 30;
export const S_DIRTY_POOL = 31;
const S_BYTES = 128;
const KNOWN = 256;

// Per-sprite descriptor words (48 bytes = 12 i32 words).
export const SP_ORIG_PTR = 0;
export const SP_ORIG_BODY = 1;
export const SP_VARS_SIZE = 2;
export const SP_SCALAR_BYTES = 3;
export const SP_LIST_COUNT = 4;
export const SP_LIST_OFFS = 5;
export const SP_HAT_COUNT = 6;
export const SP_HAT_SCRIPTS = 7;
export const SP_FLAGS = 8;
export const SP_FREE_HEAD = 9;
export const SP_FREE_COUNT = 10;
export const SP_BYTES_W = 12;
const SP_BYTES = 48;
const SP_IS_STAGE = 1;
const SP_HAS_OTHER_HATS = 2;
const MOST_POOL = 300;

// A thread, the same way.
const T_FUNC = 0;
const T_TARGET = 1;
const T_FRAME = 2;
const T_STATUS = 3;
const T_SLOT = 5;
// A thread that only waits for variables to change has their bits here; the generated loop leaves it alone
// until one is written. The three words after it describe the waiting threads that follow it in the table.
const T_WATCH = 6;
const T_PLACE = 10; // in the table, or one of the next two
const NOWHERE = -1;
const LEFT_BEHIND = -2; // not in the table, but a pass over an older one may still run it
const T_GENERATION = 11;
const T_WAITED = 12; // the threads that it waits for: how many, room, and for each the address and generation
const T_SIZE = 13;
const T_ENDED = 14;
const T_BODY = 15;
const T_BYTES = 64;

const IO_BUDGET = 104, IO_GIVEN = 105, IO_SPENT = 107;

/** The place of a script in one sprite or clone. */
class Place {
    constructor (scheduler, ptr, slot, script, body) {
        this.scheduler = scheduler;
        this.ptr = ptr;
        this.at = ptr >>> 2;
        this.slot = slot;
        this.script = script;
        this.body = body;
        this.loose = false; // started by hand: no hat finds it
        this.last = null;
    }

    get target () { return this.body ? this.body.target : null; }
    get place () { return this; }
    get inThreads () { return this.scheduler.i32[this.at + T_PLACE] >= 0; }

    /** The thread that is there now. */
    get thread () {
        const generation = this.scheduler.i32[this.at + T_GENERATION];
        if (!this.last || this.last.generation !== generation) this.last = new Thread(this, generation);
        return this.last;
    }
}

/** One start of a script. Made only for those who ask. */
export class Thread {
    constructor (place, generation) {
        this.place = place;
        this.generation = generation;
        this.script = place.script;
        this.target = place.target;
        this.waitsFor = null;
        this.lastRest = null;
    }

    get over () { return this.place.scheduler.i32[this.place.at + T_GENERATION] !== this.generation; }
    get status () { return this.over ? STATUS_DONE : this.place.scheduler.i32[this.place.at + T_STATUS]; }
    set status (value) { if (!this.over) this.place.scheduler.i32[this.place.at + T_STATUS] = value; }
    get inThreads () { return !this.over && this.place.scheduler.i32[this.place.at + T_PLACE] >= 0; }
    get alive () { return this.status !== STATUS_DONE; }
    get stackClick () { return this.place.loose; }
    get descPtr () { return this.place.ptr; }
    get framePtr () { return this.place.scheduler.i32[this.place.at + T_FRAME] >>> 0; }
    get topBlock () { return this.script.id ?? this.script.index; }
    get id () { return `${this.target.id}&${this.topBlock}`; }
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
        this.runtime = runtime;
        this.timer = new StepTimer(runtime);
        // Passes that a frame takes, for replays of a recording. 0: as many as there is time for.
        this.passLimit = 0;
        this.passes = 0; // of the last frame
        this.slots = [null];
        this.spare = []; // by script: places that belong to no sprite
        this.left = []; // places given up to a pass that may still run them
        this.loose = [];
        this.fresh = null; // after "stop all" within a pass: the table that is used from now on
        this.stopped = false; // some thread was stopped since the last sweep
        this.clonePlan = runtime.scriptsByHat.get('clone') || null;
        const {rt} = runtime;
        const words = rt.rt_alloc(S_BYTES) >>> 0, messages = rt.rt_alloc(KNOWN * 16) >>> 0, table = rt.rt_alloc(64 * 4) >>> 0;
        this.s = words >>> 2;
        this.io = runtime.ioPtr >>> 2;
        const {i32} = this, {s} = this;
        i32.fill(0, s, s + (S_BYTES >>> 2));
        i32.fill(-1, messages >>> 2, (messages >>> 2) + (KNOWN * 4)); // no value is this
        i32[s + S_TABLE] = table;
        i32[s + S_CAP] = 64;
        i32[s + S_GEN] = i32[s + S_LAYOUT] = i32[s + S_EVERY] = i32[s + S_ENDED] = 1;
        i32[s + S_MESSAGES] = messages;
        i32[s + S_CLONE_COUNT] = runtime._cloneCounter || 0;
        i32[s + S_MAX_CLONES] = Math.max(0, Math.min(0x7fffffff, Math.floor(+runtime.config.maxClones || 0)));
        i32[s + S_NEXT_CLONE_ID] = 1;
        this._initSprites();
        if (rt.rt_sched) rt.rt_sched(words);
    }

    _initSprites () {
        const {runtime, s} = this, {rt} = runtime, originals = runtime.originalTargets || [];
        const n = originals.length;
        if (!n) return;
        const spritesPtr = rt.rt_alloc(n * SP_BYTES) >>> 0;
        const otherHats = new Uint8Array(n);
        for (const script of runtime.scripts) {
            if (script.hat !== 'clone' && script.target >= 0 && script.target < n) otherHats[script.target] = 1;
        }
        for (let k = 0; k < n; k++) {
            const target = originals[k], info = target.info;
            const wb = rt.rt_alloc(BODY_BYTES) >>> 0;
            target.body.wasmBody = wb;
            const {lists, scalarBytes} = variableLayout(info);
            const listOffsPtr = lists.length ? rt.rt_alloc(lists.length * 4) >>> 0 : 0;
            const hats = (this.clonePlan && this.clonePlan[k]) || NOTHING;
            const hatPtr = hats.length ? rt.rt_alloc(hats.length * 8) >>> 0 : 0;
            const {i32} = this;
            const b = wb >>> 2;
            i32.fill(0, b, b + (BODY_BYTES >>> 2));
            i32[b + B_TARGET] = target.ptr;
            i32[b + B_VARS] = (info.vars || 0) >>> 0;
            i32[b + B_SPRITE] = k;
            i32[b + B_FLAGS] = B_ORIGINAL | B_MATERIALIZED | B_JS_OWNED;
            if (listOffsPtr) {
                const lo = listOffsPtr >>> 2;
                for (let j = 0; j < lists.length; j++) i32[lo + j] = lists[j];
            }
            if (hatPtr) {
                const hp = hatPtr >>> 2;
                for (let j = 0; j < hats.length; j++) {
                    i32[hp + j * 2] = hats[j].func | 0;
                    i32[hp + j * 2 + 1] = hats[j].frame | 0;
                }
            }
            const sp = (spritesPtr >>> 2) + k * SP_BYTES_W;
            i32[sp + SP_ORIG_PTR] = target.ptr;
            i32[sp + SP_ORIG_BODY] = wb;
            i32[sp + SP_VARS_SIZE] = info.varsSize >>> 0;
            i32[sp + SP_SCALAR_BYTES] = scalarBytes | 0;
            i32[sp + SP_LIST_COUNT] = lists.length;
            i32[sp + SP_LIST_OFFS] = listOffsPtr;
            i32[sp + SP_HAT_COUNT] = hats.length;
            i32[sp + SP_HAT_SCRIPTS] = hatPtr;
            i32[sp + SP_FLAGS] = (target.isStage ? SP_IS_STAGE : 0) | (otherHats[k] ? SP_HAS_OTHER_HATS : 0);
            i32[sp + SP_FREE_HEAD] = 0;
            i32[sp + SP_FREE_COUNT] = 0;
        }
        const {i32} = this;
        i32[s + S_SPRITES] = spritesPtr;
        i32[s + S_SPRITE_COUNT] = n;
        // Initialize doubly-linked layer list from executableTargets (back to front).
        const exec = runtime.executableTargets;
        let prev = 0;
        for (let i = 0; i < exec.length; i++) {
            const wb = exec[i].body.wasmBody;
            if (!wb) continue;
            i32[(wb >>> 2) + B_PREV] = prev;
            i32[(wb >>> 2) + B_NEXT] = 0;
            if (prev) i32[(prev >>> 2) + B_NEXT] = wb;
            else i32[s + S_LAYER_HEAD] = wb;
            prev = wb;
        }
        i32[s + S_LAYER_TAIL] = prev;
    }

    static get WARP_TIME () { return 500; }

    /** The memory as words, which moves when it grows. */
    get i32 () {
        const {values} = this.runtime;
        values.refresh();
        return values.i32;
    }

    /** False where the time is made up, for comparing. */
    get inRealTime () { return this.timer.timeElapsed === StepTimer.prototype.timeElapsed; }

    _placeAt (ptr, i32 = this.i32) {
        const slot = i32[(ptr >>> 2) + T_SLOT];
        const place = slot ? this.slots[slot] : null;
        return place && place.body ? place : this._adoptPlace(ptr);
    }

    _scriptForWasmThread (ptr, i32) {
        const at = ptr >>> 2, wb = i32[at + T_BODY] >>> 0;
        if (!wb) return null;
        const spriteIdx = i32[(wb >>> 2) + B_SPRITE], func = i32[at + T_FUNC];
        const hats = this.clonePlan && this.clonePlan[spriteIdx];
        if (!hats) return null;
        if (hats.length === 1) return hats[0];
        for (let i = 0; i < hats.length; i++) if ((hats[i].func | 0) === func) return hats[i];
        return hats[0];
    }

    _adoptPlace (ptr) {
        this.runtime.syncClones();
        const {i32} = this, at = ptr >>> 2;
        const slot = i32[at + T_SLOT];
        if (slot) return this.slots[slot];
        const script = this._scriptForWasmThread(ptr, i32);
        const place = new Place(this, ptr, this.slots.length, script, null);
        this.slots.push(place);
        i32[at + T_SLOT] = place.slot;
        return place;
    }

    /** Adopts wasm-allocated clone-hat thread descriptors into a newly materialized JS body. */
    adoptCloneThreads (jsBody, wasmBody, spriteIdx) {
        const hats = this.clonePlan && this.clonePlan[spriteIdx];
        if (!hats || !hats.length) return;
        const {i32} = this, wb = wasmBody >>> 2, n = hats.length;
        const places = jsBody.places ||= new Map();
        const hlist = n > 1 ? (i32[wb + B_HAT_THREADS] >>> 0) >>> 2 : 0;
        for (let k = 0; k < n; k++) {
            const ptr = (n === 1 ? i32[wb + B_FIRST_THREAD] : i32[hlist + k]) >>> 0;
            if (!ptr) continue;
            const at = ptr >>> 2, slot = i32[at + T_SLOT];
            let place;
            if (slot) {
                place = this.slots[slot];
                place.body = jsBody;
                place.last = null;
            } else {
                place = new Place(this, ptr, this.slots.length, hats[k], jsBody);
                this.slots.push(place);
                i32[at + T_SLOT] = place.slot;
            }
            places.set(hats[k].index, place);
        }
        jsBody.singlePlace = places.size === 1 ? places.values().next().value : null;
    }

    /** Returns an idle wasm-allocated body back to its sprite's wasm free list. */
    returnWasmBody (jsBody, spriteIdx) {
        const {i32, s} = this, sprites = i32[s + S_SPRITES] >>> 0;
        if (!sprites || spriteIdx >= i32[s + S_SPRITE_COUNT]) return false;
        const sp = (sprites >>> 2) + spriteIdx * SP_BYTES_W;
        if (i32[sp + SP_FREE_COUNT] >= MOST_POOL) return false;
        const wb = jsBody.wasmBody;
        if (jsBody.places) {
            for (const place of jsBody.places.values()) {
                this._clean(place);
                if ((this.i32[place.at + T_BODY] >>> 0) === wb) {
                    place.body = null;
                    place.last = null;
                    this.i32[place.at + T_PLACE] = NOWHERE;
                    this.i32[place.at + T_STATUS] = STATUS_DONE;
                } else {
                    this._release(place);
                }
            }
            jsBody.places = null;
            jsBody.singlePlace = null;
        }
        const now = this.i32, b = wb >>> 2;
        now[b + B_FLAGS] = B_DISPOSED;
        now[b + B_PREV] = 0;
        now[b + B_NEXT] = 0;
        now[b + B_LIVE_THREADS] = 0;
        now[b + B_FREE_NEXT] = now[sp + SP_FREE_HEAD];
        now[sp + SP_FREE_HEAD] = wb;
        now[sp + SP_FREE_COUNT]++;
        return true;
    }

    _releaseWasmThread (ptr, i32) {
        const b = i32[(ptr >>> 2) + T_BODY] >>> 0;
        if (!b) return;
        const bw = b >>> 2, bflags = i32[bw + B_FLAGS];
        if (bflags & B_JS_OWNED) return;
        const lt = (i32[bw + B_LIVE_THREADS] - 1) | 0;
        i32[bw + B_LIVE_THREADS] = lt;
        if (lt === 0 && (bflags & B_DISPOSED)) {
            const {s} = this, sp = (i32[s + S_SPRITES] >>> 2) + i32[bw + B_SPRITE] * SP_BYTES_W;
            if (i32[bw + B_VARS]) {
                i32[bw + B_FLAGS] = bflags | B_DIRTY_VARS;
                i32[s + S_DIRTY_POOL] = 1;
            }
            i32[bw + B_FREE_NEXT] = i32[sp + SP_FREE_HEAD];
            i32[sp + SP_FREE_HEAD] = b;
            i32[sp + SP_FREE_COUNT]++;
        }
    }

    /** The thread that runs right now. */
    get activeThread () {
        const ptr = this.i32[this.s + S_CURRENT] >>> 0;
        return ptr ? this._placeAt(ptr).thread : null;
    }
    /** Its place, for those who need no more. */
    get activePlace () {
        const {i32} = this, ptr = i32[this.s + S_CURRENT] >>> 0;
        return ptr ? this._placeAt(ptr, i32) : null;
    }
    set activeThread (thread) { this.i32[this.s + S_CURRENT] = thread ? thread.place.ptr : 0; }

    _places () {
        this.runtime.syncClones();
        if (this.fresh) return this.fresh;
        const {i32, s} = this, table = i32[s + S_TABLE] >>> 2, places = [];
        for (let i = 0, n = i32[s + S_COUNT]; i < n; i++) if (i32[table + i]) places.push(this._placeAt(i32[table + i] >>> 0));
        return places;
    }

    /** All threads in the order in which they take turns. */
    get threads () { return this._places().map(place => place.thread); }

    /** A message may have other receivers than before. */
    layoutChanged () { this.i32[this.s + S_LAYOUT]++; }

    /** The next pass will differ from this one, however many threads only wait. */
    mustPassAgain () { this.i32[this.s + S_AGAIN] = 1; }

    // The running thread has to come back here at the end of its turn.
    _noBudget (i32 = this.i32) {
        const rest = i32[this.io + IO_BUDGET];
        if (!rest) return;
        i32[this.io + IO_GIVEN] -= rest;
        i32[this.io + IO_BUDGET] = 0;
        i32[this.s + S_LEFT] += rest; // as many passes may still go by without a look at the clock
    }

    _newPlace (script, body) {
        const spare = this.spare[script.index];
        if (spare && spare.length) {
            const place = spare.pop();
            place.body = body;
            this.i32[place.at + T_TARGET] = body.ptr;
            return place;
        }
        const {rt} = this.runtime, size = (script.frame + 7) & ~7;
        const ptr = rt.rt_alloc(T_BYTES) >>> 0, frame = size ? rt.rt_alloc(size) >>> 0 : 0;
        // For good: an empty frame holds nothing. It takes memory as well, which can move all of it: before the view below.
        if (frame) rt.rt_root_add(frame, size);
        const place = new Place(this, ptr, this.slots.length, script, body), {i32} = this;
        this.slots.push(place);
        i32.fill(0, place.at, place.at + (T_BYTES >>> 2));
        if (frame) i32.fill(0, frame >>> 2, (frame + size) >>> 2);
        i32[place.at + T_FUNC] = script.func;
        i32[place.at + T_TARGET] = body.ptr;
        i32[place.at + T_FRAME] = frame;
        i32[place.at + T_SIZE] = size;
        i32[place.at + T_STATUS] = STATUS_DONE;
        i32[place.at + T_SLOT] = place.slot;
        i32[place.at + T_PLACE] = NOWHERE;
        return place;
    }

    _placeOf (script, target) {
        const {body} = target, places = body.places ||= new Map();
        let place = places.get(script.index);
        if (!place) {
            places.set(script.index, place = this._newPlace(script, body));
            body.singlePlace = places.size === 1 ? place : null;
        }
        return place;
    }

    // Nothing runs there any more, and the sprite it was for is gone or has another one.
    _release (place) {
        place.body = null;
        place.last = null;
        place.loose = false;
        const {i32} = this;
        i32[place.at + T_PLACE] = NOWHERE;
        i32[place.at + T_GENERATION]++;
        i32[place.at + T_BODY] = 0;
        (this.spare[place.script.index] ||= []).push(place);
    }

    /** No pass will run any of the scripts there. Their frames are empty then. */
    isIdle (body) {
        const {i32} = this;
        if (i32[this.s + S_CURRENT] && (i32[(i32[this.s + S_CURRENT] >>> 2) + T_TARGET] >>> 0) === body.ptr) return false;
        if (body.places) {
            if (body.singlePlace) {
                if (i32[body.singlePlace.at + T_PLACE] !== NOWHERE) return false;
            } else {
                for (const place of body.places.values()) if (i32[place.at + T_PLACE] !== NOWHERE) return false;
            }
        }
        return true;
    }

    /** The memory of a clone is given back. */
    releaseBody (body) {
        if (!body.places) return;
        this.sweep();
        if (body.singlePlace) {
            this._clean(body.singlePlace);
            this._release(body.singlePlace);
        } else {
            for (const place of body.places.values()) {
                this._clean(place);
                this._release(place);
            }
        }
        body.places = null;
        body.singlePlace = null;
    }

    // Empties the frame. Those of custom blocks still running are linked at +4; compiled code zeroes links it
    // has already released. Each of them can be a GC root, so it stops being one first.
    _clean (place) {
        const {rt} = this.runtime, {i32} = this, frame = i32[place.at + T_FRAME] >>> 2;
        if (!frame) return;
        let child = i32[frame + 1] >>> 0;
        while (child) {
            const next = i32[(child + 4) >>> 2] >>> 0;
            rt.rt_root_remove(child);
            rt.rt_free(child);
            child = next;
        }
        i32.fill(0, frame, frame + (i32[place.at + T_SIZE] >>> 2));
    }

    _ensureRoom (need) {
        const {rt} = this.runtime, {s} = this;
        let cap = this.i32[s + S_CAP];
        if (need <= cap) return;
        while (cap < need) cap *= 2;
        const table = rt.rt_alloc(cap * 4) >>> 0, {i32} = this, old = i32[s + S_TABLE] >>> 0;
        i32.copyWithin(table >>> 2, old >>> 2, (old >>> 2) + i32[s + S_COUNT]);
        i32[s + S_TABLE] = table;
        i32[s + S_CAP] = cap;
        rt.rt_free(old);
    }

    // At the end, as a new thread.
    _push (place) {
        const {s} = this;
        let {i32} = this, at;
        if (this.fresh) at = this.fresh.push(place) - 1;
        else {
            at = i32[s + S_COUNT];
            if (at + 1 > i32[s + S_CAP]) {
                this._ensureRoom(at + 1);
                i32 = this.i32;
            }
            i32[(i32[s + S_TABLE] >>> 2) + at] = place.ptr;
            i32[s + S_COUNT] = at + 1;
        }
        i32[place.at + T_PLACE] = at;
        i32[place.at + T_STATUS] = STATUS_RUNNING;
        this._noBudget(i32);
        return place;
    }

    _forgetWatch (place, i32) {
        i32[place.at + T_WATCH] = 0;
        i32[this.s + S_GEN]++;
    }

    // Leaves a place to the pass that may still run it. Its script gets another one.
    _replace (place) {
        const {script, body} = place, next = this._newPlace(script, body);
        this.left.push(place);
        body.places.set(script.index, next);
        if (body.singlePlace === place) body.singlePlace = next;
        this.layoutChanged();
        this.i32[this.s + S_DETACHED] = 1; // come back after this pass
        return next;
    }

    // Starts the script anew, or lets it go on: null.
    _start (place, restarts) {
        const {i32, s} = this, at = i32[place.at + T_PLACE];
        if (at === NOWHERE) return this._push(place);
        if (at === LEFT_BEHIND) return this._push(this._replace(place));
        const running = (i32[s + S_CURRENT] >>> 0) === place.ptr;
        if (restarts) {
            // In the same place of the table. A script that starts itself over goes on until it waits or ends, and
            // counts in this pass like any other, but it has left the table.
            const next = running ? this._replace(place) : place, now = this.i32;
            if (running) now[place.at + T_PLACE] = NOWHERE;
            else this._clean(place);
            now[place.at + T_GENERATION]++;
            this._forgetWatch(next, now);
            this._put(at, next);
            now[next.at + T_PLACE] = at;
            now[next.at + T_STATUS] = STATUS_RUNNING;
            this.mustPassAgain(); // it may be past its place
            this._noBudget(now);
            return next;
        }
        if (i32[place.at + T_STATUS] !== STATUS_DONE) return null;
        this._put(at, null);
        if (running) return this._push(this._replace(place));
        this._clean(place);
        i32[place.at + T_GENERATION]++;
        this._forgetWatch(place, i32);
        return this._push(place);
    }

    _put (at, place) {
        const {i32} = this;
        if (this.fresh) this.fresh[at] = place;
        else i32[(i32[this.s + S_TABLE] >>> 2) + at] = place ? place.ptr : 0;
    }

    // The scripts that a hat starts, in order, as places. For messages, rt_send reads them too.
    _receivers (plan) {
        const to = plan.receivers ||= {ptr: 0, room: 0, layout: 0, places: []};
        if (to.layout === this.i32[this.s + S_LAYOUT]) return to;
        this.runtime.syncClones();
        const layout = this.i32[this.s + S_LAYOUT];
        const places = to.places = [], targets = this.runtime.executableTargets;
        for (let i = targets.length - 1; i >= 0; i--) {
            const target = targets[i], scripts = target.disposed ? null : plan[target.infoIndex];
            if (scripts) for (const script of scripts) places.push(this._placeOf(script, target));
        }
        to.layout = layout;
        if (to.ptr) this._writeReceivers(to);
        return to;
    }

    _writeReceivers (to) {
        const {rt} = this.runtime, n = to.places.length;
        if (!to.ptr || to.room < n) {
            const old = to.ptr;
            to.room = Math.max(4, n, to.room * 2);
            to.ptr = rt.rt_alloc(8 + (to.room * 4)) >>> 0;
            if (old) {
                const {i32, s} = this;
                for (let i = 0, at = (i32[s + S_MESSAGES] >>> 2) + 2; i < KNOWN; i++, at += 4) if ((i32[at] >>> 0) === old) i32[at] = to.ptr;
                rt.rt_free(old);
            }
        }
        const {i32} = this, at = to.ptr >>> 2;
        i32[at] = to.layout;
        i32[at + 1] = n;
        for (let i = 0; i < n; i++) i32[at + 2 + i] = to.places[i].ptr;
    }

    /** From now on compiled code sends this message itself. `text`: one that the project holds, whose address stays. */
    know (text, plan) {
        const to = this._receivers(plan);
        if (!to.ptr) this._writeReceivers(to);
        const low = Number(text & 0xffffffffn) | 0, {i32} = this;
        const at = (i32[this.s + S_MESSAGES] >>> 2) + (((low >>> 3) & (KNOWN - 1)) * 4);
        i32[at] = low;
        i32[at + 1] = Number(text >> 32n) | 0;
        i32[at + 2] = to.ptr;
    }

    /**
     * startHats, including the target order and restart rules of runtime.js. Hat names are the compact names in
     * the compiler's info JSON. `quiet`: nobody asks which threads have started.
     */
    startHats (hat, argument = null, optTarget = null, quiet = false) {
        const plan = this.runtime.planFor(hat, argument), restarts = RESTARTS[hat];
        if (!plan || restarts === undefined || (optTarget && optTarget.disposed)) return NOTHING;
        const started = quiet ? null : [];
        const start = place => {
            const now = this._start(place, restarts);
            if (now && started) started.push(now.thread);
        };
        if (hat === 'greater' || hat === 'touching') {
            this.startEdgeHats(hat);
            return NOTHING;
        }
        if (optTarget) for (const script of plan[optTarget.infoIndex] || NOTHING) start(this._placeOf(script, optTarget));
        else for (const place of this._receivers(plan).places) start(place);
        return started || NOTHING;
    }

    /** "When I start as a clone" of a new one. */
    startClone (clone) {
        const scripts = this.clonePlan && this.clonePlan[clone.infoIndex];
        if (scripts) for (let i = 0; i < scripts.length; i++) this._start(this._placeOf(scripts[i], clone), false);
    }

    _edgeReceivers (hat) {
        const plan = this.runtime.planFor(hat, null);
        if (!plan) return 0;
        const to = this._receivers(plan);
        if (!to.ptr) this._writeReceivers(to);
        return to.ptr;
    }

    // Scratch evaluates edge-triggered hat predicates immediately after the hats have been collected, before the
    // ordinary sequencer pass. rt_edges_begin decides the starts and the compiled `edges` entry runs all predicates
    // in one crossing; each script still knows its own previous value and yields once when the edge fires.
    startEdgeHats (only = null) {
        const {edges} = this.runtime.projectExports;
        if (!edges) return;
        const touching = !only || only === 'touching' ? this._edgeReceivers('touching') : 0;
        const greater = !only || only === 'greater' ? this._edgeReceivers('greater') : 0;
        if (!touching && !greater) return;
        try {
            edges(this.s << 2, touching, greater);
        } catch (error) {
            // The hats that had no turn are in the table: the pass runs them, and stops only the one that fails.
            this.runtime.errors.push(`edge hats: ${error && error.stack || error}`);
            this.i32[this.s + S_CURRENT] = 0;
        }
    }

    /** Starts one script by hand. Hats neither start it over nor mind that it runs. */
    _pushThread (script, target) {
        const place = this._newPlace(script, target.body);
        place.loose = true;
        this.loose.push(place);
        return this._push(place).thread;
    }

    /** Ends a thread. It stays in the table until the pass is over. */
    _stopThread (thread) { if (thread.inThreads) this._stop(thread.place); }

    _stop (place) {
        const {i32, s} = this;
        i32[place.at + T_STATUS] = STATUS_DONE;
        this._forgetWatch(place, i32);
        this._noBudget(i32);
        this.mustPassAgain();
        this.stopped = true;
        // The pass takes care of the one that runs when it returns.
        if ((i32[s + S_CURRENT] >>> 0) !== place.ptr) this._clean(place);
    }

    /** Ends the threads of a sprite or clone. `exception`: the running one. */
    stopTarget (target, exception = null) {
        const except = exception && exception.place, {body} = target;
        if (body.places) {
            if (body.singlePlace) {
                if (body.singlePlace !== except && body.singlePlace.inThreads) this._stop(body.singlePlace);
            } else {
                for (const place of body.places.values()) if (place !== except && place.inThreads) this._stop(place);
            }
        }
        for (const place of this.loose) if (place.body === body && place !== except && place.inThreads) this._stop(place);
    }

    stopAll () {
        const {i32, s} = this, current = i32[s + S_CURRENT] >>> 0;
        // As in scratch-vm, only the script that asked stops at once: the others in the same pass
        // still get their turn, and nothing runs them again.
        if (current) this._stop(this._placeAt(current));
        if (!current || this.fresh) {
            const places = this._places();
            if (this.fresh) this.fresh = [];
            else i32[s + S_COUNT] = 0;
            this._drop(places);
            return;
        }
        for (const place of this._places()) i32[place.at + T_PLACE] = LEFT_BEHIND;
        i32[s + S_DETACHED] = 1;
        this.fresh = [];
    }

    // Threads of a table that is no longer in use.
    _drop (places) {
        for (const place of places) {
            if (!place) continue;
            const {i32} = this;
            i32[place.at + T_STATUS] = STATUS_DONE;
            i32[place.at + T_PLACE] = NOWHERE;
            i32[place.at + T_GENERATION]++;
            this._forgetWatch(place, i32);
            this._clean(place);
            this._releaseWasmThread(place.ptr, this.i32);
        }
    }

    // After a pass: the table that "stop all" has begun takes the place of the old one, and places that only the
    // pass still knew can be used again.
    _settle () {
        if (this.fresh) {
            this.runtime.syncClones();
            const {fresh, i32, s} = this, table = i32[s + S_TABLE] >>> 2, old = [];
            for (let i = 0; i < i32[s + S_COUNT]; i++) if (i32[table + i]) old.push(this._placeAt(i32[table + i] >>> 0));
            this.fresh = null;
            i32[s + S_COUNT] = 0;
            this._drop(old);
            this._ensureRoom(fresh.length);
            const now = this.i32, to = now[s + S_TABLE] >>> 2;
            fresh.forEach((place, i) => { now[to + i] = place ? place.ptr : 0; });
            now[s + S_COUNT] = fresh.length;
            now[s + S_STOPPED] |= 1;
        }
        if (this.left.length) for (const place of this.left.splice(0)) {
            this._clean(place);
            this._release(place);
        }
        const {i32, s} = this;
        i32[s + S_DETACHED] = 0;
        // One that was stopped after its turn stays until the next pass finds it, as in scratch-vm: whoever waits
        // for it can tell.
        if (i32[s + S_STOPPED] & 1) this._sweep();
    }

    /** Between two frames: forgets the threads that were stopped. */
    sweep () {
        if (this.stopped) this._sweep();
    }

    // Takes the threads that are over out of the table.
    _sweep () {
        this.stopped = false;
        const {i32, s} = this, table = i32[s + S_TABLE] >>> 2;
        let kept = 0;
        for (let i = 0, n = i32[s + S_COUNT]; i < n; i++) {
            const ptr = i32[table + i] >>> 0, at = ptr >>> 2;
            if (!ptr) continue;
            if (i32[at + T_STATUS] !== STATUS_DONE) {
                i32[table + kept] = ptr;
                i32[at + T_PLACE] = kept++;
                continue;
            }
            this._clean(this._placeAt(ptr));
            const now = this.i32;
            now[at + T_PLACE] = NOWHERE;
            now[at + T_GENERATION]++;
            if (!now[at + T_ENDED]) {
                now[at + T_ENDED] = now[s + S_ENDED];
                now[s + S_ENDED] = ptr;
            }
            this._releaseWasmThread(ptr, now);
        }
        this.i32[s + S_COUNT] = kept;
        this.i32[s + S_GEN]++;
    }

    // The scripts that have ended since the last time, each once.
    _takeEnded () {
        const {i32, s} = this;
        let ptr = i32[s + S_ENDED] >>> 0;
        if (ptr === 1) return NOTHING;
        const scripts = [];
        while (ptr !== 1) {
            const at = ptr >>> 2, slot = i32[at + T_SLOT];
            const script = slot ? this.slots[slot].script : this._scriptForWasmThread(ptr, i32);
            if (script) scripts.push(script);
            const next = i32[at + T_ENDED] >>> 0;
            i32[at + T_ENDED] = 0;
            ptr = next;
        }
        i32[s + S_ENDED] = 1;
        return scripts;
    }

    /** Has the running thread wait for these: a handle for `busy`, or 0. */
    waitFor (threads) {
        const current = this.i32[this.s + S_CURRENT] >>> 2;
        if (!threads.length || !current) return 0;
        const {rt} = this.runtime;
        let ptr = this.i32[current + T_WAITED] >>> 0;
        if (!ptr || this.i32[(ptr >>> 2) + 1] < threads.length) {
            if (ptr) rt.rt_free(ptr);
            const room = Math.max(3, threads.length);
            ptr = rt.rt_alloc(8 + (room * 8)) >>> 0;
            const {i32} = this;
            i32[current + T_WAITED] = ptr;
            i32[(ptr >>> 2) + 1] = room;
        }
        const {i32} = this, at = ptr >>> 2;
        i32[at] = threads.length;
        threads.forEach((thread, i) => {
            i32[at + 2 + (i * 2)] = thread.place.ptr;
            i32[at + 3 + (i * 2)] = thread.generation;
        });
        return ptr;
    }

    isWaitingThread (thread) {
        const {status} = thread;
        return status === STATUS_PROMISE_WAIT || status === STATUS_YIELD_TICK || status === STATUS_DONE || !thread.inThreads;
    }

    // Gives a thread its turn, and returns what its script did.
    _run (place) {
        const {runtime, s} = this, before = this.i32;
        before[s + S_CURRENT] = place.ptr;
        if (before[place.at + T_WATCH]) this._forgetWatch(place, before);
        let result = 0;
        try {
            result = runtime.projectExports.run(place.script.func | 0, before[place.at + T_TARGET] | 0, before[place.at + T_FRAME]) | 0;
        } catch (error) {
            runtime.errors.push(`${place.target ? place.target.name : 'clone'}: ${error && error.stack || error}`);
        }
        const {i32} = this;
        if (i32[place.at + T_STATUS] !== STATUS_DONE) {
            i32[place.at + T_STATUS] = result === 0 ? STATUS_DONE : result === 2 ? STATUS_YIELD_TICK : STATUS_RUNNING;
        }
        if (result === 2) this.mustPassAgain();
        return result;
    }

    // One pass, thread by thread, where the compiled loop is missing. The table is read again for every thread, as
    // they add, replace and stop others.
    _pass () {
        const {s} = this;
        let active = 0, idle = 0, stopped = 0;
        for (let i = 0; i < this.i32[s + S_COUNT]; i++) {
            const {i32} = this, ptr = i32[(i32[s + S_TABLE] >>> 2) + i] >>> 0, at = ptr >>> 2;
            if (!ptr || i32[at + T_STATUS] === STATUS_DONE) {
                stopped = 1;
                continue;
            }
            if (i32[at + T_STATUS] === STATUS_YIELD_TICK && !i32[s + S_FIRST]) i32[at + T_STATUS] = STATUS_RUNNING;
            // 3 and 4: it stopped where it had stopped before, and changed nothing on the way there.
            if ((i32[at + T_STATUS] === STATUS_RUNNING || i32[at + T_STATUS] === STATUS_YIELD) && this._run(this._placeAt(ptr)) >= 3) idle++;
            const status = this.i32[at + T_STATUS];
            if (status === STATUS_RUNNING) active++;
            else if (status === STATUS_DONE) stopped = 1;
        }
        const {i32} = this;
        i32[s + S_ACTIVE] = active;
        i32[s + S_IDLE] = idle;
        i32[s + S_STOPPED] = stopped | (i32[s + S_AGAIN] * 2);
        i32[s + S_FIRST] = 1;
        i32[s + S_AGAIN] = 0;
        i32[s + S_PASSES]++;
    }

    // Ends the thread the generated loop was running when it threw. False if there was none.
    _failCurrent (error) {
        const {i32, s, runtime} = this, ptr = i32[s + S_CURRENT] >>> 0;
        const place = ptr ? this._placeAt(ptr) : null;
        runtime.errors.push(`${place ? place.target.name : 'threads'}: ${error && error.stack || error}`);
        if (!place) return false;
        i32[s + S_CURRENT] = 0;
        i32[place.at + T_STATUS] = STATUS_DONE;
        // The counts cover only the part of the pass after the failure.
        return true;
    }

    /** Runs the scripts for one frame, and returns those that ended. */
    stepThreads () {
        const {runtime, s} = this, WORK_TIME = 0.75 * runtime.currentStepTime, limit = this.passLimit;
        runtime.updateCurrentMSecs();
        this.timer.start();
        {
            const {i32} = this;
            i32[s + S_FIRST] = i32[s + S_AGAIN] = i32[s + S_PASSES] = i32[s + S_LEFT] = i32[s + S_SAME] = 0;
            runtime.values.f64[(s + S_LAST) >>> 1] = this.timer.startTime;
        }
        // Measurements that count the passes replace timeElapsed, and see every one.
        const until = limit ? -limit : this.inRealTime && !runtime.turboMode ? this.timer.startTime + WORK_TIME : 0;
        // A wait inside a block without screen refresh cannot end in this step. Scratch turns in circles for half a second
        // and then ends the step. With quickWaits, the script says so at once (2), and the step ends without the half second.
        this.i32[this.io + IO_SPENT] = runtime.quickWaits && !limit && this.inRealTime ? 1 : 0;
        const {threads} = runtime.projectExports;
        let active = Infinity;
        while (this.i32[s + S_COUNT] > 0 && active > 0 && this.i32[s + S_LEFT] !== -1 && this.i32[this.io + IO_SPENT] !== 2 &&
               (limit ? this.i32[s + S_PASSES] < limit : this.timer.timeElapsed() < WORK_TIME &&
               (runtime.turboMode || !runtime.redrawRequested))) {
            let failed = false;
            if (threads) {
                this.i32[s + S_NEXT] = 0;
                for (;;) {
                    try {
                        threads(s << 2, until);
                        break;
                    } catch (error) {
                        // Only the thread that failed ends; the ones after it still get their turn.
                        failed = true;
                        if (!this._failCurrent(error)) break;
                    }
                }
            } else this._pass();
            const {i32} = this;
            i32[s + S_CURRENT] = 0;
            if (failed) i32[s + S_STOPPED] |= 1;
            active = failed ? 1 : i32[s + S_ACTIVE];
            const changed = i32[s + S_STOPPED] !== 0;
            runtime.syncVisualRedraw();
            this._settle();
            // Neither the time, the input nor any variable is different in the next pass, so it would
            // go the same way. scratch-vm repeats it until the time for this frame has run out.
            if (!changed && active === i32[s + S_IDLE]) {
                this.i32[s + S_PASSES] = Math.max(this.i32[s + S_PASSES], limit);
                break;
            }
        }
        this.passes = this.i32[s + S_PASSES];
        runtime.syncClones();
        if (this.loose.length) this.loose = this.loose.filter(place => {
            if (this.i32[place.at + T_PLACE] !== NOWHERE) return true;
            this._release(place);
            return false;
        });
        return this._takeEnded();
    }
}

export default Scheduler;
