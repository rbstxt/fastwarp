import {stringPointerBits, bitsToNumber, isStringBits} from '../../web/host/values.js';
import HostRuntime from '../../web/host/runtime.js';
import createFallbackRenderer from '../../web/host/fallback-renderer.js';
import {TARGET_BYTES} from '../../web/host/targets.js';

export class FakeRT {
    constructor (pages = 8) {
        this.memory = new WebAssembly.Memory({initial: pages});
        this.offset = 16;
        this.freeList = [];
        this.roots = new Map();
        this.listRoots = new Set();
        this.metricsPtr = 0;
        this.ioPtr = this.allocRaw(512);
        this.cmdPtr = this.allocRaw(1024);
        this.costumeNames = new Map();
        this.gcCount = 0;
        this.dv = () => new DataView(this.memory.buffer);
    }

    align (n) { return (n + 15) & ~15; }
    allocRaw (bytes) {
        bytes = Math.max(16, this.align(bytes));
        const memory = this.memory;
        if (this.offset + bytes > memory.buffer.byteLength) {
            const need = this.offset + bytes - memory.buffer.byteLength;
            memory.grow(Math.ceil(need / 65536) + 1);
        }
        const ptr = this.offset;
        this.offset += bytes;
        new Uint8Array(memory.buffer).fill(0, ptr, ptr + bytes);
        return ptr;
    }

    rt_alloc (bytes) { return this.allocRaw(bytes); }
    rt_free (ptr) { this.freeList.push(ptr >>> 0); }
    rt_io () { return this.ioPtr; }
    rt_cmd () { return this.cmdPtr; }
    rt_cmd_reset () {
        const u = new Uint32Array(this.memory.buffer);
        u[(this.cmdPtr + 4) >> 2] = 0; u[(this.cmdPtr + 16) >> 2] = 0; u[(this.cmdPtr + 28) >> 2] = 0; u[(this.cmdPtr + 36) >> 2] = 0;
    }
    rt_cmd_grow () {}
    rt_metrics (count) {
        if (!this.metricsPtr) this.metricsPtr = this.allocRaw(count * 32);
        return this.metricsPtr;
    }
    rt_str (units) {
        const ptr = this.allocRaw(16 + units * 2);
        this.dv().setUint32(ptr, units, true);
        return stringPointerBits(ptr);
    }
    rt_num (v) { const n = bitsToNumber(v); return Number.isNaN(n) ? 0 : n; }
    rt_num_nan (v) { return bitsToNumber(v); }
    rt_bool () { return 0; }
    rt_string (v) { return v; }
    rt_root_add (ptr, bytes) { this.roots.set(ptr >>> 0, bytes); }
    rt_root_remove (ptr) { this.roots.delete(ptr >>> 0); }
    rt_list_root (ptr) { this.listRoots.add(ptr >>> 0); }
    rt_list_drop (ptr) { this.listRoots.delete(ptr >>> 0); }
    rt_list_unroot (ptr) { this.listRoots.delete(ptr >>> 0); }
    rt_list_copy () {}
    rt_gc_maybe () { this.gcCount++; }
    rt_goto (ptr, x, y) {
        const dv = this.dv(); dv.setFloat64(ptr, x, true); dv.setFloat64(ptr + 8, y, true); dv.setInt32(ptr + 196, 1, true);
    }
    rt_dir (ptr, direction) { this.dv().setFloat64(ptr + 16, direction, true); this.dv().setInt32(ptr + 196, 1, true); }
    rt_costume (ptr, value) {
        const dv = this.dv();
        const base = dv.getInt32(ptr + 188, true), count = dv.getInt32(ptr + 192, true);
        let index = -1;
        if (isStringBits(value)) {
            // Tests that need string costumes install exact lowercase names through costumeNames.
            const lenPtr = Number(value & 0xffffffffffffn);
            const len = dv.getUint32(lenPtr, true);
            let text = '';
            for (let i = 0; i < len; i++) text += String.fromCharCode(dv.getUint16(lenPtr + 16 + i * 2, true));
            index = this.costumeNames.get(`${base}:${text}`);
        } else {
            index = Math.floor(bitsToNumber(value) - 1);
        }
        if (index >= 0 && count) dv.setInt32(ptr + 96, ((index % count) + count) % count, true);
    }
    rt_costume_names (base, count, ptr) {
        const dv = this.dv();
        for (let i = 0; i < count; i++) {
            const bits = dv.getBigUint64(ptr + i * 8, true);
            const sptr = Number(bits & 0xffffffffffffn);
            const len = dv.getUint32(sptr, true);
            let text = '';
            for (let c = 0; c < len; c++) text += String.fromCharCode(dv.getUint16(sptr + 16 + c * 2, true));
            this.costumeNames.set(`${base}:${text}`, i);
        }
    }
    rt_effects_clear (ptr) {
        const dv = this.dv();
        for (let i = 0; i < 7; i++) dv.setFloat64(ptr + 40 + i * 8, 0, true);
    }
    rt_init () {}
}

export function makeTarget (rt, runtimelessValues, index, name, isStage = false) {
    const ptr = rt.rt_alloc(TARGET_BYTES);
    const varsSize = 16;
    const vars = rt.rt_alloc(varsSize);
    const dv = new DataView(rt.memory.buffer);
    dv.setFloat64(ptr + 16, 90, true);
    dv.setFloat64(ptr + 24, 100, true);
    dv.setFloat64(ptr + 32, 100, true);
    dv.setInt32(ptr + 100, 1, true);
    dv.setInt32(ptr + 108, 0, true);
    dv.setInt32(ptr + 112, index, true);
    dv.setInt32(ptr + 124, isStage ? 1 : 0, true);
    dv.setFloat64(ptr + 128, 1, true);
    dv.setFloat64(ptr + 136, 66.66, true);
    dv.setFloat64(ptr + 144, 100, true);
    dv.setFloat64(ptr + 152, 100, true);
    dv.setUint32(ptr + 184, vars, true);
    dv.setInt32(ptr + 188, index * 4, true);
    dv.setInt32(ptr + 192, 1, true);
    return {
        name, isStage, ptr, vars, varsSize,
        layerOrder: index,
        currentCostume: 0,
        costumes: [{name: 'costume1', md5ext: 'x.svg', dataFormat: 'svg', cx: 0, cy: 0, res: 1}],
        costumeBase: index * 4,
        sounds: [],
        variables: [],
        lists: [],
        volume: 100,
        tempo: 60
    };
}

// The compiler's `threads` export, word for word: it reads the table again for every thread, as hosts
// add, replace and stop threads while it runs.
function runPass (dv, state, run) {
    const read = at => dv().getInt32(at, true), write = (at, value) => dv().setInt32(at, value, true);
    let active = 0, idle = 0, stopped = 0;
    for (let i = read(state + 32); i < read(state + 4);) {
        const desc = read(read(state) + i * 4);
        write(state + 32, ++i);
        if (!desc) { stopped = 1; continue; }
        let status = read(desc + 12), flags = read(desc + 16);
        if (status === 4 || flags & 1) { stopped = 1; continue; }
        if (status === 3 && !read(state + 12)) write(desc + 12, status = 0);
        if (status === 0 || status === 2) {
            write(desc + 16, flags | 2);
            write(state + 28, desc);
            const result = run(read(desc), read(desc + 4), read(desc + 8));
            write(state + 28, 0);
            write(desc + 16, flags = read(desc + 16) & ~2);
            if (result === 3) idle++;
            status = read(desc + 12);
            if (status !== 4 && !(flags & 1)) write(desc + 12, status = result === 0 ? 4 : result === 2 ? 3 : 0);
            if (status === 4 || flags & 1) stopped = 1;
        }
        if (status === 0) active++;
    }
    write(state + 16, active);
    write(state + 20, idle);
    write(state + 24, stopped);
}

export function makeRuntime ({scriptSpecs, behaviors, targetCount = 2, targetNames = null, layers = null, env = {}, pass = false}) {
    const rt = new FakeRT();
    const targets = [];
    for (let i = 0; i < targetCount; i++) targets.push(makeTarget(rt, null, i, targetNames ? targetNames[i] : (i === 0 ? 'Stage' : `Sprite${i}`), i === 0));
    if (layers) targets.forEach((target, i) => { target.layerOrder = layers[i]; });
    const scripts = scriptSpecs.map((script, i) => Object.assign({func: i + 1, frame: 64}, script));
    const info = {
        config: {framerate: 30, maxClones: 300, fencing: true, miscLimits: true, width: 480, height: 360},
        targets,
        scripts,
        monitors: []
    };
    const renderer = createFallbackRenderer(null, {});
    renderer.drawLog = [];
    renderer.drawFrame = (memory, cmd, ptrs) => renderer.drawLog.push(ptrs.slice());
    const runtime = new HostRuntime({
        rt,
        projectExports: {run: null},
        info,
        renderer,
        audio: null,
        env: Object.assign({now: () => 1000000, random: () => 0.5}, env)
    });
    runtime.readCostumeMetrics();
    const dv = () => new DataView(rt.memory.buffer);
    runtime.projectExports.run = (func, targetPtr, framePtr) => {
        const script = scripts[func - 1];
        const behavior = behaviors[script.behavior];
        if (!behavior) return 0;
        const thread = runtime.scheduler.activeThread;
        return behavior({runtime, script, thread, target: runtime.targetFromPtr(targetPtr), framePtr, state: dv().getInt32(framePtr, true), setState: value => dv().setInt32(framePtr, value, true)}) | 0;
    };
    // One pass at a time is allowed: spin only saves the way back to the host.
    runtime.projectExports.spin = runtime.projectExports.run;
    if (pass) runtime.projectExports.threads = state => runPass(dv, state, runtime.projectExports.run);
    return {runtime, rt, renderer, scripts, targets: runtime.targets};
}

export function logBehavior (log, name, steps) {
    let i = 0;
    return ({setState, state}) => {
        const step = steps[Math.min(i, steps.length - 1)];
        if (step && step.log !== false) log.push(`${name}${i ? `#${i}` : ''}`);
        i++;
        if (typeof step === 'function') return step();
        if (i >= steps.length) return 0;
        setState(i);
        return step && step.tick ? 2 : 1;
    };
}
