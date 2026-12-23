// SPDX-License-Identifier: GPL-3.0-only
//
// Hand-off of the project the early preloader fetched to the page's own project loader
// (web/projects.js and web/host.js), without copying it and without fetching it twice.
//
// `web/early-preload.js` starts the fetch before any bundle is evaluated. When the page's loader
// asks for the same URL, `takeBuffer` waits for that fetch and returns the very ArrayBuffer that
// was read from the network (no synthetic Response round trip, no slice copies). The parsed
// `project.json` of that buffer, if the preloader parsed one for asset discovery, moves with it
// in a WeakMap and is handed to the installer once, so the project JSON is decoded and parsed
// once per page rather than once per consumer.
//
// No imports, so `web/tests/project-load.test.mjs` can load it directly in Node.

export function createPreloadHandoff() {
    let url = null;
    let done = null;
    let resolveDone = null;
    let bufferToHand = null;
    let jsonToHand = null;
    const jsonByBuffer = new WeakMap();

    const settle = () => {
        if (!resolveDone) return;
        const resolve = resolveDone;
        resolveDone = null;
        resolve();
    };

    return {
        /** Starts tracking the project fetch of `fetchUrl`; `takeBuffer(fetchUrl)` now waits for it. */
        begin(fetchUrl) {
            url = fetchUrl;
            bufferToHand = null;
            jsonToHand = null;
            done = new Promise(resolve => {
                resolveDone = resolve;
            });
        },
        /**
         * The bytes are here. `buffer` must be the ArrayBuffer read from the network and `json` the
         * already parsed `project.json` when the bytes are a project JSON, else null.
         */
        finish(fetchUrl, buffer, json = null) {
            if (fetchUrl !== url) return;
            bufferToHand = buffer;
            jsonToHand = json || null;
            settle();
        },
        /** The tracked fetch failed or was not a usable project; waiting loaders fetch normally. */
        fail(fetchUrl) {
            if (fetchUrl === url) settle();
        },
        /** The already fetched bytes for `wantedUrl`, or null when they are gone or it is another URL. */
        async takeBuffer(wantedUrl) {
            if (!done || !url || wantedUrl !== url) return null;
            await done;
            if (!bufferToHand) return null;
            const buffer = bufferToHand;
            bufferToHand = null;
            if (jsonToHand) {
                jsonByBuffer.set(buffer, jsonToHand);
                jsonToHand = null;
            }
            return buffer;
        },
        /** The pre-parsed project JSON for this exact buffer, once; null for any other input. */
        takeJson(data) {
            if (!data || typeof data !== 'object') return null;
            const json = jsonByBuffer.get(data);
            if (!json) return null;
            jsonByBuffer.delete(data);
            return json;
        },
        /** Parsed JSON not handed out yet (diagnostics only). */
        peekJson() {
            return jsonToHand;
        },
        /** A copy of the bytes not handed out yet (diagnostics only; never consumes them). */
        peekBuffer() {
            return bufferToHand ? bufferToHand.slice(0) : null;
        },
    };
}
