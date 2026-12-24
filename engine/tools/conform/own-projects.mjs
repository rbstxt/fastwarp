// Self-made benchmark problems for the abilities ordinary Scratch projects use (CHIP-8 emulation,
// fluid advection, A*, N-body physics, 3D rasterising, ray tracing, lexing, text processing,
// binary heap, circular queue, merge sort, big integers and matrix multiplication). Written from
// scratch: no ScratchBench source is copied. Every problem computes its own answer inside the
// project and is checked against the independent JavaScript answer below.
//
// usage: node tools/conform/own-projects.mjs [--out corpus/own] [names...]
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ProjectBuilder, N, PN, S } from '../../tests/projects/builder.mjs';

function dsl(P) {
  const E = (op, inputs = {}, fields = {}) => P.expr(op, inputs, fields);
  const B = (op, inputs = {}, fields = {}) => P.stmt(op, inputs, fields);
  const V = name => P.variableExpr(name);
  const set = (name, value) => P.setVar(name, value);
  const chg = (name, value) => P.changeVar(name, value);
  const list = name => P.list(name);
  const item = (name, idx) => P.itemExpr(name, idx);
  const lenL = name => P.listLenExpr(name);
  const replace = (name, idx, value) => P.replaceList(name, idx, value);
  const addL = (name, value) => P.addList(name, value);
  const insL = (name, idx, value) => P.insertList(name, idx, value);
  const delL = (name, idx) => P.deleteList(name, idx);
  const clearL = name => P.clearList(name);
  const plus = (a, b) => E('operator_add', { NUM1: a, NUM2: b });
  const minus = (a, b) => E('operator_subtract', { NUM1: a, NUM2: b });
  const times = (a, b) => E('operator_multiply', { NUM1: a, NUM2: b });
  const divide = (a, b) => E('operator_divide', { NUM1: a, NUM2: b });
  const mod = (a, b) => E('operator_mod', { NUM1: a, NUM2: b });
  const math = (op, a) => E('operator_mathop', { NUM: a }, { OPERATOR: [op, null] });
  const floor = a => math('floor', a);
  const sqrt = a => math('sqrt', a);
  const abs = a => math('abs', a);
  const lt = (a, b) => E('operator_lt', { OPERAND1: a, OPERAND2: b });
  const gt = (a, b) => E('operator_gt', { OPERAND1: a, OPERAND2: b });
  const eq = (a, b) => E('operator_equals', { OPERAND1: a, OPERAND2: b });
  const and = (a, b) => E('operator_and', { OPERAND1: a, OPERAND2: b });
  const or = (a, b) => E('operator_or', { OPERAND1: a, OPERAND2: b });
  const not = a => E('operator_not', { OPERAND: a });
  const ge = (a, b) => not(lt(a, b));
  const le = (a, b) => not(gt(a, b));
  const join = (a, b) => E('operator_join', { STRING1: a, STRING2: b });
  const letter = (i, s) => E('operator_letter_of', { LETTER: i, STRING: s });
  const strlen = s => E('operator_length', { STRING: s });
  const contains = (a, b) => E('operator_contains', { STRING1: a, STRING2: b });
  const itemNum = (name, value) => E('data_itemnumoflist', { ITEM: value }, { LIST: P.list(name) });
  const chain = ids => P.chain(ids);
  const repeat = (times, body) => B('control_repeat', { TIMES: times, SUBSTACK: chain(body) });
  const repeatUntil = (cond, body) => B('control_repeat_until', { CONDITION: cond, SUBSTACK: chain(body) });
  const ifThen = (cond, body) => B('control_if', { CONDITION: cond, SUBSTACK: chain(body) });
  const ifElse = (cond, a, b) => B('control_if_else', { CONDITION: cond, SUBSTACK: chain(a), SUBSTACK2: chain(b) });
  const inc = name => chg(name, N(1));
  const dec = name => chg(name, N(-1));
  return { E, B, V, set, chg, list, item, lenL, replace, addL, insL, delL, clearL, plus, minus, times, divide, mod, floor, sqrt, abs, lt, gt, eq, and, or, not, ge, le, join, letter, strlen, contains, itemNum, chain, repeat, repeatUntil, ifThen, ifElse, inc, dec };
}

const lcg = (rng) => (rng * 16807) % 2147483647;
const smod = (a, b) => ((a % b) + b) % b;

// ---- 1. CHIP-8 ---------------------------------------------------------------------------------
function chip8() {
  const STEPS = 20000, MODH = 1000000007;
  const rom = [
    [0x200, 0x60, 0x00], [0x202, 0x61, 0x00], [0x204, 0xA2, 0x50], [0x206, 0xD1, 0x05],
    [0x208, 0x71, 0x08], [0x20A, 0x31, 0x60], [0x20C, 0x12, 0x06], [0x20E, 0x70, 0x05],
    [0x210, 0x30, 0x1E], [0x212, 0x12, 0x02], [0x214, 0x12, 0x00],
    [0x250, 0xF0], [0x251, 0x90], [0x252, 0x90], [0x253, 0x90], [0x254, 0xF0],
  ];
  return {
    id: 'chip8', title: 'CHIP-8 drawing loop',
    build(P) {
      const d = dsl(P);
      const { item, replace, plus, minus, times, divide, mod, floor, eq, gt, ifThen, ifElse, set, V, repeat } = d;
      P.list('mem', new Array(608).fill(0));
      P.list('v', new Array(16).fill(0));
      P.list('fb', new Array(2048).fill(0));
      P.list('pow2', [128, 64, 32, 16, 8, 4, 2, 1]);
      const body = [set('pc', N(512))];
      for (const [addr, ...bytes] of rom) bytes.forEach((byte, k) => body.push(replace('mem', N(addr + k + 1), N(byte))));
      const xreg = mod(floor(divide(V('op'), N(256))), N(16));
      const yreg = mod(floor(divide(V('op'), N(16))), N(16));
      const nn = mod(V('op'), N(256));
      const hi = floor(divide(V('op'), N(4096)));
      const setV = (idx, val) => replace('v', plus(idx, N(1)), val);
      const getV = idx => item('v', plus(idx, N(1)));
      const pixel = d.ifThen(eq(mod(floor(divide(V('byte'), item('pow2', plus(V('c'), N(1))))), N(2)), N(1)), [
        set('px', mod(plus(getV(xreg), V('c')), N(64))),
        set('py', mod(plus(getV(yreg), V('r')), N(32))),
        set('idx', plus(times(V('py'), N(64)), plus(V('px'), N(1)))),
        ifElse(eq(item('fb', V('idx')), N(1)), [
          set('vf', N(1)), replace('fb', V('idx'), N(0)),
        ], [replace('fb', V('idx'), N(1))]),
      ]);
      body.push(repeat(V('steps'), [
        set('op', plus(times(item('mem', plus(V('pc'), N(1))), N(256)), item('mem', plus(V('pc'), N(2))))),
        set('pc', plus(V('pc'), N(2))),
        ifThen(eq(hi, N(6)), [setV(xreg, nn)]),
        ifThen(eq(hi, N(7)), [setV(xreg, plus(getV(xreg), nn))]),
        ifThen(eq(hi, N(10)), [set('I', mod(V('op'), N(4096)))]),
        ifThen(eq(hi, N(1)), [set('pc', mod(V('op'), N(4096)))]),
        ifThen(eq(hi, N(3)), [ifThen(eq(getV(xreg), nn), [set('pc', plus(V('pc'), N(2)))])]),
        ifThen(eq(hi, N(13)), [
          set('vf', N(0)), set('dn', mod(V('op'), N(16))), set('r', N(0)),
          repeat(V('dn'), [
            set('byte', item('mem', plus(V('I'), plus(V('r'), N(1))))),
            set('c', N(0)),
            repeat(N(8), [pixel, d.inc('c')]),
            d.inc('r'),
          ]),
          setV(N(15), V('vf')),
        ]),
      ]));
      body.push(set('ans', N(0)), set('i', N(1)));
      body.push(repeat(N(2048), [
        set('ans', mod(plus(times(V('ans'), N(31)), item('fb', V('i'))), N(MODH))), d.inc('i'),
      ]));
      body.push(set('i', N(1)), repeat(N(16), [
        set('ans', mod(plus(times(V('ans'), N(31)), item('v', V('i'))), N(MODH))), d.inc('i'),
      ]), d.addL('answers', V('ans')));
      const proc = P.procedure('main', [], body, { warp: true, x: 40, y: 200 });
      P.flag([d.set('steps', N(STEPS)), P.callProc(proc, [])]);
    },
    solve() {
      const mem = new Array(608).fill(0);
      for (const [addr, ...bytes] of rom) bytes.forEach((b, k) => { mem[addr + k] = b; });
      const v = new Array(16).fill(0), fb = new Array(2048).fill(0);
      const pow2 = [128, 64, 32, 16, 8, 4, 2, 1];
      let pc = 512, I = 0;
      for (let step = 0; step < STEPS; step++) {
        const op = mem[pc] * 256 + mem[pc + 1]; pc += 2;
        const hi = Math.floor(op / 4096), x = Math.floor(op / 256) % 16, y = Math.floor(op / 16) % 16, nn = op % 256, n = op % 16;
        if (hi === 6) v[x] = nn;
        else if (hi === 7) v[x] += nn;
        else if (hi === 10) I = op % 4096;
        else if (hi === 1) pc = op % 4096;
        else if (hi === 3) { if (v[x] === nn) pc += 2; }
        else if (hi === 13) {
          let vf = 0;
          for (let r = 0; r < n; r++) {
            const byte = mem[I + r];
            for (let c = 0; c < 8; c++) if (Math.floor(byte / pow2[c]) % 2 === 1) {
              const px = (v[x] + c) % 64, py = (v[y] + r) % 32, idx = py * 64 + px;
              if (fb[idx] === 1) { vf = 1; fb[idx] = 0; } else fb[idx] = 1;
            }
          }
          v[15] = vf;
        }
      }
      let ans = 0;
      for (const x of fb) ans = (ans * 31 + x) % MODH;
      for (const x of v) ans = (ans * 31 + x) % MODH;
      return [ans];
    },
  };
}

// ---- 2. Fluid ----------------------------------------------------------------------------------
function fluid() {
  const W = 24, H = 24, CELLS = W * H, STEPS = 160, MODH = 1000000007;
  const init = Array.from({ length: CELLS }, (_, i) => ((i * 37 + 11) % 101) / 100);
  function step(d) {
    const out = new Array(CELLS).fill(0);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const u = -(y - 11.5) * 0.12, v = (x - 11.5) * 0.12;
      let sx = x - u, sy = y - v;
      if (sx < 0) sx = 0; if (sx > W - 1) sx = W - 1;
      if (sy < 0) sy = 0; if (sy > H - 1) sy = H - 1;
      const x0 = Math.floor(sx), y0 = Math.floor(sy);
      let x1 = x0 + 1; if (x1 > W - 1) x1 = W - 1;
      let y1 = y0 + 1; if (y1 > H - 1) y1 = H - 1;
      const fx = sx - x0, fy = sy - y0;
      const b1 = d[y0 * W + x0] * (1 - fx) + d[y0 * W + x1] * fx;
      const b2 = d[y1 * W + x0] * (1 - fx) + d[y1 * W + x1] * fx;
      const bil = b1 * (1 - fy) + b2 * fy;
      const l = x > 0 ? x - 1 : 0, r = x < W - 1 ? x + 1 : W - 1;
      const up = y > 0 ? y - 1 : 0, dn = y < H - 1 ? y + 1 : H - 1;
      const avg = ((d[y * W + l] + d[y * W + r]) + (d[up * W + x] + d[dn * W + x])) / 4;
      out[y * W + x] = 0.85 * bil + 0.15 * avg;
    }
    return out;
  }
  let answer;
  function solve() {
    let d = init.slice();
    for (let s = 0; s < STEPS; s++) d = step(d);
    let ans = 0;
    for (const x of d) ans = (ans * 31 + Math.floor(x * 1000000 + 0.5)) % MODH;
    return [ans];
  }
  return {
    id: 'fluid', title: 'Fluid advection-diffusion',
    build(P) {
      const d = dsl(P);
      const { set, V, item, replace, times, plus, minus, divide, mod, floor, eq, lt, gt, ifThen, repeat } = d;
      const idxOf = (x, y) => plus(times(y, N(W)), plus(x, N(1)));
      const body = [];
      P.list('d', []); P.list('d2', []);
      body.push(d.clearL('d'), d.clearL('d2'), set('i', N(0)));
      body.push(repeat(N(CELLS), [
        d.addL('d', divide(mod(plus(times(V('i'), N(37)), N(11)), N(101)), N(100))),
        d.addL('d2', N(0)), d.inc('i'),
      ]));
      const cell = () => [
        set('u', times(minus(N(11.5), V('y')), N(0.12))),
        set('v', times(minus(V('x'), N(11.5)), N(0.12))),
        set('sx', minus(V('x'), V('u'))), set('sy', minus(V('y'), V('v'))),
        ifThen(lt(V('sx'), N(0)), [set('sx', N(0))]),
        ifThen(gt(V('sx'), N(W - 1)), [set('sx', N(W - 1))]),
        ifThen(lt(V('sy'), N(0)), [set('sy', N(0))]),
        ifThen(gt(V('sy'), N(H - 1)), [set('sy', N(H - 1))]),
        set('x0', floor(V('sx'))), set('y0', floor(V('sy'))),
        set('x1', plus(V('x0'), N(1))), set('y1', plus(V('y0'), N(1))),
        ifThen(gt(V('x1'), N(W - 1)), [set('x1', N(W - 1))]),
        ifThen(gt(V('y1'), N(H - 1)), [set('y1', N(H - 1))]),
        set('fx', minus(V('sx'), V('x0'))), set('fy', minus(V('sy'), V('y0'))),
        set('b1', plus(
          times(item('d', idxOf(V('x0'), V('y0'))), minus(N(1), V('fx'))),
          times(item('d', idxOf(V('x1'), V('y0'))), V('fx')))),
        set('b2', plus(
          times(item('d', idxOf(V('x0'), V('y1'))), minus(N(1), V('fx'))),
          times(item('d', idxOf(V('x1'), V('y1'))), V('fx')))),
        set('bil', plus(times(V('b1'), minus(N(1), V('fy'))), times(V('b2'), V('fy')))),
        set('l', V('x')), ifThen(gt(V('x'), N(0)), [set('l', minus(V('x'), N(1)))]),
        set('r', V('x')), ifThen(lt(V('x'), N(W - 1)), [set('r', plus(V('x'), N(1)))]),
        set('up', V('y')), ifThen(gt(V('y'), N(0)), [set('up', minus(V('y'), N(1)))]),
        set('dn', V('y')), ifThen(lt(V('y'), N(H - 1)), [set('dn', plus(V('y'), N(1)))]),
        set('avg', divide(
          plus(plus(item('d', idxOf(V('l'), V('y'))), item('d', idxOf(V('r'), V('y')))),
            plus(item('d', idxOf(V('x'), V('up'))), item('d', idxOf(V('x'), V('dn'))))), N(4))),
        set('val', plus(times(N(0.85), V('bil')), times(N(0.15), V('avg')))),
        replace('d2', plus(times(V('y'), N(W)), plus(V('x'), N(1))), V('val')),
        d.inc('x'),
      ];
      const stepBody = [
        set('y', N(0)),
        repeat(N(H), [set('x', N(0)), repeat(N(W), cell()), d.inc('y')]),
        set('i', N(1)),
        repeat(N(CELLS), [replace('d', V('i'), item('d2', V('i'))), d.inc('i')]),
      ];
      body.push(repeat(N(STEPS), stepBody));
      body.push(set('ans', N(0)), set('i', N(1)));
      body.push(repeat(N(CELLS), [
        set('ans', mod(plus(times(V('ans'), N(31)), floor(plus(times(item('d', V('i')), N(1000000)), N(0.5)))), N(MODH))),
        d.inc('i'),
      ]), d.addL('answers', V('ans')));
      const proc = P.procedure('main', [], body, { warp: true, x: 40, y: 200 });
      P.flag([P.callProc(proc, [])]);
    },
    solve,
  };
}

// ---- 3. A* -------------------------------------------------------------------------------------
function astar() {
  const W = 44, H = 44, CELLS = W * H, MODH = 1000000007;
  const isWall = (x, y) => !(x === 0 || y === 0 || x === W - 1 || y === H - 1) &&
    ((x * 37 + y * 91 + x * y * 7) % 13) < 5;
  function solve() {
    const g = new Array(CELLS + 1).fill(1000000), closed = new Array(CELLS + 1).fill(0), parent = new Array(CELLS + 1).fill(0);
    const start = 1, goal = CELLS; g[start] = 0;
    let found = 0, expands = 0;
    const gx = W - 1, gy = H - 1;
    for (let it = 0; it < 4000 && !found; it++) {
      let best = 0, bestF = 1e9;
      for (let i = 1; i <= CELLS; i++) {
        if (closed[i] === 0 && g[i] < 1000000) {
          const x = (i - 1) % W, y = Math.floor((i - 1) / W);
          const f = g[i] + Math.abs(x - gx) + Math.abs(y - gy);
          if (best === 0 || f < bestF) { best = i; bestF = f; }
        }
      }
      if (best === 0) { found = -1; break; }
      if (best === goal) { found = 1; break; }
      closed[best] = 1; expands++;
      const cx = (best - 1) % W, cy = Math.floor((best - 1) / W), ng = g[best] + 1;
      for (const [dx, dy] of [[0, -1], [1, 0], [0, 1], [-1, 0]]) {
        const nx = cx + dx, ny = cy + dy;
        if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
        const ni = ny * W + nx + 1;
        if (!isWall(nx, ny) && ng < g[ni]) { g[ni] = ng; parent[ni] = best; }
      }
    }
    if (found === 1) {
      let cur = goal, steps = 0, hash = 0;
      while (cur > 0 && steps < 4000) { hash = (hash * 131 + cur) % MODH; steps++; cur = parent[cur]; }
      return [g[goal], steps, hash];
    }
    return [-1, 0, 0];
  }
  return {
    id: 'astar', title: 'A* pathfinding',
    build(P) {
      const d = dsl(P);
      const { set, V, item, replace, plus, minus, times, mod, floor, abs, eq, lt, gt, and, or, ifThen, ifElse, repeat, repeatUntil, delL, addL, lenL } = d;
      P.list('state', []); P.list('g', []); P.list('closed', []); P.list('parent', []);
      const body = [];
      body.push(set('i', N(0)));
      body.push(repeat(N(CELLS), [
        set('wx', mod(V('i'), N(W))), set('wy', floor(d.divide(V('i'), N(W)))),
        set('wall', N(0)),
        ifThen(and(and(gt(V('wx'), N(0)), gt(V('wy'), N(0))), and(lt(V('wx'), N(W - 1)), lt(V('wy'), N(H - 1)))), [
          ifThen(lt(mod(plus(times(V('wx'), N(37)), plus(times(V('wy'), N(91)), times(times(V('wx'), V('wy')), N(7)))), N(13)), N(5)), [set('wall', N(1))]),
        ]),
        addL('state', V('wall')), addL('g', N(1000000)), addL('closed', N(0)), addL('parent', N(0)), d.inc('i'),
      ]));
      body.push(set('gidx', N(1)), replace('g', N(1), N(0)), set('found', N(0)), set('gx', N(W - 1)), set('gy', N(H - 1)));
      body.push(set('iters', N(0)), repeatUntil(or(eq(V('found'), N(1)), or(eq(V('found'), N(-1)), eq(V('iters'), N(4000)))), [
        d.inc('iters'), set('best', N(0)), set('bestF', N(1000000000)), set('i', N(1)),
        repeat(N(CELLS), [
          ifThen(eq(item('closed', V('i')), N(0)), [
            ifThen(lt(item('g', V('i')), N(1000000)), [
              set('ix', mod(minus(V('i'), N(1)), N(W))), set('iy', floor(d.divide(minus(V('i'), N(1)), N(W)))),
              set('f', plus(item('g', V('i')), plus(abs(minus(V('ix'), V('gx'))), abs(minus(V('iy'), V('gy')))))),
              ifThen(or(eq(V('best'), N(0)), lt(V('f'), V('bestF'))), [set('best', V('i')), set('bestF', V('f'))]),
            ]),
          ]),
          d.inc('i'),
        ]),
        ifThen(eq(V('best'), N(0)), [set('found', N(-1))]),
        ifThen(eq(V('best'), N(CELLS)), [set('found', N(1))]),
        ifThen(and(gt(V('best'), N(0)), lt(V('best'), N(CELLS))), [
          replace('closed', V('best'), N(1)),
          set('cx', mod(minus(V('best'), N(1)), N(W))), set('cy', floor(d.divide(minus(V('best'), N(1)), N(W)))),
          set('ng', plus(item('g', V('best')), N(1))),
          ...[[0, -1], [1, 0], [0, 1], [-1, 0]].flatMap(([dx, dy]) => [
            set('nx', plus(V('cx'), N(dx))), set('ny', plus(V('cy'), N(dy))),
            ifThen(and(and(gt(V('nx'), N(-1)), lt(V('nx'), N(W))), and(gt(V('ny'), N(-1)), lt(V('ny'), N(H)))), [
              set('ni', plus(times(V('ny'), N(W)), plus(V('nx'), N(1)))),
              ifThen(eq(item('state', V('ni')), N(0)), [
                ifThen(lt(V('ng'), item('g', V('ni'))), [
                  replace('g', V('ni'), V('ng')), replace('parent', V('ni'), V('best')),
                ]),
              ]),
            ]),
          ]),
        ]),
      ]));
      body.push(ifElse(eq(V('found'), N(1)), [
        set('cur', N(CELLS)), set('steps', N(0)), set('hash', N(0)), set('done', N(0)),
        repeatUntil(or(eq(V('done'), N(1)), eq(V('steps'), N(4000))), [
          ifElse(gt(V('cur'), N(0)), [
            set('hash', mod(plus(times(V('hash'), N(131)), V('cur')), N(MODH))),
            d.inc('steps'), set('cur', item('parent', V('cur'))),
          ], [set('done', N(1))]),
        ]),
        addL('answers', item('g', N(CELLS))), addL('answers', V('steps')), addL('answers', V('hash')),
      ], [
        addL('answers', N(-1)), addL('answers', N(0)), addL('answers', N(0)),
      ]));
      const proc = P.procedure('main', [], body, { warp: true, x: 40, y: 200 });
      P.flag([P.callProc(proc, [])]);
    },
    solve,
  };
}

// ---- 4. N-body physics -------------------------------------------------------------------------
function nbody() {
  const NB = 48, STEPS = 160, G = 0.05, SOFT = 4, DT = 0.02, MODH = 1000000007;
  function solve() {
    const x = [], y = [], vx = [], vy = [], m = [], ax = new Array(NB).fill(0), ay = new Array(NB).fill(0);
    let rng = 1234567;
    for (let i = 0; i < NB; i++) {
      x.push((i % 7) * 2 - 6); y.push(Math.floor(i / 7) * 2 - 4); m.push(1 + (i % 5) * 0.25);
      rng = lcg(rng); vx.push((rng % 200 - 100) / 500);
      rng = lcg(rng); vy.push((rng % 200 - 100) / 500);
    }
    for (let s = 0; s < STEPS; s++) {
      ax.fill(0); ay.fill(0);
      for (let i = 0; i < NB; i++) for (let j = i + 1; j < NB; j++) {
        const dx = x[j] - x[i], dy = y[j] - y[i], r2 = dx * dx + dy * dy + SOFT;
        const inv = G / (r2 * Math.sqrt(r2)), fx = dx * inv, fy = dy * inv;
        ax[i] += fx * m[j]; ay[i] += fy * m[j]; ax[j] -= fx * m[i]; ay[j] -= fy * m[i];
      }
      for (let i = 0; i < NB; i++) {
        vx[i] += ax[i] * DT; vy[i] += ay[i] * DT; x[i] += vx[i] * DT; y[i] += vy[i] * DT;
      }
    }
    let ans = 0;
    for (let i = 0; i < NB; i++) {
      ans = smod(ans * 31 + Math.floor(x[i] * 1000 + 0.5), MODH);
      ans = smod(ans * 31 + Math.floor(y[i] * 1000 + 0.5), MODH);
      ans = smod(ans * 31 + Math.floor(vx[i] * 1000 + 0.5), MODH);
      ans = smod(ans * 31 + Math.floor(vy[i] * 1000 + 0.5), MODH);
    }
    return [ans];
  }
  return {
    id: 'nbody', title: 'N-body gravity',
    build(P) {
      const d = dsl(P);
      const { set, V, item, replace, plus, minus, times, divide, mod, floor, sqrt, lt, gt, eq, and, ifThen, repeat } = d;
      for (const n of ['x', 'y', 'vx', 'vy', 'm', 'ax', 'ay']) P.list(n, []);
      const body = [set('rng', N(1234567)), set('i', N(0))];
      body.push(repeat(N(NB), [
        d.addL('x', minus(times(mod(V('i'), N(7)), N(2)), N(6))),
        d.addL('y', minus(times(floor(divide(V('i'), N(7))), N(2)), N(4))),
        d.addL('m', plus(N(1), times(mod(V('i'), N(5)), N(0.25)))),
        set('rng', mod(times(V('rng'), N(16807)), N(2147483647))),
        d.addL('vx', divide(minus(mod(V('rng'), N(200)), N(100)), N(500))),
        set('rng', mod(times(V('rng'), N(16807)), N(2147483647))),
        d.addL('vy', divide(minus(mod(V('rng'), N(200)), N(100)), N(500))),
        d.addL('ax', N(0)), d.addL('ay', N(0)), d.inc('i'),
      ]));
      const idx = e => plus(e, N(1));
      const step = [
        set('i', N(1)),
        repeat(N(NB), [replace('ax', V('i'), N(0)), replace('ay', V('i'), N(0)), d.inc('i')]),
        set('i', N(1)),
        repeat(N(NB), [
          set('j', plus(V('i'), N(1))), set('cnt', minus(N(NB), V('i'))),
          repeat(V('cnt'), [
            set('dx', minus(item('x', V('j')), item('x', V('i')))),
            set('dy', minus(item('y', V('j')), item('y', V('i')))),
            set('r2', plus(plus(times(V('dx'), V('dx')), times(V('dy'), V('dy'))), N(SOFT))),
            set('inv', divide(N(G), times(V('r2'), sqrt(V('r2'))))),
            set('fx', times(V('dx'), V('inv'))), set('fy', times(V('dy'), V('inv'))),
            replace('ax', V('i'), plus(item('ax', V('i')), times(V('fx'), item('m', V('j'))))),
            replace('ay', V('i'), plus(item('ay', V('i')), times(V('fy'), item('m', V('j'))))),
            replace('ax', V('j'), minus(item('ax', V('j')), times(V('fx'), item('m', V('i'))))),
            replace('ay', V('j'), minus(item('ay', V('j')), times(V('fy'), item('m', V('i'))))),
            d.inc('j'),
          ]),
          d.inc('i'),
        ]),
        set('i', N(1)),
        repeat(N(NB), [
          replace('vx', V('i'), plus(item('vx', V('i')), times(item('ax', V('i')), N(DT)))),
          replace('vy', V('i'), plus(item('vy', V('i')), times(item('ay', V('i')), N(DT)))),
          replace('x', V('i'), plus(item('x', V('i')), times(item('vx', V('i')), N(DT)))),
          replace('y', V('i'), plus(item('y', V('i')), times(item('vy', V('i')), N(DT)))),
          d.inc('i'),
        ]),
      ];
      body.push(repeat(N(STEPS), step));
      body.push(set('ans', N(0)), set('i', N(1)), repeat(N(NB), [
        ...['x', 'y', 'vx', 'vy'].map(n => set('ans', mod(plus(times(V('ans'), N(31)), floor(plus(times(item(n, V('i')), N(1000)), N(0.5)))), N(MODH)))),
        d.inc('i'),
      ]), d.addL('answers', V('ans')));
      const proc = P.procedure('main', [], body, { warp: true, x: 40, y: 200 });
      P.flag([d.set('dummy', N(0)), P.callProc(proc, [])]);
    },
    solve,
  };
}

// ---- 5. Software rasteriser --------------------------------------------------------------------
function raster() {
  const COLS = 8, ROWS = 6, VX = (COLS + 1) * (ROWS + 1), SW = 128, SH = 96, SP = SW * SH;
  const ANGLES = Array.from({ length: 8 }, (_, i) => [Math.cos(i * 0.3), Math.sin(i * 0.3)]);
  const MODH = 1000000007, F = 200, ZOFF = 9, PC = 0.98, PS = 0.2;
  const vx = [], vy = [], vz = [], tris = [];
  for (let iy = 0; iy <= ROWS; iy++) for (let ix = 0; ix <= COLS; ix++) {
    vx.push((ix - COLS / 2) * 1.25); vz.push((iy - ROWS / 2) * 1.25); vy.push((((ix * 7 + iy * 13) % 19) - 9) * 0.18);
  }
  for (let iy = 0; iy < ROWS; iy++) for (let ix = 0; ix < COLS; ix++) {
    const a = iy * (COLS + 1) + ix + 1, b = a + 1, c = a + COLS + 1, d = c + 1;
    tris.push([a, b, c], [b, d, c]);
  }
  function solve() {
    const z = new Float64Array(SP);
    for (const [ca, sa] of ANGLES) {
      z.fill(0);
      const px = new Array(VX + 1), py = new Array(VX + 1), inv = new Array(VX + 1);
      for (let i = 1; i <= VX; i++) {
        const x = vx[i - 1], y = vy[i - 1], zz = vz[i - 1];
        const rx = x * ca + zz * sa;
        const rz = (-x) * sa + zz * ca;
        const ry = y * PC - rz * PS;
        const rz2 = y * PS + rz * PC;
        const depth = rz2 + ZOFF;
        px[i] = SW / 2 + (rx * F) / depth;
        py[i] = SH / 2 - (ry * F) / depth;
        inv[i] = 1 / depth;
      }
      for (const [t1, t2, t3] of tris) {
        const x1 = px[t1], y1 = py[t1], x2 = px[t2], y2 = py[t2], x3 = px[t3], y3 = py[t3];
        const depth = ((inv[t1] + inv[t2]) + inv[t3]) / 3;
        let minx = Math.floor(Math.min(x1, x2, x3)), maxx = Math.floor(Math.max(x1, x2, x3));
        let miny = Math.floor(Math.min(y1, y2, y3)), maxy = Math.floor(Math.max(y1, y2, y3));
        if (minx < 0) minx = 0; if (maxx > SW - 1) maxx = SW - 1;
        if (miny < 0) miny = 0; if (maxy > SH - 1) maxy = SH - 1;
        for (let y = miny; y <= maxy; y++) for (let x = minx; x <= maxx; x++) {
          const e1 = (x - x1) * (y2 - y1) - (y - y1) * (x2 - x1);
          const e2 = (x - x2) * (y3 - y2) - (y - y2) * (x3 - x2);
          const e3 = (x - x3) * (y1 - y3) - (y - y3) * (x1 - x3);
          if ((e1 >= 0 && e2 >= 0 && e3 >= 0) || (e1 <= 0 && e2 <= 0 && e3 <= 0)) {
            const idx = y * SW + x;
            if (depth > z[idx]) z[idx] = depth;
          }
        }
      }
    }
    let ans = 0, covered = 0;
    for (let i = 0; i < SP; i++) if (z[i] > 0) {
      covered++;
      ans = (ans * 31 + Math.floor(z[i] * 1000000 + 0.5)) % MODH;
    }
    return [ans, covered];
  }
  return {
    id: 'raster', title: 'Software 3D rasteriser',
    build(P) {
      const d = dsl(P);
      const { set, V, item, replace, plus, minus, times, divide, mod, floor, gt, eq, and, or, ge, le, ifThen, repeat } = d;
      P.list('vx', vx); P.list('vy', vy); P.list('vz', vz);
      P.list('t1', tris.map(t => t[0])); P.list('t2', tris.map(t => t[1])); P.list('t3', tris.map(t => t[2]));
      P.list('coss', ANGLES.map(a => a[0])); P.list('sins', ANGLES.map(a => a[1]));
      P.list('sx', []); P.list('sy', []); P.list('sinv', []); P.list('zbuf', []);
      const body = ['sx', 'sy', 'sinv', 'zbuf'].map(n => d.clearL(n));
      body.push(set('i', N(1)), repeat(N(VX), [d.addL('sx', N(0)), d.addL('sy', N(0)), d.addL('sinv', N(0)), d.inc('i')]));
      body.push(set('i', N(1)), repeat(N(SP), [d.addL('zbuf', N(0)), d.inc('i')]));
      const projectI = [
        set('x', item('vx', V('i'))), set('y', item('vy', V('i'))), set('z', item('vz', V('i'))),
        set('rx', plus(times(V('x'), V('ca')), times(V('z'), V('sa')))),
        set('rz', plus(times(times(V('x'), N(-1)), V('sa')), times(V('z'), V('ca')))),
        set('ry', minus(times(V('y'), N(PC)), times(V('rz'), N(PS)))),
        set('rz2', plus(times(V('y'), N(PS)), times(V('rz'), N(PC)))),
        set('depth', plus(V('rz2'), N(ZOFF))),
        replace('sx', V('i'), plus(N(SW / 2), divide(times(V('rx'), N(F)), V('depth')))),
        replace('sy', V('i'), minus(N(SH / 2), divide(times(V('ry'), N(F)), V('depth')))),
        replace('sinv', V('i'), divide(N(1), V('depth'))),
      ];
      const pixel = [
        set('e1', minus(times(minus(V('px'), V('x1')), minus(V('y2'), V('y1'))), times(minus(V('py'), V('y1')), minus(V('x2'), V('x1'))))),
        set('e2', minus(times(minus(V('px'), V('x2')), minus(V('y3'), V('y2'))), times(minus(V('py'), V('y2')), minus(V('x3'), V('x2'))))),
        set('e3', minus(times(minus(V('px'), V('x3')), minus(V('y1'), V('y3'))), times(minus(V('py'), V('y3')), minus(V('x1'), V('x3'))))),
        ifThen(or(and(ge(V('e1'), N(0)), and(ge(V('e2'), N(0)), ge(V('e3'), N(0)))),
          and(le(V('e1'), N(0)), and(le(V('e2'), N(0)), le(V('e3'), N(0))))), [
          set('idx', plus(times(V('py'), N(SW)), plus(V('px'), N(1)))),
          ifThen(gt(V('depth'), item('zbuf', V('idx'))), [replace('zbuf', V('idx'), V('depth'))]),
        ]),
      ];
      const triBody = [
        set('i1', item('t1', V('t'))), set('i2', item('t2', V('t'))), set('i3', item('t3', V('t'))),
        set('x1', item('sx', V('i1'))), set('y1', item('sy', V('i1'))),
        set('x2', item('sx', V('i2'))), set('y2', item('sy', V('i2'))),
        set('x3', item('sx', V('i3'))), set('y3', item('sy', V('i3'))),
        set('depth', divide(plus(plus(item('sinv', V('i1')), item('sinv', V('i2'))), item('sinv', V('i3'))), N(3))),
        set('minx', V('x1')), ifThen(d.lt(V('x2'), V('minx')), [set('minx', V('x2'))]), ifThen(d.lt(V('x3'), V('minx')), [set('minx', V('x3'))]),
        set('maxx', V('x1')), ifThen(gt(V('x2'), V('maxx')), [set('maxx', V('x2'))]), ifThen(gt(V('x3'), V('maxx')), [set('maxx', V('x3'))]),
        set('miny', V('y1')), ifThen(d.lt(V('y2'), V('miny')), [set('miny', V('y2'))]), ifThen(d.lt(V('y3'), V('miny')), [set('miny', V('y3'))]),
        set('maxy', V('y1')), ifThen(gt(V('y2'), V('maxy')), [set('maxy', V('y2'))]), ifThen(gt(V('y3'), V('maxy')), [set('maxy', V('y3'))]),
        set('minx', floor(V('minx'))), set('maxx', floor(V('maxx'))), set('miny', floor(V('miny'))), set('maxy', floor(V('maxy'))),
        ifThen(d.lt(V('minx'), N(0)), [set('minx', N(0))]), ifThen(gt(V('maxx'), N(SW - 1)), [set('maxx', N(SW - 1))]),
        ifThen(d.lt(V('miny'), N(0)), [set('miny', N(0))]), ifThen(gt(V('maxy'), N(SH - 1)), [set('maxy', N(SH - 1))]),
        set('px', V('minx')),
        repeat(plus(minus(V('maxx'), V('minx')), N(1)), [
          set('py', V('miny')),
          repeat(plus(minus(V('maxy'), V('miny')), N(1)), [...pixel, d.inc('py')]),
          d.inc('px'),
        ]),
      ];
      const angleBody = [
        set('ca', item('coss', V('a'))), set('sa', item('sins', V('a'))),
        set('i', N(1)), repeat(N(VX), [...projectI, d.inc('i')]),
        set('i', N(1)), repeat(N(SP), [replace('zbuf', V('i'), N(0)), d.inc('i')]),
        set('t', N(1)), repeat(N(tris.length), [...triBody, d.inc('t')]),
      ];
      body.push(set('a', N(1)), repeat(N(ANGLES.length), [...angleBody, d.inc('a')]));
      body.push(set('ans', N(0)), set('covered', N(0)), set('i', N(1)), repeat(N(SP), [
        ifThen(gt(item('zbuf', V('i')), N(0)), [
          d.inc('covered'),
          set('ans', mod(plus(times(V('ans'), N(31)), floor(plus(times(item('zbuf', V('i')), N(1000000)), N(0.5)))), N(MODH))),
        ]),
        d.inc('i'),
      ]), d.addL('answers', V('ans')), d.addL('answers', V('covered')));
      const proc = P.procedure('main', [], body, { warp: true, x: 40, y: 200 });
      P.flag([P.callProc(proc, [])]);
    },
    solve,
  };
}

// ---- 6. Ray tracing ----------------------------------------------------------------------------
function raytrace() {
  const W = 320, H = 200, MODH = 1000000007;
  const S = [
    [-1.7, 0.6, 3.2, 0.9], [0.2, -0.4, 2.4, 0.8], [1.8, 0.4, 3.4, 0.85],
    [-0.6, 1.4, 4.5, 0.7], [1.0, -1.1, 4.0, 0.7], [0.0, 0.3, 5.2, 1.0],
  ];
  const LX = -0.4082482904638631, LY = 0.816496580927726, LZ = -0.4082482904638631, OZ = -4;
  function solve() {
    let ans = 0, hits = 0;
    for (let iy = 0; iy < H; iy++) for (let ix = 0; ix < W; ix++) {
      const ox = (ix + 0.5 - W / 2) * 0.035, oy = -(iy + 0.5 - H / 2) * 0.035;
      let best = 1e9, bi = -1, btx = 0, bty = 0, btz = 0;
      for (let s = 0; s < S.length; s++) {
        const [cx, cy, cz, r] = S[s];
        const ocx = ox - cx, ocy = oy - cy, ocz = OZ - cz;
        const disc = r * r - ocx * ocx - ocy * ocy;
        if (disc > 0) {
          const t = -ocz - Math.sqrt(disc);
          if (t > 0 && t < best) { best = t; bi = s; btx = ocx; bty = ocy; btz = ocz; }
        }
      }
      let b = 0;
      if (bi >= 0) {
        hits++;
        const r = S[bi][3], nx = btx / r, ny = bty / r, nz = (btz + best) / r;
        let dot = nx * LX + ny * LY + nz * LZ;
        if (dot < 0) dot = 0;
        const shade = 0.08 + 0.92 * dot;
        b = Math.floor(shade * 255 + 0.5); if (b > 255) b = 255;
      }
      ans = (ans * 31 + b) % MODH;
    }
    return [ans, hits];
  }
  return {
    id: 'raytrace', title: 'Ray tracing spheres',
    build(P) {
      const d = dsl(P);
      const { set, V, item, replace, plus, minus, times, divide, mod, floor, sqrt, lt, gt, eq, and, ifThen, repeat } = d;
      for (const [n, arr] of [['cx', S.map(s => s[0])], ['cy', S.map(s => s[1])], ['cz', S.map(s => s[2])], ['rr', S.map(s => s[3])]]) P.list(n, arr);
      const body = [set('ans', N(0)), set('hits', N(0)), set('iy', N(0))];
      const inner = [
        set('ox', times(minus(plus(V('ix'), N(0.5)), N(W / 2)), N(0.035))),
        set('oy', times(minus(N(0), minus(plus(V('iy'), N(0.5)), N(H / 2))), N(0.035))),
        set('best', N(1000000000)), set('bi', N(0)), set('btx', N(0)), set('bty', N(0)), set('btz', N(0)),
        set('s', N(1)),
        repeat(N(S.length), [
          set('ocx', minus(V('ox'), item('cx', V('s')))), set('ocy', minus(V('oy'), item('cy', V('s')))),
          set('ocz', minus(N(OZ), item('cz', V('s')))),
          set('disc', minus(times(item('rr', V('s')), item('rr', V('s'))), plus(times(V('ocx'), V('ocx')), times(V('ocy'), V('ocy'))))),
          ifThen(gt(V('disc'), N(0)), [
            set('t', minus(times(V('ocz'), N(-1)), sqrt(V('disc')))),
            ifThen(and(gt(V('t'), N(0)), lt(V('t'), V('best'))), [
              set('best', V('t')), set('bi', V('s')), set('btx', V('ocx')), set('bty', V('ocy')), set('btz', V('ocz')),
            ]),
          ]),
          d.inc('s'),
        ]),
        set('b', N(0)),
        ifThen(gt(V('bi'), N(0)), [
          d.inc('hits'),
          set('rad', item('rr', V('bi'))),
          set('nx', divide(V('btx'), V('rad'))), set('ny', divide(V('bty'), V('rad'))),
          set('nz', divide(plus(V('btz'), V('best')), V('rad'))),
          set('dot', plus(plus(times(V('nx'), N(LX)), times(V('ny'), N(LY))), times(V('nz'), N(LZ)))),
          ifThen(lt(V('dot'), N(0)), [set('dot', N(0))]),
          set('shade', plus(N(0.08), times(N(0.92), V('dot')))),
          set('b', floor(plus(times(V('shade'), N(255)), N(0.5)))),
          ifThen(gt(V('b'), N(255)), [set('b', N(255))]),
        ]),
        set('ans', mod(plus(times(V('ans'), N(31)), V('b')), N(MODH))),
        d.inc('ix'),
      ];
      body.push(repeat(N(H), [set('ix', N(0)), repeat(N(W), inner), d.inc('iy')]));
      body.push(d.addL('answers', V('ans')), d.addL('answers', V('hits')));
      const proc = P.procedure('main', [], body, { warp: true, x: 40, y: 200 });
      P.flag([P.callProc(proc, [])]);
    },
    solve,
  };
}

// ---- 7. Lexer / expression evaluator -----------------------------------------------------------
function lexerSource() {
  let rng = 987654, out = [], ops = ['+', '-', '*', '/'];
  for (let e = 0; e < 6000; e++) {
    rng = lcg(rng); const a = rng % 90 + 1; rng = lcg(rng); const b = rng % 40 + 1;
    rng = lcg(rng); let o1 = ops[rng % 4]; rng = lcg(rng); let o2 = ops[rng % 4];
    rng = lcg(rng); const c = rng % 20 + 1; rng = lcg(rng); const form = rng % 3;
    // No division by a zero subtraction result: these expressions stay finite.
    if (o2 === '/' && o1 === '-') { if (form === 1) o1 = '+'; else if (form === 0) o1 = '+'; }
    if (form === 2 && o1 === '/' && o2 === '-') o2 = '+';
    if (form === 0) out.push(`${a}${o1}${b}${o2}${c}`);
    else if (form === 1) out.push(`(${a}${o1}${b})${o2}${c}`);
    else out.push(`${a}${o1}(${b}${o2}${c})`);
  }
  return out.join(';') + ';';
}
function lexer() {
  const src = lexerSource(), MODH = 1000000007, DIG = [...'0123456789'];
  function solve() {
    const vals = [], ops = [];
    let ans = 0, count = 0, num = 0, inNum = false;
    const apply = () => {
      const op = ops.pop(), b = vals.pop(), a = vals.pop();
      vals.push(op === '+' ? a + b : op === '-' ? a - b : op === '*' ? a * b : a / b);
    };
    for (const ch of src) {
      if ('0123456789'.includes(ch)) { num = num * 10 + DIG.indexOf(ch); inNum = true; }
      else {
        if (inNum) { vals.push(num); num = 0; inNum = false; }
        if (ch === '*' || ch === '/') {
          while (ops.length && ops[ops.length - 1] !== '(' && ops[ops.length - 1] !== '+' && ops[ops.length - 1] !== '-') apply();
          ops.push(ch);
        } else if (ch === '+' || ch === '-') {
          while (ops.length && ops[ops.length - 1] !== '(') apply();
          ops.push(ch);
        } else if (ch === '(') ops.push(ch);
        else if (ch === ')') { while (ops.length && ops[ops.length - 1] !== '(') apply(); ops.pop(); }
        else if (ch === ';') { while (ops.length) apply(); ans = smod(ans * 131 + Math.floor(vals[vals.length - 1] * 1000 + 0.5), MODH); vals.length = 0; count++; }
      }
    }
    return [ans, count];
  }
  return {
    id: 'lexer', title: 'Lexer and expression evaluator',
    build(P) {
      const d = dsl(P);
      const { set, V, item, replace, plus, minus, times, divide, mod, floor, eq, lt, gt, and, or, ifThen, ifElse, repeat, repeatUntil, lenL, addL, delL, clearL, letter, strlen, contains, itemNum, join } = d;
      P.list('digits', DIG);
      P.list('vals', []); P.list('ops', []);
      const topOp = () => item('ops', N('last'));
      const apply = () => [
        set('top', topOp()), delL('ops', N('last')),
        set('bb', item('vals', N('last'))), delL('vals', N('last')),
        set('aa', item('vals', N('last'))), delL('vals', N('last')),
        ifThen(eq(V('top'), S('+')), [addL('vals', plus(V('aa'), V('bb')))]),
        ifThen(eq(V('top'), S('-')), [addL('vals', minus(V('aa'), V('bb')))]),
        ifThen(eq(V('top'), S('*')), [addL('vals', times(V('aa'), V('bb')))]),
        ifThen(eq(V('top'), S('/')), [addL('vals', divide(V('aa'), V('bb')))]),
      ];
      const body = [
        set('src', S(src)),
        clearL('vals'), clearL('ops'),
        set('ans', N(0)), set('count', N(0)), set('num', N(0)), set('inNum', N(0)), set('pos', N(1)),
        repeat(strlen(V('src')), [
          set('ch', letter(V('pos'), V('src'))),
          ifElse(contains(S('0123456789'), V('ch')), [
            set('num', plus(times(V('num'), N(10)), plus(itemNum('digits', V('ch')), N(-1)))),
            set('inNum', N(1)),
          ], [
            ifThen(eq(V('inNum'), N(1)), [addL('vals', V('num')), set('num', N(0)), set('inNum', N(0))]),
            ifThen(or(eq(V('ch'), S('*')), eq(V('ch'), S('/'))), [
              set('go', N(1)),
              repeatUntil(or(eq(V('go'), N(0)), eq(lenL('ops'), N(0))), [
                ifThen(eq(lenL('ops'), N(0)), [set('go', N(0))]),
                ifThen(gt(lenL('ops'), N(0)), [
                  ifThen(eq(topOp(), S('(')), [set('go', N(0))]),
                  ifThen(or(eq(topOp(), S('+')), eq(topOp(), S('-'))), [set('go', N(0))]),
                  ifThen(eq(V('go'), N(1)), apply()),
                ]),
              ]),
              addL('ops', V('ch')),
            ]),
            ifThen(or(eq(V('ch'), S('+')), eq(V('ch'), S('-'))), [
              set('go', N(1)),
              repeatUntil(or(eq(V('go'), N(0)), eq(lenL('ops'), N(0))), [
                ifThen(eq(lenL('ops'), N(0)), [set('go', N(0))]),
                ifThen(gt(lenL('ops'), N(0)), [
                  ifThen(eq(topOp(), S('(')), [set('go', N(0))]),
                  ifThen(eq(V('go'), N(1)), apply()),
                ]),
              ]),
              addL('ops', V('ch')),
            ]),
            ifThen(eq(V('ch'), S('(')), [addL('ops', V('ch'))]),
            ifThen(eq(V('ch'), S(')')), [
              set('go', N(1)),
              repeatUntil(or(eq(V('go'), N(0)), eq(lenL('ops'), N(0))), [
                ifThen(eq(lenL('ops'), N(0)), [set('go', N(0))]),
                ifThen(gt(lenL('ops'), N(0)), [ifThen(eq(topOp(), S('(')), [set('go', N(0))])]),
                ifThen(eq(V('go'), N(1)), apply()),
              ]),
              ifThen(gt(lenL('ops'), N(0)), [delL('ops', N('last'))]),
            ]),
            ifThen(eq(V('ch'), S(';')), [
              set('go', N(1)),
              repeatUntil(or(eq(V('go'), N(0)), eq(lenL('ops'), N(0))), [
                ifThen(eq(lenL('ops'), N(0)), [set('go', N(0))]),
                ifThen(gt(lenL('ops'), N(0)), apply()),
              ]),
              set('ans', mod(plus(times(V('ans'), N(131)), floor(plus(times(item('vals', N(1)), N(1000)), N(0.5)))), N(MODH))),
              clearL('vals'), d.inc('count'),
            ]),
          ]),
          d.inc('pos'),
        ]),
        addL('answers', V('ans')), addL('answers', V('count')),
      ];
      const proc = P.procedure('main', [], body, { warp: true, x: 40, y: 200 });
      P.flag([P.callProc(proc, [])]);
    },
    solve,
  };
}

// ---- 8. Text processing ------------------------------------------------------------------------
function textRun() {
  const ALPHA = 'abcdefghijklmnopqrstuvwxyz.,-';
  let rng = 24680, T = '';
  for (let i = 0; i < 2000; i++) {
    rng = lcg(rng); const ch = ALPHA[rng % ALPHA.length];
    rng = lcg(rng); const n = 1 + (rng % 12);
    T += ch.repeat(n);
  }
  const MODH = 1000000007;
  function solve() {
    const runs = [], codes = [];
    for (let p = 0; p < T.length;) {
      const ch = T[p]; let cnt = 1, q = p + 1;
      while (q < T.length && T[q] === ch) { cnt++; q++; }
      runs.push(cnt); codes.push(ch); p = q;
    }
    let out = '';
    for (let i = 0; i < runs.length; i++) for (let k = 0; k < runs[i]; k++) out += codes[i];
    let ans = 0;
    for (const ch of out) ans = (ans * 131 + ALPHA.indexOf(ch.toLowerCase()) + 1) % MODH;
    return [runs.length, out.length, ans, out === T ? 1 : 0];
  }
  return {
    id: 'text', title: 'Run-length encode / decode text',
    build(P) {
      const d = dsl(P);
      const { set, V, item, plus, times, mod, eq, gt, lt, ifThen, ifElse, repeat, repeatUntil, lenL, addL, letter, strlen, itemNum, join } = d;
      P.variable('src', T);
      P.list('alphabet', [...ALPHA]);
      P.list('runs', []); P.list('codes', []);
      const body = [
        set('pos', N(1)),
        repeatUntil(gt(V('pos'), strlen(V('src'))), [
          set('ch', letter(V('pos'), V('src'))),
          set('cnt', N(1)), set('next', plus(V('pos'), N(1))), set('run', N(0)),
          repeatUntil(eq(V('run'), N(1)), [
            ifThen(gt(V('next'), strlen(V('src'))), [set('run', N(1))]),
            ifThen(lt(V('next'), plus(strlen(V('src')), N(1))), [
              ifElse(eq(letter(V('next'), V('src')), V('ch')), [d.inc('cnt'), d.inc('next')], [set('run', N(1))]),
            ]),
          ]),
          addL('runs', V('cnt')), addL('codes', V('ch')), set('pos', V('next')),
        ]),
        set('out', S('')), set('i', N(1)),
        repeat(lenL('runs'), [
          set('cnt', item('runs', V('i'))), set('ch', item('codes', V('i'))),
          repeat(V('cnt'), [set('out', join(V('out'), V('ch')))]),
          d.inc('i'),
        ]),
        set('ans', N(0)), set('pos', N(1)),
        repeat(strlen(V('out')), [
          set('ch', letter(V('pos'), V('out'))),
          set('ans', mod(plus(times(V('ans'), N(131)), itemNum('alphabet', V('ch'))), N(MODH))),
          d.inc('pos'),
        ]),
        addL('answers', lenL('runs')), addL('answers', strlen(V('out'))), addL('answers', V('ans')),
        addL('answers', d.eq(V('out'), V('src'))),
      ];
      const proc = P.procedure('main', [], body, { warp: true, x: 40, y: 200 });
      P.flag([P.callProc(proc, [])]);
    },
    solve,
  };
}

// ---- 9. Binary heap ----------------------------------------------------------------------------
function heap() {
  const INS = 15000, CAP = 4000, MODH = 1000000007;
  function solve() {
    const h = [0]; let rng = 1234567, ans = 0, popped = 0;
    const push = v => {
      h.push(v); let i = h.length - 1;
      while (i > 1 && h[Math.floor(i / 2)] > h[i]) { const t = h[Math.floor(i / 2)]; h[Math.floor(i / 2)] = h[i]; h[i] = t; i = Math.floor(i / 2); }
    };
    const pop = () => {
      const root = h[1], last = h.pop();
      if (h.length > 1) {
        h[1] = last; let i = 1;
        while (true) {
          const l = i * 2, r = l + 1; let s = i;
          if (l < h.length && h[l] < h[s]) s = l;
          if (r < h.length && h[r] < h[s]) s = r;
          if (s === i) break;
          const t = h[s]; h[s] = h[i]; h[i] = t; i = s;
        }
      }
      return root;
    };
    for (let k = 0; k < INS; k++) {
      rng = lcg(rng); push(rng % 100000);
      if (h.length - 1 > CAP) { const r = pop(); ans = (ans * 131 + r) % MODH; popped++; }
    }
    while (h.length > 1) { const r = pop(); ans = (ans * 131 + r) % MODH; popped++; }
    return [ans, popped];
  }
  return {
    id: 'heap', title: 'Binary min-heap',
    build(P) {
      const d = dsl(P);
      const { set, V, item, replace, plus, minus, times, mod, floor, eq, lt, gt, and, or, ifThen, ifElse, repeat, repeatUntil, lenL, addL, delL } = d;
      P.list('heap', []);
      const popCode = () => [
        set('root', item('heap', N(1))), set('last', item('heap', N('last'))), delL('heap', N('last')),
        ifThen(gt(lenL('heap'), N(0)), [
          replace('heap', N(1), V('last')),
          set('hi', N(1)), set('hd', N(0)),
          repeatUntil(eq(V('hd'), N(1)), [
            set('hl', times(V('hi'), N(2))), set('hr', plus(V('hl'), N(1))), set('hs', V('hi')), set('hlen', lenL('heap')),
            ifThen(lt(V('hl'), plus(V('hlen'), N(1))), [ifThen(lt(item('heap', V('hl')), item('heap', V('hs'))), [set('hs', V('hl'))])]),
            ifThen(lt(V('hr'), plus(V('hlen'), N(1))), [ifThen(lt(item('heap', V('hr')), item('heap', V('hs'))), [set('hs', V('hr'))])]),
            ifElse(eq(V('hs'), V('hi')), [set('hd', N(1))], [
              set('tmp', item('heap', V('hi'))), replace('heap', V('hi'), item('heap', V('hs'))), replace('heap', V('hs'), V('tmp')),
              set('hi', V('hs')),
            ]),
          ]),
        ]),
        set('ans', mod(plus(times(V('ans'), N(131)), V('root')), N(MODH))), d.inc('popped'),
      ];
      const body = [set('rng', N(1234567)), set('ans', N(0)), set('popped', N(0))];
      body.push(repeat(N(INS), [
        set('rng', mod(times(V('rng'), N(16807)), N(2147483647))),
        set('val', mod(V('rng'), N(100000))),
        addL('heap', V('val')), set('hi', lenL('heap')), set('hd', N(0)),
        repeatUntil(eq(V('hd'), N(1)), [
          ifThen(lt(V('hi'), N(2)), [set('hd', N(1))]),
          ifThen(gt(V('hi'), N(1)), [
            set('hp', floor(times(V('hi'), N(0.5)))),
            ifElse(gt(item('heap', V('hp')), item('heap', V('hi'))), [
              set('tmp', item('heap', V('hp'))), replace('heap', V('hp'), item('heap', V('hi'))), replace('heap', V('hi'), V('tmp')),
              set('hi', V('hp')),
            ], [set('hd', N(1))]),
          ]),
        ]),
        ifThen(gt(lenL('heap'), N(CAP)), popCode()),
      ]));
      body.push(repeatUntil(lt(lenL('heap'), N(1)), popCode()));
      body.push(addL('answers', V('ans')), addL('answers', V('popped')));
      const proc = P.procedure('main', [], body, { warp: true, x: 40, y: 200 });
      P.flag([P.callProc(proc, [])]);
    },
    solve,
  };
}

// ---- 10. Circular queue ------------------------------------------------------------------------
function ring() {
  const CAP = 4096, TICKS = 240000, MODH = 1000000007;
  function solve() {
    const ring = new Array(CAP).fill(0);
    let head = 1, tail = 0, count = 0, rng = 7654321, ans = 0, completed = 0, dropped = 0;
    for (let tick = 0; tick < TICKS; tick++) {
      rng = lcg(rng);
      if (rng % 3 !== 0) {
        const w = ((rng * 16807) % 2147483647) % 7 + 1;
        if (count < CAP) { tail = (tail % CAP) + 1; ring[tail - 1] = w; count++; } else dropped++;
      }
      let cap = 3;
      while (cap > 0 && count > 0) {
        const work = ring[head - 1];
        if (work <= cap) { cap -= work; head = (head % CAP) + 1; count--; ans = (ans * 131 + tick + 1) % MODH; completed++; }
        else { ring[head - 1] = work - cap; cap = 0; }
      }
    }
    return [completed, dropped, ans, count];
  }
  return {
    id: 'ring', title: 'Circular queue server',
    build(P) {
      const d = dsl(P);
      const { set, V, item, replace, plus, minus, times, mod, floor, eq, lt, gt, and, or, ifThen, ifElse, repeat, repeatUntil, lenL } = d;
      P.list('ring', new Array(CAP).fill(0));
      const serveStep = () => [
        set('work', item('ring', V('head'))),
        ifElse(lt(V('work'), plus(V('cap'), N(1))), [
          set('cap', minus(V('cap'), V('work'))),
          set('head', plus(mod(V('head'), N(CAP)), N(1))), d.dec('count'),
          set('ans', mod(plus(times(V('ans'), N(131)), V('tick')), N(MODH))), d.inc('completed'),
        ], [
          replace('ring', V('head'), minus(V('work'), V('cap'))), set('cap', N(0)),
        ]),
      ];
      const body = [
        set('head', N(1)), set('tail', N(0)), set('count', N(0)), set('rng', N(7654321)),
        set('ans', N(0)), set('completed', N(0)), set('dropped', N(0)), set('tick', N(1)),
        repeat(N(TICKS), [
          set('rng', mod(times(V('rng'), N(16807)), N(2147483647))),
          ifThen(mod(V('rng'), N(3)), [
            set('w', plus(mod(mod(times(V('rng'), N(16807)), N(2147483647)), N(7)), N(1))),
            ifElse(lt(V('count'), N(CAP)), [
              set('tail', plus(mod(V('tail'), N(CAP)), N(1))),
              replace('ring', V('tail'), V('w')), d.inc('count'),
            ], [d.inc('dropped')]),
          ]),
          set('cap', N(3)),
          repeatUntil(or(eq(V('cap'), N(0)), eq(V('count'), N(0))), serveStep()),
          d.inc('tick'),
        ]),
        d.addL('answers', V('completed')), d.addL('answers', V('dropped')), d.addL('answers', V('ans')), d.addL('answers', V('count')),
      ];
      const proc = P.procedure('main', [], body, { warp: true, x: 40, y: 200 });
      P.flag([P.callProc(proc, [])]);
    },
    solve,
  };
}

// ---- 11. Merge sort ----------------------------------------------------------------------------
function sort() {
  const COUNT = 16384, MODH = 1000000007;
  const initial = (() => { const a = []; let rng = 24681357; for (let i = 0; i < COUNT; i++) { rng = lcg(rng); a.push(rng % 1000000); } return a; })();
  function solve() {
    let src = initial.slice(), dst = new Array(COUNT).fill(0);
    for (let width = 1; width < COUNT; width *= 2) {
      for (let left = 0; left < COUNT; left += 2 * width) {
        const mid = Math.min(left + width - 1, COUNT - 1), right = Math.min(left + 2 * width - 1, COUNT - 1);
        let i = left, j = mid + 1, k = left;
        while (i <= mid && j <= right) { if (src[i] <= src[j]) dst[k++] = src[i++]; else dst[k++] = src[j++]; }
        while (i <= mid) dst[k++] = src[i++];
        while (j <= right) dst[k++] = src[j++];
      }
      [src, dst] = [dst, src];
    }
    let ans = 0;
    for (const x of src) ans = (ans * 31 + x) % MODH;
    return [ans];
  }
  return {
    id: 'sort', title: 'Bottom-up merge sort',
    build(P) {
      const d = dsl(P);
      const { set, V, item, replace, plus, minus, times, mod, floor, lt, gt, eq, and, or, ifThen, ifElse, repeat, repeatUntil, lenL, addL } = d;
      P.list('src', []); P.list('dst', []);
      const body = [set('rng', N(24681357)), set('i', N(0))];
      body.push(repeat(N(COUNT), [
        set('rng', mod(times(V('rng'), N(16807)), N(2147483647))), addL('src', mod(V('rng'), N(1000000))), d.inc('i'),
      ]));
      body.push(set('i', N(1)), repeat(N(COUNT), [addL('dst', N(0)), d.inc('i')]));
      body.push(set('width', N(1)));
      body.push(repeatUntil(gt(V('width'), N(COUNT - 1)), [
        set('left', N(1)),
        repeatUntil(gt(V('left'), N(COUNT)), [
          set('mid', plus(V('left'), minus(V('width'), N(1)))), ifThen(gt(V('mid'), N(COUNT)), [set('mid', N(COUNT))]),
          set('right', plus(V('left'), minus(times(V('width'), N(2)), N(1)))), ifThen(gt(V('right'), N(COUNT)), [set('right', N(COUNT))]),
          set('i', V('left')), set('j', plus(V('mid'), N(1))), set('k', V('left')),
          set('mg', N(0)),
          repeatUntil(eq(V('mg'), N(1)), [
            ifThen(gt(V('i'), V('mid')), [set('mg', N(1))]),
            ifThen(gt(V('j'), V('right')), [set('mg', N(1))]),
            ifThen(eq(V('mg'), N(0)), [
              ifElse(lt(item('src', V('j')), item('src', V('i'))), [
                replace('dst', V('k'), item('src', V('j'))), d.inc('j'),
              ], [
                replace('dst', V('k'), item('src', V('i'))), d.inc('i'),
              ]),
              d.inc('k'),
            ]),
          ]),
          set('mg', N(0)),
          repeatUntil(eq(V('mg'), N(1)), [
            ifThen(gt(V('i'), V('mid')), [set('mg', N(1))]),
            ifThen(eq(V('mg'), N(0)), [replace('dst', V('k'), item('src', V('i'))), d.inc('i'), d.inc('k')]),
          ]),
          set('mg', N(0)),
          repeatUntil(eq(V('mg'), N(1)), [
            ifThen(gt(V('j'), V('right')), [set('mg', N(1))]),
            ifThen(eq(V('mg'), N(0)), [replace('dst', V('k'), item('src', V('j'))), d.inc('j'), d.inc('k')]),
          ]),
          set('left', plus(V('left'), times(V('width'), N(2)))),
        ]),
        set('i', N(1)),
        repeat(N(COUNT), [replace('src', V('i'), item('dst', V('i'))), d.inc('i')]),
        set('width', times(V('width'), N(2))),
      ]));
      body.push(set('ans', N(0)), set('i', N(1)), repeat(N(COUNT), [
        set('ans', mod(plus(times(V('ans'), N(31)), item('src', V('i'))), N(MODH))), d.inc('i'),
      ]), addL('answers', V('ans')));
      const proc = P.procedure('main', [], body, { warp: true, x: 40, y: 200 });
      P.flag([P.callProc(proc, [])]);
    },
    solve,
  };
}

// ---- 12. Big integers --------------------------------------------------------------------------
function bignum() {
  const K = 2200, MODH = 1000000007, BASE = 10000, MAXLIMBS = 2200;
  function solve() {
    const d = new Array(MAXLIMBS).fill(0); d[0] = 1; let len = 1;
    for (let k = 2; k <= K; k++) {
      let carry = 0;
      for (let i = 0; i < len; i++) { const cur = d[i] * k + carry; d[i] = cur % BASE; carry = Math.floor(cur / BASE); }
      while (carry > 0) { d[len] = carry % BASE; carry = Math.floor(carry / BASE); len++; }
    }
    let ans = 0;
    for (let i = 0; i < len; i++) ans = (ans * 131 + d[i]) % MODH;
    return [len, ans, d[len - 1]];
  }
  return {
    id: 'bignum', title: 'Big integer factorial',
    build(P) {
      const d = dsl(P);
      const { set, V, item, replace, plus, minus, times, mod, floor, eq, lt, gt, ifThen, repeat, repeatUntil, addL } = d;
      P.list('digits', new Array(MAXLIMBS).fill(0));
      const body = [
        replace('digits', N(1), N(1)), set('len', N(1)), set('k', N(2)),
        repeatUntil(gt(V('k'), N(K)), [
          set('carry', N(0)), set('i', N(1)),
          repeat(V('len'), [
            set('cur', plus(times(item('digits', V('i')), V('k')), V('carry'))),
            replace('digits', V('i'), mod(V('cur'), N(BASE))),
            set('carry', floor(d.divide(V('cur'), N(BASE)))), d.inc('i'),
          ]),
          repeatUntil(eq(V('carry'), N(0)), [
            d.inc('len'), replace('digits', V('len'), mod(V('carry'), N(BASE))),
            set('carry', floor(d.divide(V('carry'), N(BASE)))),
          ]),
          d.inc('k'),
        ]),
        set('ans', N(0)), set('i', N(1)),
        repeat(V('len'), [
          set('ans', mod(plus(times(V('ans'), N(131)), item('digits', V('i'))), N(MODH))), d.inc('i'),
        ]),
        addL('answers', V('len')), addL('answers', V('ans')), addL('answers', item('digits', V('len'))),
      ];
      const proc = P.procedure('main', [], body, { warp: true, x: 40, y: 200 });
      P.flag([P.callProc(proc, [])]);
    },
    solve,
  };
}

// ---- 13. Matrix multiplication -----------------------------------------------------------------
function matmul() {
  const D = 90, SIZE = D * D, MODH = 1000000007;
  function solve() {
    const A = [], B = [], C = new Array(SIZE).fill(0); let rng = 1357911;
    for (let i = 0; i < SIZE; i++) { rng = lcg(rng); A.push(rng % 100); rng = lcg(rng); B.push(rng % 100); }
    for (let i = 0; i < D; i++) for (let k = 0; k < D; k++) {
      const a = A[i * D + k];
      for (let j = 0; j < D; j++) C[i * D + j] = (C[i * D + j] + a * B[k * D + j]) % 1e9;
    }
    let ans = 0;
    for (const x of C) ans = (ans * 131 + x) % MODH;
    return [ans];
  }
  return {
    id: 'matmul', title: 'Matrix multiplication',
    build(P) {
      const d = dsl(P);
      const { set, V, item, replace, plus, minus, times, mod, floor, eq, lt, gt, ifThen, repeat, addL } = d;
      P.list('A', []); P.list('B', []); P.list('C', []);
      const body = [set('rng', N(1357911)), set('i', N(0))];
      body.push(repeat(N(SIZE), [
        set('rng', mod(times(V('rng'), N(16807)), N(2147483647))), addL('A', mod(V('rng'), N(100))),
        set('rng', mod(times(V('rng'), N(16807)), N(2147483647))), addL('B', mod(V('rng'), N(100))),
        addL('C', N(0)), d.inc('i'),
      ]));
      body.push(set('i', N(0)), repeat(N(D), [
        set('k', N(0)), repeat(N(D), [
          set('a', item('A', plus(times(V('i'), N(D)), plus(V('k'), N(1))))),
          set('j', N(0)), repeat(N(D), [
            set('idx', plus(times(V('i'), N(D)), plus(V('j'), N(1)))),
            replace('C', V('idx'), mod(plus(item('C', V('idx')), times(V('a'), item('B', plus(times(V('k'), N(D)), plus(V('j'), N(1)))))), N(1e9))),
            d.inc('j'),
          ]),
          d.inc('k'),
        ]),
        d.inc('i'),
      ]));
      body.push(set('ans', N(0)), set('i', N(1)), repeat(N(SIZE), [
        set('ans', mod(plus(times(V('ans'), N(131)), item('C', V('i'))), N(MODH))), d.inc('i'),
      ]), addL('answers', V('ans')));
      const proc = P.procedure('main', [], body, { warp: true, x: 40, y: 200 });
      P.flag([P.callProc(proc, [])]);
    },
    solve,
  };
}


// ---- 14. Compile-time arithmetic loop ------------------------------------------------------------
function foldArith() {
  const ITER = 8000, MODH = 1000003;
  function solve() {
    let x = 1, acc = 0;
    for (let i = 1; i <= ITER; i++) {
      x = (x * 31 + i) % MODH;
      acc += Math.floor(x / 3) + Math.round(x / 7) + Math.abs(17 - (i % 53));
    }
    return [acc];
  }
  return {
    id: 'foldarith', title: 'Constant arithmetic repeat',
    build(P) {
      const d = dsl(P);
      const { set, V, plus, times, mod, floor, abs, repeat, addL } = d;
      const round = a => d.E('operator_round', { NUM: a });
      const body = [
        set('i', N(0)), set('x', N(1)), set('acc', N(0)),
        repeat(N(ITER), [
          d.inc('i'),
          set('x', mod(plus(times(V('x'), N(31)), V('i')), N(MODH))),
          set('acc', plus(V('acc'), plus(plus(floor(d.divide(V('x'), N(3))), round(d.divide(V('x'), N(7)))), abs(d.minus(N(17), mod(V('i'), N(53))))))),
        ]),
        addL('answers', V('acc')),
      ];
      const proc = P.procedure('main', [], body, { warp: true, x: 40, y: 200 });
      P.flag([P.callProc(proc, [])]);
    },
    solve,
  };
}

// ---- 15. Compile-time repeat-until ---------------------------------------------------------------
function foldCollatz() {
  const OUTER = 250;
  function solve() {
    let acc = 0;
    for (let i = 1; i <= OUTER; i++) {
      let n = i;
      while (n !== 1) {
        n = n % 2 === 0 ? n / 2 : n * 3 + 1;
        acc++;
      }
    }
    return [acc];
  }
  return {
    id: 'foldcollatz', title: 'Constant repeat-until Collatz',
    build(P) {
      const d = dsl(P);
      const { set, V, plus, times, divide, mod, eq, ifElse, repeat, repeatUntil, addL } = d;
      const body = [
        set('i', N(0)), set('acc', N(0)),
        repeat(N(OUTER), [
          d.inc('i'),
          set('n', V('i')),
          repeatUntil(eq(V('n'), N(1)), [
            ifElse(eq(mod(V('n'), N(2)), N(0)), [
              set('n', divide(V('n'), N(2))),
            ], [
              set('n', plus(times(V('n'), N(3)), N(1))),
            ]),
            d.inc('acc'),
          ]),
        ]),
        addL('answers', V('acc')),
      ];
      const proc = P.procedure('main', [], body, { warp: true, x: 40, y: 200 });
      P.flag([P.callProc(proc, [])]);
    },
    solve,
  };
}


// ---- 16. Runtime-count linear addition ------------------------------------------------------------
function closedSum() {
  const OUTER = 650, MODH = 1000003;
  function solve() {
    let acc = 0;
    for (let i = 0; i < OUTER; i++) {
      const x0 = i % 17;
      const n = 2200 + (i % 761);
      const step = 3 + (i % 7);
      acc = smod(acc + x0 + n * step, MODH);
    }
    return [acc];
  }
  return {
    id: 'closedsum', title: 'Runtime-count linear sum',
    build(P) {
      const d = dsl(P);
      const { set, V, plus, mod, repeat, addL } = d;
      P.variable('reps', OUTER);
      const body = [
        set('i', N(0)), set('acc', N(0)),
        repeat(V('reps'), [
          set('x', mod(V('i'), N(17))),
          set('n', plus(N(2200), mod(V('i'), N(761)))),
          set('step', plus(N(3), mod(V('i'), N(7)))),
          repeat(V('n'), [d.chg('x', V('step'))]),
          set('acc', mod(plus(V('acc'), V('x')), N(MODH))),
          d.inc('i'),
        ]),
        addL('answers', V('acc')),
      ];
      const proc = P.procedure('main', [], body, { warp: true, x: 40, y: 200 });
      P.flag([P.callProc(proc, [])]);
    },
    solve,
  };
}

// ---- 17. Runtime-count linear subtraction ----------------------------------------------------------
function closedDiff() {
  const OUTER = 420, MODH = 1000003;
  function solve() {
    let acc = 0;
    for (let i = 0; i < OUTER; i++) {
      const x0 = 5000 + (i % 31);
      const n = 1400 + (i % 613);
      const step = 1 + (i % 11);
      acc = smod(acc + (x0 - n * step) + n, MODH);
    }
    return [acc];
  }
  return {
    id: 'closeddiff', title: 'Runtime-count linear difference',
    build(P) {
      const d = dsl(P);
      const { set, V, plus, mod, repeat, addL } = d;
      P.variable('reps', OUTER);
      const body = [
        set('i', N(0)), set('acc', N(0)),
        repeat(V('reps'), [
          set('x', plus(N(5000), mod(V('i'), N(31)))),
          set('n', plus(N(1400), mod(V('i'), N(613)))),
          set('step', plus(N(1), mod(V('i'), N(11)))),
          repeat(V('n'), [set('x', d.minus(V('x'), V('step')))]),
          set('acc', mod(plus(plus(V('acc'), V('x')), V('n')), N(MODH))),
          d.inc('i'),
        ]),
        addL('answers', V('acc')),
      ];
      const proc = P.procedure('main', [], body, { warp: true, x: 40, y: 200 });
      P.flag([P.callProc(proc, [])]);
    },
    solve,
  };
}

export const problems = [chip8(), fluid(), astar(), nbody(), raster(), raytrace(), lexer(), textRun(), heap(), ring(), sort(), bignum(), matmul(), foldArith(), foldCollatz(), closedSum(), closedDiff()];

if (process.argv[1] && import.meta.url === new URL('file://' + resolve(process.argv[1])).href) {
  const opt = {}, names = [];
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') opt.out = argv[++i]; else names.push(argv[i]);
  }
  const out = resolve(opt.out ?? 'corpus/own');
  mkdirSync(out, { recursive: true });
  const meta = [];
  for (const p of problems) {
    if (names.length && !names.includes(p.id)) continue;
    const dir = join(out, p.id);
    const P = new ProjectBuilder(p.id);
    p.build(P);
    P.write(dir);
    const expected = p.solve();
    writeFileSync(join(dir, 'expected.json'), JSON.stringify({ id: p.id, title: p.title, expected }));
    meta.push({ id: p.id, title: p.title, expected });
    console.log(`${p.id}\t${p.title}\texpected ${JSON.stringify(expected)}`);
  }
  writeFileSync(join(out, 'manifest.json'), JSON.stringify(meta, null, 1));
}
