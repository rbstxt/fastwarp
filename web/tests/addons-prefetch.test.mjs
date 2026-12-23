// SPDX-License-Identifier: GPL-3.0-only
//
// The addon settings page is prefetched once, only after an explicit intent trigger
// (menu bar hook or focus on the mirrored Addons button), and never with Save-Data.

import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
    createAddonsPrefetch,
    installAddonsPrefetch,
    parseAddonsAssets,
    prefetchAddonsAssets,
    saveDataEnabled,
} from '../addons-prefetch.js';

const HTML = '<script defer src=/external-assets.211f236a47ae7fadf425.js></script>' +
    '<script>fetch("/rw_addons_page_bg.f059151079e3ab7612cf.wasm")</script>' +
    '<script defer src=/addons-entry.33120ba59bc1826c2b1f.js></script>';

const navigatorWith = saveData => ({connection: saveData === undefined ? undefined : {saveData}});

function recordingFetch(calls, html = HTML) {
    return async (url, init) => {
        calls.push({url, init});
        if (url === '/addons') {
            return {ok: true, text: async () => html};
        }
        return {ok: true, body: null, arrayBuffer: async () => new ArrayBuffer(0)};
    };
}

test('Save-Data is detected from the connection', () => {
    assert.equal(saveDataEnabled(navigatorWith(true)), true);
    assert.equal(saveDataEnabled(navigatorWith(false)), false);
    assert.equal(saveDataEnabled(navigatorWith(undefined)), false);
});

test('creating the prefetcher does not fetch anything before intent', () => {
    const calls = [];
    createAddonsPrefetch({
        fetchImpl: recordingFetch(calls),
        navigatorImpl: navigatorWith(false),
        baseUrl: 'https://fastwarp.test/',
    });
    assert.deepEqual(calls, []);
});

test('the first intent fetches the addons page, bundle and Wasm once', async () => {
    const calls = [];
    const prefetch = createAddonsPrefetch({
        fetchImpl: recordingFetch(calls),
        navigatorImpl: navigatorWith(false),
        baseUrl: 'https://fastwarp.test/',
    });
    assert.equal(typeof prefetch.trigger, 'function');
    const done = prefetch.trigger();
    assert.ok(done instanceof Promise);
    assert.equal(prefetch.trigger(), false);
    await done;
    assert.deepEqual(calls.map(call => call.url), [
        '/addons',
        'https://fastwarp.test/addons-entry.33120ba59bc1826c2b1f.js',
        'https://fastwarp.test/rw_addons_page_bg.f059151079e3ab7612cf.wasm',
    ]);
    for (const {init} of calls) {
        assert.equal(init.priority, 'low');
        assert.equal(init.credentials, 'same-origin');
    }
});

test('Save-Data keeps the prefetch idle', () => {
    const calls = [];
    const prefetch = createAddonsPrefetch({
        fetchImpl: recordingFetch(calls),
        navigatorImpl: navigatorWith(true),
        baseUrl: 'https://fastwarp.test/',
    });
    assert.equal(prefetch.trigger(), false);
    assert.deepEqual(calls, []);
});

test('the focus trigger only reacts to the mirrored Addons button', async () => {
    const calls = [];
    let listener = null;
    const windowImpl = {};
    const prefetch = installAddonsPrefetch({
        fetchImpl: recordingFetch(calls),
        navigatorImpl: navigatorWith(false),
        baseUrl: 'https://fastwarp.test/',
        windowImpl,
        documentImpl: {addEventListener: (type, callback) => {
            assert.equal(type, 'focusin');
            listener = callback;
        }},
    });
    assert.equal(typeof windowImpl.__rustwarpAddonsPrefetchIntent, 'function');
    assert.equal(listener({target: {getAttribute: name => name === 'data-a11y-id' ? 'menubar.file' : null}}), undefined);
    assert.deepEqual(calls, []);
    await listener({target: {getAttribute: name => name === 'data-a11y-id' ? 'menubar.addons' : null}});
    // The Rust hook is the same one-shot trigger.
    windowImpl.__rustwarpAddonsPrefetchIntent();
    assert.equal(calls.filter(call => call.url === '/addons').length, 1);
    assert.equal(prefetch.trigger(), false);
});

test('addons assets are read from the hashed document', () => {
    assert.deepEqual(parseAddonsAssets(HTML), {
        js: '/addons-entry.33120ba59bc1826c2b1f.js',
        wasm: '/rw_addons_page_bg.f059151079e3ab7612cf.wasm',
    });
    assert.deepEqual(parseAddonsAssets('<html></html>'), {js: null, wasm: null});
});

test('both addons assets are fetched at low priority', async () => {
    const calls = [];
    const fakeFetch = async (url, init) => {
        calls.push({url, init});
        return {ok: true, body: null, arrayBuffer: async () => new ArrayBuffer(0)};
    };
    await prefetchAddonsAssets({
        assets: {js: '/addons-entry.abc12345.js', wasm: '/rw_addons_page_bg.abc12345.wasm'},
        baseUrl: 'https://fastwarp.test/',
        fetchImpl: fakeFetch,
    });
    assert.deepEqual(calls.map(call => call.url).sort(), [
        'https://fastwarp.test/addons-entry.abc12345.js',
        'https://fastwarp.test/rw_addons_page_bg.abc12345.wasm',
    ]);
    for (const {init} of calls) {
        assert.equal(init.priority, 'low');
        assert.equal(init.credentials, 'same-origin');
    }
});

test('a failed or empty addons document never rejects or fetches assets', async () => {
    const calls = [];
    const prefetch = createAddonsPrefetch({
        fetchImpl: async (url, init) => {
            calls.push({url, init});
            return {ok: false, text: async () => ''};
        },
        navigatorImpl: navigatorWith(false),
        baseUrl: 'https://fastwarp.test/',
    });
    await prefetch.trigger();
    assert.deepEqual(calls.map(call => call.url), ['/addons']);
});
