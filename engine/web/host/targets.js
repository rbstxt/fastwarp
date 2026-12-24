// Host-side view of the fixed 272-byte target structure used by rt.wasm.

let nextCloneId = 1;
let nextHostId = 1;

export const TARGET_BYTES = 272;
export const LEGACY_PEN_MARK = 0xa1;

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
function variableLayout (info) {
    let layout = layouts.get(info);
    if (layout) return layout;
    const lists = (info.lists || []).map(list => ((list.addr >>> 0) - (info.vars >>> 0)) >>> 0);
    const skip = new Set(lists), scalars = [], size = info.varsSize >>> 0;
    for (let off = 0; off < size; off += 8) {
        if (skip.has(off)) continue;
        if (scalars[scalars.length - 1] === off) scalars[scalars.length - 1] = off + 8;
        else scalars.push(off, off + 8);
    }
    layouts.set(info, layout = {lists, scalars});
    return layout;
}

export class HostTarget {
    constructor (runtime, info, ptr, original = true) {
        this.runtime = runtime;
        this.info = info;
        this.ptr = ptr >>> 0;
        // Index of the dirty word in an Int32Array view of memory.
        this.dirtyWord = (this.ptr >> 2) + (TargetOffset.dirty >> 2);
        this.id = nextHostId++;
        this.name = info.name;
        this.isStage = !!info.isStage;
        this.isOriginal = original;
        this.edgeActivatedHatValues = Object.create(null);
        this.soundEffects = {pitch: 0, pan: 0};
        this.disposed = false;
        this.bubble = null;
        this.sprite = this;
        this.clones = original ? [this] : [];
        if (original) {
            this.original = this;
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
        this.edgeActivatedHatValues[key] = value;
        return old;
    }

    hasEdgeActivatedValue (key) {
        return Object.prototype.hasOwnProperty.call(this.edgeActivatedHatValues, key);
    }

    clearEdgeActivatedValues () {
        this.edgeActivatedHatValues = Object.create(null);
    }

    makeClone () {
        const runtime = this.runtime;
        if (this.isStage || !runtime.clonesAvailable()) return null;
        const rt = runtime.rt;
        const ptr = rt.rt_alloc(TARGET_BYTES) >>> 0;
        runtime.values.refresh();
        runtime.values.u8.copyWithin(ptr, this.ptr, this.ptr + TARGET_BYTES);
        const clone = new HostTarget(runtime, this.info, ptr, false);
        clone.original = this.original;
        clone.sprite = this.original;
        clone.infoIndex = this.infoIndex;
        clone.edgeActivatedHatValues = Object.assign(Object.create(null), this.edgeActivatedHatValues);
        clone.soundEffects = Object.assign({}, this.soundEffects);
        if (this.extensionState) clone.extensionState = Object.assign({}, this.extensionState);
        clone.setI32(TargetOffset.cloneId, nextCloneId++);
        clone.setI32(TargetOffset.isStage, 0);
        clone.dragging = false;
        // As in scratch-vm's RenderedTarget.makeClone, volume is not copied: clones start at 100.
        clone.setF64(TargetOffset.volume, 100);

        const varsSize = this.info.varsSize >>> 0;
        if (varsSize) {
            const oldBase = this.varsPtr;
            const newBase = rt.rt_alloc(varsSize) >>> 0;
            clone.dv.setUint32(ptr + TargetOffset.vars, newBase, true);
            const {lists, scalars} = variableLayout(this.info);
            // Root before copying: rt_list_copy may allocate, and a moving GC during
            // cloning must be able to update every string word already copied here.
            rt.rt_root_add(newBase, varsSize);
            for (let i = 0; i < lists.length; i++) rt.rt_list_root(newBase + lists[i]);
            const {values} = runtime;
            values.refresh();
            for (let i = 0; i < scalars.length; i += 2) {
                values.u8.copyWithin(newBase + scalars[i], oldBase + scalars[i], oldBase + scalars[i + 1]);
            }
            for (let i = 0; i < lists.length; i++) rt.rt_list_copy(newBase + lists[i], oldBase + lists[i]);
        }

        runtime.changeCloneCounter(1);
        this.original.clones.push(clone);
        runtime.addTarget(clone);
        runtime.placeBehindOther(clone, this);
        if (clone.visible) runtime.requestRedraw();
        runtime.startHats('clone', null, clone, true);
        return clone;
    }

    disposeCloneMemory () {
        const rt = this.runtime.rt;
        this.runtime.scheduler.releaseTarget(this);
        const varsSize = this.info.varsSize >>> 0;
        if (varsSize && this.varsPtr) {
            for (const off of variableLayout(this.info).lists) rt.rt_list_drop(this.varsPtr + off);
            rt.rt_root_remove(this.varsPtr);
            rt.rt_free(this.varsPtr);
        }
        rt.rt_free(this.ptr);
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
