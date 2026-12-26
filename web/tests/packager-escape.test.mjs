// SPDX-License-Identifier: GPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import {makePackagerModuleCopy} from './packager-module-utils.mjs';

test('inline script and style end tags are escaped without changing source meaning', async t => {
    const modules = await makePackagerModuleCopy(t);
    const escaping = await modules.import('escape-inline.js');
    const js = 'const s = "</SCRIPT>"; const t = `</script>`;';
    const escapedJS = escaping.escapeInlineScriptSource(js);
    assert.equal(escapedJS.includes('</script'), false);
    assert.equal(escapedJS.includes('</SCRIPT'), false);
    assert.equal(escapedJS.includes('<\\/script'), true);
    eval(escapedJS.replace('const s =', 'globalThis.__s =').replace('const t =', 'globalThis.__t ='));
    assert.equal(globalThis.__s, '</SCRIPT>');
    assert.equal(globalThis.__t, '</script>');
    delete globalThis.__s;
    delete globalThis.__t;

    const css = 'a::before { content: "</style>"; }';
    const escapedCSS = escaping.escapeInlineStyleSource(css);
    assert.equal(escapedCSS.includes('</style'), false);
    assert.equal(escapedCSS, 'a::before { content: "<\\/style>"; }');
    assert.equal(escaping.stringifyForInlineScript({x: '</script>'}), '{"x":"\\u003c/script>"}');
});

test('deferred costume loader routes scratch-vm costume loads through the runtime hook', async () => {
    const {createRequire} = await import('node:module');
    const require = createRequire(import.meta.url);
    const loader = require('../packager/build/deferred-costume-loader.cjs');
    const fs = await import('node:fs');
    const source = fs.readFileSync(new URL('../node_modules/scratch-vm/src/import/load-costume.js', import.meta.url), 'utf8');
    const output = loader(source);
    assert.equal(output.includes('const loadCostumeDirect = function (md5ext, costume, runtime, optVersion) {'), true);
    assert.equal(output.includes('runtime.deferCostumeLoading(md5ext, costume, runtime, optVersion'), true);
    assert.equal(output.includes('return loadCostumeDirect(md5ext, costume, runtime, optVersion);'), true);
    assert.throws(() => loader('module.exports = {};'), /load-costume\.js changed/);
});

test('binary85 loader emits a self-contained blob URL with exact bytes', async () => {
    const {createRequire} = await import('node:module');
    const require = createRequire(import.meta.url);
    const loader = require('../packager/build/binary85-loader.cjs');
    const input = Buffer.from([0, 1, 2, 3, 4, 5, 250, 251, 252, 253, 254, 255, 9]);
    const source = loader.call({
        cacheable() {},
        resourcePath: '/engine/dist/rt.wasm',
    }, input);
    const module = {exports: {}};
    const blobs = [];
    const originalCreate = URL.createObjectURL;
    URL.createObjectURL = blob => {
        blobs.push(blob);
        return 'blob:test';
    };
    try {
        new Function('module', 'exports', 'require', source)(module, module.exports, require);
    } finally {
        URL.createObjectURL = originalCreate;
    }
    assert.equal(module.exports, 'blob:test');
    assert.equal(blobs[0].type, 'application/wasm');
    assert.deepEqual([...new Uint8Array(await blobs[0].arrayBuffer())], [...input]);
});

test('binary85 loader compresses compressible binaries and restores exact bytes', async () => {
    const {createRequire} = await import('node:module');
    const require = createRequire(import.meta.url);
    const loader = require('../packager/build/binary85-loader.cjs');
    const input = Buffer.alloc(4096);
    for (let i = 0; i < input.length; i++) input[i] = i & 7;
    const source = loader.call({
        cacheable() {},
        resourcePath: '/engine/dist/rt.wasm',
    }, input);
    assert.equal(source.includes("require('pako').inflate"), true);
    const module = {exports: {}};
    const blobs = [];
    const originalCreate = URL.createObjectURL;
    URL.createObjectURL = blob => {
        blobs.push(blob);
        return 'blob:test';
    };
    try {
        new Function('module', 'exports', 'require', source)(module, module.exports, require);
    } finally {
        URL.createObjectURL = originalCreate;
    }
    assert.equal(module.exports, 'blob:test');
    assert.deepEqual([...new Uint8Array(await blobs[0].arrayBuffer())], [...input]);
});
