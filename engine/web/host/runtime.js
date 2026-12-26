import Values from './values.js';
import HostTarget, {
    TargetOffset, BODY_BYTES, B_TARGET, B_VARS, B_SPRITE, B_FLAGS, B_PREV, B_NEXT,
    B_ORIGINAL, B_MATERIALIZED, B_DISPOSED, B_JS_OWNED
} from './targets.js';
import Scheduler, {
    STATUS_RUNNING, STATUS_PROMISE_WAIT, STATUS_YIELD_TICK,
    S_CLONE_COUNT, S_MAX_CLONES, S_NEXT_CLONE_ID, S_UNMAT, S_LAYER_HEAD, S_LAYER_TAIL,
    S_PICTURE, S_DIRTY_POOL
} from './scheduler.js';
import Input from './input.js';
import Extensions from './extensions.js';

/** The time unless the host brings a clock of its own. */
export const systemClock = () => Date.now();

/** The page's random numbers, unless the host brings a generator of its own. */
export const pageRandom = () => Math.random();
// A page may replace Math.random, to get the same numbers each time. Then scripts ask for every one of
// them; else the project's code makes its own, as good as the browser's.
let seenRandom = null, usualRandom = false;
function plainRandom () {
    if (Math.random !== seenRandom) {
        seenRandom = Math.random;
        usualRandom = /\{\s*\[native code\]\s*\}\s*$/.test(Function.prototype.toString.call(seenRandom)) && seenRandom.name === 'random';
    }
    return usualRandom;
}

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

// Array.splice for one element, which is most often near the end. It makes no array of what it took.
function takeOut (list, index) {
    const last = list.length - 1;
    if (last - index > 100) return void list.splice(index, 1);
    for (let i = index; i < last; i++) list[i] = list[i + 1];
    list.pop();
}
function putIn (list, index, item) {
    const end = list.length;
    if (end - index > 100) return void list.splice(index, 0, item);
    list.push(item);
    for (let i = end; i > index; i--) list[i] = list[i - 1];
    list[index] = item;
}

export class HostRuntime {
    constructor ({rt, projectExports, info, renderer, audio = null, monitors = null, env = {}}) {
        this.rt = rt;
        this.memory = rt.memory;
        this.values = new Values(rt);
        this.projectExports = projectExports;
        this.image = {from: 0, to: 0}; // where the project's own data lies
        this.info = info;
        this.renderer = renderer;
        this.audio = audio;
        this.monitors = monitors;
        this.env = Object.assign({
            now: systemClock,
            random: pageRandom,
            username: () => '',
            online: () => typeof navigator !== 'object' || navigator.onLine !== false
        }, env);
        this.dateNow = this.env.now;

        this.config = Object.assign({
            framerate: 30, turbo: false, hq: false, interpolation: false,
            maxClones: 300, fencing: true, miscLimits: true,
            listLimit: false, width: 480, height: 360
        }, info.config || {});
        if (this.config.framerate > 250) this.config.framerate = 250;
        if (this.config.framerate < 0) this.config.framerate = 1;
        this.stageWidth = +this.config.width || 480;
        this.stageHeight = +this.config.height || 360;
        this.currentStepTime = this.config.framerate === 0 ? 1000 / 60 : 1000 / this.config.framerate;
        this.turboMode = !!this.config.turbo;
        this.fencing = this.config.fencing !== false;
        this.miscLimits = this.config.miscLimits !== false;
        this.listLimit = this.config.listLimit === true;
        this.errors = [];
        this.targetsClean = false;
        this.pictureChanged = true;

        this.ioPtr = rt.rt_io() >>> 0;
        this.cmdPtr = rt.rt_cmd() >>> 0;
        this._ioFencing = this.fencing ? 1 : 0;
        this._ioMiscLimits = this.miscLimits ? 1 : 0;
        this._ioListLimit = 0;
        this._ioChance = 0;
        this._ioTurbo = this.turboMode ? 1 : 0;
        this.initializeIO();

        this.targets = [];
        this.executableTargets = [];
        this.bodies = new Map(); // by their address
        this.targetByPtr = {get: ptr => this.targetFromPtr(ptr)};
        this.handles = [];
        this.freeHandles = [];
        // What threads wait for, other than each other: scratch-vm has promises for these.
        this.waits = [];
        this.nextHandle = 1;
        this._cloneCounter = 0;
        this._ioMaxClones = -1;
        this.thinned = new Set(); // sprites whose clones were deleted in this frame
        this.askQueue = [];
        this.currentAsk = null;
        this.speakers = new Set(); // targets with a text in their bubble, seen or not
        this.unsays = [];
        this.costumeMetrics = [];
        this.projectTimerStart = this.dateNow();
        this.currentMSecs = this.projectTimerStart;

        this.extensions = new Extensions(this);
        this.videoSensing = null;
        this.edgeAddresses = (info.edges || []).map(addr => addr >>> 0);
        this.scripts = (info.scripts || []).map((script, index) => Object.assign({}, script, {
            index,
            id: script.id ?? index
        }));
        // For each hat, and each hat with its argument: the scripts of each sprite,
        // indexed by the sprite's info target index so a clone shares its original's list.
        this.scriptsByHat = new Map();
        for (const script of this.scripts) {
            for (const key of [script.hat, this.hatKey(script.hat, script.arg)]) {
                let plan = this.scriptsByHat.get(key);
                if (!plan) this.scriptsByHat.set(key, plan = []);
                let list = plan[script.target];
                if (!list) plan[script.target] = list = [];
                list.push(script);
            }
        }
        // Raw broadcast arguments repeat every time a loop sends one; avoid uppercasing and
        // building the hat key on every send. The normalized spelling still decides the plan.
        this.planCache = new Map();

        this.installTargets();
        if (this._ioListLimit !== 0xffffffff) this.clampListCaps(this._ioListLimit);
        this.scheduler = new Scheduler(this);
        this.input = new Input(this);
    }

    /** Every start of a script that is not over, in the order in which they take turns. */
    get threads () { return this.scheduler.threads; }

    // Names of messages, keys and backdrops match whatever their case.
    hatKey (hat, argument) { return `${hat}:${String(argument ?? '').toUpperCase()}`; }

    planFor (hat, argument) {
        if (argument === null) return this.scriptsByHat.get(hat);
        let cache = this.planCache.get(hat);
        if (!cache) this.planCache.set(hat, cache = new Map());
        let plan = cache.get(argument);
        if (plan !== undefined) return plan;
        plan = this.scriptsByHat.get(`${hat}:${String(argument ?? '').toUpperCase()}`) || null;
        if (cache.size >= 512) cache.clear();
        cache.set(argument, plan);
        return plan;
    }

    initializeIO () {
        const io = this.ioPtr;
        this.values.refresh();
        this.values.u8.fill(0, io, io + 512);
        this.values.writeF64(io + 32, this.stageWidth);
        this.values.writeF64(io + 40, this.stageHeight);
        this.values.writeI32(io + 48, this.fencing ? 1 : 0);
        this.values.writeI32(io + 52, this.miscLimits ? 1 : 0);
        this._ioListLimit = this.listLimit ? 200000 : 0xffffffff;
        this.values.writeI32(io + 104, this._ioListLimit);
        this.values.writeI32(io + 56, this.config.hq ? 1 : 0);
        this.values.writeI32(io + 60, this.turboMode ? 1 : 0);
        this.values.writeValueBits(io + 64, this.values.allocateString(this.env.username() || ''));
        this.values.writeValueBits(io + 72, this.values.allocateString(''));
    }

    installTargets () {
        const entries = (this.info.targets || []).map((targetInfo, infoIndex) => {
            const target = new HostTarget(this, targetInfo, targetInfo.ptr >>> 0, true);
            target.infoIndex = infoIndex;
            target.layerOrder = +targetInfo.layerOrder || 0;
            return target;
        });
        this.targetsByName = new Map();
        this.originalTargets = entries;
        for (const target of entries) {
            this.targets.push(target);
            this.executableTargets.push(target);
            this.bodies.set(target.ptr, target.body);
            if (!target.isStage && !this.targetsByName.has(target.name)) this.targetsByName.set(target.name, target);
        }
        this.executableTargets.sort((a, b) => (b.isStage - a.isStage) || (a.layerOrder - b.layerOrder));
    }

    registerCostumeMetrics (count) {
        const ptr = this.rt.rt_metrics(count) >>> 0;
        this.costumeMetrics = new Array(count);
        for (let i = 0; i < count; i++) {
            this.costumeMetrics[i] = {
                width: this.values.readF64(ptr + i * 32),
                height: this.values.readF64(ptr + i * 32 + 8),
                centerX: this.values.readF64(ptr + i * 32 + 16),
                centerY: this.values.readF64(ptr + i * 32 + 24)
            };
        }
    }

    readCostumeMetrics () {
        // Metrics are filled asynchronously by the loader. Refresh the JS mirror once
        // costumes have all arrived instead of reading memory in every collision query.
        let count = 0;
        for (const target of this.info.targets || []) count += (target.costumes || []).length;
        this.registerCostumeMetrics(count);
    }

    dateNow () { return this.env.now(); }
    // Asked by scripts that run without screen refresh, to give up after half a second.
    warpNow () { return this.dateNow(); }
    random () { return this.env.random(); }
    updateCurrentMSecs () {
        this.currentMSecs = this.dateNow();
        const values = this.values;
        values.refresh();
        const dv = values.dv;
        dv.setFloat64(this.ioPtr + 88, this.currentMSecs, true);
        // Scratch's clock uses currentMSecs, which is constant during one
        // sequencer step. Keep the wasm-visible project timer on that clock.
        dv.setFloat64(this.ioPtr + 24, Math.max(0, (this.currentMSecs - this.projectTimerStart) / 1000), true);
    }

    // Lives in memory only: compiled code sets it too (a wait asks for a redraw).
    get redrawRequested () {
        const values = this.values;
        values.refresh();
        return values.i32[(this.ioPtr + 20) >>> 2] !== 0;
    }
    set redrawRequested (value) {
        this.values.refresh();
        this._setRedraw(!!value, this.values.i32);
    }
    requestRedraw () {
        const values = this.values;
        values.refresh();
        const {i32} = values, at = (this.ioPtr + 20) >>> 2;
        this.pictureChanged = true;
        if (!i32[at]) i32[at] = 1;
    }

    _setRedraw (value, i32) {
        if (value) this.pictureChanged = true;
        i32[(this.ioPtr + 20) >>> 2] = value ? 1 : 0;
    }

    // The list limit is enforced through cap: the compiler's append fast path only
    // compares length with cap, so cap never exceeds the limit while it applies.
    clampListCaps (limit) {
        this.values.refresh();
        const u32 = this.values.u32;
        for (const target of this.targets) {
            for (const list of target.info.lists || []) {
                const addr = target.variableAddress(list);
                if (!addr) continue;
                const at = (addr + 8) >>> 2;
                if (u32[at] > limit) u32[at] = limit;
            }
        }
    }

    updateFrameIO () {
        const fencing = this.fencing ? 1 : 0, miscLimits = this.miscLimits ? 1 : 0, turbo = this.turboMode ? 1 : 0;
        const listLimit = this.listLimit ? 200000 : 0xffffffff;
        const chance = plainRandom() && (this.env.random === pageRandom || this.env.random === Math.random) ? 1 : 0;
        if (chance !== this._ioChance) {
            this._ioChance = chance;
            this.values.refresh();
            this.values.i32[(this.ioPtr >>> 2) + 106] = chance; // S_CHANCE of stmt.blood
        }
        const maxClones = Math.max(0, Math.min(0x7fffffff, Math.floor(+this.config.maxClones || 0)));
        if (maxClones !== this._ioMaxClones && this.scheduler) {
            this._ioMaxClones = maxClones;
            this.scheduler.i32[this.scheduler.s + S_MAX_CLONES] = maxClones;
        }
        if (fencing === this._ioFencing && miscLimits === this._ioMiscLimits && turbo === this._ioTurbo && listLimit === this._ioListLimit) return;
        const listLimitChanged = listLimit !== this._ioListLimit;
        this._ioFencing = fencing;
        this._ioMiscLimits = miscLimits;
        this._ioTurbo = turbo;
        this._ioListLimit = listLimit;
        this.values.refresh();
        const i32 = this.values.i32, io = this.ioPtr >>> 2;
        i32[io + 12] = fencing;
        i32[io + 13] = miscLimits;
        i32[io + 15] = turbo;
        i32[io + 26] = listLimit;
        if (listLimitChanged && listLimit !== 0xffffffff) this.clampListCaps(listLimit);
    }

    resetProjectTimer () {
        this.projectTimerStart = this.currentMSecs;
        this.values.writeF64(this.ioPtr + 24, 0);
    }

    get cloneCounter () {
        return this.scheduler ? this.scheduler.i32[this.scheduler.s + S_CLONE_COUNT] : this._cloneCounter;
    }
    set cloneCounter (value) {
        this._cloneCounter = value;
        if (this.scheduler) this.scheduler.i32[this.scheduler.s + S_CLONE_COUNT] = value;
    }

    allocateCloneId () {
        if (!this.scheduler) return 1;
        const {i32, s} = this.scheduler;
        const id = i32[s + S_NEXT_CLONE_ID];
        i32[s + S_NEXT_CLONE_ID] = (id + 1) | 0;
        return id;
    }

    clonesAvailable () { return this.cloneCounter < (+this.config.maxClones || 0); }
    changeCloneCounter (delta) { this.cloneCounter = Math.max(0, this.cloneCounter + delta); }

    _linkLayerTail (wb) {
        if (!wb || !this.scheduler) return;
        const {i32, s} = this.scheduler, tail = i32[s + S_LAYER_TAIL] >>> 0, b = wb >>> 2;
        i32[b + B_PREV] = tail;
        i32[b + B_NEXT] = 0;
        if (tail) i32[(tail >>> 2) + B_NEXT] = wb;
        else i32[s + S_LAYER_HEAD] = wb;
        i32[s + S_LAYER_TAIL] = wb;
    }

    _linkLayerBefore (wb, otherWb) {
        if (!wb || !otherWb || !this.scheduler) return;
        const {i32, s} = this.scheduler, ob = otherWb >>> 2, b = wb >>> 2;
        const prev = i32[ob + B_PREV] >>> 0;
        i32[b + B_PREV] = prev;
        i32[b + B_NEXT] = otherWb;
        i32[ob + B_PREV] = wb;
        if (prev) i32[(prev >>> 2) + B_NEXT] = wb;
        else i32[s + S_LAYER_HEAD] = wb;
    }

    _unlinkLayer (wb) {
        if (!wb || !this.scheduler) return;
        const {i32, s} = this.scheduler, b = wb >>> 2;
        const prev = i32[b + B_PREV] >>> 0, next = i32[b + B_NEXT] >>> 0;
        if (prev) i32[(prev >>> 2) + B_NEXT] = next;
        else if ((i32[s + S_LAYER_HEAD] >>> 0) === wb) i32[s + S_LAYER_HEAD] = next;
        if (next) i32[(next >>> 2) + B_PREV] = prev;
        else if ((i32[s + S_LAYER_TAIL] >>> 0) === wb) i32[s + S_LAYER_TAIL] = prev;
        i32[b + B_PREV] = 0;
        i32[b + B_NEXT] = 0;
    }

    /** Materializes any live clones created in wasm that the JS host has not wrapped yet. */
    syncClones () {
        const {scheduler} = this;
        if (!scheduler) return;
        const {i32, s} = scheduler;
        if (!i32[s + S_UNMAT]) return;
        const nextExec = [];
        let node = i32[s + S_LAYER_HEAD] >>> 0;
        while (node) {
            const n = node >>> 2, flags = i32[n + B_FLAGS];
            if (flags & B_ORIGINAL) {
                const target = this.originalTargets[i32[n + B_SPRITE]];
                if (target) nextExec.push(target);
                else {
                    const jsBody = this.bodies.get(i32[n + B_TARGET] >>> 0);
                    if (jsBody && jsBody.target && !jsBody.target.disposed) nextExec.push(jsBody.target);
                }
            } else if (flags & B_MATERIALIZED) {
                const jsBody = this.bodies.get(i32[n + B_TARGET] >>> 0);
                if (jsBody && jsBody.target && !jsBody.target.disposed) nextExec.push(jsBody.target);
            } else {
                const targetPtr = i32[n + B_TARGET] >>> 0;
                const varsPtr = i32[n + B_VARS] >>> 0;
                const spriteIdx = i32[n + B_SPRITE];
                const original = this.originalTargets[spriteIdx];
                const clone = new HostTarget(this, original.info, targetPtr, false);
                clone.original = clone.sprite = original;
                clone.infoIndex = spriteIdx;
                const jsBody = {
                    ptr: targetPtr,
                    vars: varsPtr,
                    wasmBody: node,
                    wasmOwned: true,
                    target: clone,
                    places: null,
                    singlePlace: null,
                    full: true,
                    inThinned: false
                };
                clone.body = jsBody;
                i32[n + B_FLAGS] = flags | B_MATERIALIZED | B_JS_OWNED;
                this.bodies.set(targetPtr, jsBody);
                this.targets.push(clone);
                original.clones.push(clone);
                nextExec.push(clone);
                scheduler.adoptCloneThreads(jsBody, node, spriteIdx);
            }
            node = i32[n + B_NEXT] >>> 0;
        }
        this.executableTargets = nextExec;
        this.targetsClean = false;
        i32[s + S_UNMAT] = 0;
        this._pointers = null;
    }

    addTarget (target) {
        this.syncClones();
        this.targets.push(target);
        this.executableTargets.push(target);
        if (this.scheduler && target.body && !target.body.wasmBody) {
            const wb = this.rt.rt_alloc(BODY_BYTES) >>> 0;
            target.body.wasmBody = wb;
            const {i32} = this.scheduler, b = wb >>> 2;
            i32.fill(0, b, b + (BODY_BYTES >>> 2));
            i32[b + B_TARGET] = target.ptr;
            i32[b + B_SPRITE] = target.infoIndex | 0;
            i32[b + B_FLAGS] = B_ORIGINAL | B_MATERIALIZED | B_JS_OWNED;
        }
        if (target.body && target.body.wasmBody) this._linkLayerTail(target.body.wasmBody);
        this.layersChanged();
        this.bodies.set(target.ptr, target.body);
        target.infoIndex = target.info.spriteIndex ?? target.infoIndex ?? (target.info.spriteIndex || 0);
    }

    /** A new clone, behind the one it was made from. */
    addClone (clone, other) {
        const list = this.executableTargets, position = list.indexOf(other);
        this.targets.push(clone);
        if (position > 0) {
            putIn(list, position, clone);
            if (clone.body && clone.body.wasmBody && other.body && other.body.wasmBody) {
                this._linkLayerBefore(clone.body.wasmBody, other.body.wasmBody);
            }
        } else {
            list.push(clone);
            if (clone.body && clone.body.wasmBody) this._linkLayerTail(clone.body.wasmBody);
            this.setExecutablePosition(clone, position);
        }
        this.layersChanged();
    }

    getTargetForStage () {
        for (const target of this.targets) if (target.isStage) return target;
        return this.targets[0] || null;
    }

    getSpriteTargetByName (name) {
        return this.targetsByName.get(String(name)) || null;
    }

    targetFromPtr (ptr) {
        let body = this.bodies.get(ptr >>> 0);
        if (body === undefined) { // a clone that compiled code has made since the last look
            this.syncClones();
            body = this.bodies.get(ptr >>> 0);
        }
        return body === undefined || body.target === null || body.target.disposed ? null : body.target;
    }

    // A sprite came, went or moved in front of another.
    layersChanged () {
        this.targetsClean = false;
        this._pointers = null;
        if (this.scheduler) this.scheduler.layoutChanged();
        if (this.renderer && this.renderer.forgetLook) this.renderer.forgetLook();
    }

    targetPointersBackToFront () {
        this.syncClones();
        // Shared until the layer order changes; callers must not modify it.
        if (this._pointers) return this._pointers;
        const out = [];
        for (const t of this.executableTargets) if (!t.disposed) out.push(t.ptr);
        return (this._pointers = out);
    }

    targetPointersFrontToBack () {
        return this.targetPointersBackToFront().slice().reverse();
    }

    removeExecutable (target) {
        const index = this.executableTargets.indexOf(target);
        if (index !== -1) takeOut(this.executableTargets, index);
        if (target.body && target.body.wasmBody) this._unlinkLayer(target.body.wasmBody);
        this.layersChanged();
    }

    moveExecutable (target, delta) {
        this.syncClones();
        const oldIndex = this.executableTargets.indexOf(target);
        if (oldIndex === -1) return -1;
        this.executableTargets.splice(oldIndex, 1);
        this.layersChanged();
        let newIndex = oldIndex + delta;
        if (newIndex > this.executableTargets.length) newIndex = this.executableTargets.length;
        if (newIndex <= 0) {
            newIndex = this.executableTargets.length > 0 && this.executableTargets[0].isStage ? 1 : 0;
        }
        this.executableTargets.splice(newIndex, 0, target);
        const wb = target.body && target.body.wasmBody;
        if (wb) {
            this._unlinkLayer(wb);
            const after = this.executableTargets[newIndex + 1];
            if (after && after.body && after.body.wasmBody) this._linkLayerBefore(wb, after.body.wasmBody);
            else this._linkLayerTail(wb);
        }
        return newIndex;
    }

    setExecutablePosition (target, position) {
        const oldIndex = this.executableTargets.indexOf(target);
        if (oldIndex === -1) return -1;
        return this.moveExecutable(target, position - oldIndex);
    }

    layer (target, mode, amount) {
        if (!target || target.isStage) return;
        if (mode === 0) this.setExecutablePosition(target, Infinity);
        else if (mode === 1) this.setExecutablePosition(target, -Infinity);
        else this.moveExecutable(target, amount);
        // Drawn at the end of the frame, but like in scratch-vm it does not end the pass.
        this.pictureChanged = true;
    }

    startHats (hat, argument = null, target = null, recyclable = false) {
        this.syncClones();
        return this.scheduler ? this.scheduler.startHats(hat, argument, target, recyclable) : [];
    }

    stopForTarget (target, exception = null) {
        this.scheduler.stopTarget(target, exception);
        this.clearTargetQuestions(target);
        if (this.audio) this.audio.stopTarget(target);
    }

    disposeTarget (target, exception = null) {
        this.syncClones();
        if (!target || target.disposed || target.isOriginal) return;
        target.disposed = true;
        if (target.body && target.body.wasmBody) {
            this.values.refresh();
            const bw = target.body.wasmBody >>> 2;
            this.values.i32[bw + B_FLAGS] = (this.values.i32[bw + B_FLAGS] & ~B_MATERIALIZED) | B_DISPOSED;
        }
        this.stopForTarget(target, exception);
        this.say(target, '', false);
        this.removeExecutable(target);
        const place = this.targets.lastIndexOf(target);
        if (place !== -1) takeOut(this.targets, place);

        const siblings = target.original.clones;
        const index = siblings.lastIndexOf(target);
        if (index !== -1) takeOut(siblings, index);
        this.changeCloneCounter(-1);
        const {original} = target, {gone} = original;
        target.body.full = true;
        gone.push(target.body);
        if (!original.body.inThinned) {
            original.body.inThinned = true;
            this.thinned.add(original);
        }
        if (this.monitors && this.monitors.targetDisposed) this.monitors.targetDisposed(target);
        this.pictureChanged = true;
        const values = this.values;
        values.refresh();
        if (values.i32[(target.ptr + TargetOffset.visible) >>> 2]) this.requestRedraw();
    }

    flushPendingMemoryFrees () {
        // A script can still be unwinding after delete_this_clone, so nothing is freed until frame end.
        if (this.scheduler && this.rt.rt_clones_flush && this.scheduler.i32[this.scheduler.s + S_DIRTY_POOL]) {
            this.rt.rt_clones_flush();
        }
        if (!this.thinned.size) return;
        for (const original of this.thinned) {
            original.body.inThinned = false;
            original.emptyGone();
        }
        this.thinned.clear();
    }

    greenFlag () {
        this.stopAll(true);
        this.updateCurrentMSecs();
        this.resetProjectTimer();
        for (const addr of this.edgeAddresses) this.values.writeF64(addr, 0);
        for (const target of this.targets) {
            target.clearEdgeActivatedValues();
            if (this.rt.rt_effects_clear) this.rt.rt_effects_clear(target.ptr);
        }
        this.clearAsk();
        this.resetAnswer();
        if (this.videoSensing) this.videoSensing.reset();
        this.startHats('flag', null, null, true);
    }

    dispose () {
        if (this.videoSensing) {
            this.videoSensing.dispose();
            this.videoSensing = null;
        }
    }

    stopAll (keepVideo = false) {
        this.syncClones();
        if (this.videoSensing && !keepVideo) this.videoSensing.stop();
        if (this.audio) this.audio.stopAll();
        this.clearAsk();
        const survivors = [];
        for (const target of [...this.targets]) {
            if (!target.isOriginal) this.disposeTarget(target);
            else {
                survivors.push(target);
                target.clearSoundEffects();
                if (this.audio) this.audio.updateTarget(target);
                if (this.rt.rt_effects_clear) this.rt.rt_effects_clear(target.ptr);
                this.say(target, '', false);
            }
        }
        this.targets = survivors;
        this.executableTargets = this.executableTargets.filter(target => target.isOriginal && !target.disposed);
        this.layersChanged();
        this.scheduler.stopAll();
    }

    touchingObject (target, object) {
        if (!target || target.isStage || !this.renderer) return false;
        object = String(object);
        if (object === '_mouse_') {
            if (!this.renderer.touchingPoint) return false;
            return !!this.renderer.touchingPoint(this.memory, target.ptr, this.input.pointerX, this.input.pointerY);
        }
        if (object === '_edge_') {
            if (this.renderer.touchingEdge) return this.renderer.touchingEdge(this.memory, target.ptr);
            const bounds = target.approximateBounds();
            return bounds.left < -this.stageWidth / 2 || bounds.right > this.stageWidth / 2 ||
                bounds.top > this.stageHeight / 2 || bounds.bottom < -this.stageHeight / 2;
        }
        const first = this.getSpriteTargetByName(object);
        if (!first || !this.renderer.touchingTargets) return false;
        this.syncClones();
        // No wasm runs while collecting candidates. Read the same drag bit as HostTarget.dragging.
        const candidates = [], clones = first.original.clones, i32 = this.values.i32;
        for (let i = 0; i < clones.length; i++) {
            const clone = clones[i];
            if (!clone.disposed && !(i32[(clone.ptr + TargetOffset.draggable) >>> 2] & 2)) candidates.push(clone.ptr);
        }
        return !!this.renderer.touchingTargets(this.memory, target.ptr, candidates);
    }

    // Port of scratch-vm motion _ifOnEdgeBounce and keepInFence, which measure the visible outline.
    bounce (target) {
        const box = this.renderer.touchBounds(this.memory, target.ptr);
        if (!box) return;
        const w = this.stageWidth / 2, h = this.stageHeight / 2;
        const gaps = [w + box.left, h - box.top, w - box.right, h + box.bottom].map(gap => Math.max(0, gap));
        const nearest = Math.min(...gaps);
        if (!(nearest <= 0)) return;
        const radians = (90 - target.direction) * Math.PI / 180;
        let dx = Math.cos(radians), dy = -Math.sin(radians);
        const edge = gaps.indexOf(nearest);
        if (edge === 0) dx = Math.max(0.2, Math.abs(dx));
        else if (edge === 1) dy = Math.max(0.2, Math.abs(dy));
        else if (edge === 2) dx = 0 - Math.max(0.2, Math.abs(dx));
        else dy = 0 - Math.max(0.2, Math.abs(dy));
        this.rt.rt_dir(target.ptr, (Math.atan2(dy, dx) * 180 / Math.PI) + 90);
        const turned = this.renderer.touchBounds(this.memory, target.ptr);
        let moveX = 0, moveY = 0;
        if (turned.left < -w) moveX += -w - turned.left;
        if (turned.right > w) moveX += w - turned.right;
        if (turned.top > h) moveY += h - turned.top;
        if (turned.bottom < -h) moveY += -h - turned.bottom;
        this.rt.rt_goto(target.ptr, target.x + moveX, target.y + moveY);
    }

    flushPenForReadback () {
        this.values.refresh();
        const n = this.values.dv, at = this.cmdPtr;
        if (!n.getInt32(at + 4, true) && !n.getInt32(at + 16, true) &&
            !n.getInt32(at + 28, true) && !n.getInt32(at + 36, true)) return;
        // Emptying the buffer would hide these pen changes from syncVisualRedraw.
        this.requestRedraw();
        if (this.renderer && this.renderer.flushPen && this.renderer.flushPen(this.memory, this.cmdPtr) === false) {
            // A picture the pen needs is still opening: keep the commands for the frame that will draw them.
            this.renderer.stale = true;
            return;
        }
        if (this.rt.rt_cmd_reset) this.rt.rt_cmd_reset();
    }


    syncVisualRedraw () {
        // rt.wasm records visual target mutations in Target.dirty and pen mutations
        // in the command buffer. scratch-vm turns those mutations into
        // redrawRequested immediately; mirroring that here is what prevents a
        // non-warp loop from running more than one iteration in a frame.
        const values = this.values;
        values.refresh();
        const i32 = values.i32, cmd = this.cmdPtr >>> 2;
        if (this.scheduler && i32[this.scheduler.s + S_PICTURE]) {
            i32[this.scheduler.s + S_PICTURE] = 0;
            this.pictureChanged = true;
        }
        if (i32[cmd + 1] | i32[cmd + 4] | i32[cmd + 7] | i32[cmd + 9]) this._setRedraw(true, i32);
        // rt sets this word along with any target's. Only hidden targets being dirty stays so until
        // rt marks one again, which it also does when one is shown.
        if (i32[cmd + 11]) this._syncTargets(i32, cmd);
    }

    _syncTargets (i32, cmd) {
        this.targetsClean = false;
        if (i32[this.scheduler.s + S_UNMAT]) {
            this.syncClones();
            i32 = this.values.i32;
        }
        i32[cmd + 11] = 0;
        // Hiding a sprite asks for no redraw, but its bubble goes with it and comes back with it.
        for (const target of this.speakers) {
            const visible = i32[(target.ptr + TargetOffset.visible) >>> 2] !== 0;
            if (target.bubble.shown === visible) continue;
            target.bubble.shown = visible;
            this._setRedraw(true, i32);
        }
        // Once both flags are set, no dirty sprite can request anything more.
        if (this.pictureChanged && i32[(this.ioPtr + 20) >>> 2]) return;
        for (const target of this.targets) {
            if (target.disposed) continue;
            if (i32[target.dirtyWord] && (i32[(target.ptr + TargetOffset.visible) >>> 2] || target.isStage)) {
                this._setRedraw(true, i32);
                break;
            }
        }
    }

    clearTargetDirty () {
        const values = this.values;
        values.refresh();
        const i32 = values.i32;
        // Every rt mutation sets anyDirty. A draw can also happen before it is consumed.
        if (this.targetsClean && !i32[(this.cmdPtr >>> 2) + 11]) return;
        for (const target of this.targets) i32[target.dirtyWord] = 0;
        this.targetsClean = true;
    }

    // Movies often hold a picture for many frames; drawing it again would only cost GPU time.
    needsDraw () {
        this.syncVisualRedraw();
        if (this.pictureChanged || !this.renderer || this.renderer.stale !== false) return true;
        if (this.targetsClean) return false;
        // syncVisualRedraw refreshed the views and no wasm ran since.
        const i32 = this.values.i32;
        for (const target of this.targets) if (i32[target.dirtyWord]) return true;
        return false;
    }

    drawFrame () {
        if (!this.renderer) return;
        const targets = this.targetPointersBackToFront();
        const missing = this.renderer.missingImages && this.renderer.missingImages(this.memory, this.cmdPtr, targets);
        if (missing) {
            // The frame stays as it is, pen commands and all, until its pictures are there.
            this.held = missing.then(() => {
                this.held = null;
                if (!this.disposed) this.drawFrame();
            });
            return;
        }
        this.pictureChanged = false;
        let held = false;
        // With interpolation the picture is drawn between steps; only the pen has to keep up here.
        if (this.deferDraw) {
            if (this.renderer.flushPen(this.memory, this.cmdPtr) === false) held = true;
            else this.undrawn = true;
        } else if (this.renderer.drawFrame) held = this.renderer.drawFrame(this.memory, this.cmdPtr, targets) === false;
        if (held) {
            // A picture is still opening: the commands and the frame stay for the draw that follows.
            this.renderer.stale = true;
            this.pictureChanged = true;
            return;
        }
        if (this.rt.rt_cmd_reset) this.rt.rt_cmd_reset();
        this.clearTargetDirty();
    }

    _step () {
        // Remove threads killed outside the previous sequencer pass, mirroring runtime._step.
        const scheduler = this.scheduler;
        if (scheduler.stopped) scheduler.sweep();
        this.updateFrameIO();
        if (this.videoSensing) this.videoSensing.step();
        if (this.waits.length || this.unsays.length) this._keepPromises();
        if (scheduler.i32[scheduler.s + S_UNMAT]) this.syncClones();
        // Edge-activated hats are evaluated before every execution pass.
        if (this.scriptsByHat.has('touching')) this.startHats('touching', null, null, true);
        if (this.scriptsByHat.has('greater')) this.startHats('greater', null, null, true);
        // What changed before the scripts run, such as effects cleared by the green flag, is drawn but
        // does not end their first pass.
        if (this.needsDraw()) {
            this.pictureChanged = true;
            this.clearTargetDirty();
        }
        this.redrawRequested = false;
        const doneScripts = scheduler.stepThreads();
        if (this.extensions.lines) this.extensions.endFrame();
        this.flushPendingMemoryFrees();
        if (this.monitors && this.monitors.update) this.monitors.update();
        if (this.needsDraw()) this.drawFrame();
        if (this.rt.rt_gc_maybe) {
            this.rt.rt_gc_maybe();
            this.values.refresh();
        }
        return doneScripts;
    }

    step () { return this._step(); }

    // In scratch-vm promises are kept between two frames: the thread enters the next one running, not
    // tick-waiting, so an early "broadcast and wait" sees it as active work. Within a frame none is, whatever
    // happens to the sound or question.
    _keepPromises () {
        const now = this.dateNow();
        if (this.unsays.length) {
            // Whether or not the script still runs. What was said since stays.
            this.unsays = this.unsays.filter(({until, target, bubble}) => {
                if (now < until) return true;
                if (target.bubble === bubble && !target.disposed) this.say(target, '', false);
                return false;
            });
        }
        let kept = 0;
        for (const handle of this.waits) {
            const {thread} = handle;
            // Stopped, or begun anew: the thread's object may already run another script.
            if (thread && (thread.over || thread.waitsFor !== handle)) {
                if (this.handles[handle.id] === handle) this._releaseHandle(handle.id);
                continue;
            }
            if (handle.player) handle.kept = handle.player.finished();
            else if (handle.ask) handle.kept = handle.ask.done;
            else if (!handle.rest) handle.kept = !(now < handle.sleepUntil);
            if (!handle.kept) this.waits[kept++] = handle;
            // A rest is no promise there: its thread asks again and again.
            if (thread && (handle.kept || handle.rest) &&
                (thread.status === STATUS_YIELD_TICK || thread.status === STATUS_PROMISE_WAIT)) thread.status = STATUS_RUNNING;
        }
        this.waits.length = kept;
    }

    /** scratch-vm's _updateBubble: an empty text takes the bubble away. */
    say (target, text, think) {
        const was = target.bubble;
        if (!this.renderer || !this.renderer.setBubble || (text === '' && !was)) return;
        const shown = text !== '' && target.visible;
        if (text === '') this.speakers.delete(target);
        else this.speakers.add(target);
        // Another object each time, by which "say for 2 seconds" knows its own.
        target.bubble = text === '' ? null : {text, think, shown};
        this.renderer.setBubble(target.ptr, text === '' ? null : text, think);
        if (shown || (was && was.shown)) this.requestRedraw();
    }

    /** Has the bubble that the target shows now go away at that time, unless it says something else until then. */
    unsayAt (target, until) {
        if (target.bubble) this.unsays.push({until, target, bubble: target.bubble});
    }

    setTurboMode (value) {
        this.turboMode = !!value;
        this._ioTurbo = this.turboMode ? 1 : 0;
        this.values.writeI32(this.ioPtr + 60, this._ioTurbo);
    }

    allocateHandle (data) {
        const id = this.freeHandles.length ? this.freeHandles.pop() : this.nextHandle++;
        this.handles[id] = data;
        return id;
    }

    _releaseHandle (id) {
        if (this.handles[id] !== undefined) {
            this.handles[id] = undefined;
            this.freeHandles.push(id);
        }
    }

    handleBusy (id) {
        // Generated wait_handle returns this value directly as the wasm thread status:
        // 0 finished, 1 runnable work remains, 2 a tick/promise-style wait.
        const handle = this.handles[id | 0];
        if (!handle) return 0;
        // The thread did something before it came to wait here, which others may have been waiting for.
        const first = handle.first !== false;
        if (first) {
            handle.first = false;
            this.scheduler.mustPassAgain();
        }
        const thread = this.scheduler.activeThread;
        if (first) {
            handle.id = id | 0;
            handle.thread = thread;
            if (thread) thread.waitsFor = handle;
            this.waits.push(handle);
            // A rest is looked at again within the frame: one of no length ends there.
            return handle.rest ? 1 : 2;
        }
        if (handle.rest ? this.dateNow() < handle.sleepUntil : !handle.kept) return 2;
        if (handle.rest) handle.endedAt = this.currentMSecs;
        if (thread && thread.waitsFor === handle) thread.waitsFor = null;
        this._releaseHandle(id | 0);
        return 0;
    }

    clearAsk () {
        for (const ask of this.askQueue) ask.done = true;
        this.askQueue.length = 0;
        if (this.currentAsk) this.currentAsk.done = true;
        this.currentAsk = null;
        if (this.onAsk) this.onAsk(null);
    }

    clearTargetQuestions (target) {
        if (this.askQueue.length) {
            for (const ask of this.askQueue) if (ask.target === target) ask.done = true;
            this.askQueue = this.askQueue.filter(ask => ask.target !== target);
        }
        if (!this.currentAsk || this.currentAsk.target !== target) return;
        const ask = this.currentAsk;
        ask.done = true;
        this.currentAsk = null;
        this.say(target, '', false);
        if (this.askQueue.length) this.askNext();
        else if (this.onAsk) this.onAsk(null);
    }

    resetAnswer () {
        this.values.writeValueBits(this.ioPtr + 72, this.values.allocateString(''));
    }

    submitAnswer (text) {
        this.values.writeValueBits(this.ioPtr + 72, this.values.allocateString(String(text)));
        if (this.currentAsk) {
            const ask = this.currentAsk;
            this.currentAsk = null;
            ask.done = true;
            if (ask.visible && !ask.target.isStage) this.say(ask.target, '', false);
            this.askNext();
        }
    }

    askNext () {
        if (this.currentAsk || this.askQueue.length === 0) return;
        const ask = this.currentAsk = this.askQueue.shift();
        if (ask.visible && !ask.target.isStage) {
            this.say(ask.target, ask.question.substr(0, 330), false);
            if (this.onAsk) this.onAsk('');
        } else if (this.onAsk) {
            this.onAsk(ask.question);
        }
    }

    /** Where a "go to" menu leads, or null. */
    placeOf (name) {
        if (name === '_mouse_') return [this.input.mouseX, this.input.mouseY];
        if (name === '_random_') return [Math.round(this.stageWidth * (this.random() - 0.5)), Math.round(this.stageHeight * (this.random() - 0.5))];
        const other = this.getSpriteTargetByName(name);
        return other ? [other.x, other.y] : null;
    }

    enqueueAsk (target, question) {
        const ask = {target, question: String(question), done: false, visible: target.visible};
        this.askQueue.push(ask);
        this.askNext();
        return ask;
    }
}

export default HostRuntime;
