// SPDX-License-Identifier: GPL-3.0-only
//
// Prefetches the standalone addon settings page once the editor is usable and idle.
//
// `/addons` is its own document with its own JS bundle and Wasm module
// (`rw_addons_page_bg.*.wasm`, ~3 MB compressed). Fetching that document, its hashed
// bundle and its Wasm into the browser caches while the editor sits idle lets the
// editor's Addons button open the settings tab without a cold multi-megabyte download.
// It never runs before the editor is usable, never when the browser reports Save-Data
// (通信節約), and not under the perf/pixeltest automation flags.

import {resolveRoute} from './routing.js';

export function shouldPrefetchAddons({route, saveData, params} = {}) {
    if (!route || route.mode !== 'editor') return false;
    if (saveData) return false;
    if (params) {
        const flag = name => params.get(name);
        if (flag('perf') === '1' || flag('pixeltest') === '1' || flag('noprefetch') === '1') {
            return false;
        }
    }
    return true;
}

/** The hashed addons bundle and Wasm URLs referenced by the `/addons` document. */
export function parseAddonsAssets(html) {
    if (typeof html !== 'string') return {js: null, wasm: null};
    return {
        js: html.match(/\/addons-entry\.[0-9a-f]+\.js\b/)?.[0] ?? null,
        wasm: html.match(/\/rw_addons_page_bg\.[0-9a-f]+\.wasm\b/)?.[0] ?? null,
    };
}

/** Fetch `assets.js` then `assets.wasm` in parallel at low priority. */
export async function prefetchAddonsAssets({assets, baseUrl, fetchImpl = fetch}) {
    const urls = [assets?.js, assets?.wasm]
        .filter(Boolean)
        .map(path => new URL(path, baseUrl).href);
    await Promise.allSettled(urls.map(async url => {
        const response = await fetchImpl(url, {credentials: 'same-origin', priority: 'low'});
        if (!response?.ok) return;
        // Drain the body without holding it in JS memory; this fills the HTTP cache and
        // lets the low-priority stream yield to any real request the user starts.
        if (response.body) {
            await response.body.pipeTo(new WritableStream());
        } else {
            await response.arrayBuffer();
        }
    }));
}

function editorIsUsable() {
    const ui = document.getElementById('rustwarp-canvas');
    const stage = document.getElementById('stage-canvas');
    return Boolean(
        ui && ui.width > 0 && ui.height > 0 &&
        stage && stage.width > 0 && stage.offsetWidth > 0 &&
        window.rustwarpHost
    );
}

function start() {
    if (typeof window === 'undefined' || typeof document === 'undefined' || typeof location === 'undefined') {
        return;
    }
    if (location.protocol !== 'https:' && location.protocol !== 'http:') return;
    const params = new URLSearchParams(location.search);
    const connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection || null;
    const route = resolveRoute({
        pathname: location.pathname,
        search: location.search,
        hash: location.hash,
        protocol: location.protocol,
    });
    if (!shouldPrefetchAddons({route, saveData: connection?.saveData === true, params})) {
        return;
    }

    const run = async () => {
        const current = navigator.connection || navigator.mozConnection || navigator.webkitConnection || null;
        if (current?.saveData === true) return;
        let html;
        try {
            const response = await fetch('/addons', {
                credentials: 'same-origin',
                priority: 'low',
                headers: {Accept: 'text/html'},
            });
            if (!response.ok) return;
            html = await response.text();
        } catch {
            return;
        }
        const assets = parseAddonsAssets(html);
        await prefetchAddonsAssets({assets, baseUrl: location.origin + '/'});
    };

    const whenIdle = () => {
        if (typeof requestIdleCallback === 'function') {
            requestIdleCallback(() => {
                run().catch(() => {});
            }, {timeout: 4000});
        } else {
            setTimeout(() => {
                run().catch(() => {});
            }, 1500);
        }
    };

    const started = performance.now();
    const waitForEditor = () => {
        if (editorIsUsable()) {
            whenIdle();
            return;
        }
        if (performance.now() - started < 60_000) {
            setTimeout(waitForEditor, 250);
        }
    };
    if (document.readyState === 'complete') {
        waitForEditor();
    } else {
        window.addEventListener('load', waitForEditor, {once: true});
    }
}

start();
