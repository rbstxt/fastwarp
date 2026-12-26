// Small projects written as arrays for the tests that run them with the real runtime:
// [opcode, inputs, fields]. A string or number is a constant.
import fs from 'node:fs';
import {loadProjectData} from '../../web/host/loader.js';
import HostAudio from '../../web/host/audio.js';
import createFallbackRenderer from '../../web/host/fallback-renderer.js';

export const get = v => ['data_variable', {}, {VARIABLE: v}], set = (v, x) => ['data_setvariableto', {VALUE: x}, {VARIABLE: v}], add = v => ['data_changevariableby', {VALUE: 1}, {VARIABLE: v}];
export const item = i => ['data_itemoflist', {INDEX: get(i)}, {LIST: 'in'}], repeat = (n, body) => ['control_repeat', {TIMES: n, SUBSTACK: body}];

function build (names, lists, script, sprites, warp, backdrops, more) {
    let id = 0;
    const blocks = {};
    const input = (x, k) => (Array.isArray(x) ? (/^SUBSTACK/.test(k) ? [2, chain(x)] : [3, make(x), [10, '']]) : [1, [10, String(x)]]);
    function make ([opcode, inputs = {}, fields = {}, more = {}]) {
        const k = `b${id++}`;
        blocks[k] = {opcode, next: null, parent: null, fields: Object.fromEntries(Object.entries(fields).map(([n, x]) => [n, [x, x]])), shadow: false, topLevel: false, ...more, inputs: {}};
        for (const [n, x] of Object.entries(inputs)) blocks[k].inputs[n] = input(x, n);
        return k;
    }
    function chain (list) { const ids = list.map(make); ids.forEach((k, i) => { blocks[k].next = ids[i + 1] ?? null; blocks[k].parent = ids[i - 1] ?? null; }); return ids[0]; }
    if (warp) {
        const mutation = {tagName: 'mutation', children: [], proccode: 'all', argumentids: '[]', argumentnames: '[]', argumentdefaults: '[]', warp: 'true'}, definition = chain([['procedures_definition', {}, {}, {topLevel: true}], ...script]);
        blocks.prototype = {opcode: 'procedures_prototype', next: null, parent: definition, inputs: {}, fields: {}, shadow: true, topLevel: false, mutation};
        blocks[definition].inputs.custom_block = [1, 'prototype'];
        script = [['procedures_call', {}, {}, {mutation}]];
    }
    chain([['event_whenflagclicked', {}, {}, {topLevel: true}], ...script]);
    for (const [[opcode, fields], ...rest] of more) chain([[opcode, {}, fields, {topLevel: true}], ...rest]);
    const costume = {assetId: 'cd21514d0531fdffb22204e0ec5ed84a', md5ext: 'cd21514d0531fdffb22204e0ec5ed84a.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0};
    return {targets: [{isStage: true, name: 'Stage', variables: Object.fromEntries(names.map(v => [v, [v, 0]])), lists: Object.fromEntries(Object.entries(lists).map(([k, x]) => [k, [k, x]])), broadcasts: {}, blocks: sprites.length ? {} : blocks, comments: {}, currentCostume: 0,
        costumes: backdrops.map(name => ({name, ...costume})), sounds: [], volume: 100, layerOrder: 0, tempo: 60}, ...sprites.map(({costumes = 1, ...sprite}, i) => ({isStage: false, name: `s${i}`, variables: {}, lists: {}, broadcasts: {}, blocks: i ? {} : blocks, comments: {}, currentCostume: 0,
            costumes: (Array.isArray(costumes) ? costumes : Array.from({length: costumes}, (_, k) => `c${k}`)).map(name => ({name, ...costume})), sounds: [], volume: 100, layerOrder: i + 1, visible: true, x: 0, y: 0, size: 100, direction: 90, draggable: false, rotationStyle: 'all around', ...sprite}))],
    monitors: [], extensions: [], meta: {semver: '3.0.0', vm: '0.2.0', agent: ''}};
}

const wasm = name => new Uint8Array(fs.readFileSync(process.env.DIST ? `${process.env.DIST}/${name}.wasm` : new URL(`../../dist/${name}.wasm`, import.meta.url)));
/** What the list "out" holds when the script has ended. The script belongs to the first of the sprites, if there are any;
 * `warp` has it run without screen refresh. `more` are other scripts beside it: [hat, its fields], then the blocks. A sprite's `costumes` are a count or names. */
export async function run (names, lists, script, {env = {}, sprites = [], renderer = createFallbackRenderer(null), warp = false, backdrops = ['c'], more = [], config} = {}) {
    const {runtime} = await loadProjectData({
        projectBytes: new TextEncoder().encode(JSON.stringify(build(names, lists, script, sprites, warp, backdrops, more))), assetBytes: async () => null, rtBytes: wasm('rt'), bwcBytes: wasm('bwc'),
        renderer, audio: new HostAudio({headless: true}), monitors: null, env, config
    });
    runtime.greenFlag();
    for (let k = 0; k < 1e6 && (k < 2 || runtime.threads.length); k++) runtime.step();
    const target = runtime.targets[0], list = target.info.lists.find(l => l.name === 'out');
    return target.readListItems(list, 0, target.listLength(list));
}
