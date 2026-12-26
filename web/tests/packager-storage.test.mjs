// SPDX-License-Identifier: GPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const loadStorage = async t => {
    const directory = fs.mkdtempSync(path.join(webRoot, 'tests', 'out', 'packaged-storage-'));
    t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
    const file = path.join(directory, 'packaged-storage.mjs');
    fs.copyFileSync(path.join(webRoot, 'packager', 'scaffolding', 'packaged-storage.js'), file);
    return (await import(pathToFileURL(file).href)).default;
};

test('packaged storage keeps scratch-storage asset and fallback semantics', async t => {
    const Storage = await loadStorage(t);
    const storage = new Storage();
    assert.equal(storage.defaultAssetId.ImageBitmap, 'e5cb3b2aa4e1a9b4c735c3415e507e66');
    assert.equal(storage.defaultAssetId.Sound, 'b586745b98e94d7574f7f7b48d831e20');
    assert.equal(storage.defaultAssetId.ImageVector, '8e768a5a5a01891b05c01c9ca15eb6aa');

    const fallback = storage.get(storage.defaultAssetId.ImageVector);
    assert.equal(fallback.assetType, storage.AssetType.ImageVector);
    assert.equal(fallback.decodeText().includes('<svg'), true);

    const data = new Uint8Array([1, 2, 3]);
    const asset = storage.createAsset(storage.AssetType.Sound, storage.DataFormat.WAV, data, null, true);
    assert.equal(asset.assetId, '5289df737df57326fcdd22597afb1fac');
    assert.equal(asset.data, data);
    assert.equal(asset.encodeDataURI(), 'data:audio/x-wav;base64,AQID');
});

test('packaged storage loads sibling assets and keeps embedded helpers ahead of them', async t => {
    const Storage = await loadStorage(t);
    const storage = new Storage();
    const data = new Uint8Array([4, 5, 6]);
    const requests = [];
    const oldFetch = globalThis.fetch;
    globalThis.fetch = async url => {
        requests.push(String(url));
        return {status: 200, ok: true, arrayBuffer: async () => data.buffer.slice(0)};
    };
    t.after(() => { globalThis.fetch = oldFetch; });

    storage.addWebStore([storage.AssetType.Sound], asset => `./assets/${asset.assetId}.${asset.dataFormat}`);
    const loaded = await storage.load(storage.AssetType.Sound, 'abc', 'wav');
    assert.deepEqual(requests, ['./assets/abc.wav']);
    assert.deepEqual([...loaded.data], [4, 5, 6]);

    const embedded = storage.createAsset(storage.AssetType.Sound, storage.DataFormat.WAV, new Uint8Array([7]), 'abc');
    storage.addHelper({load: () => Promise.resolve(embedded)});
    assert.equal(await storage.load(storage.AssetType.Sound, 'abc', 'wav'), embedded);
    assert.equal(requests.length, 1);
});
