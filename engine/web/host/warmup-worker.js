//# allFunctionsCalledOnLoad
// Throwaway rehearsal of a compiled project. Everything it touches belongs to its own rt instance:
// no renderer, sound, network, storage, input devices, prompts or extension services.

import HostRuntime from './runtime.js';
import createHostImports from './imports.js';

const rehearsalRenderer = {
    stale: false,
    drawFrame () { return true; },
    flushPen () { return true; },
    missingImages () { return null; },
    submit () {},
    isBehind () { return false; },
    touchingPoint () { return false; },
    touchingTargets () { return false; },
    touchingColor () { return false; },
    touchingEdge () { return false; }
};

function safeImports (runtime) {
    const imports = createHostImports(runtime);
    const zero = () => runtime.values.jsToBits(0);
    // Extension blocks do no work here. In particular music and speech must not fetch or decode
    // anything, video must not open a camera, and custom JavaScript is never run.
    imports.ext = zero;
    imports.ext_do = () => 0;
    // Questions and sounds would wait for devices or people that this worker does not have.
    imports.ask = () => 0;
    imports.sound = () => 0;
    imports.sound_stop = () => {};
    imports.sound_effect = () => 0;
    imports.sound_effects_clear = () => {};
    imports.volume = () => 0;
    imports.loudness = () => -1;
    imports.online = () => 0;
    return imports;
}

function makeRuntime (message) {
    const rt = new WebAssembly.Instance(message.rtModule).exports;
    rt.rt_init();
    // The runtime's own random state: fixed here, and never the page's generator.
    new Uint32Array(rt.memory.buffer).set([1, 2], (1024 + 40) >>> 2);
    const base = rt.rt_alloc(message.staticSize) >>> 0;
    if (base !== (message.base >>> 0)) throw new Error(`static image base differs: ${base} != ${message.base}`);
    new Uint8Array(rt.memory.buffer).set(new Uint8Array(message.image), base);
    if (message.metricCount) {
        const ptr = rt.rt_metrics(message.metricCount) >>> 0;
        new Uint8Array(rt.memory.buffer).set(new Uint8Array(message.metrics), ptr);
    }

    const runtime = new HostRuntime({
        rt,
        projectExports: {run: () => 0},
        info: message.info,
        renderer: rehearsalRenderer,
        audio: null,
        monitors: null,
        env: {
            now: () => Date.now(),
            random: () => 0.5,
            username: () => '',
            online: () => false
        }
    });
    runtime.image = {from: base, to: base + message.imageLength};
    if (message.metricCount) runtime.readCostumeMetrics();

    const rtImport = {};
    for (const [key, value] of Object.entries(rt)) rtImport[key] = value;
    const project = new WebAssembly.Instance(message.projectModule, {
        rt: rtImport,
        h: safeImports(runtime)
    });
    runtime.projectExports = project.exports;
    return runtime;
}

async function rehearse (message) {
    const runtime = makeRuntime(message);
    runtime.greenFlag();
    const start = performance.now();
    const total = Math.max(0, +message.budget || 0);
    // Leave the last slice idle: V8's background tier-up work started by the last steps can
    // finish before the worker goes away, and the real flag does not have to fight it for a core.
    const settle = Math.min(150, total * 0.2);
    const end = start + total - settle;
    let steps = 0, idle = 0;
    const memoryLimit = +message.maxMemoryBytes || Infinity;
    while (performance.now() < end) {
        runtime.step();
        steps++;
        idle = runtime.threads.length ? 0 : idle + 1;
        if (idle >= 2 || runtime.memory.buffer.byteLength > memoryLimit) break;
        if ((steps & 7) === 0) await new Promise(resolve => setTimeout(resolve, 0));
    }
    const quietEnd = Math.min(start + total, performance.now() + settle);
    while (performance.now() < quietEnd) await new Promise(resolve => setTimeout(resolve, 10));
    runtime.stopAll();
    runtime.dispose?.();
    return {steps, ms: performance.now() - start};
}

globalThis.onmessage = event => {
    const message = event.data || {};
    if (message.type !== 'run') return;
    rehearse(message).then(
        result => globalThis.postMessage({type: 'done', ...result}),
        error => globalThis.postMessage({type: 'failed', error: String(error && error.stack || error)})
    );
};
