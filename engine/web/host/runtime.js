import Values from './values.js';
import HostTarget, {TargetOffset} from './targets.js';
import Scheduler, {STATUS_RUNNING, STATUS_PROMISE_WAIT, STATUS_YIELD_TICK, STATUS_DONE} from './scheduler.js';
import Input from './input.js';
import Extensions from './extensions.js';

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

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
            now: () => Date.now(),
            random: () => Math.random(),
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
        this.pictureChanged = true;

        this.ioPtr = rt.rt_io() >>> 0;
        this.cmdPtr = rt.rt_cmd() >>> 0;
        this._ioFencing = this.fencing ? 1 : 0;
        this._ioMiscLimits = this.miscLimits ? 1 : 0;
        this._ioListLimit = 0;
        this._ioTurbo = this.turboMode ? 1 : 0;
        this.initializeIO();

        this.targets = [];
        this.executableTargets = [];
        this.targetByPtr = new Map();
        this.threads = [];
        // target -> Map(script.index -> live thread), kept in step order only for lookup.
        this.threadMap = new Map();
        this.handles = [];
        this.freeHandles = [];
        // What threads wait for, other than each other: scratch-vm has promises for these.
        this.waits = [];
        this.nextHandle = 1;
        this.cloneCounter = 0;
        this.pendingMemoryFrees = [];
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
        for (const target of entries) {
            this.targets.push(target);
            this.executableTargets.push(target);
            this.targetByPtr.set(target.ptr, target);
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
        return values.i32[(this.ioPtr + 20) >> 2] !== 0;
    }
    set redrawRequested (value) {
        this.values.refresh();
        this._setRedraw(!!value, this.values.i32);
    }
    requestRedraw () { this.redrawRequested = true; }

    _setRedraw (value, i32) {
        if (value) this.pictureChanged = true;
        i32[(this.ioPtr + 20) >> 2] = value ? 1 : 0;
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
                const at = (addr + 8) >> 2;
                if (u32[at] > limit) u32[at] = limit;
            }
        }
    }

    updateFrameIO () {
        const fencing = this.fencing ? 1 : 0, miscLimits = this.miscLimits ? 1 : 0, turbo = this.turboMode ? 1 : 0;
        const listLimit = this.listLimit ? 200000 : 0xffffffff;
        if (fencing === this._ioFencing && miscLimits === this._ioMiscLimits && turbo === this._ioTurbo && listLimit === this._ioListLimit) return;
        const listLimitChanged = listLimit !== this._ioListLimit;
        this._ioFencing = fencing;
        this._ioMiscLimits = miscLimits;
        this._ioTurbo = turbo;
        this._ioListLimit = listLimit;
        this.values.refresh();
        const i32 = this.values.i32, io = this.ioPtr >> 2;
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

    clonesAvailable () { return this.cloneCounter < (+this.config.maxClones || 0); }
    changeCloneCounter (delta) { this.cloneCounter = Math.max(0, this.cloneCounter + delta); }

    addTarget (target) {
        this.targets.push(target);
        this.executableTargets.push(target);
        this.layersChanged();
        this.targetByPtr.set(target.ptr, target);
        target.infoIndex = target.info.spriteIndex ?? target.infoIndex ?? (target.info.spriteIndex || 0);
    }

    getTargetForStage () {
        for (const target of this.targets) if (target.isStage) return target;
        return this.targets[0] || null;
    }

    getSpriteTargetByName (name) {
        name = String(name);
        for (const target of this.targets) {
            if (!target.isStage && target.name === name) return target;
        }
        return null;
    }

    targetFromPtr (ptr) {
        return this.targetByPtr.get(ptr >>> 0) || null;
    }

    // A sprite came, went or moved in front of another.
    layersChanged () {
        this._pointers = null;
        if (this.renderer && this.renderer.forgetLook) this.renderer.forgetLook();
    }

    targetPointersBackToFront () {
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
        if (index !== -1) this.executableTargets.splice(index, 1);
        this.layersChanged();
    }

    moveExecutable (target, delta) {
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
        return newIndex;
    }

    setExecutablePosition (target, position) {
        const oldIndex = this.executableTargets.indexOf(target);
        if (oldIndex === -1) return -1;
        return this.moveExecutable(target, position - oldIndex);
    }

    placeBehindOther (target, other) {
        const list = this.executableTargets, position = list.indexOf(other);
        // A new clone is last.
        if (position > 0 && list[list.length - 1] === target) {
            list.pop();
            list.splice(position, 0, target);
            this.layersChanged();
        } else this.setExecutablePosition(target, position);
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
        return this.scheduler ? this.scheduler.startHats(hat, argument, target, recyclable) : [];
    }

    stopForTarget (target, exception = null) {
        for (const thread of this.threads) {
            if (thread !== exception && thread.target === target) this.scheduler._stopThread(thread);
        }
        this.clearTargetQuestions(target);
        if (this.audio) this.audio.stopTarget(target);
    }

    disposeTarget (target, exception = null) {
        if (!target || target.disposed || target.isOriginal) return;
        target.disposed = true;
        this.layersChanged();
        this.stopForTarget(target, exception);
        this.say(target, '', false);
        this.removeExecutable(target);
        const place = this.targets.lastIndexOf(target);
        if (place !== -1) this.targets.splice(place, 1);
        this.targetByPtr.delete(target.ptr);
        const siblings = target.original.clones;
        const index = siblings.indexOf(target);
        if (index !== -1) siblings.splice(index, 1);
        this.changeCloneCounter(-1);
        this.pendingMemoryFrees.push(target);
        if (this.monitors && this.monitors.targetDisposed) this.monitors.targetDisposed(target);
        this.pictureChanged = true;
        if (target.visible) this.requestRedraw();
    }

    flushPendingMemoryFrees () {
        // Target structs are tiny and a script can still be unwinding after
        // delete_this_clone, so defer the actual rt_free until frame end.
        if (!this.pendingMemoryFrees.length) return;
        for (const target of this.pendingMemoryFrees.splice(0)) target.disposeCloneMemory();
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
        this.startHats('flag');
    }

    dispose () {
        if (this.videoSensing) {
            this.videoSensing.dispose();
            this.videoSensing = null;
        }
    }

    stopAll (keepVideo = false) {
        if (this.videoSensing && !keepVideo) this.videoSensing.stop();
        if (this.audio) this.audio.stopAll();
        this.clearAsk();
        const survivors = [];
        for (const target of [...this.targets]) {
            if (!target.isOriginal) this.disposeTarget(target);
            else {
                survivors.push(target);
                target.soundEffects.pitch = 0;
                target.soundEffects.pan = 0;
                if (this.audio) this.audio.updateTarget(target);
                if (this.rt.rt_effects_clear) this.rt.rt_effects_clear(target.ptr);
                this.say(target, '', false);
            }
        }
        this.targets = survivors;
        this.executableTargets = this.executableTargets.filter(target => target.isOriginal && !target.disposed);
        this.layersChanged();
        // As in scratch-vm, only the script that asked stops at once: the others in the same pass
        // still get their turn, and nothing runs them again.
        const active = this.scheduler && this.scheduler.activeThread;
        if (active) this.scheduler._stopThread(active);
        else for (const thread of this.threads) this.scheduler._stopThread(thread);
        this.scheduler.abandon(this.threads);
        for (const thread of this.threads) thread.inThreads = false;
        this.threads = [];
        this.threadMap.clear();
        this.scheduler.clearThreadMap();
        // A pass already running in generated code finishes its old thread table
        // this pass; threads started afterwards wait for the next pass.
        if (!this.scheduler.inThreads) this.scheduler.clearThreads();
        else this.scheduler.holdTable = true;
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
        const candidates = first.original.clones.filter(clone => !clone.dragging && !clone.disposed).map(clone => clone.ptr);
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
        if (this.renderer && this.renderer.flushPen) this.renderer.flushPen(this.memory, this.cmdPtr);
        if (this.rt.rt_cmd_reset) this.rt.rt_cmd_reset();
    }


    syncVisualRedraw () {
        // rt.wasm records visual target mutations in Target.dirty and pen mutations
        // in the command buffer. scratch-vm turns those mutations into
        // redrawRequested immediately; mirroring that here is what prevents a
        // non-warp loop from running more than one iteration in a frame.
        const values = this.values;
        values.refresh();
        const i32 = values.i32, cmd = this.cmdPtr >> 2;
        if (i32[cmd + 1] | i32[cmd + 4] | i32[cmd + 7] | i32[cmd + 9]) this._setRedraw(true, i32);
        // rt sets this word along with any target's. Only hidden targets being dirty stays so until
        // rt marks one again, which it also does when one is shown.
        if (i32[cmd + 11]) this._syncTargets(i32, cmd);
    }

    _syncTargets (i32, cmd) {
        i32[cmd + 11] = 0;
        // Hiding a sprite asks for no redraw, but its bubble goes with it and comes back with it.
        for (const target of this.speakers) {
            const visible = i32[(target.ptr + TargetOffset.visible) >> 2] !== 0;
            if (target.bubble.shown === visible) continue;
            target.bubble.shown = visible;
            this._setRedraw(true, i32);
        }
        for (const target of this.targets) {
            if (target.disposed) continue;
            if (i32[target.dirtyWord] && (i32[(target.ptr + TargetOffset.visible) >> 2] || target.isStage)) {
                this._setRedraw(true, i32);
                break;
            }
        }
    }

    clearTargetDirty () {
        const values = this.values;
        values.refresh();
        const i32 = values.i32;
        for (const target of this.targets) i32[target.dirtyWord] = 0;
    }

    // Movies often hold a picture for many frames; drawing it again would only cost GPU time.
    needsDraw () {
        this.syncVisualRedraw();
        if (this.pictureChanged || !this.renderer || this.renderer.stale !== false) return true;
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
        // With interpolation the picture is drawn between steps; only the pen has to keep up here.
        if (this.deferDraw) {
            this.renderer.flushPen(this.memory, this.cmdPtr);
            this.undrawn = true;
        } else if (this.renderer.drawFrame) this.renderer.drawFrame(this.memory, this.cmdPtr, targets);
        if (this.rt.rt_cmd_reset) this.rt.rt_cmd_reset();
        this.clearTargetDirty();
    }

    _step () {
        // Remove threads killed outside the previous sequencer pass, mirroring runtime._step.
        let killed = false;
        for (let i = 0; i < this.threads.length; i++) {
            if (this.threads[i].isKilled) { killed = true; break; }
        }
        if (killed) {
            const kept = [];
            for (const thread of this.threads) {
                if (thread.isKilled) {
                    thread.inThreads = false;
                    this.scheduler.cleanupThread(thread);
                } else kept.push(thread);
            }
            this.threads = kept;
            this.threadMap.clear();
            this.scheduler.clearThreadMap();
            for (const thread of this.threads) this.scheduler._mapAdd(thread);
            this.scheduler.syncThreads();
        }

        this.updateFrameIO();
        if (this.videoSensing) this.videoSensing.step();
        if (this.waits.length || this.unsays.length) this._keepPromises();
        // Edge-activated hats are evaluated before every execution pass.
        this.startHats('touching');
        this.startHats('greater');
        // What changed before the scripts run, such as effects cleared by the green flag, is drawn but
        // does not end their first pass.
        if (this.needsDraw()) {
            this.pictureChanged = true;
            this.clearTargetDirty();
        }
        this.redrawRequested = false;
        const doneScripts = this.scheduler.stepThreads();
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
            if (thread && thread.waitsFor !== handle) {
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
        if (handle.threads) {
            const list = handle.threads;
            let anyRunning = false;
            for (let i = 0; i < list.length; i++) {
                if (list[i].inThreads) {
                    anyRunning = true;
                    break;
                }
            }
            if (!anyRunning) {
                this._releaseHandle(id | 0);
                for (let i = 0; i < list.length; i++) {
                    const thread = list[i];
                    thread.held = false;
                    if (thread.recyclable && thread.cleanedUp && !thread.inThreads && !thread.executing) {
                        this.scheduler._poolThread(thread);
                    }
                }
                return 0;
            }
            const values = this.values;
            values.refresh();
            const i32 = values.i32;
            let allWaiting = true;
            for (let i = 0; i < list.length; i++) {
                const thread = list[i];
                const desc = thread.descPtr;
                let status, flags;
                if (desc) {
                    const at = desc >> 2;
                    status = i32[at + 3];
                    flags = i32[at + 4];
                } else {
                    status = thread._status;
                    flags = thread._flags;
                }
                const active = status !== STATUS_DONE && (flags & 1) === 0 && thread.inThreads;
                if (status !== STATUS_PROMISE_WAIT && status !== STATUS_YIELD_TICK && active) {
                    allWaiting = false;
                    break;
                }
            }
            return allWaiting ? 2 : 1;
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
        for (const ask of this.askQueue) {
            if (ask.target === target) ask.done = true;
        }
        this.askQueue = this.askQueue.filter(ask => ask.target !== target);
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
