// SPDX-License-Identifier: GPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import {makePackagerModuleCopy} from './packager-module-utils.mjs';

test('packager option wire format round-trips Infinity and removes images', async t => {
    const modules = await makePackagerModuleCopy(t);
    const codec = await modules.import('options-codec.js');
    const input = {
        maxClones: Infinity,
        username: 'player####',
        nested: {value: Infinity},
        image: new Blob(['x'], {type: 'image/png'}),
    };
    const wire = JSON.parse(codec.stringifyOptionsJson(input));
    assert.equal(wire.maxClones, 'Infinity');
    assert.equal(wire.nested.value, 'Infinity');
    assert.equal(wire.image, null);
    const roundTrip = codec.parseOptionsJson(codec.stringifyOptionsJson(input));
    assert.equal(roundTrip.maxClones, Infinity);
    assert.equal(roundTrip.nested.value, Infinity);
    assert.equal(roundTrip.image, null);
});

test('packager option merge follows the default schema and drops stale keys', async t => {
    const modules = await makePackagerModuleCopy(t);
    const codec = await modules.import('options-codec.js');
    const defaults = {
        turbo: false,
        maxClones: 300,
        cloudVariables: {custom: {'☁ score': 'ws'}, mode: 'ws'},
        app: {windowTitle: 'Project'},
    };
    const imported = {
        turbo: true,
        maxClones: 'Infinity',
        stale: true,
        cloudVariables: {custom: {'☁ old': 'local'}, mode: 'local', staleNested: 1},
        app: {windowTitle: 'Imported', staleNested: 2},
    };
    const merged = codec.mergeOptions(codec.restoreWireValues(imported), defaults);
    assert.deepEqual(merged, {
        turbo: true,
        maxClones: Infinity,
        cloudVariables: {custom: {'☁ score': 'ws'}, mode: 'local'},
        app: {windowTitle: 'Imported'},
    });
});

test('packager persistent options store only differences from defaults', async t => {
    const modules = await makePackagerModuleCopy(t);
    const codec = await modules.import('options-codec.js');
    const defaults = {
        turbo: false,
        maxClones: 300,
        nested: {enabled: true, value: 2},
        list: [1, 2],
    };
    assert.equal(codec.serializeOptionDiff({...defaults}, defaults), null);
    assert.deepEqual(codec.serializeOptionDiff({
        turbo: true,
        maxClones: Infinity,
        nested: {enabled: true, value: 3},
        list: [1, 2],
    }, defaults), {
        turbo: true,
        maxClones: Infinity,
        nested: {value: 3},
    });
});
