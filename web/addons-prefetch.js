// SPDX-License-Identifier: GPL-3.0-only
//
// Prefetches the standalone addon settings page only after the editor shows intent to open it.
//
// `/addons` is its own document with its own JS bundle and Wasm module
// (`rw_addons_page_bg.*.wasm`, ~2.8 MB compressed). Merely opening the editor must not
// download any of it: most sessions never open add-on settings. The Rust menu bar calls
// `window.__rustwarpAddonsPrefetchIntent` when the Addons button is hovered/focused or
// when a menu listing an add-on settings item opens; this module also listens for focus on
// the mirrored `menubar.addons` button. The prefetch runs at most once per page and never
// when the browser reports Save-Data (通信節約).

export function saveDataEnabled(navigatorImpl = navigator) {
    return navigatorImpl?.connection?.saveData === true;
}

/** The hashed addons bundle and Wasm URLs referenced by the `/addons` document. */
export function parseAddonsAssets(html) {
    if (typeof html !== 'string') return {js: null, wasm: null};
    return {
        js: html.match(/\/addons-entry\.[0-9a-f]+\.js\b/)?.[0] ?? null,
        wasm: html.match(/\/rw_addons_page_bg\.[0-9a-f]+\.wasm\b/)?.[0] ?? null,
    };
}

/** Fetch `assets.js` and `assets.wasm` in parallel at low priority. */
export async function prefetchAddonsAssets({assets, baseUrl, fetchImpl = fetch}) {
    const urls = [assets?.js, assets?.wasm]
        .filter(Boolean)
        .map(path => new URL(path, baseUrl).href);
    await Promise.allSettled(urls.map(async url => {
        const response = await fetchImpl(url, {credentials: 'same-origin', priority: 'low'});
        if (!response?.ok) return;
        // Drain the body without holding it in JS memory; this fills the cache and lets the
        // low-priority stream yield to any real request the user starts.
        if (response.body) {
            await response.body.pipeTo(new WritableStream());
        } else {
            await response.arrayBuffer();
        }
    }));
}

export function createAddonsPrefetch({
    fetchImpl = fetch,
    navigatorImpl = navigator,
    baseUrl = location.origin + '/',
} = {}) {
    let started = false;
    const trigger = () => {
        if (started || saveDataEnabled(navigatorImpl)) return false;
        started = true;
        return (async () => {
            try {
                const response = await fetchImpl('/addons', {
                    credentials: 'same-origin',
                    priority: 'low',
                });
                if (!response.ok) return;
                const assets = parseAddonsAssets(await response.text());
                await prefetchAddonsAssets({assets, baseUrl, fetchImpl});
            } catch {
                // Best-effort warm-up: opening /addons still works without a filled cache.
            }
        })();
    };
    return {trigger};
}

export function installAddonsPrefetch(options = {}) {
    const windowImpl = options.windowImpl ?? window;
    const documentImpl = options.documentImpl ?? document;
    const prefetch = createAddonsPrefetch(options);
    windowImpl.__rustwarpAddonsPrefetchIntent = prefetch.trigger;
    documentImpl.addEventListener('focusin', event => {
        if (event.target?.getAttribute?.('data-a11y-id') === 'menubar.addons') {
            return prefetch.trigger();
        }
    });
    return prefetch;
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    installAddonsPrefetch();
}
