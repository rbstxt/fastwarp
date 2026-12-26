// SPDX-License-Identifier: GPL-3.0-only
// Deferred player hydration against the pinned scratch-vm: a lazily loaded project must become
// byte-for-byte the same editable project once scratch-vm needs its blocks and list contents.

import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {test} from 'node:test';
import {inspectProjectInput, tryFastLoadProject} from '../fast-sb3.js';
import {hydrateLazyVmBlocks, hydrateLazyVmListsNow} from '../lazy-vm-blocks.js';
import {makeDeflatedZip} from '../../tools/perf/project-load-fixture.mjs';

const require = createRequire(import.meta.url);
const VirtualMachine = require('scratch-vm');

function makeVM() {
    const vm = new VirtualMachine();
    let next = 1;
    const base = {
        useHighQualityRender: false,
        canvas: {width: 480, height: 360, clientWidth: 480, clientHeight: 360},
        on() {}, off() {}, setUseHighQualityRender() {}, setLayerGroupOrdering() {}, setStageSize() {}, draw() {},
        createDrawable: () => next++, createBitmapSkin: () => next++, createSVGSkin: () => next++, createPenSkin: () => next++, createTextSkin: () => next++,
        getNativeSize: () => [480, 360], getSkinSize: () => [0, 0], getCurrentSkinSize: () => [0, 0], getSkinRotationCenter: () => [0, 0],
        getBounds: () => ({left: 0, right: 0, top: 0, bottom: 0}), getFencedPositionOfDrawable: position => position,
        getDrawableOrder: () => 0, pick: () => -1, isTouchingDrawables: () => false, isTouchingColor: () => false,
        drawableTouching: () => false, extractDrawableScreenSpace: () => null,
    };
    vm.attachRenderer(new Proxy(base, {
        get: (target, prop) => (prop in target ? target[prop] : (typeof prop === 'string' && prop.startsWith('_') ? undefined : () => 0)),
    }));
    return vm;
}

test('a lazily loaded project serializes like a normal load after hydration', async () => {
    const items = Array.from({length: 1500}, (_, index) => `value${index}`);
    const project = {
        targets: [{
            isStage: true,
            name: 'Stage',
            variables: {},
            lists: {numbers: ['numbers', items]},
            broadcasts: {},
            blocks: {
                hat: {
                    opcode: 'event_whenflagclicked', next: null, parent: null,
                    inputs: {}, fields: {}, shadow: false, topLevel: true, x: 20, y: 20,
                },
            },
            comments: {},
            currentCostume: 0,
            costumes: [{
                name: 'backdrop1',
                dataFormat: 'svg',
                assetId: 'cd21514d0531fdffb22204e0ec5ed84a',
                md5ext: 'cd21514d0531fdffb22204e0ec5ed84a.svg',
                rotationCenterX: 240,
                rotationCenterY: 180,
            }],
            sounds: [],
            volume: 100,
            layerOrder: 0,
            tempo: 60,
            videoTransparency: 50,
            videoState: 'on',
            textToSpeechLanguage: null,
        }],
        monitors: [],
        extensions: [],
        meta: {semver: '3.0.0', vm: '0.2.0', agent: 'FastWarp lazy hydration test'},
    };
    const zip = makeDeflatedZip([{name: 'project.json', data: Buffer.from(JSON.stringify(project))}]);

    const fastVm = makeVM();
    const prepared = await inspectProjectInput(zip);
    assert.equal(await tryFastLoadProject(fastVm, prepared, null, {lazyBlocks: true}), 'loaded');
    assert.equal(prepared.compileOriginalBytes, true);
    const fastStage = fastVm.runtime.getTargetForStage();
    assert.equal(Object.keys(fastStage.blocks._blocks).length, 0);
    assert.equal(fastStage.variables.numbers.value.length, 0);

    await hydrateLazyVmBlocks(fastVm);
    hydrateLazyVmListsNow(fastVm);
    assert.equal(Object.keys(fastStage.blocks._blocks).length, 1);
    assert.deepEqual(fastStage.variables.numbers.value, items);

    const normalVm = makeVM();
    await normalVm.loadProject(zip);
    const lazyJSON = JSON.parse(fastVm.toJSON(undefined, {allowOptimization: false}));
    const normalJSON = JSON.parse(normalVm.toJSON(undefined, {allowOptimization: false}));
    assert.deepEqual(lazyJSON, normalJSON);
});
