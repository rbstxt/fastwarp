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

const numberInput = x => [1, [4, String(x)]];
const textInput = x => [1, [10, String(x)]];
const input = x => typeof x === 'string' && x.startsWith('text:') ? textInput(x.slice(5)) : numberInput(x);
const cast = x => {
  if (typeof x === 'string' && x.startsWith('text:')) x = x.slice(5);
  const n = +x;
  return Number.isNaN(n) ? 0 : n;
};
const tan = x => {
  const angle = x % 360;
  if (angle === -270 || angle === 90) return Infinity;
  if (angle === -90 || angle === 270) return -Infinity;
  return Math.round(Math.tan(Math.PI * angle / 180) * 1e10) / 1e10;
};
const math = (op, x) => {
  const n = cast(x);
  if (op === 'sqrt') return Math.sqrt(n);
  if (op === 'ln') return Math.log(n);
  if (op === 'log') return Math.log(n) / 2.302585092994046;
  if (op === 'sin') return Math.round(Math.sin(Math.PI * n / 180) * 1e10) / 1e10;
  if (op === 'cos') return Math.round(Math.cos(Math.PI * n / 180) * 1e10) / 1e10;
  return tan(n);
};

function project(op, x, wrap) {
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
  const variable = name => [3, [12, name, name], [10, '']];
  const expr = (op, left, right) => [3, block('operator_' + op, { NUM1: left, NUM2: right }), [10, '']];
  const set = (name, x) => block('data_setvariableto', { VALUE: x }, { VARIABLE: [name, name] });
  const change = (name, x) => block('data_changevariableby', { VALUE: x }, { VARIABLE: [name, name] });
  const unary = x => [3, block('operator_mathop', { NUM: x }, { OPERATOR: [op, null] }), [10, '']];
  let body;
  if (wrap === 'callwrite') {
    const mutation = { tagName: 'mutation', children: [], proccode: 'write', argumentids: '[]', warp: 'true' };
    const proto = block('procedures_prototype', {}, {}, { shadow: true,
      mutation: { ...mutation, argumentnames: '[]', argumentdefaults: '[]' } });
    const definition = block('procedures_definition', { custom_block: [1, proto] }, {}, { topLevel: true });
    blocks[proto].parent = definition;
    chain(definition, set('x', numberInput(-1)), block('procedures_return', { VALUE: numberInput(0) }));
    const call = [3, block('procedures_call', {}, {}, { mutation }), [10, '']];
    body = chain(set('x', numberInput(1)), set('total', expr('add', call, unary(variable('x')))));
  } else if (wrap === 'flow') {
    const mutation = { tagName: 'mutation', children: [], proccode: 'flow', argumentids: '[]', warp: 'true' };
    const proto = block('procedures_prototype', {}, {}, { shadow: true,
      mutation: { ...mutation, argumentnames: '[]', argumentdefaults: '[]' } });
    const definition = block('procedures_definition', { custom_block: [1, proto] }, {}, { topLevel: true });
    blocks[proto].parent = definition;
    const repeat = block('control_repeat', {
      TIMES: numberInput(40),
      SUBSTACK: [2, chain(change('x', numberInput(1)), set('total', unary(variable('x'))))],
    });
    chain(definition, set('x', input(x)), repeat);
    body = block('procedures_call', {}, {}, { mutation });
  } else {
    const y = wrap === 'add' || wrap === 'wait' ? expr('add', unary(variable('x')), numberInput(1)) : unary(variable('x'));
    if (wrap === 'wait') {
      body = chain(set('x', input(x)), block('control_repeat', { TIMES: numberInput(1), SUBSTACK: [2, set('total', numberInput(0))] }), set('total', y));
    } else {
      body = chain(set('x', input(x)), set('total', y));
    }
  }
  chain(block('event_whenflagclicked', {}, {}, { topLevel: true }), body);
  const assetId = 'cd21514d0531fdffb22204e0ec5ed84a';
  return { targets: [{ isStage: true, name: 'Stage', blocks, variables: { x: ['x', 0], total: ['total', 0] },
    lists: {}, broadcasts: {}, comments: {}, currentCostume: 0,
    costumes: [{ name: 'c', assetId, md5ext: assetId + '.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0 }],
    sounds: [], volume: 100, layerOrder: 0, tempo: 60 }], monitors: [], extensions: [],
    meta: { semver: '3.0.0', vm: '0.2.0', agent: '' } };
}

function expected(op, x, wrap) {
  if (wrap === 'flow') return math(op, cast(x) + 40);
  const y = math(op, x);
  return wrap === 'add' ? (Number.isNaN(y) ? 0 : y) + 1 : y;
}

function check(op, x, wrap = 'direct') {
  const actual = bw(project(op, x, wrap)).total;
  const want = expected(op, x, wrap);
  assert.ok(Object.is(actual, want) || actual === want, `${op} ${x} ${wrap}: got ${actual}, want ${want}`);
}

for (const x of [4, 0, -0, -1, Infinity, -Infinity, 'text:4', 'text:hello', 'text:Infinity', 'text:-Infinity', 'text:']) {
  check('sqrt', x);
  check('sqrt', x, 'add');
}
for (const x of [1, 0, -0, -1, Infinity, -Infinity, 'text:1', 'text:hello']) {
  check('ln', x);
  check('ln', x, 'add');
  check('log', x);
}
for (const x of [0, -0, 90, -90, 270, 'text:90', 'text:hello', Infinity]) {
  check('tan', x);
  check('tan', x, 'add');
}
for (const x of [0, -0, 30, 90, 180, -180, Infinity, -Infinity, 'text:90', 'text:hello']) {
  check('sin', x);
  check('sin', x, 'add');
  check('cos', x);
  check('cos', x, 'add');
}
for (const op of ['sqrt', 'ln', 'tan']) check(op, 1, 'flow');

// A monitor slider or another outside writer can replace a variable while a
// thread is yielded. The type proof must not carry the pre-write value across the yield.
async function checkWaitWrite() {
  const e = new WebAssembly.Instance(bwc, {}).exports;
  e.__wasm_call_ctors?.();
  const src = Buffer.from(JSON.stringify(project('sqrt', 1, 'wait')));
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
  const x = info.scripts.find(x => x.hat === 'flag');
  const frame = x.frame ? m.alloc(x.frame) : 0;
  const target = info.targets[x.target].ptr;
  if (!I.run(x.func, target, frame)) throw new Error('wait test finished before the write');
  const D = new DataView(m.memory.buffer);
  const xv = info.targets.flatMap(t => t.variables).find(v => v.name === 'x');
  D.setBigInt64(xv.addr, m.enc(-1), true);
  for (let k = 0; k < 100; k++) if (!I.run(x.func, target, frame)) break;
  const total = info.targets.flatMap(t => t.variables).find(v => v.name === 'total');
  const actual = m.dec(D.getBigInt64(total.addr, true));
  assert.ok(Object.is(actual, 1) || actual === 1, `sqrt write during yield: got ${actual}, want 1`);
}
await checkWaitWrite();

{
  const out = bw(project('sqrt', 1, 'callwrite'));
  assert.ok(Object.is(out.total, 0) || out.total === 0, `reporter write: got ${out.total}, want 0`);
  assert.ok(Object.is(out.x, -1) || out.x === -1, `reporter write x: got ${out.x}, want -1`);
}

let seed = 246813579;
const rnd = () => (seed = seed * 48271 % 2147483647) / 2147483647;
const pick = a => a[Math.floor(rnd() * a.length)];
const ops = ['sqrt', 'ln', 'log', 'tan', 'sin', 'cos'];
const xs = [-1000, -91, -1, -0, 0, 0.5, 1, 2, 90, 91, 270, 1000, Infinity, -Infinity, 'text:2', 'text:-1', 'text:hello', 'text:'];
for (let i = 0; i < 64; i++) check(pick(ops), pick(xs), pick(['direct', 'add']));
console.log('math kind boundaries and random cases passed');
