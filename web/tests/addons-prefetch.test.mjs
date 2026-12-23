// SPDX-License-Identifier: GPL-3.0-only
//
// The addon settings page is prefetched from the editor only at idle, only on the
// editor route, never with Save-Data, and never under perf/pixeltest automation.

import assert from 'node:assert/strict';
import {test} from 'node:test';

import {parseAddonsAssets, prefetchAddonsAssets, shouldPrefetchAddons} from '../addons-prefetch.js';
import {resolveRoute} from '../routing.js';

const routeFor = (pathname, search = '') => resolveRoute({pathname, search, hash: '', protocol: 'https:'});

test('addons prefetch is limited to the editor route', () => {
    assert.equal(shouldPrefetchAddons({route: routeFor('/editor'), saveData: false, params: new URLSearchParams()}), true);
    assert.equal(shouldPrefetchAddons({route: routeFor('/104/editor'), saveData: false, params: new URLSearchParams()}), true);
    for (const path of ['/', '/104', '/addons', '/embed', '/fullscreen', '/104/fullscreen']) {
        assert.equal(
            shouldPrefetchAddons({route: routeFor(path), saveData: false, params: new URLSearchParams()}),
            false,
            path,
        );
    }
});

test('Save-Data and automation flags disable the addons prefetch', () => {
    const route = routeFor('/editor');
    assert.equal(shouldPrefetchAddons({route, saveData: true, params: new URLSearchParams()}), false);
    for (const query of ['perf=1', 'pixeltest=1', 'noprefetch=1']) {
        assert.equal(shouldPrefetchAddons({route, saveData: false, params: new URLSearchParams(query)}), false, query);
    }
    assert.equal(shouldPrefetchAddons({route, saveData: false, params: null}), true);
});

test('addons assets are read from the hashed document', () => {
    const html = '<script defer src=/external-assets.211f236a47ae7fadf425.js></script>' +
        '<script>fetch("/rw_addons_page_bg.f059151079e3ab7612cf.wasm")</script>' +
        '<script defer src=/addons-entry.33120ba59bc1826c2b1f.js></script>' +
        '<script defer src=/main.c6bdc7eba6114e72b1b8.js></script>';
    assert.deepEqual(parseAddonsAssets(html), {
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

test('a failed asset or missing hashes never reject', async () => {
    const fakeFetch = async () => ({ok: false, body: null});
    await assert.doesNotReject(prefetchAddonsAssets({
        assets: {js: '/addons-entry.abc12345.js', wasm: null},
        baseUrl: 'https://fastwarp.test/',
        fetchImpl: fakeFetch,
    }));
    await assert.doesNotReject(prefetchAddonsAssets({assets: {js: null, wasm: null}, baseUrl: 'https://fastwarp.test/'}));
});
