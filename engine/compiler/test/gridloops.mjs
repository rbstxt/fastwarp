// Targeted tests for loop bounds, integer/float guards, hoisted floor,
// exit-flag do-while lowering, budget bailout, and pure numeric list equality.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { mock, fill } from './mockrt.mjs';
import { check as checkHints } from './hints.mjs';

const root = new URL('../../', import.meta.url).pathname;
const bwc = new WebAssembly.Module(fs.readFileSync(root + 'dist/bwc.wasm'));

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
  for (let k = 0; k < 50000 && th.length; k++) if (!I.run(th[0].x.func, info.targets[th[0].x.target].ptr, th[0].f)) th.shift();
  assert.equal(th.length, 0, 'script did not finish');
  const D = new DataView(m.memory.buffer), o = {};
  for (const v of info.targets.flatMap(t => t.variables)) o[v.name] = m.dec(D.getBigInt64(v.addr, true));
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
  const str = x => [1, [10, String(x)]];
  const v = name => [3, [12, name, name], [10, '']];
  const op = (name, a, b) => [3, B('operator_' + name, { NUM1: a, NUM2: b }), [10, '']];
  const cmp = (name, a, b) => [2, B('operator_' + name, { OPERAND1: a, OPERAND2: b })];
  const not = a => [2, B('operator_not', { OPERAND: a })];
  const mathop = (fn, a) => [3, B('operator_mathop', { NUM: a }, { OPERATOR: [fn, null] }), [10, '']];
  const item = (list, idx) => [3, B('data_itemoflist', { INDEX: idx }, { LIST: [list, list] }), [10, '']];
  const set = (name, val) => B('data_setvariableto', { VALUE: val }, { VARIABLE: [name, name] });
  const chg = (name, val) => B('data_changevariableby', { VALUE: val }, { VARIABLE: [name, name] });
  const if_ = (cond, body) => B('control_if', { CONDITION: cond, SUBSTACK: [2, chain(body)] });
  const ifelse = (cond, a, b) => B('control_if_else', { CONDITION: cond, SUBSTACK: [2, chain(a)], SUBSTACK2: [2, chain(b)] });
  const rep = (n, body) => B('control_repeat', { TIMES: n, SUBSTACK: [2, chain(body)] });
  const until = (cond, body) => B('control_repeat_until', { CONDITION: cond, SUBSTACK: [2, chain(body)] });
  const replace = (list, idx, val) => B('data_replaceitemoflist', { INDEX: idx, ITEM: val }, { LIST: [list, list] });
  const push = (list, val) => B('data_addtolist', { ITEM: val }, { LIST: [list, list] });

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
        variables: Object.fromEntries(Object.entries(vars).map(([k, val]) => [k, [k, val]])),
        lists: Object.fromEntries(Object.entries(lists).map(([k, arr]) => [k, [k, arr]])),
        broadcasts: {}, comments: {}, currentCostume: 0,
        costumes: [{ name: 'c', assetId, md5ext: assetId + '.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0 }],
        sounds: [], volume: 100, layerOrder: 0, tempo: 60,
      }],
      monitors: [], extensions: [],
      meta: { semver: '3.0.0', vm: '0.2.0', agent: '' },
    };
  }
  return { num, str, v, op, cmp, not, mathop, item, set, chg, if_, ifelse, rep, until, replace, push, finish };
}

// 1. Signed Mul int_bounds must preserve -0 when negative * 0 occurs.
{
  const b = makeBuilder({ x: 0, y: 0, p: 0, inv: 0, c: 0 });
  const p = b.finish([
    b.ifelse(b.cmp('equals', b.v('c'), b.num(0)), [b.set('x', b.num(-1))], [b.set('x', b.num(1))]),
    b.set('y', b.num(0)),
    b.set('p', b.op('multiply', b.v('x'), b.v('y'))),
    b.set('inv', b.op('divide', b.num(1), b.v('p'))),
  ]);
  const out = run(p);
  assert.equal(out.inv, -Infinity, '(-1) * 0 must remain -0');
}

// 2. Power-of-two division cancellation must preserve -0 and match IEEE-754 exact values.
{
  const b = makeBuilder({ col: 0, acc: 0, negz: 0 });
  const p = b.finish([
    b.set('col', b.num(0)),
    b.set('acc', b.num(0)),
    b.rep(b.num(320), [
      b.chg('acc', b.op('subtract', b.op('divide', b.op('multiply', b.num(2), b.v('col')), b.num(320)), b.num(1))),
      b.if_(b.cmp('equals', b.v('col'), b.num(0)), [
        b.set('negz', b.op('divide', b.num(1), b.op('divide', b.op('multiply', b.num(-2), b.v('col')), b.num(320)))),
      ]),
      b.chg('col', b.num(1)),
    ]),
  ]);
  let want = 0;
  for (let col = 0; col < 320; col++) want += (2 * col) / 320 - 1;
  const out = run(p);
  assert.equal(out.acc, want, 'power-of-two div cancellation mismatch');
  assert.equal(out.negz, -Infinity, '(-2 * 0) / 320 must remain -0');
}

// 3. Hoisted floor + fractional offsets (lo = u - floor(u), hi = (floor(u) + 1) - u),
//    including negative floats, -0 miss, and mutation invalidation before reading u - mx.
{
  for (const px of [2.5, -2.25, 0, -0, 1e9, 'abc']) {
    const b = makeBuilder({ px: Object.is(px, -0) ? 0 : px, mx: 0, lo: 0, hi: 0, after_mut: 0, inv_mx: 0 });
    const p = b.finish([
      ...(Object.is(px, -0) ? [b.set('px', b.op('multiply', b.num(-1), b.num(0)))] : []),
      b.rep(b.num(4), [
        b.set('mx', b.mathop('floor', b.v('px'))),
        b.set('lo', b.op('subtract', b.v('px'), b.v('mx'))),
        b.set('hi', b.op('subtract', b.op('add', b.v('mx'), b.num(1)), b.v('px'))),
        b.set('inv_mx', b.op('divide', b.num(1), b.v('mx'))),
        b.chg('mx', b.num(1)),
        b.set('after_mut', b.op('subtract', b.v('px'), b.v('mx'))),
      ]),
    ]);
    const out = run(p);
    const n = Number(px);
    const pxNum = Number.isNaN(n) ? 0 : n;
    const mx0 = Math.floor(pxNum);
    assert.equal(out.lo, pxNum - mx0, `lo mismatch for px=${px}`);
    assert.equal(out.hi, (mx0 + 1) - pxNum, `hi mismatch for px=${px}`);
    assert.equal(out.after_mut, pxNum - (mx0 + 1), `after_mut mismatch for px=${px}`);
    if (Object.is(px, -0)) assert.equal(out.inv_mx, -Infinity, 'floor(-0) must remain -0');
  }
}

// 4. 2D grid DDA loop: fast path (X-hit, Y-hit, OOB-exit) and all miss paths
//    (hit already 1, NaN/Inf floats, non-int/out-of-range start, -0 start, budget bailout).
function makeGridCase({ mx0, my0, stx, sty, sdx0, sdy0, ddx, ddy, hit0 = 0, side0 = 9, map, extraOuter = false }) {
  const b = makeBuilder({
    px: mx0, py: my0, mx: 0, my: 0, stx: 0, sty: 0,
    sdx: sdx0, sdy: sdy0, ddx, ddy, hit: hit0, side: side0,
    flag: 0, out_side: 0, out_mx: 0, out_my: 0, out_sdx: 0, out_sdy: 0,
  }, { map });
  const dda = [
    b.ifelse(b.cmp('equals', b.v('flag'), b.num(0)), [b.set('stx', b.num(stx))], [b.set('stx', b.num(-stx))]),
    b.ifelse(b.cmp('equals', b.v('flag'), b.num(0)), [b.set('sty', b.num(sty))], [b.set('sty', b.num(-sty))]),
    b.set('mx', b.mathop('floor', b.v('px'))),
    b.set('my', b.mathop('floor', b.v('py'))),
    b.set('sdx', b.num(sdx0)),
    b.set('sdy', b.num(sdy0)),
    b.set('ddx', b.num(ddx)),
    b.set('ddy', b.num(ddy)),
    b.set('hit', b.num(hit0)),
    b.set('side', b.num(side0)),
    b.until(b.cmp('equals', b.v('hit'), b.num(1)), [
      b.ifelse(b.cmp('lt', b.v('sdx'), b.v('sdy')), [
        b.chg('sdx', b.v('ddx')),
        b.chg('mx', b.v('stx')),
        b.set('side', b.num(0)),
      ], [
        b.chg('sdy', b.v('ddy')),
        b.chg('my', b.v('sty')),
        b.set('side', b.num(1)),
      ]),
      b.if_(b.not(b.cmp('equals', b.item('map', b.op('add', b.op('add', b.op('multiply', b.v('my'), b.num(8)), b.v('mx')), b.num(1))), b.num(0))), [
        b.set('hit', b.num(1)),
      ]),
    ]),
    b.set('out_side', b.v('side')),
    b.set('out_mx', b.v('mx')),
    b.set('out_my', b.v('my')),
    b.set('out_sdx', b.v('sdx')),
    b.set('out_sdy', b.v('sdy')),
  ];
  return b.finish(extraOuter ? [b.rep(b.num(3), dda)] : dda);
}

// 8x8 map with walls on border
const gridMap = [];
for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) gridMap.push(x === 0 || x === 7 || y === 0 || y === 7 ? 1 : 0);

function simGrid({ mx0, my0, stx, sty, sdx0, sdy0, ddx, ddy, hit0 = 0, side0 = 9, map }) {
  const num = x => { const n = Number(x); return Number.isNaN(n) ? 0 : n; };
  let mx = Math.floor(num(mx0)), my = Math.floor(num(my0));
  let sdx = num(sdx0), sdy = num(sdy0), dx = num(ddx), dy = num(ddy);
  let hit = hit0, side = side0;
  for (let steps = 0; hit !== 1 && steps < 2000; steps++) {
    if (sdx < sdy) {
      sdx = (Number.isNaN(sdx) ? 0 : sdx) + dx;
      mx += stx;
      side = 0;
    } else {
      sdy = (Number.isNaN(sdy) ? 0 : sdy) + dy;
      my += sty;
      side = 1;
    }
    const idx = Math.trunc(my * 8 + mx + 1) - 1;
    const item = idx >= 0 && idx < map.length ? map[idx] : '';
    if (!(item !== '' && Number(item) === 0)) hit = 1;
  }
  return { out_side: side, out_mx: mx, out_my: my, out_sdx: sdx, out_sdy: sdy };
}

for (const cfg of [
  // Fast path: X-wall hit (inside repeat so hoisted floor + const_var_bounds also active)
  { mx0: 2.5, my0: 3.5, stx: 1, sty: 1, sdx0: 0.5, sdy0: 2.0, ddx: 1.0, ddy: 3.0, map: gridMap, extraOuter: true },
  // Fast path: Y-wall hit
  { mx0: 2.5, my0: 3.5, stx: 1, sty: -1, sdx0: 2.0, sdy0: 0.4, ddx: 3.0, ddy: 1.0, map: gridMap, extraOuter: true },
  // Fast path: out-of-bounds negative index exit (empty map of zeros, walks left off grid)
  { mx0: 2.0, my0: 0.0, stx: -1, sty: 1, sdx0: 0.2, sdy0: 5.0, ddx: 0.5, ddy: 10.0, map: new Array(64).fill(0), extraOuter: true },
  // Miss: hit already 1 at entry -> 0 iterations, side stays 9
  { mx0: 2.5, my0: 3.5, stx: 1, sty: 1, sdx0: 0.5, sdy0: 0.7, ddx: 1.0, ddy: 1.0, hit0: 1, side0: 9, map: gridMap, extraOuter: true },
  // Miss: out-of-range mx0 (> SCALED/2) -> must fall back to slow loop
  { mx0: 200000, my0: 0, stx: 1, sty: 1, sdx0: 0.5, sdy0: 1.0, ddx: 1.0, ddy: 1.0, map: gridMap, extraOuter: true },
  // Miss: Infinity ddx -> must miss check_floats
  { mx0: 2.5, my0: 3.5, stx: 1, sty: 1, sdx0: 0.5, sdy0: 1.0, ddx: 'Infinity', ddy: 1.0, map: gridMap, extraOuter: true },
  // Miss: string "0" in map (non-numeric list) -> must NOT treat "0" as mismatch
  { mx0: 2.5, my0: 3.5, stx: 1, sty: 1, sdx0: 0.5, sdy0: 2.0, ddx: 1.0, ddy: 3.0, map: gridMap.map(x => x === 0 ? '0' : '1'), extraOuter: true },
]) {
  const out = run(makeGridCase(cfg));
  const want = simGrid(cfg);
  for (const k of Object.keys(want)) {
    assert.equal(out[k], want[k], `grid case ${JSON.stringify({ mx0: cfg.mx0, hit0: cfg.hit0, ddx: cfg.ddx })} field ${k}: got ${out[k]}, want ${want[k]}`);
  }
}

// 5. Budget bailout test: step = 500 -> lim = SCALED = 262144, budget = floor(131072 / 500) = 262.
//    Run 300 iterations (exceeding budget = 262) so fast loop bails to slow loop and finishes cleanly.
{
  const b = makeBuilder({ mx: 0, my: 0, sdx: 0, sdy: 0, hit: 0, side: 9, n: 0 }, { map: new Array(20).fill(0) });
  // Keep my * 8 + mx within map? Instead use a simple counter condition so loop runs 300 times.
  const p = b.finish([
    b.set('mx', b.num(0)),
    b.set('my', b.num(0)),
    b.set('sdx', b.num(1)),
    b.set('sdy', b.num(2)),
    b.set('hit', b.num(0)),
    b.set('n', b.num(0)),
    b.until(b.cmp('equals', b.v('hit'), b.num(1)), [
      b.ifelse(b.cmp('lt', b.v('sdx'), b.v('sdy')), [
        b.chg('sdx', b.num(1)),
        b.chg('mx', b.num(500)),
        b.set('side', b.num(0)),
      ], [
        b.chg('sdy', b.num(1)),
        b.chg('my', b.num(500)),
        b.set('side', b.num(1)),
      ]),
      b.if_(b.not(b.cmp('lt', b.op('add', b.op('multiply', b.v('my'), b.num(8)), b.v('mx')), b.num(1350000))), [
        b.set('hit', b.num(1)),
      ]),
    ]),
  ]);
  const out = run(p);
  // Simulate exact expected values
  let mx = 0, my = 0, sdx = 1, sdy = 2, side = 9, steps = 0;
  while (true) {
    steps++;
    if (sdx < sdy) { sdx += 1; mx += 500; side = 0; }
    else { sdy += 1; my += 500; side = 1; }
    if (!(my * 8 + mx < 1350000)) break;
  }
  assert.ok(steps > 262, `expected > 262 steps to trigger budget bailout, got ${steps}`);
  assert.equal(out.mx, mx, 'budget bailout mx mismatch');
  assert.equal(out.my, my, 'budget bailout my mismatch');
  assert.equal(out.sdx, sdx, 'budget bailout sdx mismatch');
  assert.equal(out.sdy, sdy, 'budget bailout sdy mismatch');
  assert.equal(out.side, side, 'budget bailout side mismatch');
}

// 6. Dynamic finiteness & arith_kind: NaN must still turn into 0 in numx when inputs can be Inf.
{
  const b = makeBuilder({ a: 0, b: 0, r: 0 });
  const p = b.finish([
    b.set('a', b.op('divide', b.num(1), b.num(0))), // +Infinity
    b.set('b', b.op('divide', b.num(-1), b.num(0))), // -Infinity
    b.set('r', b.op('add', b.op('add', b.v('a'), b.v('b')), b.num(5))), // (NaN -> 0) + 5 = 5
  ]);
  const out = run(p);
  assert.equal(out.r, 5, 'Inf + (-Inf) must yield NaN -> 0 before +5');
}

// 7. Cached variable list index (idx_of): reused across multiple lists and if/else merges,
//    invalidated on variable write, and exact for fractional / out-of-bounds / NaN indices.
{
  for (const idxVal of [2, 2.9, 0, -1, 99, 'NaN']) {
    const b = makeBuilder(
      { n: 0, flag: 1, s1: 0, s2: 0, s3: 0 },
      { idx: [idxVal, 3], L1: [10, 20, 30], L2: [100, 200, 300] },
    );
    const p = b.finish([
      b.set('n', b.item('idx', b.num(1))),
      b.ifelse(b.cmp('equals', b.v('flag'), b.num(1)), [
        b.set('s1', b.op('add', b.item('L1', b.v('n')), b.item('L2', b.v('n')))),
      ], [
        b.set('s1', b.op('add', b.item('L2', b.v('n')), b.item('L1', b.v('n')))),
      ]),
      // Must reuse cached index after if/else merge
      b.set('s2', b.item('L1', b.v('n'))),
      // Mutate n: must invalidate cached index
      b.set('n', b.item('idx', b.num(2))),
      b.set('s3', b.op('add', b.item('L1', b.v('n')), b.item('L2', b.v('n')))),
    ]);
    const out = run(p);
    const k = Math.trunc(Number(idxVal)) - 1;
    const g1 = k >= 0 && k < 3 ? [10, 20, 30][k] : 0;
    const g2 = k >= 0 && k < 3 ? [100, 200, 300][k] : 0;
    assert.equal(out.s1, g1 + g2, `idx_of s1 mismatch for ${idxVal}`);
    assert.equal(out.s2, k >= 0 && k < 3 ? [10, 20, 30][k] : '', `idx_of s2 mismatch for ${idxVal}`);
    assert.equal(out.s3, 330, `idx_of s3 after mutation mismatch for ${idxVal}`);
  }
}

// 8. General width, operand order (1 + (col + width * row)), negative/fractional/NaN/string
//    loop values, and list mutation (replace + push) inside the loop.
{
  const map = new Array(40).fill(0);
  map[5 * 5 + 3] = 1; // row=5, col=3, width=5 -> 1-based index 29
  const b = makeBuilder(
    { row: 1, col: 3, width: 5, s: 0.25, ds: 0.5, done: 0, steps: 0, touched: 0 },
    { grid: map },
  );
  const p = b.finish([
    b.set('row', b.num(1)),
    b.set('col', b.num(3)),
    b.set('width', b.num(5)),
    b.set('s', b.num(0.25)),
    b.set('ds', b.num(0.5)),
    b.set('done', b.num(0)),
    b.set('steps', b.num(0)),
    b.until(b.cmp('equals', b.v('done'), b.num(1)), [
      b.chg('s', b.v('ds')),
      b.chg('row', b.num(1)),
      b.chg('steps', b.num(1)),
      // Mutate list inside the loop (replace + push) so list length/data change dynamically
      b.replace('grid', b.num(1), b.v('steps')),
      b.push('grid', b.num(0)),
      // Flipped operand order: 1 + (col + width * row) with variable width
      b.if_(b.not(b.cmp('equals', b.item('grid', b.op('add', b.num(1), b.op('add', b.v('col'), b.op('multiply', b.v('width'), b.v('row'))))), b.num(0))), [
        b.set('done', b.num(1)),
      ]),
    ]),
    b.set('touched', b.item('grid', b.num(1))),
  ]);
  const out = run(p);
  assert.equal(out.row, 5, 'variable-width flipped-order row mismatch');
  assert.equal(out.steps, 4, 'variable-width flipped-order steps mismatch');
  assert.equal(out.touched, 4, 'list mutation inside loop mismatch');
  assert.equal(out.s, 2.25, 'float sum inside mutated-list loop mismatch');
}

// 9. float_guards & check_integers miss paths: fractional, negative, NaN, and string entries.
{
  for (const [label, sdx0, ddx, mx0] of [
    ['string_sdx', 'abc', 1.0, 2],
    ['string_ddx', 0.5, 'xyz', 2],
    ['nan_sdx', 'NaN', 1.0, 2],
    ['frac_mx', 0.5, 1.0, 2.5],
    ['neg_mx', 0.5, 1.0, -2],
  ]) {
    const b = makeBuilder(
      { sdx: sdx0, ddx, mx: mx0, hit: 0, n: 0 },
      { arr: [0, 0, 0, 0, 1] },
    );
    const p = b.finish([
      b.set('hit', b.num(0)),
      b.set('n', b.num(0)),
      b.until(b.cmp('equals', b.v('hit'), b.num(1)), [
        b.chg('sdx', b.v('ddx')),
        b.chg('mx', b.num(1)),
        b.chg('n', b.num(1)),
        b.if_(b.not(b.cmp('equals', b.item('arr', b.op('add', b.v('mx'), b.num(1))), b.num(0))), [
          b.set('hit', b.num(1)),
        ]),
      ]),
    ]);
    const out = run(p);
    const num = x => { const v = Number(x); return Number.isNaN(v) ? 0 : v; };
    let sdx = num(sdx0), dx = num(ddx), mx = num(mx0), n = 0;
    const arr = [0, 0, 0, 0, 1];
    while (n < 50) {
      sdx += dx;
      mx += 1;
      n += 1;
      const k = Math.trunc(mx + 1) - 1;
      const item = k >= 0 && k < arr.length ? arr[k] : '';
      if (!(item !== '' && Number(item) === 0)) break;
    }
    assert.equal(out.mx, mx, `miss path ${label} mx mismatch`);
    assert.equal(out.sdx, sdx, `miss path ${label} sdx mismatch`);
    assert.equal(out.n, n, `miss path ${label} n mismatch`);
  }
}


// 10. Range propagation for arbitrary integer assignments: mutually dependent updates and
//     conditional writes may be integerized only while every intermediate value is a safe integer.
{
  const b = makeBuilder({ x: 0, y: 0, z: 0 }, { seed: [0] });
  const p = b.finish([
    b.ifelse(b.cmp('equals', b.item('seed', b.num(1)), b.num(0)), [b.set('x', b.num(1024))], [b.set('x', b.num(512))]),
    b.set('y', b.num(0)),
    b.set('z', b.num(0)),
    b.rep(b.num(80), [
      b.set('x', b.mathop('floor', b.op('divide', b.v('x'), b.num(2)))),
      b.set('y', b.op('mod', b.op('add', b.v('x'), b.v('y')), b.num(7))),
      b.ifelse(b.cmp('gt', b.v('x'), b.num(10)), [
        b.set('z', b.op('mod', b.v('x'), b.num(5))),
      ], [
        b.set('z', b.mathop('floor', b.op('divide', b.v('x'), b.num(3)))),
      ]),
    ]),
  ]);
  let x = 1024, y = 0, z = 0;
  for (let i = 0; i < 80; i++) {
    x = Math.floor(x / 2);
    y = (x + y) % 7;
    z = x > 10 ? x % 5 : Math.floor(x / 3);
  }
  const out = run(p);
  assert.equal(out.x, x, 'range-propagated x mismatch');
  assert.equal(out.y, y, 'range-propagated dependent y mismatch');
  assert.equal(out.z, z, 'range-propagated conditional z mismatch');
}

// 11. Negative integers are valid inputs when subtraction itself keeps the recurrence closed.
{
  const b = makeBuilder({ x: 0 }, { seed: [0] });
  const p = b.finish([
    b.ifelse(b.cmp('equals', b.item('seed', b.num(1)), b.num(0)), [b.set('x', b.num(-5))], [b.set('x', b.num(5))]),
    b.rep(b.num(9), [b.set('x', b.op('subtract', b.num(0), b.v('x')))]),
  ]);
  const out = run(p);
  assert.equal(out.x, 5, 'negative closed recurrence mismatch');
}

// 12. Mid-loop fractionalization must not be truncated by an integer local.
{
  const b = makeBuilder({ x: 0, inv: 0 }, { seed: [0] });
  const p = b.finish([
    b.ifelse(b.cmp('equals', b.item('seed', b.num(1)), b.num(0)), [b.set('x', b.num(256))], [b.set('x', b.num(512))]),
    b.rep(b.num(9), [
      b.ifelse(b.cmp('gt', b.v('x'), b.num(1)), [
        b.set('x', b.mathop('floor', b.op('divide', b.v('x'), b.num(2)))),
      ], [
        b.set('x', b.op('divide', b.v('x'), b.num(2))),
      ]),
    ]),
    b.set('inv', b.op('divide', b.num(1), b.v('x'))),
  ]);
  const out = run(p);
  assert.equal(out.x, 0.5, 'mid-loop fraction was truncated');
  assert.equal(out.inv, 2, 'mid-loop fraction inverse mismatch');
}

// 13. -0 must survive a loop even when every value compares equal to zero.
{
  const b = makeBuilder({ x: 0, inv: 0 }, { seed: [0] });
  const p = b.finish([
    b.ifelse(b.cmp('equals', b.item('seed', b.num(1)), b.num(0)), [b.set('x', b.op('multiply', b.num(-1), b.num(0)))], [b.set('x', b.num(0))]),
    b.rep(b.num(9), [b.set('x', b.op('multiply', b.v('x'), b.num(1)))]),
    b.set('inv', b.op('divide', b.num(1), b.v('x'))),
  ]);
  const out = run(p);
  assert.equal(out.inv, -Infinity, '-0 was converted to +0 in a loop');
}

// 14. NaN produced inside a loop must remain NaN in the variable itself.
{
  const b = makeBuilder({ x: 0 }, { seed: [0] });
  const p = b.finish([
    b.ifelse(b.cmp('equals', b.item('seed', b.num(1)), b.num(0)), [b.set('x', b.num(0))], [b.set('x', b.num(1))]),
    b.rep(b.num(9), [b.set('x', b.op('divide', b.v('x'), b.v('x')))]),
  ]);
  const out = run(p);
  assert.ok(Number.isNaN(out.x), 'NaN was truncated or canonicalized in a loop');
}

// 15. Growth to 2^53 must stay in f64; wrapping into i32 would change the result.
{
  const b = makeBuilder({ x: 0 }, { seed: [0] });
  const p = b.finish([
    b.ifelse(b.cmp('equals', b.item('seed', b.num(1)), b.num(0)), [b.set('x', b.num(33554432))], [b.set('x', b.num(16777216))]), // 2^25 or 2^24
    b.rep(b.num(28), [b.set('x', b.op('multiply', b.v('x'), b.num(2)))]),
  ]);
  const out = run(p);
  assert.equal(out.x, 9007199254740992, '2^53 growth was wrapped or truncated');
}

// 16. Negative growth out of i32 must stay in f64; wrapping would change the sign.
{
  const b = makeBuilder({ x: 0 }, { seed: [0] });
  const p = b.finish([
    b.ifelse(b.cmp('equals', b.item('seed', b.num(1)), b.num(0)), [b.set('x', b.num(-1073741824))], [b.set('x', b.num(-1000000000))]),
    b.rep(b.num(10), [b.set('x', b.op('subtract', b.v('x'), b.num(200000000)))]),
  ]);
  const out = run(p);
  assert.equal(out.x, -3073741824, 'negative out-of-range growth was wrapped');
}

// 17. A wide but exactly representable modulo dividend must not be narrowed to i32.
//     x*x is far outside i32 even though x and both assigned results stay inside it.
{
  const b = makeBuilder({ x: 0, y: 0 }, { seed: [0] });
  const p = b.finish([
    b.ifelse(b.cmp('equals', b.item('seed', b.num(1)), b.num(0)), [b.set('x', b.num(123456789))], [b.set('x', b.num(987654321))]),
    b.set('y', b.num(0)),
    b.rep(b.num(9), [
      b.set('x', b.op('mod', b.v('x'), b.num(1000003))),
      b.set('y', b.op('mod', b.op('multiply', b.v('x'), b.v('x')), b.num(7))),
    ]),
  ]);
  let x = 123456789, y = 0;
  for (let i = 0; i < 9; i++) {
    x %= 1000003;
    y = (x * x) % 7;
  }
  const out = run(p);
  assert.equal(out.x, x, 'wide modulo x mismatch');
  assert.equal(out.y, y, 'wide modulo dividend was narrowed to i32');
}

// 18. A variable that escapes the proven i32 recurrence must not lend its unproven
//     range to another variable. x eventually becomes Infinity, so x % 7 becomes NaN.
{
  const b = makeBuilder({ x: 0, y: 0 }, { seed: [0] });
  const p = b.finish([
    b.ifelse(b.cmp('equals', b.item('seed', b.num(1)), b.num(0)), [b.set('x', b.num(33554432))], [b.set('x', b.num(16777216))]),
    b.set('y', b.num(0)),
    b.rep(b.num(1010), [
      b.set('y', b.op('mod', b.v('x'), b.num(7))),
      b.set('x', b.op('multiply', b.v('x'), b.num(2))),
    ]),
  ]);
  const out = run(p);
  assert.ok(Number.isNaN(out.y), 'unproven dependency range leaked into another integer local');
}

console.log('gridloops: all fast-path and miss-path tests passed');
