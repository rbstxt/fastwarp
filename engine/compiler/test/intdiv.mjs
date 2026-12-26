// floor/round of a non-negative integer expression divided by a positive integer constant.
// The compiler computes these with i32/i64 unsigned division when the bounds prove it exact.
// Expected values are worked out here with Scratch's Cast.toNumber and JavaScript's Math.floor/Math.round.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { mock, fill } from './mockrt.mjs';
import { check as checkHints } from './hints.mjs';

const root = new URL('../../', import.meta.url).pathname;
const bwc = new WebAssembly.Module(fs.readFileSync(process.env.BWC || root + 'dist/bwc.wasm'));

function run(p) {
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
  const wasm = b(0);
  checkHints(wasm);
  new Uint8Array(m.memory.buffer).set(b(2), base);
  const info = JSON.parse(new TextDecoder().decode(b(4)));
  const mod = new WebAssembly.Module(wasm);
  const I = new WebAssembly.Instance(mod, fill(mod, m)).exports;
  const th = info.scripts.filter(x => x.hat === 'flag').map(x => ({ x, f: x.frame ? m.alloc(x.frame) : 0 }));
  for (let k = 0; k < 200000 && th.length; k++) if (!I.run(th[0].x.func, info.targets[th[0].x.target].ptr, th[0].f)) th.shift();
  assert.equal(th.length, 0, 'script did not finish');
  const D = new DataView(m.memory.buffer), o = {};
  for (const v of info.targets.flatMap(t => t.variables)) o[v.name] = m.dec(D.getBigInt64(v.addr, true));
  for (const l of info.targets.flatMap(t => t.lists)) o[l.name] = m.L(l.addr);
  assert.ok(m.intact(), 'wrote outside a list');
  return o;
}

function makeBuilder(vars, lists = {}) {
  let id = 0;
  const blocks = {};
  const B = (opcode, inputs = {}, fields = {}, extra = {}) => {
    const k = 'b' + id++;
    blocks[k] = { opcode, next: null, parent: null, inputs, fields, shadow: false, topLevel: false, ...extra };
    return k;
  };
  const chain = (...ids) => {
    const flat = ids.flat().filter(Boolean);
    for (let i = 1; i < flat.length; i++) {
      blocks[flat[i - 1]].next = flat[i];
      blocks[flat[i]].parent = flat[i - 1];
    }
    return flat[0] || null;
  };
  const num = x => [1, [4, String(x)]];
  const v = name => [3, [12, name, name], [10, '']];
  const op = (name, a, b) => [3, B('operator_' + name, { NUM1: a, NUM2: b }), [10, '']];
  const mathop = (fn, a) => [3, B('operator_mathop', { NUM: a }, { OPERATOR: [fn, null] }), [10, '']];
  const round = a => [3, B('operator_round', { NUM: a }), [10, '']];
  const cmp = (name, a, b) => [2, B('operator_' + name, { OPERAND1: a, OPERAND2: b })];
  const item = (list, idx) => [3, B('data_itemoflist', { INDEX: idx }, { LIST: [list, list] }), [10, '']];
  const set = (name, val) => B('data_setvariableto', { VALUE: val }, { VARIABLE: [name, name] });
  const chg = (name, val) => B('data_changevariableby', { VALUE: val }, { VARIABLE: [name, name] });
  const addl = (list, val) => B('data_addtolist', { ITEM: val }, { LIST: [list, list] });
  const opaque = () => set('keep', item('dyn', 1));
  const rep = (n, body) => B('control_repeat', { TIMES: n, SUBSTACK: [2, chain(body)] });
  const until = (cond, body) => B('control_repeat_until', { CONDITION: cond, SUBSTACK: [2, chain(body)] });
  function finish(procBody) {
    const mutation = { tagName: 'mutation', children: [], proccode: 'go', argumentids: '[]', warp: 'true' };
    const proto = B('procedures_prototype', {}, {}, { shadow: true, mutation: { ...mutation, argumentnames: '[]', argumentdefaults: '[]' } });
    const def = B('procedures_definition', { custom_block: [1, proto] }, {}, { topLevel: true });
    blocks[proto].parent = def;
    chain(def, procBody);
    const call = B('procedures_call', {}, {}, { mutation });
    chain(B('event_whenflagclicked', {}, {}, { topLevel: true }), call);
    const assetId = 'cd21514d0531fdffb22204e0ec5ed84a';
    return {
      targets: [{
        isStage: true, name: 'Stage', blocks,
        variables: Object.fromEntries(Object.entries({ keep: 0, ...vars }).map(([k, val]) => [k, [k, val]])),
        lists: Object.fromEntries(Object.entries({ dyn: [0], ...lists }).map(([k, arr]) => [k, [k, arr]])),
        broadcasts: {}, comments: {}, currentCostume: 0,
        costumes: [{ name: 'c', assetId, md5ext: assetId + '.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0 }],
        sounds: [], volume: 100, layerOrder: 0, tempo: 60,
      }],
      monitors: [], extensions: [],
      meta: { semver: '3.0.0', vm: '0.2.0', agent: '' },
    };
  }
  return { num, v, op, mathop, round, cmp, item, set, chg, addl, opaque, rep, until, finish };
}

// Scratch's Cast.toNumber: NaN becomes 0, Infinity and -0 stay.
const toNum = x => {
  if (typeof x === 'number') return Number.isNaN(x) ? 0 : x;
  const n = Number(x);
  return Number.isNaN(n) ? 0 : n;
};
const divide = (a, b) => toNum(toNum(a) / toNum(b));
const floorDiv = (a, b) => Math.floor(divide(a, b));
const roundDiv = (a, b) => Math.round(divide(a, b));
const ceilDiv = (a, b) => Math.ceil(divide(a, b));

function assertSame(got, want, label) {
  assert.ok(Object.is(got, want), `${label}: got ${inspect(got)}, want ${inspect(want)}`);
}

// Grid and fixed-point loops with non-negative counters, so the compiler knows the numerator bounds.
{
  const b = makeBuilder({ x: 0, y: 0, total: 0 });
  const body = [
    b.set('x', b.num(0)),
    b.set('total', b.num(0)),
    b.rep(b.num(10000), [
      b.opaque(),
      b.chg('total', b.op('add',
        b.op('add', b.mathop('floor', b.op('divide', b.v('x'), b.num(16))), b.round(b.op('divide', b.v('x'), b.num(32)))),
        b.op('add',
          b.op('add', b.mathop('floor', b.op('divide', b.v('x'), b.num(3))), b.round(b.op('divide', b.v('x'), b.num(3)))),
          b.op('add',
            b.op('add', b.round(b.op('divide', b.v('x'), b.num(2))), b.mathop('floor', b.op('divide', b.v('x'), b.num(7)))),
            b.op('add', b.round(b.op('divide', b.v('x'), b.num(7))), b.op('add',
              b.mathop('floor', b.op('divide', b.v('x'), b.num(1))),
              b.round(b.op('divide', b.v('x'), b.num(1))))))))),
      b.chg('x', b.num(1)),
    ]),
    b.set('y', b.num(0)),
    b.rep(b.num(5000), [
      b.opaque(),
      b.chg('total', b.op('add',
        b.op('add', b.mathop('floor', b.op('divide', b.op('add', b.op('multiply', b.v('y'), b.num(3)), b.num(1)), b.num(16))),
          b.round(b.op('divide', b.op('add', b.op('multiply', b.v('y'), b.num(5)), b.num(3)), b.num(32)))),
        b.mathop('floor', b.op('divide', b.op('add', b.v('y'), b.num(17)), b.num(11))))),
      b.chg('y', b.num(7)),
    ]),
    b.set('x', b.num(0)),
    b.until(b.cmp('gt', b.v('x'), b.num(3000)), [
      b.opaque(),
      b.chg('total', b.mathop('floor', b.op('divide', b.op('add', b.v('x'), b.num(5)), b.num(16)))),
      b.chg('x', b.num(3)),
    ]),
  ];
  const out = run(b.finish(body));
  let want = 0;
  for (let x = 0; x < 10000; x++) {
    want += Math.floor(x / 16) + Math.round(x / 32) + Math.floor(x / 3) + Math.round(x / 3) + Math.round(x / 2)
      + Math.floor(x / 7) + Math.round(x / 7) + Math.floor(x / 1) + Math.round(x / 1);
  }
  for (let y = 0; y < 35000; y += 7) {
    want += Math.floor((y * 3 + 1) / 16) + Math.round((y * 5 + 3) / 32) + Math.floor((y + 17) / 11);
  }
  for (let x = 0; x <= 3000; x += 3) want += Math.floor((x + 5) / 16);
  assert.equal(out.total, want, 'grid/fixed-point loop total');
  console.log('grid and fixed-point loops: ok');
}

// List index from floor(x / 16) + 1 inside a loop; the fixed list length makes the index known in range.
{
  const samples = Array.from({ length: 41 }, (_, i) => i * 3 + 1);
  const b = makeBuilder({ x: 0, total: 0 }, { samples });
  const body = [
    b.set('x', b.num(0)),
    b.set('total', b.num(0)),
    b.rep(b.num(640), [
      b.opaque(),
      b.chg('total', b.item('samples', b.op('add', b.mathop('floor', b.op('divide', b.v('x'), b.num(16))), b.num(1)))),
      b.chg('x', b.num(1)),
    ]),
  ];
  const out = run(b.finish(body));
  let want = 0;
  for (let x = 0; x < 640; x++) want += samples[Math.floor(x / 16)];
  assert.equal(out.total, want, 'grid list index total');
  console.log('grid list index loop: ok');
}

// Constant boundaries, overflow of 2*n + d near 2^31 - 1, and divisors at the i32 limit.
{
  const xs = [0, 1, 2, 15, 16, 17, 31, 32, 33, 1073741823, 1073741824, 2147483632, 2147483640, 2147483646, 2147483647];
  const ds = [1, 2, 3, 16, 17, 32, 180, 2147483646, 2147483647];
  const b = makeBuilder({ x: 0 }, { out: [] });
  const body = [];
  for (const x of xs) {
    body.push(b.set('x', b.num(x)));
    for (const d of ds) {
      body.push(b.addl('out', b.mathop('floor', b.op('divide', b.v('x'), b.num(d)))));
      body.push(b.addl('out', b.round(b.op('divide', b.v('x'), b.num(d)))));
      body.push(b.addl('out', b.mathop('ceiling', b.op('divide', b.v('x'), b.num(d)))));
    }
  }
  const got = run(b.finish(body)).out;
  let k = 0;
  for (const x of xs) for (const d of ds) {
    assertSame(got[k++], floorDiv(x, d), `floor(${x}/${d})`);
    assertSame(got[k++], roundDiv(x, d), `round(${x}/${d})`);
    assertSame(got[k++], ceilDiv(x, d), `ceil(${x}/${d})`);
  }
  assert.equal(k, got.length);
  console.log('constant boundaries and overflow: ok');
}

// Values read from a list: negative, -0, NaN, Infinity, numeric strings, 2^52/2^53, non-integer/zero/negative divisors.
{
  const inputs = [
    0, 1, 15, 16, 17, 31, 32, 33, 47, 48, 49, 63, 64, 65, -1, -15, -16, -17, -31, -32, 0.5, 7.5, -0.5, -2.5,
    '16', ' 16 ', '16.0', '0x10', '-0', '-16', '', 'abc', 'NaN', 'Infinity', '-Infinity',
    4503599627370496, 4503599627370495, 9007199254740992, 9007199254740994, -9007199254740992, '9007199254740993',
    2147483647, 2147483648, 4294967296, 1e300, -1e300,
  ];
  const divs = [16, 32, 3, 1, 0, -2, 2.5, 0.5];
  const b = makeBuilder({ i: 0, x: 0 }, { inputs, out: [] });
  const body = [b.set('i', b.num(0)), b.rep(b.num(inputs.length), [
    b.set('x', b.item('inputs', b.op('add', b.v('i'), b.num(1)))),
    ...divs.flatMap(d => [
      b.addl('out', b.mathop('floor', b.op('divide', b.v('x'), b.num(d)))),
      b.addl('out', b.round(b.op('divide', b.v('x'), b.num(d)))),
      b.addl('out', b.mathop('ceiling', b.op('divide', b.v('x'), b.num(d)))),
    ]),
    b.chg('i', b.num(1)),
  ])];
  const got = run(b.finish(body)).out;
  let k = 0;
  for (const x of inputs) for (const d of divs) {
    assertSame(got[k++], floorDiv(x, d), `floor(${inspect(x)}/${d})`);
    assertSame(got[k++], roundDiv(x, d), `round(${inspect(x)}/${d})`);
    assertSame(got[k++], ceilDiv(x, d), `ceil(${inspect(x)}/${d})`);
  }
  assert.equal(k, got.length);
  console.log('list inputs and divisor kinds: ok');
}

// Negative counters stay on the floating-point path; -0, NaN and Infinity from expressions keep Scratch's results.
{
  const b = makeBuilder({ x: 0, total: 0, negz: 0, nan: 0, inf: 0 });
  const x16 = () => b.op('divide', b.v('x'), b.num(16));
  const x3 = () => b.op('divide', b.v('x'), b.num(3));
  const step = b.op('add',
    b.op('add', b.mathop('floor', x16()), b.round(x16())),
    b.op('add',
      b.op('add', b.mathop('floor', x3()), b.round(x3())),
      b.mathop('ceiling', x16())));
  const body = [
    b.set('x', b.num(-100)),
    b.set('total', b.num(0)),
    b.rep(b.num(201), [
      b.opaque(),
      b.chg('total', step),
      b.chg('x', b.num(1)),
    ]),
    b.set('x', b.op('multiply', b.num(-1), b.num(0))),
    b.set('negz', b.mathop('floor', b.op('divide', b.v('x'), b.num(16)))),
    b.set('nan', b.mathop('floor', b.op('divide', b.v('x'), b.num(0)))),
    b.set('x', b.op('multiply', b.num(1e308), b.num(10))),
    b.set('inf', b.mathop('floor', b.op('divide', b.v('x'), b.num(16)))),
  ];
  const out = run(b.finish(body));
  let want = 0;
  for (let x = -100; x <= 100; x++) {
    want += Math.floor(x / 16) + Math.round(x / 16) + Math.floor(x / 3) + Math.round(x / 3) + Math.ceil(x / 16);
  }
  assert.equal(out.total, want, 'negative counter total');
  assertSame(out.negz, -0, 'floor(-0 / 16)');
  assertSame(out.nan, 0, 'floor(-0 / 0)');
  assertSame(out.inf, Infinity, 'floor(Infinity / 16)');
  console.log('negative and special values: ok');
}

// Numeric-string variables that the compiler may hold in a bounded integer local still convert first.
{
  const b = makeBuilder({ x: 'abc', y: 0 }, {});
  const body = [
    b.set('x', b.num(0)),
    b.set('y', b.num(0)),
    b.rep(b.num(1000), [
      b.opaque(),
      b.chg('y', b.op('add', b.mathop('floor', b.op('divide', b.v('x'), b.num(16))), b.round(b.op('divide', b.v('x'), b.num(32))))),
      b.chg('x', b.num(1)),
    ]),
  ];
  const out = run(b.finish(body));
  let want = 0;
  for (let x = 0; x < 1000; x++) want += Math.floor(x / 16) + Math.round(x / 32);
  assert.equal(out.y, want, 'numeric-string initial value');
  console.log('numeric-string initial value: ok');
}

console.log('intdiv: all tests passed');
