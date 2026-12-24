export const startupParams = new URLSearchParams(location.search);
export const profileStartup = startupParams.get('perf') === '1';
export const wasmMode = profileStartup ? startupParams.get('wasm') : null;
const splitWasmPhases = profileStartup && startupParams.get('split') === '1';
export const mark = name => {
    if (profileStartup) performance.mark(`rustwarp:${name}`);
};
export const measure = (name, start, end) => {
    if (!profileStartup) return;
    performance.measure(`rustwarp:${name}`, {
        start: typeof start === 'number' ? start : `rustwarp:${start}`,
        end: typeof end === 'number' ? end : `rustwarp:${end}`,
    });
};
mark('bundle-ready');
measure('navigation-to-bundle', 0, 'bundle-ready');
if (profileStartup && performance.getEntriesByName('rustwarp:html').length) {
    measure('html-to-bundle', 'html', 'bundle-ready');
}
if (profileStartup && performance.getEntriesByName('rustwarp:bundle-start').length) {
    measure('bundle-evaluation', 'bundle-start', 'bundle-ready');
}

async function gzipWasmResponse(wasmGzUrl) {
    const response = await fetch(wasmGzUrl);
    if (!response.ok || !response.body) throw new Error(`Wasm gzip fetch failed (${response.status})`);
    const encoding = response.headers.get('content-encoding') || '';
    const body = encoding.toLowerCase().includes('gzip')
        ? response.body
        : response.body.pipeThrough(new DecompressionStream('gzip'));
    return new Response(body, {headers: {'Content-Type': 'application/wasm'}});
}

function startupStatus(text) {
    if (typeof window !== 'undefined' && typeof window.__rustwarpStartupStatus === 'function') {
        window.__rustwarpStartupStatus(text);
    }
}

function wait(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function requireOkWasmResponse(responsePromise) {
    const response = await responsePromise;
    if (!response.ok) {
        const error = new Error(`Wasm fetch failed (${response.status})`);
        error.status = response.status;
        throw error;
    }
    return response;
}

const wasmRetryRun = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

function retriedWasmUrl(wasmUrl, attempt) {
    const url = new URL(wasmUrl, location.href);
    url.pathname = `/fastwarp-asset-retry/${wasmRetryRun}-${attempt}${url.pathname}`;
    url.search = '';
    return url.href;
}

async function initializeWasmWithRetries(init, firstResponse, wasmUrl) {
    let lastError;
    for (let attempt = 0; attempt < 3; attempt++) {
        const url = attempt === 0 ? wasmUrl : retriedWasmUrl(wasmUrl, attempt);
        const response = attempt === 0 ? firstResponse : fetch(url, {priority: 'high', cache: 'reload'});
        try {
            await initializeWasm(init, requireOkWasmResponse(response), url);
            return;
        } catch (error) {
            lastError = error;
            if (attempt === 2) break;
            startupStatus(`Retrying the editor download… (${attempt + 2}/3)`);
            await wait(attempt === 0 ? 2000 : 4000);
        }
    }
    if (lastError?.status === 404 &&
        typeof window !== 'undefined' &&
        typeof window.__rustwarpReloadForStartup === 'function') {
        window.__rustwarpReloadForStartup();
    }
    throw lastError;
}

async function initializeWasm(init, responsePromise, url) {
    // Keep the original Response for wasm-bindgen's instantiateStreaming fast path.
    // Splitting the APIs is useful for diagnosis and changes how the browser schedules the work.
    mark('wasm-pipeline-start');
    if (profileStartup) {
        responsePromise.then(() => mark('wasm-headers'), () => {});
    }
    let source = responsePromise;
    if (splitWasmPhases) {
        const response = await responsePromise;
        mark('wasm-compile-start');
        source = typeof WebAssembly.compileStreaming === 'function' &&
            response.headers.get('content-type') === 'application/wasm'
            ? await WebAssembly.compileStreaming(response)
            : await WebAssembly.compile(await response.arrayBuffer());
        mark('wasm-compile-end');
        measure('wasm-compile-stream', 'wasm-compile-start', 'wasm-compile-end');
        mark('wasm-instantiate-start');
    }
    await init({module_or_path: source});
    mark('wasm-pipeline-end');
    measure('wasm-compile-and-instantiate', 'wasm-headers', 'wasm-pipeline-end');
    if (splitWasmPhases) {
        measure('wasm-instantiate-and-bindgen', 'wasm-instantiate-start', 'wasm-pipeline-end');
    }
    measureWasmFetch(url);
}

function measureWasmFetch(url) {
    if (!profileStartup) return;
    const resource = performance.getEntriesByName(new URL(url, location.href).href, 'resource').at(-1);
    if (resource) measure('wasm-fetch', resource.startTime, resource.responseEnd);
}

async function loadWasmStreamingInner(init, wasmUrl, wasmGzUrl) {
    if (wasmMode === 'gzip' && typeof DecompressionStream === 'function') {
        try {
            return await initializeWasm(init, gzipWasmResponse(wasmGzUrl), wasmGzUrl);
        } catch (error) {
            console.warn('[FastWarp] Streaming .wasm.gz load failed; trying .wasm', error);
        }
    }
    // Early preloading is optional. wasm-bindgen can also fall back to arrayBuffer
    // when the browser lacks instantiateStreaming or the host has the wrong MIME type.
    const early = window.__rustwarpWasmSource;
    delete window.__rustwarpWasmSource;
    if (early?.compile) {
        let module;
        try {
            module = await early.source;
        } catch (error) {
            console.warn('[FastWarp] Early .wasm compile failed; trying standard initialization', error);
        }
        if (!module) return initializeWasm(init, fetch(wasmUrl), wasmUrl);
        measure('wasm-compile-stream', 'wasm-headers', 'wasm-compile-end');
        mark('wasm-instantiate-start');
        await init({module_or_path: module});
        mark('wasm-pipeline-end');
        measure('wasm-instantiate-and-bindgen', 'wasm-instantiate-start', 'wasm-pipeline-end');
        measure('wasm-compile-and-instantiate', 'wasm-headers', 'wasm-pipeline-end');
        measureWasmFetch(wasmUrl);
        return;
    }
    await initializeWasmWithRetries(init, early?.source || fetch(wasmUrl), wasmUrl);
}

export async function loadWasmStreaming(init, wasmUrl, wasmGzUrl) {
    const slowDownload = setTimeout(() => {
        startupStatus('Still downloading the editor…');
    }, 5000);
    try {
        return await loadWasmStreamingInner(init, wasmUrl, wasmGzUrl);
    } finally {
        clearTimeout(slowDownload);
        startupStatus('');
    }
}

export function hideSplash() {
    document.getElementById('rustwarp-splash')?.remove();
}

/**
 * Whether `loadInitialProject()` can start before `start()` returns (normally
 * while the Wasm is still downloading). `web/host.js` queues every VM event
 * until egui polls it, and a remote project's fetch already runs in
 * `web/early-preload.js`, so installing the project early only moves its
 * deserialization and asset handoff into the Wasm download window.
 *
 * - Pixel tests drive frames themselves, and embed documents may start the
 *   project the moment it is installed (`?autoplay`), so both keep the
 *   original order.
 * - Fullscreen keeps the original order too: its document skips the
 *   provisional stage rect the light editor paints before the Wasm is ready.
 * - A localized built-in project names its sprites and costumes through the
 *   Wasm locale, which `start()` initializes from the URL; it keeps its
 *   original order after `start()`, while the English built-in project and
 *   remote projects need no localization before installation.
 */
export function canLoadProjectEarly(route, params, initialLocale) {
    if (route.embedded || route.fullscreen || params.get('pixeltest') === '1') return false;
    const remote = Boolean(route.projectId) || (params.get('project_url') || '').trim().length > 0;
    if (remote) return true;
    return initialLocale === 'en';
}
