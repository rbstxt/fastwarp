//# allFunctionsCalledOnLoad
// Runs a compiled project once more in a throwaway Worker while the page waits for the green
// flag. Only the two WebAssembly.Module objects are shared; every instance has its own memory.

export const WARMUP_BUDGET_MS = 1500;
// Guards against making a small machine worse. The static image is copied into the worker, and a
// very large generated module costs more to instantiate and tier than the first frames can win back.
export const WARMUP_MAX_WASM_BYTES = 16 * 1024 * 1024;
export const WARMUP_MAX_STATIC_BYTES = 32 * 1024 * 1024;
export const WARMUP_MAX_RT_MEMORY_BYTES = 64 * 1024 * 1024;

export const afterPaint = callback => {
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => setTimeout(callback, 0));
    else setTimeout(callback, 0);
};

export function warmupEligible (source, runtime, {deviceMemory = globalThis.navigator?.deviceMemory} = {}) {
    if (!source || !runtime || !source.rtModule || !source.projectModule || !source.info) return false;
    if (typeof deviceMemory === 'number' && deviceMemory <= 2) return false;
    if (source.info.unsupported && source.info.unsupported.length) return false;
    if (source.info.videoSensing) return false;
    if ((source.wasmLength || 0) > WARMUP_MAX_WASM_BYTES) return false;
    if ((source.staticSize || 0) > WARMUP_MAX_STATIC_BYTES) return false;
    if ((runtime.memory?.buffer.byteLength || 0) > WARMUP_MAX_RT_MEMORY_BYTES) return false;
    return true;
}

/**
 * Starts the worker, or returns null when this project or machine should be left alone.
 * `cancel(reason)` terminates it; it is also terminated when the tab is hidden or when no answer
 * comes back shortly after the budget. The promise in `outcome` always settles.
 */
export function startWarmup (source, runtime, {
    budget = WARMUP_BUDGET_MS,
    WorkerImpl = null,
    workerURL = new URL('./warmup-worker.js', import.meta.url),
    watchVisibility = true,
    timeoutSlack = 1000,
    maxMemoryBytes = WARMUP_MAX_RT_MEMORY_BYTES
} = {}) {
    if (!WorkerImpl && typeof Worker !== 'function') return null;
    if (!warmupEligible(source, runtime)) return null;
    if (watchVisibility && typeof document !== 'undefined' && document.visibilityState === 'hidden') return null;

    let worker;
    try {
        // In this exact shape webpack makes a worker chunk with the module's dependencies; the
        // standalone engine pages serve the same file unbundled.
        worker = WorkerImpl ? new WorkerImpl(workerURL, {type: 'module'}) :
            new Worker(new URL('./warmup-worker.js', import.meta.url), {type: 'module'});
    } catch (_) {
        return null;
    }

    let settled = false, timer = 0, listener = null;
    let finish;
    const outcome = new Promise(resolve => { finish = resolve; });
    const controller = {
        worker,
        outcome,
        reason: null,
        cancel (reason = 'cancelled') {
            if (settled) return;
            end(reason, true);
        }
    };
    const end = (reason, terminate, details = null) => {
        if (settled) return;
        settled = true;
        controller.reason = reason;
        if (timer) clearTimeout(timer);
        if (listener && typeof document !== 'undefined') document.removeEventListener('visibilitychange', listener);
        try {
            if (terminate) worker.terminate();
        } finally {
            finish({reason, terminated: terminate, ...details});
        }
    };

    timer = setTimeout(() => end('timeout', true), budget + timeoutSlack);
    if (watchVisibility && typeof document !== 'undefined') {
        listener = () => { if (document.visibilityState === 'hidden') end('hidden', true); };
        document.addEventListener('visibilitychange', listener);
    }
    worker.onerror = event => end(`error: ${event.message || 'worker failed'}`, true);
    worker.onmessageerror = () => end('message error', true);
    worker.onmessage = event => {
        const data = event.data || {};
        if (data.type === 'done') end('done', true, {steps: data.steps, ms: data.ms});
        else if (data.type === 'failed') end(`failed: ${data.error || 'unknown'}`, true);
    };

    try {
        const image = new Uint8Array(runtime.memory.buffer, source.base, source.imageLength).slice();
        const metrics = source.metrics ? source.metrics.slice() : new Uint8Array(0);
        worker.postMessage({
            type: 'run',
            budget,
            rtModule: source.rtModule,
            projectModule: source.projectModule,
            base: source.base,
            staticSize: source.staticSize,
            imageLength: source.imageLength,
            image: image.buffer,
            metrics: metrics.buffer,
            metricCount: source.metricCount || 0,
            maxMemoryBytes,
            info: source.info
        }, [image.buffer, metrics.buffer]);
    } catch (error) {
        end(`post failed: ${error && error.message || error}`, true);
        return null;
    }
    return controller;
}
