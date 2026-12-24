// Compares every pair of many values in the generated code with the real runtime, several times over: a text remembers
// how it reads as a number once it was compared, and the answers must stay those of Scratch's Cast.compare.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {inspect} from 'node:util';
import {loadProjectData} from '../../web/host/loader.js';
import HostAudio from '../../web/host/audio.js';
import createFallbackRenderer from '../../web/host/fallback-renderer.js';

const compare = (a, b) => {
    let x = Number(a), y = Number(b);
    const blank = v => v === null || (typeof v === 'string' && v.trim().length === 0);
    if (x === 0 && blank(a)) x = NaN; else if (y === 0 && blank(b)) y = NaN;
    if (x !== x || y !== y) { const s = String(a).toLowerCase(), t = String(b).toLowerCase(); return s < t ? -1 : +(s > t); }
    return x === y ? 0 : x - y;
};
const values = [0, 1, -1, 5, 10, 0.5, 1e21, -2.5, '0', '-0', '00', '0.0', '+0', '1', '01', '1.0', '1e0', '5', ' 5', '5 ', '10', '9', '.5', '-1', '1e21', '1E3', 1000, '0x10', 16, '0b11', 3,
    '', ' ', '  ', 'none', 'NONE', 'block', 'index', 'a', 'Z', 'NaN', 'nan', 'Infinity', '-Infinity', 'infinity', 'true', 'false', '-', '+', '.', 'e5', '5e', '1 2', 'é', 'É', '１'];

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
const get = v => ['data_variable', {}, {VARIABLE: v}], set = (v, x) => ['data_setvariableto', {VALUE: x}, {VARIABLE: v}], add = v => ['data_changevariableby', {VALUE: 1}, {VARIABLE: v}];
const item = i => ['data_itemoflist', {INDEX: get(i)}, {LIST: 'in'}], text = x => ['operator_join', {STRING1: x, STRING2: ''}];
const test = (a, b) => ['equals', 'lt', 'gt'].map(o => ['data_addtolist', {ITEM: [`operator_${o}`, {OPERAND1: a, OPERAND2: b}]}, {LIST: 'out'}]);
const repeat = (n, body) => ['control_repeat', {TIMES: n, SUBSTACK: body}], sides = [[get('a'), get('b')], [get('s'), get('b')], [get('a'), get('t')], [get('s'), get('t')], [item('i'), item('j')]];
const ROUNDS = 3;
chain([['event_whenflagclicked', {}, {}, {topLevel: true}], repeat(ROUNDS, [set('i', 1), repeat(values.length, [set('a', item('i')), set('s', text(get('a'))), set('j', 1), repeat(values.length, [
    set('b', item('j')), set('t', text(get('b'))), ...sides.flatMap(([a, b]) => test(a, b)), add('j')
]), add('i')])])]);
const names = ['i', 'j', 'a', 'b', 's', 't'];
const project = {targets: [{isStage: true, name: 'Stage', variables: Object.fromEntries(names.map(v => [v, [v, 0]])), lists: {in: ['in', values], out: ['out', []]}, broadcasts: {}, blocks, comments: {}, currentCostume: 0,
    costumes: [{name: 'c', assetId: 'cd21514d0531fdffb22204e0ec5ed84a', md5ext: 'cd21514d0531fdffb22204e0ec5ed84a.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0}], sounds: [], volume: 100, layerOrder: 0, tempo: 60}],
monitors: [], extensions: [], meta: {semver: '3.0.0', vm: '0.2.0', agent: ''}};

const wasm = name => new Uint8Array(fs.readFileSync(new URL(`../../dist/${name}.wasm`, import.meta.url)));
const {runtime} = await loadProjectData({
    projectBytes: new TextEncoder().encode(JSON.stringify(project)), assetBytes: async () => null, rtBytes: wasm('rt'), bwcBytes: wasm('bwc'),
    renderer: createFallbackRenderer(null), audio: new HostAudio({headless: true}), monitors: null,
    env: {now: Date.now, perfNow: () => performance.now(), random: Math.random, username: () => '', log: () => {}}
});
runtime.greenFlag();
for (let k = 0; k < 1e6 && (k < 2 || runtime.threads.length); k++) runtime.step();
const target = runtime.targets[0], list = target.info.lists.find(l => l.name === 'out'), got = target.readListItems(list, 0, target.listLength(list));
let at = 0;
for (let r = 0; r < ROUNDS; r++) for (const a of values) for (const b of values) for (const [x, y] of [[a, b], [String(a), b], [a, String(b)], [String(a), String(b)], [a, b]]) {
    const c = compare(x, y), want = [c === 0, c < 0, c > 0];
    want.forEach((w, k) => assert.equal(String(got[at++]), String(w), `round ${r}: ${inspect(x)} ${'=<>'[k]} ${inspect(y)}`));
}
assert.equal(got.length, at);
console.log(`${at} comparisons PASS`);
process.exit(0);
