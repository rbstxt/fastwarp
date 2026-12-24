// Small projects written as arrays for the tests that run them with the real runtime:
// [opcode, inputs, fields]. A string or number is a constant.
import fs from 'node:fs';
import {loadProjectData} from '../../web/host/loader.js';
import HostAudio from '../../web/host/audio.js';
import createFallbackRenderer from '../../web/host/fallback-renderer.js';

export const get = v => ['data_variable', {}, {VARIABLE: v}], set = (v, x) => ['data_setvariableto', {VALUE: x}, {VARIABLE: v}], add = v => ['data_changevariableby', {VALUE: 1}, {VARIABLE: v}];
export const item = i => ['data_itemoflist', {INDEX: get(i)}, {LIST: 'in'}], repeat = (n, body) => ['control_repeat', {TIMES: n, SUBSTACK: body}];

function build (names, lists, script) {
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
    chain([['event_whenflagclicked', {}, {}, {topLevel: true}], ...script]);
    return {targets: [{isStage: true, name: 'Stage', variables: Object.fromEntries(names.map(v => [v, [v, 0]])), lists: Object.fromEntries(Object.entries(lists).map(([k, x]) => [k, [k, x]])), broadcasts: {}, blocks, comments: {}, currentCostume: 0,
        costumes: [{name: 'c', assetId: 'cd21514d0531fdffb22204e0ec5ed84a', md5ext: 'cd21514d0531fdffb22204e0ec5ed84a.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0}], sounds: [], volume: 100, layerOrder: 0, tempo: 60}],
    monitors: [], extensions: [], meta: {semver: '3.0.0', vm: '0.2.0', agent: ''}};
}

const wasm = name => new Uint8Array(fs.readFileSync(new URL(`../../dist/${name}.wasm`, import.meta.url)));
/** What the list "out" holds when the script has ended. */
export async function run (names, lists, script, {env = {}} = {}) {
    const {runtime} = await loadProjectData({
        projectBytes: new TextEncoder().encode(JSON.stringify(build(names, lists, script))), assetBytes: async () => null, rtBytes: wasm('rt'), bwcBytes: wasm('bwc'),
        renderer: createFallbackRenderer(null), audio: new HostAudio({headless: true}), monitors: null, env
    });
    runtime.greenFlag();
    for (let k = 0; k < 1e6 && (k < 2 || runtime.threads.length); k++) runtime.step();
    const target = runtime.targets[0], list = target.info.lists.find(l => l.name === 'out');
    return target.readListItems(list, 0, target.listLength(list));
}
