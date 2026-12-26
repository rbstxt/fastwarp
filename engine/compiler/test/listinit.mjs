// Initial list values: short digit texts have a numeric fast path, but leading zeroes and every other spelling
// must still behave as text. Long zero lists use the compiler's blank-list fast path.
import assert from 'node:assert/strict';
import {tw, bw} from './fuzz.mjs';

const zeros = n => Array.from({length: n}, () => 0);
const repeated = [];
for (let i = 0; i < 80; i++) repeated.push('abcdefgh', 'abcdefgh', 'x', '1');

const lists = {
  digits: ['0', '1', '9', '10', '42', '99', '100', '123', '999', '0', '10', '999'],
  misses: ['00', '01', '007', '000', '010', '-1', '1.0', '1e2', '+1', ' 1', '1 ', 'abc', '', '1000', '123456789012345678'],
  single: ['0', '1', 'a', '9'],
  repeated,
  z1024: zeros(1024),
  z1025: zeros(1025),
  zprefix: [...zeros(1030), 1],
  ztrailing: [1, ...zeros(1030)],
  zinside: [...zeros(20), '0', ...zeros(20)]
};

const blocks = {}; let id = 0;
const B = (opcode, inputs = {}, fields = {}) => {
  const k = 'b' + id++;
  blocks[k] = {opcode, next: null, parent: null, inputs, fields, shadow: false, topLevel: false};
  return k;
};
const chain = ids => { ids.forEach((k, i) => { blocks[k].next = ids[i + 1] ?? null; blocks[k].parent = ids[i - 1] ?? null; }); };
const num = x => [1, [4, String(x)]], str = x => [1, [10, String(x)]];
const item = (l, i) => [3, B('data_itemoflist', {INDEX: num(i)}, {LIST: [l, l]}), [10, '']];
const join = (a, b) => [3, B('operator_join', {STRING1: a, STRING2: b}), [10, '']];
const length = l => [3, B('data_lengthoflist', {}, {LIST: [l, l]}), [10, '']];
const contents = l => [3, [13, l, l], [10, '']];
const outids = [];
const out = x => outids.push(B('data_addtolist', {ITEM: x}, {LIST: ['out', 'out']}));

for (const [i, name] of ['digits', 'misses'].entries()) {
  for (let k = 1; k <= lists[name].length; k++) out(join(item(name, k), str('')));
}
out(contents('single'));
for (const name of ['z1024', 'z1025', 'zprefix', 'ztrailing', 'zinside']) {
  out(length(name));
  out(item(name, 1));
  out(item(name, lists[name].length));
}
out(contents('zinside'));
for (const [i, name] of ['repeated'].entries()) for (let k = 1; k <= 12; k++) out(join(item(name, k), str('!')));

const flag = B('event_whenflagclicked', {}, {});
blocks[flag].topLevel = true;
chain([flag, ...outids]);

const assetId = 'cd21514d0531fdffb22204e0ec5ed84a';
const project = {
  targets: [{
    isStage: true, name: 'Stage', variables: {}, lists: Object.fromEntries(Object.entries({...lists, out: []}).map(([k, x]) => [k, [k, x]])),
    broadcasts: {}, blocks, comments: {}, currentCostume: 0,
    costumes: [{name: 'c', assetId, md5ext: assetId + '.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0}],
    sounds: [], volume: 100, layerOrder: 0, tempo: 60
  }],
  monitors: [], extensions: [], meta: {semver: '3.0.0', vm: '0.2.0', agent: ''}
};

const want = await tw(structuredClone(project), 2);
const got = bw(project);
assert.deepEqual(got.out.map(String), want.out.map(String));
console.log(`initial lists: ${got.out.length} observations`);
