// Targeted parity tests for integer modulo, pure list reads, conditional list writes,
// local i32 CSE, copy loops, sliding swap loops, filtered strided-fill loops, and
// shared bounds checks.
// Each fast path is tested alongside inputs that must miss it, against the real Scratch oracle.
import assert from 'node:assert/strict';

const norm = v => Array.isArray(v)
  ? v.map(norm)
  : typeof v === 'string' && v !== 'NaN' && String(Number(v)) === v ? Number(v) : v;

function sameValue(a, b) {
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((x, i) => sameValue(x, b[i]));
  }
  if (typeof a === 'number' && typeof b === 'number') {
    if (Number.isNaN(a) && Number.isNaN(b)) return true;
    return Object.is(a, b);
  }
  return a === b;
}

function makeBuilder(vars, lists) {
  const blocks = {};
  let nextId = 0;
  const B = (opcode, inputs = {}, fields = {}, extra = {}) => {
    const id = 'p' + nextId++;
    blocks[id] = { opcode, inputs, fields, parent: null, next: null, shadow: false, topLevel: false, ...extra };
    return id;
  };
  const chain = (...ids) => {
    const flat = ids.flat().filter(Boolean);
    for (let i = 1; i < flat.length; i++) {
      let tail = flat[i - 1];
      while (blocks[tail].next) tail = blocks[tail].next;
      blocks[tail].next = flat[i];
      blocks[flat[i]].parent = tail;
    }
    return flat[0] ?? null;
  };
  const num = x => [1, [4, String(x)]];
  const str = x => [1, [10, String(x)]];
  const v = name => [3, [12, name, 'id_' + name], [10, '']];
  const R = (opcode, inputs = {}, fields = {}) => [3, B(opcode, inputs, fields), [10, '']];
  const C = (opcode, inputs = {}, fields = {}) => [2, B(opcode, inputs, fields)];
  const op = (name, a, b) => R('operator_' + name, { NUM1: a, NUM2: b });
  const cmp = (name, a, b) => C('operator_' + name, { OPERAND1: a, OPERAND2: b });
  const not = a => C('operator_not', { OPERAND: a });
  const and = (a, b) => C('operator_and', { OPERAND1: a, OPERAND2: b });
  const or = (a, b) => C('operator_or', { OPERAND1: a, OPERAND2: b });
  const lf = name => ({ LIST: [name, 'id_' + name] });
  const vf = name => ({ VARIABLE: [name, 'id_' + name] });
  const item = (list, idx) => R('data_itemoflist', { INDEX: idx }, lf(list));
  const find = (list, val) => R('data_itemnumoflist', { ITEM: val }, lf(list));
  const set = (name, val) => B('data_setvariableto', { VALUE: val }, vf(name));
  const add = (name, val) => B('data_changevariableby', { VALUE: val }, vf(name));
  const push = (list, val) => B('data_addtolist', { ITEM: val }, lf(list));
  const rep = (list, idx, val) => B('data_replaceitemoflist', { INDEX: idx, ITEM: val }, lf(list));
  const delAll = list => B('data_deletealloflist', {}, lf(list));
  const if_ = (cond, body) => B('control_if', { CONDITION: cond, SUBSTACK: [2, chain(body)] });
  const ifelse = (cond, a, b) => B('control_if_else', { CONDITION: cond, SUBSTACK: [2, chain(a)], SUBSTACK2: [2, chain(b)] });
  const repeat = (times, body) => B('control_repeat', { TIMES: times, SUBSTACK: [2, chain(body)] });
  const until = (cond, body) => B('control_repeat_until', { CONDITION: cond, SUBSTACK: [2, chain(body)] });
  const while_ = (cond, body) => B('control_while', { CONDITION: cond, SUBSTACK: [2, chain(body)] });
  const defProc = (name, body, warp = true) => {
    const mutation = { tagName: 'mutation', children: [], proccode: name, argumentids: '[]', argumentnames: '[]', argumentdefaults: '[]', warp: String(warp) };
    const proto = B('procedures_prototype', {}, {}, { shadow: true, mutation });
    const def = B('procedures_definition', { custom_block: [1, proto] }, {}, { topLevel: true });
    blocks[proto].parent = def;
    chain(def, body);
    return () => B('procedures_call', {}, {}, { mutation: { tagName: 'mutation', children: [], proccode: name, argumentids: '[]', warp: String(warp) } });
  };
  const build = body => {
    const run = defProc('run', body, true);
    const flag = B('event_whenflagclicked', {}, {}, { topLevel: true });
    chain(flag, run());
    return {
      targets: [{
        isStage: true, name: 'Stage',
        variables: Object.fromEntries(Object.entries(vars).map(([k, val]) => ['id_' + k, [k, val]])),
        lists: Object.fromEntries(Object.entries(lists).map(([k, val]) => ['id_' + k, [k, val]])),
        broadcasts: {}, blocks, comments: {}, currentCostume: 0,
        costumes: [{ name: 'c', assetId: 'cd21514d0531fdffb22204e0ec5ed84a', md5ext: 'cd21514d0531fdffb22204e0ec5ed84a.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0 }],
        sounds: [], volume: 100, layerOrder: 0, tempo: 60,
      }],
      monitors: [], extensions: [], meta: { semver: '3.0.0', vm: '0.2.0', agent: '' },
    };
  };
  return { B, chain, num, str, v, R, C, op, cmp, not, and, or, item, find, set, add, push, rep, delAll, if_, ifelse, repeat, until, while_, defProc, build };
}

function moduloAndIcseProject() {
  const b = makeBuilder(
    { seed: 12345, big: 100000000, i: 0, x: 0, y: 0, dx: 0, dy: 0, acc: 0, m1: 0, m2: 0, m3: 0, m4: 0, m5: 0, m6: 0, m7: 0, m8: 0, c1: 0, c2: 0, sc: 0 },
    { L: Array.from({ length: 36 }, (_, k) => (k * 7 + 1) % 5), out: [] }
  );
  const { op, cmp, not, and, or, v, num, str, item, set, add, push, rep, if_, repeat } = b;
  const negZero = op('multiply', num(-1), num(0));
  const nanVal = op('divide', num(0), num(0));
  return b.build([
    // Wide nonneg modulo recurrence (i64.rem_u / Mersenne fast path, including exact t == k boundary)
    set('seed', num(12345)),
    repeat(num(40), [
      set('seed', op('mod', op('multiply', v('seed'), num(16807)), num(2147483647))),
      push('out', op('mod', v('seed'), num(1000))),
    ]),
    // Exact boundaries where (x & k) + (x >> 31) is k - 1 (seed = k - 1) and k (seed = k)
    set('seed', num(2147483646)),
    repeat(num(3), [
      set('seed', op('mod', op('multiply', v('seed'), num(16807)), num(2147483647))),
      push('out', v('seed')),
    ]),
    set('seed', num(2147483647)),
    repeat(num(3), [
      set('seed', op('mod', op('multiply', v('seed'), num(16807)), num(2147483647))),
      push('out', v('seed')),
    ]),
    // Product exceeding 2^52 (must miss wide_nonneg_bounds and match f64 mod)
    set('big', num(100000000)),
    repeat(num(5), [
      set('big', op('mod', op('multiply', v('big'), num(100000007)), num(2147483647))),
      push('out', v('big')),
    ]),
    // Edge divisors & dividends: negative, zero, fractional, -0, NaN
    set('m1', op('mod', num(-7), num(5))),
    set('m2', op('mod', num(7), num(-5))),
    set('m3', op('mod', num(-7), num(-5))),
    set('m4', op('mod', num(5), num(0))),
    set('m5', op('mod', num(5.5), num(2))),
    set('m6', op('mod', num(5), num(1.5))),
    set('m7', op('divide', num(1), op('mod', negZero, num(5)))),
    set('m8', op('mod', nanVal, num(5))),
    // Bounded modulo boundaries + stencil unroll (const_cond + linear_var + icse)
    set('acc', num(0)),
    set('y', num(0)),
    repeat(num(6), [
      set('x', num(0)),
      repeat(num(6), [
        set('dy', num(-1)),
        repeat(num(3), [
          set('dx', num(-1)),
          repeat(num(3), [
            if_(or(not(cmp('equals', v('dx'), num(0))), not(cmp('equals', v('dy'), num(0)))), [
              add('acc', item('L', op('add', op('add',
                op('multiply', op('mod', op('add', op('add', v('y'), v('dy')), num(6)), num(6)), num(6)),
                op('mod', op('add', op('add', v('x'), v('dx')), num(6)), num(6))), num(1)))),
            ]),
            add('dx', num(1)),
          ]),
          add('dy', num(1)),
        ]),
        add('x', num(1)),
      ]),
      add('y', num(1)),
    ]),
    // ICSE invalidation when variable changes between identical expressions
    set('x', num(4)),
    repeat(num(4), [
      set('c1', op('mod', op('add', v('x'), num(5)), num(6))),
      add('x', num(1)),
      set('c2', op('mod', op('add', v('x'), num(5)), num(6))),
      push('out', op('add', op('multiply', v('c1'), num(10)), v('c2'))),
    ]),
    // ICSE inside short-circuit RHS must not leak when skipped
    set('x', num(2)),
    if_(and(cmp('gt', v('x'), num(10)), cmp('equals', op('mod', op('add', v('x'), num(5)), num(6)), num(1))), [
      set('sc', num(1)),
    ]),
    set('sc', op('mod', op('add', v('x'), num(5)), num(6))),
  ]);
}

function replaceSelectProject() {
  const b = makeBuilder(
    { i: 0, s: 0, z1: 0, z2: 0, side: 0 },
    {
      A: [1, 2, 3, 4, 5, 6],
      B: [10, 20, 30],
      ONE: [42],
      S: [1, 2, 3],
      M: [1, 2, 3, 4],
    }
  );
  const { op, cmp, v, num, str, item, set, add, rep, ifelse, repeat, defProc } = b;
  const negZero = op('multiply', num(-1), num(0));
  const nanVal = op('divide', num(0), num(0));
  const bump = defProc('bump', [add('side', num(1)), rep('M', num(1), num(99))], true);
  return b.build([
    // Fast path: 1/0 and general finite numbers, reading same list
    set('i', num(1)),
    repeat(num(6), [
      ifelse(cmp('gt', item('A', v('i')), num(3)),
        [rep('A', v('i'), num(1))],
        [rep('A', v('i'), num(0))]),
      add('i', num(1)),
    ]),
    set('i', num(1)),
    repeat(num(3), [
      ifelse(cmp('equals', v('i'), num(2)),
        [rep('B', v('i'), op('add', item('B', v('i')), num(7)))],
        [rep('B', v('i'), op('subtract', item('B', v('i')), num(3)))]),
      add('i', num(1)),
    ]),
    // Out-of-range, fractional, "last", "random" (1-elem), "all"
    ifelse(cmp('gt', num(2), num(1)), [rep('B', num(0), num(99))], [rep('B', num(0), num(88))]),
    ifelse(cmp('gt', num(2), num(1)), [rep('B', num(-1), num(99))], [rep('B', num(-1), num(88))]),
    ifelse(cmp('gt', num(2), num(1)), [rep('B', num(9), num(99))], [rep('B', num(9), num(88))]),
    ifelse(cmp('gt', num(2), num(1)), [rep('B', num(2.9), num(77))], [rep('B', num(2.9), num(66))]),
    ifelse(cmp('gt', num(2), num(1)), [rep('B', str('last'), num(55))], [rep('B', str('last'), num(44))]),
    ifelse(cmp('gt', num(2), num(1)), [rep('ONE', str('random'), num(12))], [rep('ONE', str('random'), num(34))]),
    ifelse(cmp('gt', num(2), num(1)), [rep('B', str('all'), num(11))], [rep('B', str('all'), num(22))]),
    // Non-numeric / NaN / -0 values
    ifelse(cmp('gt', num(2), num(1)), [rep('S', num(1), str('hi'))], [rep('S', num(1), num(0))]),
    ifelse(cmp('gt', num(1), num(2)), [rep('S', num(2), num(5))], [rep('S', num(2), nanVal)]),
    ifelse(cmp('gt', num(2), num(1)), [rep('S', num(3), negZero)], [rep('S', num(3), num(0))]),
    set('z1', op('divide', num(1), item('S', num(3)))),
    // Side effect inside loop body / non-pure list mutated mid-loop
    bump(),
    set('s', item('M', num(1))),
    set('z2', item('S', num(1))),
  ]);
}

function copyLoopProject() {
  const b = makeBuilder(
    { i: 0, j: 0, k: 0, n: 0, f1: 0, f2: 0 },
    {
      SRC: [11, 22, 33, 44, 55, 66],
      DST: [0, 0, 0, 0, 0, 0],
      POST: [0, 0, 0, 0, 0, 0],
      ZERO: [7, 8, 9],
      STRSRC: ['007', 'abc', '', '-0'],
      STRDST: [1, 2, 3, 4],
      SHORT: [1, 2],
      SELF: [5, 6, 7, 8],
    }
  );
  const { v, num, item, find, set, add, rep, repeat } = b;
  return b.build([
    // Pre-inc memory.copy fast path + sought list index invalidation
    set('f1', find('DST', num(33))),
    set('i', num(0)),
    repeat(num(6), [
      add('i', num(1)),
      rep('DST', v('i'), item('SRC', v('i'))),
    ]),
    set('f2', find('DST', num(33))),
    // Post-inc memory.copy fast path
    set('j', num(1)),
    repeat(num(6), [
      rep('POST', v('j'), item('SRC', v('j'))),
      add('j', num(1)),
    ]),
    // N = 0 and N = -2 must not copy or mutate counter
    set('n', num(0)),
    set('k', num(1)),
    repeat(v('n'), [
      rep('ZERO', v('k'), item('SRC', v('k'))),
      add('k', num(1)),
    ]),
    set('n', num(-2)),
    repeat(v('n'), [
      rep('ZERO', v('k'), item('SRC', v('k'))),
      add('k', num(1)),
    ]),
    // String source must miss memory.copy and preserve Scratch semantics
    set('i', num(0)),
    repeat(num(4), [
      add('i', num(1)),
      rep('STRDST', v('i'), item('STRSRC', v('i'))),
    ]),
    // Out-of-bounds target (len 2, repeat 4) must miss memory.copy
    set('i', num(0)),
    repeat(num(4), [
      add('i', num(1)),
      rep('SHORT', v('i'), item('SRC', v('i'))),
    ]),
    // Same list (dst == src) must miss memory.copy
    set('i', num(0)),
    repeat(num(4), [
      add('i', num(1)),
      rep('SELF', v('i'), item('SELF', v('i'))),
    ]),
  ]);
}

function slidingSwapProject() {
  const b = makeBuilder(
    { i: 0, j: 0, tmp1: 'init', tmp2: 'keep', tmp3: 'keep0', tmp4: 'desc', tmp5: 'neg', inv1: 0, inv2: 0, inv3: 0 },
    {
      A: [5, 1, 4, 2, 8, 0, 3, 7, 6],
      NEG: [3.5, -2.5, 0, -10, 4.25, -0.5, 1],
      SORTED: [1, 2, 3, 4, 5],
      DESC: [1, 4, 2, 5, 3],
      ZEROS: [0, 0, 0],
      STRS: ['10', '2', 'b', 'a'],
      ONE: [9],
    }
  );
  const { op, cmp, v, num, item, set, add, rep, if_, repeat } = b;
  const negZero = op('multiply', num(-1), num(0));
  return b.build([
    // Full ascending bubble sort (L[j] > L[j+1], save L[j])
    set('i', num(0)),
    repeat(num(8), [
      set('j', num(1)),
      repeat(op('subtract', num(8), v('i')), [
        if_(cmp('gt', item('A', v('j')), item('A', op('add', v('j'), num(1)))), [
          set('tmp1', item('A', v('j'))),
          rep('A', v('j'), item('A', op('add', v('j'), num(1)))),
          rep('A', op('add', v('j'), num(1)), v('tmp1')),
        ]),
        add('j', num(1)),
      ]),
      add('i', num(1)),
    ]),
    // Negative numbers must miss nonneg i64 fast path and sort via exact f64 fallback
    set('i', num(0)),
    repeat(num(6), [
      set('j', num(1)),
      repeat(op('subtract', num(6), v('i')), [
        if_(cmp('gt', item('NEG', v('j')), item('NEG', op('add', v('j'), num(1)))), [
          set('tmp5', item('NEG', v('j'))),
          rep('NEG', v('j'), item('NEG', op('add', v('j'), num(1)))),
          rep('NEG', op('add', v('j'), num(1)), v('tmp5')),
        ]),
        add('j', num(1)),
      ]),
      add('i', num(1)),
    ]),
    // Already sorted: 0 swaps must preserve tmp2 === 'keep'
    set('j', num(1)),
    repeat(num(4), [
      if_(cmp('gt', item('SORTED', v('j')), item('SORTED', op('add', v('j'), num(1)))), [
        set('tmp2', item('SORTED', v('j'))),
        rep('SORTED', v('j'), item('SORTED', op('add', v('j'), num(1)))),
        rep('SORTED', op('add', v('j'), num(1)), v('tmp2')),
      ]),
      add('j', num(1)),
    ]),
    // Descending sort with reversed operand order (L[j+1] > L[j]) and saving L[j+1]
    set('i', num(0)),
    repeat(num(4), [
      set('j', num(1)),
      repeat(op('subtract', num(4), v('i')), [
        if_(cmp('gt', item('DESC', op('add', v('j'), num(1))), item('DESC', v('j'))), [
          set('tmp4', item('DESC', op('add', v('j'), num(1)))),
          rep('DESC', op('add', v('j'), num(1)), item('DESC', v('j'))),
          rep('DESC', v('j'), v('tmp4')),
        ]),
        add('j', num(1)),
      ]),
      add('i', num(1)),
    ]),
    // Signed zeros: [+0, -0, +0] must NOT be swapped and must preserve exact -0 position
    rep('ZEROS', num(1), num(0)),
    rep('ZEROS', num(2), negZero),
    rep('ZEROS', num(3), num(0)),
    set('j', num(1)),
    repeat(num(2), [
      if_(cmp('gt', item('ZEROS', v('j')), item('ZEROS', op('add', v('j'), num(1)))), [
        set('tmp3', item('ZEROS', v('j'))),
        rep('ZEROS', v('j'), item('ZEROS', op('add', v('j'), num(1)))),
        rep('ZEROS', op('add', v('j'), num(1)), v('tmp3')),
      ]),
      add('j', num(1)),
    ]),
    set('inv1', op('divide', num(1), item('ZEROS', num(1)))),
    set('inv2', op('divide', num(1), item('ZEROS', num(2)))),
    set('inv3', op('divide', num(1), item('ZEROS', num(3)))),
    // Strings in list must miss sliding_swap_loop
    set('j', num(1)),
    repeat(num(3), [
      if_(cmp('gt', item('STRS', v('j')), item('STRS', op('add', v('j'), num(1)))), [
        set('tmp1', item('STRS', v('j'))),
        rep('STRS', v('j'), item('STRS', op('add', v('j'), num(1)))),
        rep('STRS', op('add', v('j'), num(1)), v('tmp1')),
      ]),
      add('j', num(1)),
    ]),
    // N = 0 on 1-element list
    set('j', num(1)),
    repeat(num(0), [
      if_(cmp('gt', item('ONE', v('j')), item('ONE', op('add', v('j'), num(1)))), [
        set('tmp2', item('ONE', v('j'))),
        rep('ONE', v('j'), item('ONE', op('add', v('j'), num(1)))),
        rep('ONE', op('add', v('j'), num(1)), v('tmp2')),
      ]),
      add('j', num(1)),
    ]),
  ]);
}

function filteredFillProject() {
  const b = makeBuilder(
    { g: 1, i: 0, j: 'keep', acc: 0, j2: 'untouched', acc2: 0, j3: 'onlyp1', acc3: 0, j4: 'nonmono', acc4: 0, j5: 'guard', acc5: 0, k: 0 },
    {
      F: Array.from({ length: 100 }, () => 0),
      ALL: Array.from({ length: 20 }, () => 1),
      P1: Array.from({ length: 25 }, (_, idx) => (idx >= 5 ? 1 : 0)),
      NM: Array.from({ length: 20 }, () => 0),
      G: Array.from({ length: 30 }, () => 0),
      MIX: ['0', 0, 'abc', 0, 0, 0, 0, 0, 0, 0],
    }
  );
  const { op, cmp, not, v, num, item, set, add, rep, if_, repeat, until } = b;
  return b.build([
    // Full prime sieve up to 100 (Phase 1 + Phase 2 4x unroll + remainder + strided fill)
    set('acc', num(0)),
    set('i', num(2)),
    repeat(num(99), [
      if_(not(cmp('equals', item('F', v('i')), v('g'))), [
        add('acc', num(1)),
        set('j', op('multiply', v('i'), v('i'))),
        until(cmp('gt', v('j'), num(100)), [
          rep('F', v('j'), v('g')),
          add('j', v('i')),
        ]),
      ]),
      add('i', num(1)),
    ]),
    // Condition never true: j2 must stay 'untouched' and acc2 stay 0
    set('i', num(2)),
    repeat(num(19), [
      if_(not(cmp('equals', item('ALL', v('i')), num(1))), [
        add('acc2', num(1)),
        set('j2', op('multiply', v('i'), v('i'))),
        until(cmp('gt', v('j2'), num(20)), [
          rep('ALL', v('j2'), num(1)),
          add('j2', v('i')),
        ]),
      ]),
      add('i', num(1)),
    ]),
    // Condition true ONLY in Phase 1 (indices 2..5, rest already marked 1)
    set('i', num(2)),
    repeat(num(24), [
      if_(not(cmp('equals', item('P1', v('i')), num(1))), [
        add('acc3', num(1)),
        set('j3', op('multiply', v('i'), v('i'))),
        until(cmp('gt', v('j3'), num(25)), [
          rep('P1', v('j3'), num(1)),
          add('j3', v('i')),
        ]),
      ]),
      add('i', num(1)),
    ]),
    // Non-monotone init_e (20 - i) exercises non-monotone branch of filtered_fill_loop
    set('i', num(1)),
    repeat(num(10), [
      if_(not(cmp('equals', item('NM', v('i')), num(1))), [
        add('acc4', num(1)),
        set('j4', op('subtract', num(20), v('i'))),
        until(cmp('gt', v('j4'), num(20)), [
          rep('NM', v('j4'), num(1)),
          add('j4', num(3)),
        ]),
      ]),
      add('i', num(1)),
    ]),
    // Standalone guard_inner_loop inside an until loop
    set('k', num(2)),
    until(cmp('gt', v('k'), num(30)), [
      if_(not(cmp('equals', item('G', v('k')), num(1))), [
        add('acc5', num(1)),
        set('j5', op('multiply', v('k'), v('k'))),
        until(cmp('gt', v('j5'), num(30)), [
          rep('G', v('j5'), num(1)),
          add('j5', v('k')),
        ]),
      ]),
      add('k', num(1)),
    ]),
    // Non-pure list with strings must miss fast path
    set('i', num(2)),
    repeat(num(9), [
      if_(not(cmp('equals', item('MIX', v('i')), num(1))), [
        set('j', op('multiply', v('i'), v('i'))),
        until(cmp('gt', v('j'), num(10)), [
          rep('MIX', v('j'), num(1)),
          add('j', v('i')),
        ]),
      ]),
      add('i', num(1)),
    ]),
  ]);
}

// An if whose condition does not read the list, touching L[i] and L[i+1] only in its body. Its
// bounds check must not run before the condition (which runs every round) and must not duplicate
// the body inside the loop; results must match TurboWarp for in-range and out-of-range indices, a
// list with strings, an empty list, and a condition that reads the same list.
function guardedIfBoundsProject() {
  const b = makeBuilder(
    { i: 0, j: 0, dx: 0, dy: 0, r: 0, acc: 0 },
    {
      L: [0, 0, 0, 0, 0, 0, 0, 0],
      T: [0, 0, 0, 0, 0, 0, 0, 0],
      M: [1, 2, 3, 4, 5, 6, 7, 8],
      S: ['0', 0, 'x', 0, 0, 0, 0, 0],
      E: [],
    }
  );
  const { op, cmp, v, num, item, set, add, rep, if_, ifelse, repeat } = b;
  const neigh = (list, len) => [
    set('i', num(1)),
    repeat(num(len), [
      set('j', num(1)),
      repeat(num(len), [
        set('dx', op('subtract', v('j'), v('i'))),
        set('dy', op('multiply', v('dx'), v('dx'))),
        if_(cmp('lt', op('add', op('multiply', v('dx'), v('dx')), op('multiply', v('dy'), v('dy'))), op('multiply', v('r'), v('r'))), [
          rep(list, v('i'), op('add', item(list, v('i')), num(1))),
          rep('T', op('add', v('i'), num(1)), v('j')),
          add('acc', num(1)),
        ]),
        add('j', num(1)),
      ]),
      add('i', num(1)),
    ]),
  ];
  return b.build([
    set('r', num(1.5)),
    set('acc', num(0)),
    // Pure numeric list, all indices in range
    ...neigh('L', 7),
    // Index past the end: the out-of-range side runs
    ...neigh('L', 9),
    // Strings in the list: the fast side is skipped
    ...neigh('S', 9),
    // Empty list: only the out-of-range side
    ...neigh('E', 3),
    // The condition reads the same list: one check before the condition
    set('i', num(1)),
    repeat(num(9), [
      set('j', num(1)),
      repeat(num(9), [
        if_(cmp('gt', item('M', v('j')), num(3)), [
          rep('M', v('j'), op('add', item('M', v('j')), num(1))),
          rep('M', op('add', v('j'), num(1)), v('i')),
        ]),
        add('j', num(1)),
      ]),
      add('i', num(1)),
    ]),
    // Both branches touch the list: one check before the condition covers both
    set('i', num(1)),
    repeat(num(9), [
      ifelse(cmp('lt', v('i'), num(4)),
        [rep('T', v('i'), op('add', item('T', v('i')), num(2))), rep('T', op('add', v('i'), num(1)), num(1))],
        [rep('T', v('i'), op('subtract', item('T', v('i')), num(1))), rep('T', op('add', v('i'), num(1)), num(2))]),
      add('i', num(1)),
    ]),
    // Condition true in a single round only
    set('i', num(1)),
    repeat(num(8), [
      if_(cmp('equals', v('i'), num(5)), [
        add('acc', num(1)),
        rep('L', v('i'), num(42)),
        rep('L', op('add', v('i'), num(1)), num(43)),
      ]),
      add('i', num(1)),
    ]),
  ]);
}

function numericWritesProject() {
  const { build, set, repeat, add, rep, v, num, op, item, push } =
    makeBuilder({ i: 0 }, { A: [0, 1, 2, 3], B: [1, 2, 3, 4], out: [] });
  return build([
    set('i', num(0)),
    repeat(num(4), [
      add('i', num(1)),
      rep('A', v('i'), op('divide', item('A', v('i')), num(0))),
      rep('B', v('i'), op('add', item('B', v('i')), op('multiply', item('A', v('i')), num(0)))),
      push('out', item('B', v('i'))),
    ]),
    rep('B', v('i'), op('subtract', item('B', v('i')), num(2))),
    add('i', num(1)),
    rep('B', v('i'), op('divide', num(0), num(0))),
  ]);
}

export async function checkListLoops(bw, tw) {
  const cases = [
    ['numericWrites', numericWritesProject()],
    ['moduloAndIcse', moduloAndIcseProject()],
    ['replaceSelect', replaceSelectProject()],
    ['copyLoop', copyLoopProject()],
    ['slidingSwap', slidingSwapProject()],
    ['filteredFill', filteredFillProject()],
    ['guardedIfBounds', guardedIfBoundsProject()],
  ];
  let bad = 0;
  for (const [name, proj] of cases) {
    const a = await tw(proj);
    const b = bw(proj);
    for (const key of Object.keys(a)) {
      const x = norm(a[key]);
      const y = norm(b[key]);
      if (!sameValue(x, y)) {
        bad++;
        console.log(`LISTLOOPS DIFF ${name}.${key} TW=${JSON.stringify(a[key])} BW=${JSON.stringify(b[key])}`);
      }
    }
  }
  if (!bad) console.log(`listloops: ${cases.length} cases ok`);
  return bad;
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const { bw, tw } = await import('./fuzz.mjs');
  const bad = await checkListLoops(bw, tw);
  assert.equal(bad, 0);
}
