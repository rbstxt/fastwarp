// Custom blocks with arguments, carried variables and list indexes, compared with Scratch's interpreter.
// usage: node blockcalls.mjs [seed] [projects]
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {tw, bw, norm, same} from './fuzz.mjs';
import {createRequire} from 'node:module';

const root = new URL('../../', import.meta.url).pathname;
const req = createRequire(import.meta.url);
const VM = req(root + 'tools/ref/dist/vm.cjs');
const bwcBytes = fs.readFileSync(root + 'dist/bwc.wasm');
let seed = +(process.argv[2] ?? 1);
const rnd = () => (seed = seed * 48271 % 2147483647) / 2147483647, ri = n => Math.floor(rnd() * n), pick = a => a[ri(a.length)];

function builder(vars = {}, lists = {}) {
  let id = 0;
  const blocks = {};
  const B = (opcode, inputs = {}, fields = {}, extra = {}) => {
    const k = 'b' + id++;
    blocks[k] = {opcode, next: null, parent: null, inputs, fields, shadow: false, topLevel: false, ...extra};
    return k;
  };
  const chain = (...ids) => {
    ids = ids.flat().filter(Boolean);
    for (let i = 1; i < ids.length; i++) {
      blocks[ids[i - 1]].next = ids[i];
      blocks[ids[i]].parent = ids[i - 1];
    }
    return ids[0] ?? null;
  };
  const lit = x => [1, [10, String(x)]];
  const input = (x, key) => {
    if (!Array.isArray(x)) return lit(x);
    if (typeof x[0] === 'number') return x;
    const k = emit(x);
    return key === 'CONDITION' || /^OPERAND/.test(key) ? [2, k] : [3, k, [10, '']];
  };
  function emit([opcode, inputs = {}, fields = {}, extra = {}]) {
    const k = B(opcode, {}, fields, extra);
    for (const [n, x] of Object.entries(inputs)) blocks[k].inputs[n] = /^SUBSTACK/.test(n) && Array.isArray(x) && Array.isArray(x[0]) ? [2, chain(x.map(emit))] : input(x, n);
    return k;
  }
  const num = x => [1, [4, String(x)]];
  const str = x => [1, [10, String(x)]];
  const bool = x => [1, [11, x ? 'true' : 'false']];
  const v = name => ['data_variable', {}, {VARIABLE: [name, 'id_' + name]}];
  const arg = name => ['argument_reporter_string_number', {}, {VALUE: [name, null]}];
  const barg = name => ['argument_reporter_boolean', {}, {VALUE: [name, null]}];
  const op = (name, a, b) => ['operator_' + name, {NUM1: a, NUM2: b}];
  const cmp = (name, a, b) => ['operator_' + name, {OPERAND1: a, OPERAND2: b}];
  const not = a => ['operator_not', {OPERAND: a}];
  const join = (a, b) => ['operator_join', {STRING1: a, STRING2: b}];
  const letter = (i, x) => ['operator_letter_of', {LETTER: i, STRING: x}];
  const contains = (a, b) => ['operator_contains', {STRING1: a, STRING2: b}];
  const set = (name, x) => ['data_setvariableto', {VALUE: x}, {VARIABLE: [name, 'id_' + name]}];
  const change = (name, x) => ['data_changevariableby', {VALUE: x}, {VARIABLE: [name, 'id_' + name]}];
  const out = x => ['data_addtolist', {ITEM: x}, {LIST: ['out', 'id_out']}];
  const item = (l, i) => ['data_itemoflist', {INDEX: i}, {LIST: [l, 'id_' + l]}];
  const replace = (l, i, x) => ['data_replaceitemoflist', {INDEX: i, ITEM: x}, {LIST: [l, 'id_' + l]}];
  const insert = (l, i, x) => ['data_insertatlist', {INDEX: i, ITEM: x}, {LIST: [l, 'id_' + l]}];
  const del = (l, i) => ['data_deleteoflist', {INDEX: i}, {LIST: [l, 'id_' + l]}];
  const iff = (c, body, otherwise = []) => [otherwise.length ? 'control_if_else' : 'control_if', otherwise.length ? {CONDITION: c, SUBSTACK: body, SUBSTACK2: otherwise} : {CONDITION: c, SUBSTACK: body}];
  const repeat = (n, body) => ['control_repeat', {TIMES: n, SUBSTACK: body}];
  const stopThis = () => ['control_stop', {}, {STOP_OPTION: ['this script', null]}, {mutation: {tagName: 'mutation', children: [], hasnext: 'false'}}];
  const stopAll = () => ['control_stop', {}, {STOP_OPTION: ['all', null]}, {mutation: {tagName: 'mutation', children: [], hasnext: 'false'}}];

  const procs = new Map();
  function proc(name, args = [], warp = true, types = null) {
    const ids = args.map((x, i) => 'A' + i);
    const proccode = name + args.map((x, i) => (types?.[i] ?? 's') === 'b' ? ' %b' : ' %s').join('');
    const mutation = {tagName: 'mutation', children: [], proccode, argumentids: JSON.stringify(ids), warp: String(warp)};
    const key = proccode + '|' + warp;
    procs.set(key, {mutation, ids, args, warp});
    return {
      mutation, ids, args, key,
      define(body) {
        const p = procs.get(key);
        const proto = B('procedures_prototype', {}, {}, {shadow: true, mutation: {...mutation, argumentnames: JSON.stringify(args), argumentdefaults: JSON.stringify(args.map(() => ''))}});
        const def = B('procedures_definition', {custom_block: [1, proto]}, {}, {topLevel: true});
        blocks[proto].parent = def;
        chain(def, body.map(emit));
        p.defined = true;
      },
      call(...values) {
        return ['procedures_call', Object.fromEntries(ids.map((a, i) => [a, values[i]])), {}, {mutation}];
      }
    };
  }
  function flag(...body) { chain(B('event_whenflagclicked', {}, {}, {topLevel: true}), body.map(emit)); }
  function done() {
    for (const p of procs.values()) assert.ok(p.defined, `procedure ${p.mutation.proccode} has no definition`);
    const assetId = 'cd21514d0531fdffb22204e0ec5ed84a';
    return {targets: [{isStage: true, name: 'Stage', blocks,
      variables: Object.fromEntries(Object.entries(vars).map(([k, x]) => ['id_' + k, [k, x]])),
      lists: Object.fromEntries(Object.entries({...lists, out: []}).map(([k, x]) => ['id_' + k, [k, x]])),
      broadcasts: {}, comments: {}, currentCostume: 0,
      costumes: [{name: 'c', assetId, md5ext: assetId + '.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0}],
      sounds: [], volume: 100, layerOrder: 0, tempo: 60}], monitors: [], extensions: [], meta: {semver: '3.0.0', vm: '0.2.0', agent: ''}};
  }
  return {B, chain, lit, num, str, bool, v, arg, barg, op, cmp, not, join, letter, contains, set, change, out, item, replace, insert, del, iff, repeat, stopThis, stopAll, proc, flag, done, blocks};
}

function diffProject(want, got) {
  const keys = new Set([...Object.keys(want), ...Object.keys(got)]);
  for (const k of keys) {
    const a = norm(want[k]), b = norm(got[k]);
    if (Array.isArray(a) || Array.isArray(b)) {
      if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.some((x, i) => !same(x, b[i]))) return [k, want[k], got[k]];
    } else if (!same(a, b)) return [k, want[k], got[k]];
  }
  return null;
}

async function twRolling(project, rolls) {
  const vm = new VM();
  vm.setCompilerOptions({enabled: false});
  vm.runtime.currentStepTime = 1000 / 30;
  await vm.loadProject(JSON.stringify(project));
  const oldRandom = Math.random;
  let at = 0;
  Math.random = () => rolls[at++ % rolls.length];
  try {
    vm.greenFlag();
    for (let i = 0; i < 40; i++) vm.runtime._step();
  } finally { Math.random = oldRandom; }
  return Object.fromEntries(vm.runtime.targets.flatMap(t => Object.values(t.variables)).filter(v => v.type !== 'broadcast_msg').map(v => [v.name, v.value]));
}

async function check(label, project) {
  // Make list index "random" deterministic and different between two reads. Patch it only
  // after project loading: the VM also uses randomness for its own bookkeeping.
  const rolls = [0.1, 0.9, 0.4, 0.6];
  const want = await twRolling(project, rolls);
  const oldRandom = Math.random;
  let at = 0;
  Math.random = () => rolls[at++ % rolls.length];
  let got;
  try { got = bw(project); } finally { Math.random = oldRandom; }
  const bad = diffProject(want, got);
  assert.equal(bad, null, bad && `${label}: ${bad[0]}\n  Scratch  ${JSON.stringify(bad[1])}\n  FastWarp ${JSON.stringify(bad[2])}`);
}

function compileSize(p) {
  const mod = new WebAssembly.Module(bwcBytes);
  const e = new WebAssembly.Instance(mod, {}).exports;
  e.__wasm_call_ctors?.();
  const src = Buffer.from(JSON.stringify(p)), q = e.bwc_alloc(src.length) >>> 0;
  new Uint8Array(e.memory.buffer).set(src, q);
  const c = e.bwc_parse_for(q, src.length, 1) >>> 0;
  const dummy = {alloc: n => 0};
  const size = e.bwc_size(c);
  const mem = new WebAssembly.Memory({initial: 1});
  e.bwc_emit(c, 0);
  const r = new Uint32Array(e.memory.buffer, c, 8);
  return {wasm: r[1], bytes: new Uint8Array(e.memory.buffer, r[0], r[1]).slice(), scripts: JSON.parse(new TextDecoder().decode(new Uint8Array(e.memory.buffer, r[4], r[5]).slice()))};
}

function multiResultFunctions(bytes) {
  let at = 8;
  const uleb = () => {
    let x = 0, shift = 0;
    for (;;) {
      const b = bytes[at++];
      x |= (b & 127) << shift;
      shift += 7;
      if (b < 128) return x;
    }
  };
  const types = [], funcs = [];
  while (at < bytes.length) {
    const section = bytes[at++], size = uleb(), end = at + size;
    if (section === 1) {
      for (let n = uleb(); n; n--) {
        assert.equal(bytes[at++], 0x60);
        const params = uleb();
        at += params;
        const results = uleb();
        types.push(results);
        at += results;
      }
    } else if (section === 3) {
      for (let n = uleb(); n; n--) funcs.push(uleb());
    }
    at = end;
  }
  return funcs.filter(i => types[i] > 1).length;
}

async function earlyStops() {
  // z is written on the normal way out, so it can travel in a hidden result. If a called block stops
  // the script before that write, memory must still hold the value z had when the block started.
  for (const [label, stopperBody] of [['stop this script', b => [b.stopThis()]], ['stop all', b => [b.stopAll()]]]) {
    const b = builder({z: 5});
    const stopper = b.proc('stopper');
    const outer = b.proc('outer');
    stopper.define(stopperBody(b));
    outer.define([stopper.call(), b.set('z', 99)]);
    b.flag(outer.call());
    await check('carried output ' + label, b.done());
  }

  // The variable is an input and an output. A stop behind the first write must see the newly written value,
  // not the value carried into the block and not zero.
  {
    const b = builder({z: 5});
    const stopper = b.proc('stopper');
    const outer = b.proc('outer');
    stopper.define([b.stopThis()]);
    outer.define([b.change('z', 7), stopper.call(), b.set('z', 99)]);
    b.flag(outer.call());
    await check('carried input then stop', b.done());
  }
}

async function glyphs() {
  // Literal one-character sets use a bitset. Bits above ASCII must not answer for Unicode, and the
  // case-insensitive contains path must follow Scratch's string comparison for Kelvin and dotted I.
  const b = builder({ch: ''});
  b.flag(
    b.set('ch', b.letter(1, 'K')), b.out(b.contains('k', b.v('ch'))), b.out(b.contains('K', b.v('ch'))), b.out(b.contains('x', b.v('ch'))),
    b.set('ch', b.letter(1, 'İ')), b.out(b.contains('i', b.v('ch'))), b.out(b.contains('i̇', b.v('ch'))),
    b.set('ch', b.letter(1, 'É')), b.out(b.contains('é', b.v('ch'))),
    b.set('ch', b.letter(1, '水')), b.out(b.contains('x', b.v('ch')))
  );
  await check('unicode letters and contains', b.done());
}

async function digitLetterGlyphs() {
  // Canonicalizing a digit letter turns it into a number. The remembered glyph must still be the digit,
  // not -1 (which would make contains believe the value was empty).
  const b = builder({z: 0});
  const p = b.proc('digitglyph %s', ['x']);
  p.define([b.set('z', b.letter(2, b.arg('x'))), b.out(b.contains('abcdefghijklmnopqrstuvwxyz', b.v('z')))]);
  b.flag(p.call(b.op('subtract', '', 1)));
  await check('canonical digit letter glyph', b.done());
}

async function argumentListIndexes() {
  // The same item is read before and after shapes that change a list. An item remembered only because
  // its index was the unchanged argument must not survive a replace, insert or delete that can reach it.
  const indexes = [1, 2, 3, 5];
  for (const at of indexes) {
    const b = builder({}, {L: [10, 20, 30, 40, 50]});
    const p = b.proc('readat %s', ['i']);
    p.define([
      b.out(b.item('L', b.arg('i'))),
      b.replace('L', 2, 99), b.out(b.item('L', b.arg('i'))),
      b.insert('L', 2, 77), b.out(b.item('L', b.arg('i'))),
      b.del('L', 'last'), b.out(b.item('L', b.arg('i'))),
      b.replace('L', 'last', 55), b.out(b.item('L', b.arg('i')))
    ]);
    b.flag(b.set('x', at), p.call(b.v('x')));
    b.vars = {...b.vars, x: 0};
    // Rebuild with the variable declared from the start.
    const q = builder({x: 0}, {L: [10, 20, 30, 40, 50]});
    const r = q.proc('readat %s', ['i']);
    r.define([
      q.out(q.item('L', q.arg('i'))),
      q.replace('L', 2, 99), q.out(q.item('L', q.arg('i'))),
      q.insert('L', 2, 77), q.out(q.item('L', q.arg('i'))),
      q.del('L', 'last'), q.out(q.item('L', q.arg('i'))),
      q.replace('L', 'last', 55), q.out(q.item('L', q.arg('i')))
    ]);
    q.flag(q.set('x', at), r.call(q.v('x')));
    await check('argument-index list item ' + at, q.done());
  }

  // Two argument indexes with the same value must alias; a write through either invalidates both.
  {
    const b = builder({x: 2}, {L: [10, 20, 30, 40, 50]});
    const p = b.proc('two %s %s', ['i', 'j']);
    p.define([
      b.out(b.item('L', b.arg('i'))), b.out(b.item('L', b.arg('j'))),
      b.replace('L', b.v('x'), 88), b.out(b.item('L', b.arg('i'))), b.out(b.item('L', b.arg('j'))),
      b.del('L', b.arg('i')), b.out(b.item('L', b.arg('j')))
    ]);
    b.flag(p.call(b.v('x'), b.num(2)));
    await check('equal argument-index list items', b.done());
  }
}

async function argumentIndexValues() {
  // Scratch's list index coercion accepts more than exact integers. Preconverted arguments must keep
  // exactly those rules for every kind of input value.
  const values = ['last', 'random', '', '2.7', '0', '-1', 'NaN', 'Infinity', 'true', ' 2 ', '1e0'];
  for (const x of values) {
    const b = builder({}, {L: [10, 20, 30]});
    const p = b.proc('edge %s', ['i']);
    p.define([b.out(b.item('L', b.arg('i'))), b.out(b.op('add', b.item('L', b.arg('i')), 0))]);
    b.flag(p.call(b.str(x)));
    await check('argument index ' + JSON.stringify(x), b.done());
  }
  // A boolean input can be plugged into a number-or-string argument and then used as an index.
  {
    const b = builder({}, {L: [10, 20, 30]});
    const p = b.proc('edge %s', ['i']);
    p.define([b.out(b.item('L', b.arg('i')))]);
    b.flag(p.call(b.bool(true)));
    await check('argument index boolean true', b.done());
  }
}

async function comparedTextIndexes() {
  // A constant compared with a list item: the index may be text that still names an item (' 2', 'last'),
  // so the comparison may only treat it as out of range after Scratch's own index rules have been applied.
  for (const x of [' 2', '2 ', '2e0', '0x2', '2.7', 'last', 'random', '', 'x', '9', 2, 9]) for (const k of [0, 1, 20]) {
    const b = builder({i: 0, n: 0}, {L: [k ? 1 : 0, k, 1]});
    const p = b.proc('edge %s', ['a']);
    const seen = i => [b.iff(b.cmp('equals', k, b.item('L', i)), [b.change('n', 1)]), b.out(b.v('n')), b.iff(b.cmp('equals', b.item('L', i), k), [b.change('n', 1)]), b.out(b.v('n'))];
    p.define([b.set('i', b.arg('a')), ...seen(b.v('i')), ...seen(b.arg('a')), b.set('i', b.op('add', b.v('i'), 1)), ...seen(b.v('i'))]);
    b.flag(p.call(b.str(x)));
    await check('compared index ' + JSON.stringify([x, k]), b.done());
  }
}

async function externallyVisibleReads() {
  // sensing_of reads a variable from memory by name. A dirty local copy must be written before it.
  {
    const b = builder({z: 5});
    const p = b.proc('seen');
    const stage = ['sensing_of_object_menu', {}, {OBJECT: ['_stage_', null]}];
    p.define([b.set('z', 12), b.out(['sensing_of', {OBJECT: stage}, {PROPERTY: ['z', null]}]), b.set('z', 99)]);
    b.flag(p.call());
    await check('sensing_of reads memory', b.done());
  }

  // The same is true across a call when z is a hidden input and output. The extra outputs keep the
  // callee large enough that it is not inlined away before the test can exercise the call boundary.
  {
    const b = builder({z: 5});
    const inner = b.proc('inner');
    const outer = b.proc('outer');
    const stage = ['sensing_of_object_menu', {}, {OBJECT: ['_stage_', null]}];
    inner.define([
      b.out(['sensing_of', {OBJECT: stage}, {PROPERTY: ['z', null]}]),
      ...Array.from({length: 30}, (_, i) => b.out('x' + i)),
      b.set('z', 50)
    ]);
    outer.define([b.set('z', 12), inner.call(), b.out(b.v('z'))]);
    b.flag(outer.call());
    await check('sensing_of across a carried call', b.done());
  }
}

async function numericArguments() {
  // A large warp procedure is called, not inlined. Its argument is numeric-only there, while the
  // caller still uses the original text as text. Conversion at the boundary must be exactly CAST_NUMBER.
  for (const x of ['007', ' -0 ', 'NaN', '1e2', '', 'abc', ' 0x10 ']) {
    const b = builder();
    const feed = b.proc('feed', ['x']);
    const hot = b.proc('hot', ['x']);
    hot.define([
      b.out(b.op('add', b.arg('x'), 1)),
      b.out(b.op('subtract', b.arg('x'), 1)),
      b.out(b.op('multiply', b.arg('x'), 2)),
      b.out(b.op('divide', 1, b.arg('x'))),
      b.out(b.op('mod', b.arg('x'), 3)),
      ...Array.from({length: 10}, (_, i) => b.out(b.op('add', b.arg('x'), i)))
    ]);
    feed.define([b.out(b.join(b.arg('x'), '!')), hot.call(b.arg('x'))]);
    b.flag(feed.call(b.str(x)));
    await check('numeric-only argument conversion ' + JSON.stringify(x), b.done());
  }

  // Boolean values can be plugged into a string-or-number input. Numeric conversion happens once,
  // before the callee reads the argument as f64.
  for (const x of [true, false]) {
    const b = builder();
    const feed = b.proc('feed', ['x']);
    const hot = b.proc('hot', ['x']);
    hot.define([
      b.out(b.op('add', b.arg('x'), 1)),
      ...Array.from({length: 12}, (_, i) => b.out(b.op('multiply', b.arg('x'), i + 1)))
    ]);
    feed.define([b.out(b.join(b.arg('x'), '!')), hot.call(b.arg('x'))]);
    b.flag(feed.call(b.bool(x)));
    await check('numeric-only boolean argument ' + x, b.done());
  }

  // A small callee is inlined. Its numeric-only argument is converted before being kept in the
  // inline argument local, with the same result as a real call.
  {
    const b = builder();
    const feed = b.proc('feed', ['x']);
    const small = b.proc('small', ['x']);
    small.define([b.out(b.op('add', b.arg('x'), 1)), b.out(b.op('divide', 1, b.arg('x')))]);
    feed.define([b.out(b.join(b.arg('x'), '!')), small.call(b.arg('x'))]);
    b.flag(feed.call(b.str(' -0 ')));
    await check('numeric-only argument in inlined call', b.done());
  }

  // A yielding callee stores its arguments in its frame. The numeric-only slot holds the converted
  // number across the wait, not the original string or boolean.
  {
    const b = builder();
    const feed = b.proc('feed', ['x']);
    const slow = b.proc('slow', ['x'], false);
    slow.define([
      ['control_wait', {DURATION: b.num(0)}],
      b.out(b.op('add', b.arg('x'), 1)),
      b.out(b.op('divide', 1, b.arg('x'))),
      ...Array.from({length: 8}, (_, i) => b.out(b.op('multiply', b.arg('x'), i + 1)))
    ]);
    feed.define([b.out(b.join(b.arg('x'), '!')), slow.call(b.arg('x'))]);
    b.flag(feed.call(b.str('007')));
    await check('numeric-only argument in yielding call', b.done());
  }

  // Direct pass-through must propagate the callee's non-numeric use backwards. Without that,
  // outer's argument would be converted before echo can observe the original text.
  {
    const b = builder();
    const outer = b.proc('outer', ['x']);
    const middle = b.proc('middle', ['x']);
    const echo = b.proc('echo', ['x']);
    echo.define([b.out(b.join(b.arg('x'), '!'))]);
    middle.define([echo.call(b.arg('x'))]);
    outer.define([middle.call(b.arg('x')), b.out(b.op('add', b.arg('x'), 1))]);
    b.flag(outer.call(b.str('007')));
    await check('numeric-only direct pass propagation', b.done());
  }

  // A return block is never numeric-only itself. A direct pass into it therefore also disqualifies
  // the caller's argument, even when every use in the caller is numeric.
  {
    const b = builder();
    const outer = b.proc('outer', ['x']);
    const ret = b.proc('ret', ['x']);
    ret.mutation.return = '1';
    ret.define([['procedures_return', {VALUE: b.arg('x')}]]);
    outer.define([b.out(b.join(ret.call(b.arg('x')), '!')), b.out(b.op('add', b.arg('x'), 1))]);
    b.flag(outer.call(b.str('007')));
    await check('numeric-only pass into return procedure', b.done());
  }

  // Regression for project 1333527871: the string "75.0" is numeric, but pick random
  // still treats it as a decimal endpoint because Scratch's integer-end test depends on
  // the original representation. A numeric-only argument conversion must not erase that.
  {
    const b = builder();
    const feed = b.proc('feed', ['x']);
    const hot = b.proc('hot', ['x']);
    const random = ['operator_random', {FROM: b.num(1), TO: b.arg('x')}];
    hot.define([
      b.out(['operator_mathop', {NUM: random}, {OPERATOR: ['floor', null]}]),
      b.out(['operator_mathop', {NUM: random}, {OPERATOR: ['floor', null]}]),
      ...Array.from({length: 10}, (_, i) => b.out(b.op('add', b.arg('x'), i)))
    ]);
    feed.define([b.out(b.join(b.arg('x'), '!')), hot.call(b.arg('x'))]);
    b.flag(feed.call(b.str('75.0')));
    await check('1333527871 decimal string random endpoint', b.done());
  }

  // Recursion passes a numeric-only parameter on unchanged. The control parameter is compared and
  // is not numeric-only, but x keeps its converted value (including the sign of zero) at the base case.
  {
    const b = builder();
    const rec = b.proc('rec', ['d', 'x']);
    rec.define([
      b.iff(b.cmp('lt', b.arg('d'), 1),
        [b.out(b.op('divide', 1, b.arg('x'))), b.out(b.op('add', b.arg('x'), 1))],
        [rec.call(b.op('subtract', b.arg('d'), 1), b.arg('x'))])
    ]);
    const feed = b.proc('feed', ['x']);
    feed.define([b.out(b.join(b.arg('x'), '!')), rec.call(3, b.arg('x'))]);
    b.flag(feed.call(b.str(' -0 ')));
    await check('numeric-only argument through recursion', b.done());
  }
}

async function uniformConstantArguments() {
  // Every call passes the same numeric literal. Inside the block that literal may become the exact
  // repeat count, but the output must still be the same as evaluating the argument each time.
  {
    const b = builder();
    const p = b.proc('fixed %s', ['n']);
    const roll = ['operator_random', {FROM: b.num(1), TO: b.num(10)}];
    p.define([b.repeat(b.arg('n'), [b.out(roll)])]);
    b.flag(p.call(b.num(3)), p.call(b.num(3)));
    await check('uniform constant repeat argument', b.done());
  }

  // A different constant at another call site is not one specialization. Both repeat counts must survive.
  {
    const b = builder();
    const p = b.proc('mixed %s', ['n']);
    p.define([b.repeat(b.arg('n'), [b.out(b.op('add', b.arg('n'), 1))])]);
    b.flag(p.call(b.num(2)), p.call(b.num(3)));
    await check('mixed constant repeat arguments', b.done());
  }

  // Zero constants keep IEEE signs in subtraction. In particular -0 - 0 is still -0,
  // so reciprocal signs must differ after the two calls.
  {
    const b = builder({z: 0});
    const p = b.proc('minuszero %s %s', ['x', 'y']);
    p.define([b.set('z', b.op('subtract', b.arg('x'), b.arg('y'))), b.out(b.op('divide', 1, b.v('z')))]);
    b.flag(p.call(b.num(-0), b.num(0)));
    await check('uniform constant zero sign', b.done());
  }
}

async function tailArgumentSwap() {
  // A tail call evaluates all of its arguments before replacing the current frame's arguments.
  // z is both read before write (in the base case) and changed before the jump (in the recursive case).
  const b = builder({z: 5});
  const p = b.proc('tailswap %s %s', ['x', 'y']);
  p.define([
    b.iff(b.cmp('equals', b.arg('x'), 0),
      [b.out(b.v('z')), b.out(b.arg('y'))],
      [b.change('z', 1), p.call(b.arg('y'), b.op('subtract', b.arg('x'), 1))])
  ]);
  b.flag(p.call(5, 2));
  await check('tail argument simultaneous replacement', b.done());
}

async function recursiveArgumentCache() {
  // The same argument position means another value one frame down. An item cached there must not
  // answer the outer call after the recursive call returns, even when the list itself never changes.
  const b = builder({}, {L: [10, 20, 30, 40]});
  const p = b.proc('recur %s %s', ['d', 'i']);
  p.define([
    b.out(b.item('L', b.arg('i'))),
    b.iff(b.cmp('gt', b.arg('d'), 0), [p.call(b.op('subtract', b.arg('d'), 1), b.op('add', b.arg('i'), 1))]),
    b.out(b.item('L', b.arg('i')))
  ]);
  b.flag(p.call(1, 1));
  await check('recursive argument-index cache', b.done());

  // A mutating helper is not inlined when it is large; the call boundary must invalidate the item too.
  const q = builder({}, {L: [10, 20, 30, 40]});
  const mutate = q.proc('mutate');
  const use = q.proc('use %s', ['i']);
  mutate.define([
    q.replace('L', 2, 99), q.out('m0'), q.out('m1'), q.out('m2'), q.out('m3'), q.out('m4'), q.out('m5'), q.out('m6'), q.out('m7'), q.out('m8'), q.out('m9'), q.out('m10')
  ]);
  use.define([q.out(q.item('L', q.arg('i'))), mutate.call(), q.out(q.item('L', q.arg('i')))]);
  q.flag(use.call(2));
  await check('argument-index cache across mutating call', q.done());
}

function carryingCostShape() {
  const paddedLeaf = b => {
    const leaf = b.proc('leaf');
    leaf.define([b.change('z0', 1), b.change('z1', 1), ...Array.from({length: 20}, (_, i) => b.out('x' + i))]);
    return leaf;
  };

  // Hidden inputs and results are for self-recursive blocks only; a non-recursive helper gets none.
  {
    const b = builder({z0: 0, z1: 0});
    const leaf = paddedLeaf(b), use = b.proc('use %s', ['x']);
    use.define([b.iff(b.cmp('equals', b.arg('x'), 0), [leaf.call()], [b.out('off')])]);
    b.flag(use.call(0));
    assert.equal(multiResultFunctions(compileSize(b.done()).bytes), 0, 'isolated branch-arm call carries hidden results');
  }
}

function depthProject(carried, depth) {
  const vars = {n: 0};
  for (let i = 0; i < carried; i++) vars['z' + i] = i + 1;
  const b = builder(vars);
  const p = b.proc('down %s', ['d']);
  const sets = [];
  for (let i = 0; i < carried; i++) sets.push(b.change('z' + i, 1));
  p.define([
    b.iff(b.cmp('lt', b.arg('d'), 1), [b.out('end')], [
      ...sets,
      p.call(b.op('subtract', b.arg('d'), 1)),
      b.out(b.arg('d')) // a use after the call: this is not a tail call
    ])
  ]);
  b.flag(p.call(depth));
  return b.done();
}

function depthWorks(carried, depth) {
  try { bw(depthProject(carried, depth)); return true; } catch { return false; }
}

function measureDepth(carried) {
  // Exponential search, then a binary search. A warp recursion that cannot finish traps in wasm.
  let ok = 1;
  if (!depthWorks(carried, ok)) return 0;
  let high = 2;
  while (high <= 2048 && depthWorks(carried, high)) { ok = high; high *= 2; }
  let lo = ok, hi = Math.min(high, 4096);
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (depthWorks(carried, mid)) lo = mid; else hi = mid;
  }
  return lo;
}

function boundedInlineProjects() {
  // Twelve small blocks, each calling the next twice. Recursive inlining must not multiply the output.
  {
    const b = builder();
    const ps = Array.from({length: 12}, (_, i) => b.proc('chain' + i));
    ps.forEach((p, i) => {
      const body = i + 1 === ps.length ? [b.out('x')] : [ps[i + 1].call(), ps[i + 1].call()];
      p.define(body);
    });
    b.flag(ps[0].call());
    const size = compileSize(b.done()).wasm;
    assert.ok(size < 100000, `chain of 12 compiled to ${size} bytes`);
  }
  // Two blocks calling each other likewise stay bounded.
  {
    const b = builder({n: 0});
    const a = b.proc('aa'), q = b.proc('bb');
    a.define([b.iff(b.cmp('gt', b.v('n'), 8), [b.out('done')], [b.change('n', 1), q.call()])]);
    q.define([a.call()]);
    b.flag(a.call());
    const size = compileSize(b.done()).wasm;
    assert.ok(size < 100000, `mutually calling blocks compiled to ${size} bytes`);
  }
}

function randomListRecursion(seed0, count) {
  // Random small recursive blocks. Arguments are passed on unchanged, and some recursive calls use a
  // list item as an argument or use an argument as a list index. Everything is compared as a whole.
  const rnd0 = rnd;
  let s = seed0;
  const rrnd = () => (s = s * 48271 % 2147483647) / 2147483647, rri = n => Math.floor(rrnd() * n), rpick = a => a[rri(a.length)];
  return (async () => {
    let values = 0;
    for (let k = 0; k < count; k++) {
      const at = s;
      const b = builder({a: 1 + rri(4), x: 1 + rri(4)}, {L: Array.from({length: 6}, () => rri(20))});
      const p = b.proc('rec %s %s', ['d', 'i']);
      const idx = () => rpick([() => b.arg('i'), () => b.op('mod', b.arg('i'), 6), () => b.item('L', b.op('add', b.op('mod', b.arg('i'), 6), 1))])();
      const bodyElse = [];
      if (rrnd() < 0.7) bodyElse.push(b.change('a', b.item('L', idx())));
      if (rrnd() < 0.6) bodyElse.push(b.replace('L', idx(), b.op('add', b.v('a'), 1)));
      bodyElse.push(p.call(b.op('subtract', b.arg('d'), 1), idx()));
      if (rrnd() < 0.5) bodyElse.push(b.out(b.item('L', idx())));
      p.define([
        b.iff(b.cmp('lt', b.arg('d'), 1), [b.out(b.item('L', idx()))], bodyElse),
        ...(rrnd() < 0.4 ? [b.out(b.v('a'))] : [])
      ]);
      b.flag(p.call(2 + rri(4), 1 + rri(4)));
      await check('random recursive list arguments at ' + at, b.done());
      values += 1;
    }
    return values;
  })();
}

await earlyStops();
await glyphs();
await digitLetterGlyphs();
await argumentListIndexes();
await argumentIndexValues();
await comparedTextIndexes();
await externallyVisibleReads();
await numericArguments();
await uniformConstantArguments();
await tailArgumentSwap();
await recursiveArgumentCache();
boundedInlineProjects();
carryingCostShape();
const randomValues = await randomListRecursion(+(process.argv[2] ?? 1), +(process.argv[3] ?? 80));

// Recursion depth is a smoke check here; the comparison against main is reported in the PR.
// One hidden result and four hidden results must both still reach a useful fixed depth.
for (const n of [1, 4]) assert.ok(depthWorks(n, 80), `recursive depth 80 failed with ${n} carried variables`);

console.log(`block calls: targeted cases and ${randomValues} random recursive projects ok`);
