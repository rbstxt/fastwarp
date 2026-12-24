import fs from 'node:fs';
import assert from 'node:assert/strict';
import { mock, fill } from './mockrt.mjs';

const root = new URL('../../', import.meta.url).pathname;
const bwc = new WebAssembly.Module(fs.readFileSync(root + 'dist/bwc.wasm'));

function bw(p) {
  const e = new WebAssembly.Instance(bwc, {}).exports;
  e.__wasm_call_ctors?.();
  const src = Buffer.from(JSON.stringify(p));
  const q = e.bwc_alloc(src.length) >>> 0;
  new Uint8Array(e.memory.buffer).set(src, q);
  const c = e.bwc_parse(q, src.length) >>> 0;
  const m = mock();
  const base = m.alloc(e.bwc_size(c));
  e.bwc_emit(c, base);
  const r = new Uint32Array(e.memory.buffer, c, 8);
  const b = i => new Uint8Array(e.memory.buffer, r[i], r[i + 1]).slice();
  new Uint8Array(m.memory.buffer).set(b(2), base);
  const info = JSON.parse(new TextDecoder().decode(b(4)));
  const mod = new WebAssembly.Module(b(0));
  const I = new WebAssembly.Instance(mod, fill(mod, m)).exports;
  const th = info.scripts.filter(x => x.hat === 'flag').map(x => ({ x, f: x.frame ? m.alloc(x.frame) : 0 }));
  for (let k = 0; k < 5000 && th.length; k++) if (!I.run(th[0].x.func, info.targets[th[0].x.target].ptr, th[0].f)) th.shift();
  const D = new DataView(m.memory.buffer), o = {};
  for (const v of info.targets.flatMap(t => t.variables)) o[v.name] = m.dec(D.getBigInt64(v.addr, true));
  return o;
}

function project(numerator, denominator) {
  const blocks = {};
  const block = (opcode, inputs = {}, fields = {}, extra = {}) => {
    const id = 'k' + Object.keys(blocks).length;
    blocks[id] = { opcode, inputs, fields, parent: null, next: null, shadow: false, topLevel: false, ...extra };
    return id;
  };
  const chain = (...ids) => {
    for (let i = 1; i < ids.length; i++) {
      blocks[ids[i - 1]].next = ids[i];
      blocks[ids[i]].parent = ids[i - 1];
    }
    return ids[0];
  };
  const value = x => [1, [4, String(x)]];
  const variable = name => [3, [12, name, name], [10, '']];
  const expr = (op, left, right) => [3, block('operator_' + op, { NUM1: left, NUM2: right }), [10, '']];
  const set = (name, x) => block('data_setvariableto', { VALUE: x }, { VARIABLE: [name, name] });
  let denominatorInput = value(denominator);
  if (denominator === 'overflow') {
    for (let i = 0, e = value(999999999999999); i < 21; i++) {
      e = expr('multiply', e, value(999999999999999));
      if (i === 20) denominatorInput = e;
    }
  }
  const total = expr('add', expr('divide', value(numerator), variable('phase')), value(1));
  chain(block('event_whenflagclicked', {}, {}, { topLevel: true }), set('phase', denominatorInput), set('total', total));
  const assetId = 'cd21514d0531fdffb22204e0ec5ed84a';
  return { targets: [{ isStage: true, name: 'Stage', blocks, variables: { phase: ['phase', 0], total: ['total', 0] },
    lists: {}, broadcasts: {}, comments: {}, currentCostume: 0,
    costumes: [{ name: 'c', assetId, md5ext: assetId + '.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0 }],
    sounds: [], volume: 100, layerOrder: 0, tempo: 60 }], monitors: [], extensions: [],
    meta: { semver: '3.0.0', vm: '0.2.0', agent: '' } };
}

function expected(numerator, denominator) {
  const n = Number(numerator);
  const d = denominator === 'overflow' ? Infinity : Number(denominator);
  const q = n / d;
  return (Number.isNaN(q) ? 0 : q) + 1;
}

function check(numerator, denominator) {
  const actual = bw(project(numerator, denominator)).total;
  const want = expected(numerator, denominator);
  assert.ok(Object.is(actual, want) || actual === want, `${numerator} / ${denominator}: got ${actual}, want ${want}`);
}

for (const args of [
  [1, 0], [-1, 0], [0.5, 2], [5, 'overflow'], [1, 3],
  [0, 0], ['Infinity', 'overflow'], ['Infinity', 1], [0, 'overflow'],
]) check(...args);

let seed = 123456789;
const rnd = () => (seed = seed * 48271 % 2147483647) / 2147483647;
const pick = a => a[Math.floor(rnd() * a.length)];
const numerators = [1, -1, 2, 0.5, -0.25, 7, 0, 'Infinity'];
const denominators = [0, 1, -2, 3, 0.5, -0.5, 7, 'overflow'];
for (let i = 0; i < 48; i++) check(pick(numerators), pick(denominators));
console.log('division kind boundaries and random cases passed');
