//# allFunctionsCalledOnLoad
// Host-side view of the fixed 272-byte target structure used by rt.wasm.

let nextCloneId = 1;
let nextHostId = 1;

const NO_VALUES = Object.freeze(Object.create(null));
const NO_SOUND_EFFECTS = Object.freeze({pitch: 0, pan: 0});
// Of each sprite, as many as there can be clones.
const MOST_GONE = 300;

export const TARGET_BYTES = 272;
export const BODY_BYTES = 48;
export const LEGACY_PEN_MARK = 0xa1;

// Word offsets (i32) inside the 48-byte Body metadata block (at targetPtr + 272 for clones).
export const B_TARGET = 0;
export const B_VARS = 1;
export const B_SPRITE = 2;
export const B_FLAGS = 3;
export const B_PREV = 4;
export const B_NEXT = 5;
export const B_FREE_NEXT = 6;
export const B_LIVE_THREADS = 7;
export const B_FIRST_THREAD = 8;
export const B_HAT_THREADS = 9;

export const B_ORIGINAL = 1;
export const B_MATERIALIZED = 2;
export const B_DISPOSED = 4;
export const B_DIRTY_VARS = 8;
export const B_SLOW = 16;
export const B_JS_OWNED = 32;

export const TargetOffset = {
    x: 0, y: 8, direction: 16, size: 24, volume: 32,
    effects: 40, costume: 96, visible: 100, draggable: 104,
    rotationStyle: 108, spriteIndex: 112, cloneId: 116, penDown: 120,
    isStage: 124, penSize: 128, penColor: 136, penSaturation: 144,
    penBrightness: 152, penTransparency: 160, penRGBA: 168,
    vars: 184, costumeBase: 188, costumeCount: 192, dirty: 196,
    penSet: 256
};

// Where a sprite's lists are among its variables, and the stretches of eight-byte slots between them.
const layouts = new WeakMap();
export function variableLayout (info) {
    let layout = layouts.get(info);
    if (layout) return layout;
    const lists = (info.lists || []).map(list => ((list.addr >>> 0) - (info.vars >>> 0)) >>> 0);
    const skip = new Set(lists), scalars = [], size = info.varsSize >>> 0;
    for (let off = 0; off < size; off += 8) {
        if (skip.has(off)) continue;
        if (scalars[scalars.length - 1] === off) scalars[scalars.length - 1] = off + 8;
        else scalars.push(off, off + 8);
    }
    let scalarBytes = size;
    if (lists.length) {
        let minList = size;
        for (let i = 0; i < lists.length; i++) if (lists[i] < minList) minList = lists[i];
        scalarBytes = (size - minList === lists.length * 16) ? minList : 0xffffffff;
    }
    layouts.set(info, layout = {lists, scalars, scalarBytes});
    return layout;
}

export class HostTarget {
    constructor (runtime, info, ptr, original = true) {
        this.runtime = runtime;
        this.info = info;
        this.ptr = ptr >>> 0;
        // Index of the dirty word in an Int32Array view of memory.
        this.dirtyWord = (this.ptr >>> 2) + (TargetOffset.dirty >>> 2);
        this.id = nextHostId++;
        this.name = info.name;
        this.isStage = !!info.isStage;
        this.isOriginal = original;
        this.edgeActivatedHatValues = NO_VALUES;
        this.soundEffects = NO_SOUND_EFFECTS;
        this.disposed = false;
        this.bubble = null;
        this.sprite = this;
        this.original = this;
        this.clones = original ? [this] : null;
        this.gone = original ? [] : null; // the memory of clones that were deleted, the oldest first
        this.extensionState = null;
        this.infoIndex = 0;
        // Where the sprite or clone is in memory, and the places of its scripts: a deleted clone's go to a later one.
        this.body = original ? {ptr: this.ptr, vars: 0, wasmBody: 0, wasmOwned: false, target: this, places: null, singlePlace: null, full: true, inThinned: false} : null;
    }

    markSlow () {
        const wb = this.body && this.body.wasmBody;
        if (!wb) return;
        const {values} = this.runtime;
        values.refresh();
        values.i32[(wb >>> 2) + B_FLAGS] |= B_SLOW;
    }

    _syncSlow () {
        const wb = this.body && this.body.wasmBody;
        if (!wb) return;
        const slow = this.soundEffects !== NO_SOUND_EFFECTS || this.edgeActivatedHatValues !== NO_VALUES || !!this.extensionState;
        const {values} = this.runtime;
        values.refresh();
        if (slow) values.i32[(wb >>> 2) + B_FLAGS] |= B_SLOW;
        else values.i32[(wb >>> 2) + B_FLAGS] &= ~B_SLOW;
    }

    ownSoundEffects () {
        if (this.soundEffects === NO_SOUND_EFFECTS) {
            this.soundEffects = {pitch: 0, pan: 0};
            this.markSlow();
        }
        return this.soundEffects;
    }

    clearSoundEffects () {
        if (this.soundEffects !== NO_SOUND_EFFECTS) {
            this.soundEffects = NO_SOUND_EFFECTS;
            this._syncSlow();
        }
    }

    get values () { return this.runtime.values; }
    get dv () { this.values.refresh(); return this.values.dv; }

    f64 (off) { return this.dv.getFloat64(this.ptr + off, true); }
    setF64 (off, value) { this.dv.setFloat64(this.ptr + off, value, true); }
    i32 (off) { return this.dv.getInt32(this.ptr + off, true); }
    setI32 (off, value) { this.dv.setInt32(this.ptr + off, value | 0, true); }

    get x () { return this.f64(TargetOffset.x); }
    get y () { return this.f64(TargetOffset.y); }
    get direction () { return this.f64(TargetOffset.direction); }
    get size () { return this.f64(TargetOffset.size); }
    get volume () { return this.f64(TargetOffset.volume); }
    get costumeIndex () { return this.i32(TargetOffset.costume); }
    get visible () { return this.i32(TargetOffset.visible) !== 0; }
    get draggable () { return (this.i32(TargetOffset.draggable) & 1) !== 0; }
    get rotationStyle () { return this.i32(TargetOffset.rotationStyle); }
    get cloneId () { return this.i32(TargetOffset.cloneId); }
    get varsPtr () { return this.dv.getUint32(this.ptr + TargetOffset.vars, true); }

    setVolume (value) { this.setF64(TargetOffset.volume, value); }

    // Copies state already validated by scratch-vm straight into the static image's target,
    // as a fresh compile of project.json would have written it.
    setLookState (state) {
        const number = (value, fallback) => {
            const n = +value;
            return Number.isFinite(n) ? n : fallback;
        };
        this.setF64(TargetOffset.x, number(state.x, 0));
        this.setF64(TargetOffset.y, number(state.y, 0));
        this.setF64(TargetOffset.direction, number(state.direction, 90));
        this.setF64(TargetOffset.size, number(state.size, 100));
        this.setF64(TargetOffset.volume, number(state.volume, 100));
        this.setI32(TargetOffset.costume, number(state.costumeIndex, 0) | 0);
        this.setI32(TargetOffset.visible, state.visible ? 1 : 0);
        this.setI32(TargetOffset.draggable, (this.i32(TargetOffset.draggable) & 2) | (state.draggable ? 1 : 0));
        this.setI32(TargetOffset.rotationStyle, number(state.rotationStyle, 0) | 0);
        this.setI32(TargetOffset.penDown, this.i32(TargetOffset.penDown) & 1); // the outline is not known
        if (state.effects) {
            for (let i = 0; i < state.effects.length && i < 7; i++) {
                this.setF64(TargetOffset.effects + i * 8, number(state.effects[i], 0));
            }
        }
    }
    // Draggable is bit 0 and dragging bit 1 of one word: rt_goto reads it there to refuse
    // script motion during a drag, like scratch-vm setXY's `if (this.dragging && !force) return`.
    setDraggable (value) {
        this.setI32(TargetOffset.draggable, (this.i32(TargetOffset.draggable) & 2) | (value ? 1 : 0));
    }

    get dragging () { return (this.i32(TargetOffset.draggable) & 2) !== 0; }
    set dragging (value) {
        this.setI32(TargetOffset.draggable, (this.i32(TargetOffset.draggable) & 1) | (value ? 2 : 0));
    }

    getCostumes () { return this.original.info.costumes || []; }
    getSounds () { return this.original.info.sounds || []; }
    get currentCostume () { return this.getCostumes()[this.costumeIndex] || this.getCostumes()[0] || {}; }

    getCostumeIndexByName (name) {
        name = String(name);
        const costumes = this.getCostumes();
        for (let i = 0; i < costumes.length; i++) if (costumes[i].name === name) return i;
        return -1;
    }

    variableByName (name) {
        for (const variable of this.info.variables || []) {
            if (variable.name === name) return variable;
        }
        return null;
    }

    variableById (id) {
        for (const variable of this.info.variables || []) {
            if (variable.id === id) return variable;
        }
        return null;
    }

    listById (id) {
        for (const list of this.info.lists || []) {
            if (list.id === id) return list;
        }
        return null;
    }

    variableAddress (entry) {
        if (!entry) return 0;
        if (this.isOriginal) return entry.addr >>> 0;
        const base = (this.info.vars ?? 0) >>> 0;
        return (this.varsPtr + ((entry.addr >>> 0) - base)) >>> 0;
    }

    readVariable (entry) {
        const addr = this.variableAddress(entry);
        return addr ? this.values.readValue(addr) : 0;
    }

    writeVariable (entry, value) {
        const addr = this.variableAddress(entry);
        if (addr) this.values.writeValue(addr, value);
    }

    readListItems (entry, first, count) {
        const addr = this.variableAddress(entry);
        return addr ? this.values.listItems(addr, first, count) : [];
    }

    listLength (entry) {
        const addr = this.variableAddress(entry);
        return addr ? this.values.listInfo(addr).len : 0;
    }

    updateEdgeActivatedValue (key, value) {
        const old = this.edgeActivatedHatValues[key];
        if (this.edgeActivatedHatValues === NO_VALUES) {
            this.edgeActivatedHatValues = Object.create(null);
            this.markSlow();
        }
        this.edgeActivatedHatValues[key] = value;
        return old;
    }

    hasEdgeActivatedValue (key) {
        return Object.prototype.hasOwnProperty.call(this.edgeActivatedHatValues, key);
    }

    clearEdgeActivatedValues () {
        this.edgeActivatedHatValues = NO_VALUES;
        this._syncSlow();
    }

    makeClone () {
        const {runtime, info} = this;
        runtime.syncClones();
        if (this.isStage || !runtime.clonesAvailable()) return null;
        const body = this.original._emptyBody(), {ptr, vars} = body, {values} = runtime;
        values.refresh();
        const clone = new HostTarget(runtime, info, ptr, false);
        clone.original = clone.sprite = this.original;
        clone.infoIndex = this.infoIndex;
        clone.body = body;
        body.target = clone;
        let slow = false;
        if (this.edgeActivatedHatValues !== NO_VALUES) {
            clone.edgeActivatedHatValues = Object.assign(Object.create(null), this.edgeActivatedHatValues);
            slow = true;
        }
        if (this.soundEffects !== NO_SOUND_EFFECTS) {
            clone.soundEffects = {pitch: this.soundEffects.pitch, pan: this.soundEffects.pan};
            slow = true;
        }
        if (this.extensionState) {
            clone.extensionState = Object.assign({}, this.extensionState);
            slow = true;
        }

        const {i32} = values, at = ptr >>> 2, from = this.ptr >>> 2, oldBase = i32[from + (TargetOffset.vars >>> 2)] >>> 0;
        i32.copyWithin(at, from, from + (TARGET_BYTES >>> 2));
        i32[at + (TargetOffset.cloneId >>> 2)] = runtime.allocateCloneId ? runtime.allocateCloneId() : nextCloneId++;
        i32[at + (TargetOffset.isStage >>> 2)] = 0;
        i32[at + (TargetOffset.draggable >>> 2)] &= 1; // not being dragged
        i32[at + (TargetOffset.penDown >>> 2)] &= 1; // its outline is not known
        // As in scratch-vm's RenderedTarget.makeClone, volume is not copied: clones start at 100.
        values.f64[(ptr + TargetOffset.volume) >>> 3] = 100;
        const wb = body.wasmBody >>> 2;
        i32[wb + B_FLAGS] = B_MATERIALIZED | B_JS_OWNED | (slow ? B_SLOW : 0);
        i32[wb + B_PREV] = 0;
        i32[wb + B_NEXT] = 0;
        const visible = i32[at + (TargetOffset.visible >>> 2)] !== 0;
        if (vars) {
            i32[at + (TargetOffset.vars >>> 2)] = vars;
            const {lists, scalars} = variableLayout(info);
            for (let i = 0; i < scalars.length; i += 2) {
                i32.copyWithin((vars + scalars[i]) >>> 2, (oldBase + scalars[i]) >>> 2, (oldBase + scalars[i + 1]) >>> 2);
            }
            const {rt} = runtime;
            for (let i = 0; i < lists.length; i++) rt.rt_list_copy(vars + lists[i], oldBase + lists[i]);
        }

        runtime.changeCloneCounter(1);
        this.original.clones.push(clone);
        runtime.addClone(clone, this);
        if (visible) runtime.requestRedraw();
        runtime.scheduler.startClone(clone);
        return clone;
    }

    // The memory for a clone of this sprite. That of the one that has been gone for longest is used again, once
    // nothing runs there any more. Its variables stay GC roots, and hold valid values, all the time.
    _emptyBody () {
        const {gone, runtime} = this, {rt} = runtime;
        if (gone.length && runtime.scheduler.isIdle(gone[0])) return gone.length === 1 ? gone.pop() : gone.shift();
        const ptr = rt.rt_alloc(TARGET_BYTES + BODY_BYTES) >>> 0, size = this.info.varsSize >>> 0;
        const vars = size ? rt.rt_alloc(size) >>> 0 : 0;
        runtime.values.refresh();
        if (vars) {
            const {lists} = variableLayout(this.info);
            runtime.values.u8.fill(0, vars, vars + size);
            // Root before copying: rt_list_copy may allocate, and a moving GC during
            // cloning must be able to update every string word already copied here.
            rt.rt_root_add(vars, size);
            for (let i = 0; i < lists.length; i++) rt.rt_list_root(vars + lists[i]);
            runtime.values.refresh();
        }
        const wasmBody = (ptr + TARGET_BYTES) >>> 0, wb = wasmBody >>> 2, {i32} = runtime.values;
        i32.fill(0, wb, wb + (BODY_BYTES >>> 2));
        i32[wb + B_TARGET] = ptr;
        i32[wb + B_VARS] = vars;
        i32[wb + B_SPRITE] = this.infoIndex;
        i32[wb + B_FLAGS] = B_MATERIALIZED | B_JS_OWNED;
        const body = {ptr, vars, wasmBody, wasmOwned: false, target: null, places: null, singlePlace: null, full: true};
        runtime.bodies.set(ptr, body);
        return body;
    }

    /** Between two frames: clones that are gone hold on to nothing but their own memory, and only so many of them. */
    emptyGone () {
        const {gone, runtime} = this, {rt, scheduler} = runtime, {lists} = variableLayout(this.info);
        const size = this.info.varsSize >>> 0;
        let kept = 0;
        for (let i = 0; i < gone.length; i++) {
            const body = gone[i];
            if (body.full) {
                body.full = false;
                if (body.vars) {
                    for (let j = 0; j < lists.length; j++) rt.rt_list_drop(body.vars + lists[j]);
                    runtime.values.refresh();
                    runtime.values.u8.fill(0, body.vars, body.vars + size);
                    for (let j = 0; j < lists.length; j++) rt.rt_list_root(body.vars + lists[j]);
                }
            }
            // Return idle wasm-allocated bodies to the wasm pool so future wasm clones reuse them.
            if (body.wasmOwned && scheduler.isIdle(body) && scheduler.returnWasmBody(body, this.infoIndex)) {
                runtime.bodies.delete(body.ptr);
                continue;
            }
            gone[kept++] = body;
        }
        gone.length = kept;
        while (gone.length > MOST_GONE) {
            const body = gone.shift();
            scheduler.releaseBody(body);
            if (body.wasmBody) {
                runtime.values.refresh();
                const hlist = runtime.values.i32[(body.wasmBody >>> 2) + B_HAT_THREADS] >>> 0;
                if (hlist) rt.rt_free(hlist);
            }
            if (body.vars) {
                for (const off of lists) rt.rt_list_drop(body.vars + off);
                rt.rt_root_remove(body.vars);
                rt.rt_free(body.vars);
            }
            runtime.bodies.delete(body.ptr);
            rt.rt_free(body.ptr);
        }
    }

    // Conservative geometric bounds used only for edge collision. The renderer owns
    // pixel-exact sprite collision; this is the one geometric query its contract lacks.
    approximateBounds () {
        const costume = this.currentCostume;
        const base = this.i32(TargetOffset.costumeBase);
        const index = this.costumeIndex;
        const metrics = this.runtime.costumeMetrics[(base + index) | 0] || {
            width: +costume.width || 0, height: +costume.height || 0,
            centerX: +costume.cx || 0, centerY: +costume.cy || 0
        };
        const scale = this.size / 100;
        const w = Math.max(0, metrics.width * scale);
        const h = Math.max(0, metrics.height * scale);
        const cx = metrics.centerX * scale;
        const cy = metrics.centerY * scale;
        const points = [
            [-cx, cy], [w - cx, cy], [-cx, -(h - cy)], [w - cx, -(h - cy)]
        ];
        let angle = 0;
        if (this.rotationStyle === 0) angle = (90 - this.direction) * Math.PI / 180;
        const c = Math.cos(angle), s = Math.sin(angle);
        let left = Infinity, right = -Infinity, top = -Infinity, bottom = Infinity;
        for (const [x0, y0] of points) {
            const x = this.x + x0 * c - y0 * s;
            const y = this.y + x0 * s + y0 * c;
            left = Math.min(left, x); right = Math.max(right, x);
            bottom = Math.min(bottom, y); top = Math.max(top, y);
        }
        return {left, right, top, bottom};
    }
}

export default HostTarget;
