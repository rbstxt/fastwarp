// Verify dead-on-entry constant-int promotion in repeat loops (const_loop_ints / def_before_read)
// against the Scratch/TurboWarp interpreter across edge cases, early exits, calls, repeat counts,
// multi-script observation, and host writes between frames.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { loadProjectData } from '../../web/host/loader.js';
import HostAudio from '../../web/host/audio.js';
import createFallbackRenderer from '../../web/host/fallback-renderer.js';

const root = new URL('../../', import.meta.url).pathname;
const req = createRequire(import.meta.url);
console.warn = console.info = () => {};
const VM = req(root + 'tools/ref/dist/vm.cjs');
const rtBytes = new Uint8Array(fs.readFileSync(process.env.RT || root + 'dist/rt.wasm'));
const bwcBytes = new Uint8Array(fs.readFileSync(process.env.BWC || root + 'dist/bwc.wasm'));

const ALL_HOST_VALUES = [1.5, -0, 500, 1e10, NaN, Infinity, 'abc'];
const REPEAT_COUNTS = [0, -3, NaN, '3', 0.4, 0.5];

function makeBuilder(vars, lists = {}) {
  let id = 0;
  const blocks = {};
  const procs = {};
  const broadcasts = {};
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
  const num = x => [1, [4, Object.is(x, -0) ? '-0' : String(x)]];
  const str = x => [1, [10, String(x)]];
  const v = name => [3, [12, name, 'id_' + name], [10, '']];
  const op = (name, a, b) => [3, B('operator_' + name, { NUM1: a, NUM2: b }), [10, '']];
  const cmp = (name, a, b) => [2, B('operator_' + name, { OPERAND1: a, OPERAND2: b })];
  const not = c => [2, B('operator_not', { OPERAND: c })];
  const set = (name, val) => B('data_setvariableto', { VALUE: val }, { VARIABLE: [name, 'id_' + name] });
  const chg = (name, val) => B('data_changevariableby', { VALUE: val }, { VARIABLE: [name, 'id_' + name] });
  const if_ = (cond, body, els = null) => {
    const inputs = { CONDITION: cond, SUBSTACK: [2, chain(body)] };
    if (els) inputs.SUBSTACK2 = [2, chain(els)];
    return B(els ? 'control_if_else' : 'control_if', inputs);
  };
  const rep = (times, body) => B('control_repeat', { TIMES: times, SUBSTACK: [2, chain(body)] });
  const until = (cond, body) => B('control_repeat_until', { CONDITION: cond, SUBSTACK: [2, chain(body)] });
  const wait0 = () => B('control_wait', { DURATION: [1, [5, '0']] });
  const stopThis = () => B('control_stop', {}, { STOP_OPTION: ['this script', null] }, { mutation: { tagName: 'mutation', children: [], hasnext: 'false' } });
  const ret = val => B('procedures_return', { VALUE: val });
  const show = () => B('looks_show');
  const broadcastWait = name => {
    const bid = 'bc_' + name;
    broadcasts[bid] = name;
    return B('event_broadcastandwait', { BROADCAST_INPUT: [1, [11, name, bid]] });
  };
  const whenBroadcast = (name, body) => {
    const bid = 'bc_' + name;
    broadcasts[bid] = name;
    chain(B('event_whenbroadcastreceived', {}, { BROADCAST_OPTION: [name, bid] }, { topLevel: true }), body);
  };
  const defProc = (name, body, warp = true, isReporter = false) => {
    const mutation = {
      tagName: 'mutation', children: [], proccode: name, argumentids: '[]',
      warp: warp ? 'true' : 'false',
      ...(isReporter ? { return: '1' } : {}),
    };
    const proto = B('procedures_prototype', {}, {}, {
      shadow: true,
      mutation: { ...mutation, argumentnames: '[]', argumentdefaults: '[]' },
    });
    const def = B('procedures_definition', { custom_block: [1, proto] }, {}, { topLevel: true });
    blocks[proto].parent = def;
    chain(def, body);
    procs[name] = mutation;
  };
  const callStmt = name => {
    assert.ok(procs[name], `missing proc ${name}`);
    return B('procedures_call', {}, {}, { mutation: procs[name] });
  };
  const callExpr = name => {
    assert.ok(procs[name], `missing proc ${name}`);
    return [3, B('procedures_call', {}, {}, { mutation: procs[name] }), [10, '']];
  };
  const flag = body => chain(B('event_whenflagclicked', {}, {}, { topLevel: true }), body);

  const pack = () => {
    const assetId = 'cd21514d0531fdffb22204e0ec5ed84a';
    return {
      targets: [{
        isStage: true, name: 'Stage', blocks,
        variables: Object.fromEntries(Object.entries(vars).map(([k, val]) => ['id_' + k, [k, val]])),
        lists: Object.fromEntries(Object.entries(lists).map(([k, arr]) => ['id_' + k, [k, arr]])),
        broadcasts, comments: {}, currentCostume: 0,
        costumes: [{ name: 'c', assetId, md5ext: assetId + '.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0 }],
        sounds: [], volume: 100, layerOrder: 0, tempo: 60,
      }],
      monitors: [], extensions: [],
      meta: { semver: '3.0.0', vm: '0.2.0', agent: '' },
    };
  };

  // Two-frame harness: runs `run` proc in frame 1, waits 0 (host writes here), runs `run` proc in frame 2.
  const finishTwoFrame = (body, extraSetup = null) => {
    defProc('run', body, true);
    if (extraSetup) extraSetup();
    flag([callStmt('run'), wait0(), callStmt('run')]);
    return pack();
  };

  return {
    num, str, v, op, cmp, not, set, chg, if_, rep, until, wait0, stopThis, ret, show,
    broadcastWait, whenBroadcast, defProc, callStmt, callExpr, flag, pack, finishTwoFrame,
  };
}

async function runCompiled(project, writes = []) {
  const bytes = new TextEncoder().encode(JSON.stringify(project));
  const { runtime } = await loadProjectData({
    projectBytes: bytes,
    assetBytes: async () => null,
    rtBytes,
    bwcBytes,
    renderer: createFallbackRenderer(null),
    audio: new HostAudio({ headless: true }),
    monitors: null,
    env: {},
  });
  runtime.greenFlag();
  runtime.step();
  const stage = runtime.getTargetForStage();
  for (const [varName, hostVal] of writes) {
    const entry = stage.variableByName(varName);
    assert.ok(entry, `compiled missing variable ${varName}`);
    stage.writeVariable(entry, hostVal);
  }
  for (let i = 0; i < 6; i++) runtime.step();
  const out = {};
  for (const v of stage.info.variables) out[v.name] = stage.readVariable(v);
  return out;
}

async function runInterpreter(project, writes = []) {
  const vm = new VM();
  vm.setCompilerOptions({ enabled: false });
  vm.runtime.currentStepTime = 1000 / 30;
  await vm.loadProject(JSON.stringify(project));
  vm.greenFlag();
  vm.runtime._step();
  const stage = vm.runtime.getTargetForStage();
  for (const [varName, hostVal] of writes) {
    const v = stage.variables['id_' + varName];
    assert.ok(v, `vm missing variable ${varName}`);
    v.value = hostVal;
  }
  for (let i = 0; i < 6; i++) vm.runtime._step();
  const out = {};
  for (const x of Object.values(stage.variables)) {
    if (x.type !== 'broadcast_msg') out[x.name] = x.value;
  }
  return out;
}

function sameVal(a, b) {
  if (typeof a === 'number' && typeof b === 'number') {
    if (Number.isNaN(a) && Number.isNaN(b)) return true;
    return Object.is(a, b);
  }
  // Scratch VM stores numeric literals from data_setvariableto as strings until coerced;
  // compare canonical numeric equality only when both parse to identical non-empty numbers
  // and neither is a non-numeric string, while preserving -0 and exact strings like "abc".
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'string' && b !== '' && b.trim() === b && !Number.isNaN(Number(b))) {
    return Object.is(a, Number(b));
  }
  if (typeof b === 'number' && typeof a === 'string' && a !== '' && a.trim() === a && !Number.isNaN(Number(a))) {
    return Object.is(Number(a), b);
  }
  return false;
}

const fmt = x => Object.is(x, -0) ? '-0' : typeof x === 'number' && !Number.isFinite(x) ? String(x) : JSON.stringify(x);

async function checkMatrix(label, project, writeSets, fields) {
  const failures = [];
  for (const writes of writeSets) {
    const got = await runCompiled(project, writes);
    const want = await runInterpreter(project, writes);
    for (const f of fields) {
      if (!sameVal(got[f], want[f])) {
        const tag = writes.map(([k, val]) => `${k}=${fmt(val)}`).join(', ');
        failures.push(`${label} [${tag}] field ${f}: compiled=${fmt(got[f])}, vm=${fmt(want[f])}`);
      }
    }
  }
  return failures;
}

const failures = [];

// ---------------------------------------------------------------------------
// 1. Written before read in every path of round 1, NOT written in one path of a later round.
// ---------------------------------------------------------------------------

// 1a: Outer loop writes v on round 1 only (round > 1 skips writing v in else branch).
// def_before_read must NOT treat v as dead-on-entry; round 1 must overwrite and later rounds keep it.
const projLaterRoundSkip = (() => {
  const b = makeBuilder({ frame: 0, i: 0, v: 0, sum: 0, out_v: 0 });
  return b.finishTwoFrame([
    b.chg('frame', b.num(1)),
    b.if_(b.cmp('equals', b.v('frame'), b.num(99)), [b.set('v', b.str('x'))]),
    b.set('i', b.num(0)),
    b.set('sum', b.num(0)),
    b.rep(b.num(10), [
      b.chg('i', b.num(1)),
      b.if_(b.cmp('equals', b.v('i'), b.num(1)), [
        b.set('v', b.num(1)),
      ], [
        b.if_(b.cmp('equals', b.v('i'), b.num(5)), [
          b.set('v', b.num(-1)),
        ]),
      ]),
      b.chg('sum', b.v('v')),
    ]),
    b.set('out_v', b.op('add', b.v('v'), b.num(0))),
  ]);
})();
failures.push(...await checkMatrix('1a.later_round_skip', projLaterRoundSkip, ALL_HOST_VALUES.map(x => [['v', x]]), ['sum', 'out_v', 'v']));

// 1b: Written unconditionally on every path of round 1, then inner loop writes v only in one branch.
const projDefThenPartialInner = (() => {
  const b = makeBuilder({ frame: 0, i: 0, j: 0, v: 0, sum: 0, out_v: 0 });
  return b.finishTwoFrame([
    b.chg('frame', b.num(1)),
    b.if_(b.cmp('equals', b.v('frame'), b.num(99)), [b.set('v', b.str('x'))]),
    b.set('sum', b.num(0)),
    b.set('i', b.num(0)),
    b.rep(b.num(10), [
      b.chg('i', b.num(1)),
      b.if_(b.cmp('gt', b.v('i'), b.num(5)), [
        b.set('v', b.num(2)),
      ], [
        b.set('v', b.num(-1)),
      ]),
      b.set('j', b.num(0)),
      b.rep(b.num(3), [
        b.chg('j', b.num(1)),
        b.if_(b.cmp('equals', b.v('j'), b.num(2)), [
          b.set('v', b.num(3)),
        ]),
        b.chg('sum', b.v('v')),
      ]),
    ]),
    b.set('out_v', b.op('add', b.v('v'), b.num(0))),
  ]);
})();
failures.push(...await checkMatrix('1b.def_then_partial_inner', projDefThenPartialInner, ALL_HOST_VALUES.map(x => [['v', x]]), ['sum', 'out_v', 'v']));

// 1c: Inner repeat with unknown count (can be 0!) writing v — must NOT be considered definitely-run!
const projUnknownInnerRepeat = (() => {
  const b = makeBuilder({ frame: 0, inner_n: 0, v: 0, sum: 0, out_v: 0 });
  return b.finishTwoFrame([
    b.chg('frame', b.num(1)),
    b.if_(b.cmp('equals', b.v('frame'), b.num(99)), [b.set('v', b.str('x'))]),
    b.set('sum', b.num(0)),
    b.rep(b.num(10), [
      b.rep(b.v('inner_n'), [
        b.set('v', b.num(1)),
      ]),
      b.chg('sum', b.v('v')),
    ]),
    b.set('out_v', b.v('v')),
  ]);
})();
failures.push(...await checkMatrix(
  '1c.unknown_inner_repeat(n=0)',
  projUnknownInnerRepeat,
  ALL_HOST_VALUES.map(x => [['inner_n', 0], ['v', x]]),
  ['sum', 'out_v', 'v'],
));

// ---------------------------------------------------------------------------
// 2. Repeat counts: 0, negative (-3), NaN, "3", 0.4, 0.5 — read v after the loop.
//    When count rounds to <= 0, v must keep its old value (text, fraction, -0, NaN, Inf).
// ---------------------------------------------------------------------------

// 2a: Variable repeat count with direct dead-entry write (set v 1 / set v -1) and until-guard pattern (side).
const projRepeatCounts = (() => {
  const b = makeBuilder({ frame: 0, cnt: 1, i: 0, v: 0, hit: 0, side: 0, sum: 0, out_v: 0, out_side: 0 });
  return b.finishTwoFrame([
    b.chg('frame', b.num(1)),
    b.if_(b.cmp('equals', b.v('frame'), b.num(99)), [
      b.set('v', b.str('x')),
      b.set('side', b.str('y')),
      b.set('cnt', b.str('z')),
    ]),
    b.set('i', b.num(0)),
    b.set('sum', b.num(0)),
    b.rep(b.v('cnt'), [
      b.chg('i', b.num(1)),
      b.if_(b.cmp('gt', b.v('i'), b.num(1)), [
        b.set('v', b.num(-1)),
      ], [
        b.set('v', b.num(1)),
      ]),
      b.set('hit', b.num(0)),
      b.until(b.cmp('equals', b.v('hit'), b.num(1)), [
        b.set('side', b.num(2)),
        b.set('hit', b.num(1)),
      ]),
      b.chg('sum', b.op('add', b.v('v'), b.v('side'))),
    ]),
    b.set('out_v', b.v('v')),
    b.set('out_side', b.v('side')),
  ]);
})();
const countWriteSets = [];
for (const cnt of REPEAT_COUNTS) {
  for (const initV of [1.5, -0, 'abc', NaN, Infinity]) {
    countWriteSets.push([['cnt', cnt], ['v', initV], ['side', initV]]);
  }
}
failures.push(...await checkMatrix('2a.repeat_counts(var)', projRepeatCounts, countWriteSets, ['i', 'sum', 'v', 'side', 'out_v', 'out_side']));

// 2b: Literal repeat counts (0, -3, 0.4, 0.5) with host-written v (fraction / text / -0).
for (const lit of [0, -3, 0.4, 0.5]) {
  const b = makeBuilder({ frame: 0, v: 0, sum: 0, out_v: 0 });
  const proj = b.finishTwoFrame([
    b.chg('frame', b.num(1)),
    b.if_(b.cmp('equals', b.v('frame'), b.num(99)), [b.set('v', b.str('x'))]),
    b.set('sum', b.num(0)),
    b.rep(b.num(lit), [
      b.set('v', b.num(7)),
      b.chg('sum', b.v('v')),
    ]),
    b.set('out_v', b.v('v')),
  ]);
  failures.push(...await checkMatrix(
    `2b.repeat_lit(${lit})`,
    proj,
    [1.5, -0, 'abc', NaN, Infinity].map(x => [['v', x]]),
    ['sum', 'v', 'out_v'],
  ));
}

// ---------------------------------------------------------------------------
// 3. Variable read by: (a) loop's own condition/count, (b) nested loop,
//    (c) called block (both inlined & non-inlined), (d) another script after the loop.
// ---------------------------------------------------------------------------

// 3a-i: Variable read by the repeat loop's own count: repeat (v) { set v 1; ... }
const projSelfCount = (() => {
  const b = makeBuilder({ frame: 0, v: 1, sum: 0, rounds: 0, out_v: 0 });
  return b.finishTwoFrame([
    b.chg('frame', b.num(1)),
    b.if_(b.cmp('equals', b.v('frame'), b.num(99)), [b.set('v', b.str('x'))]),
    b.set('sum', b.num(0)),
    b.set('rounds', b.num(0)),
    b.rep(b.v('v'), [
      b.set('v', b.num(2)),
      b.chg('rounds', b.num(1)),
      b.chg('sum', b.v('v')),
    ]),
    b.set('out_v', b.v('v')),
  ]);
})();
failures.push(...await checkMatrix(
  '3a.self_repeat_count',
  projSelfCount,
  [0, -3, 0.4, 0.5, 3, 3.6, '3', NaN, 'abc', -0].map(x => [['v', x]]),
  ['rounds', 'sum', 'v', 'out_v'],
));

// 3a-ii: Variable read by until loop's own condition: repeat until (v = 1) { set v 1; ... }
const projSelfUntil = (() => {
  const b = makeBuilder({ frame: 0, v: 0, rounds: 0, out_v: 0 });
  return b.finishTwoFrame([
    b.chg('frame', b.num(1)),
    b.if_(b.cmp('equals', b.v('frame'), b.num(99)), [b.set('v', b.str('x'))]),
    b.set('rounds', b.num(0)),
    b.until(b.cmp('equals', b.v('v'), b.num(1)), [
      b.set('v', b.num(1)),
      b.chg('rounds', b.num(1)),
    ]),
    b.set('out_v', b.v('v')),
  ]);
})();
failures.push(...await checkMatrix(
  '3a.self_until_cond',
  projSelfUntil,
  [1, 1.5, 0, -0, NaN, 'abc', '1'].map(x => [['v', x]]),
  ['rounds', 'v', 'out_v'],
));

// 3b: Read by a nested loop (before write in outer round 1, and in nested until condition).
const projNestedReadBeforeDef = (() => {
  const b = makeBuilder({ frame: 0, v: 0, sum: 0, out_v: 0 });
  return b.finishTwoFrame([
    b.chg('frame', b.num(1)),
    b.if_(b.cmp('equals', b.v('frame'), b.num(99)), [b.set('v', b.str('x'))]),
    b.set('sum', b.num(0)),
    b.rep(b.num(5), [
      b.rep(b.num(2), [
        b.chg('sum', b.v('v')),
      ]),
      b.set('v', b.num(1)),
    ]),
    b.set('out_v', b.v('v')),
  ]);
})();
failures.push(...await checkMatrix(
  '3b.nested_read_before_def',
  projNestedReadBeforeDef,
  ALL_HOST_VALUES.map(x => [['v', x]]),
  ['sum', 'v', 'out_v'],
));

// 3c-i: Read by a small inlined custom block BEFORE set v 1, and AFTER set v 1.
const projCalledRead = (() => {
  const b = makeBuilder({ frame: 0, v: 0, before_sum: 0, after_sum: 0, out_v: 0 });
  b.defProc('read_before', [b.chg('before_sum', b.v('v'))], true);
  b.defProc('read_after', [b.chg('after_sum', b.v('v'))], true);
  return b.finishTwoFrame([
    b.chg('frame', b.num(1)),
    b.if_(b.cmp('equals', b.v('frame'), b.num(99)), [b.set('v', b.str('x'))]),
    b.set('before_sum', b.num(0)),
    b.set('after_sum', b.num(0)),
    b.rep(b.num(6), [
      b.callStmt('read_before'),
      b.set('v', b.num(2)),
      b.callStmt('read_after'),
    ]),
    b.set('out_v', b.v('v')),
  ]);
})();
failures.push(...await checkMatrix(
  '3c.called_block_reads',
  projCalledRead,
  ALL_HOST_VALUES.map(x => [['v', x]]),
  ['before_sum', 'after_sum', 'v', 'out_v'],
));

// 3c-ii: Small inlined custom block writes a non-integer (1.5) to v inside the loop!
// Directly exercises the .Call guard in const_writes_walk.
const projCalledWritesFrac = (() => {
  const b = makeBuilder({ frame: 0, v: 0, sum: 0, out_v: 0 });
  b.defProc('write_frac', [b.set('v', b.num(1.5))], true);
  return b.finishTwoFrame([
    b.chg('frame', b.num(1)),
    b.if_(b.cmp('equals', b.v('frame'), b.num(99)), [b.set('v', b.str('x'))]),
    b.set('sum', b.num(0)),
    b.rep(b.num(6), [
      b.set('v', b.num(1)),
      b.callStmt('write_frac'),
      b.chg('sum', b.v('v')),
    ]),
    b.set('out_v', b.v('v')),
  ]);
})();
failures.push(...await checkMatrix(
  '3c.inlined_call_writes_frac',
  projCalledWritesFrac,
  [1.5, -0, 'abc'].map(x => [['v', x]]),
  ['sum', 'v', 'out_v'],
));

// 3d: Read by another script after the loop (via broadcast and wait) AND flush inside the loop (show).
// Directly exercises give_back updating c.loc[v] even when flush() cleared dirty bit 4 inside the loop.
const projOtherScriptAndFlush = (() => {
  const b = makeBuilder({ frame: 0, cnt: 5, v: 0, same_after: 0, other_after: 0 });
  b.defProc('run', [
    b.chg('frame', b.num(1)),
    b.if_(b.cmp('equals', b.v('frame'), b.num(99)), [
      b.set('v', b.str('x')),
      b.set('cnt', b.str('z')),
    ]),
    b.rep(b.v('cnt'), [
      b.set('v', b.num(3)),
      b.show(),
    ]),
    b.set('same_after', b.v('v')),
  ], true);
  b.whenBroadcast('observe', [
    b.set('other_after', b.v('v')),
  ]);
  b.flag([
    b.callStmt('run'),
    b.broadcastWait('observe'),
    b.wait0(),
    b.callStmt('run'),
    b.broadcastWait('observe'),
  ]);
  return b.pack();
})();
failures.push(...await checkMatrix(
  '3d.other_script_and_flush',
  projOtherScriptAndFlush,
  [
    [['cnt', 5], ['v', 1.5]],
    [['cnt', 5], ['v', 'abc']],
    [['cnt', 0], ['v', 1.5]],
    [['cnt', 0], ['v', 'abc']],
    [['cnt', 0.4], ['v', -0]],
    [['cnt', 0.5], ['v', 'abc']],
  ],
  ['v', 'same_after', 'other_after'],
));

// ---------------------------------------------------------------------------
// 4. "stop this script" and procedures_return in the middle of the round:
//    both BEFORE v is written (must preserve pre-loop value) and AFTER v is written
//    (must flush new integer value to memory / return value).
// ---------------------------------------------------------------------------

// 4a: "stop this script" BEFORE set v 1 (abort=1 must keep pre-loop value of v).
const projStopBeforeDef = (() => {
  const b = makeBuilder({ frame: 0, abort: 0, v: 0, ran: 0 });
  b.defProc('body', [
    b.rep(b.num(8), [
      b.if_(b.cmp('equals', b.v('abort'), b.num(1)), [
        b.stopThis(),
      ]),
      b.set('v', b.num(4)),
      b.chg('ran', b.num(1)),
    ]),
  ], true);
  b.flag([
    b.chg('frame', b.num(1)),
    b.if_(b.cmp('equals', b.v('frame'), b.num(99)), [b.set('v', b.str('x'))]),
    b.callStmt('body'),
    b.wait0(),
    b.callStmt('body'),
  ]);
  return b.pack();
})();
failures.push(...await checkMatrix(
  '4a.stop_this_before_def',
  projStopBeforeDef,
  [
    ...ALL_HOST_VALUES.map(x => [['abort', 1], ['v', x]]),
    [['abort', 0], ['v', 1.5]],
    [['abort', 0], ['v', 'abc']],
  ],
  ['v', 'ran'],
));

// 4b: "stop this script" AFTER set v 1 (abort=1 must flush v=4, not leave pre-loop value or 9).
const projStopAfterDef = (() => {
  const b = makeBuilder({ frame: 0, abort: 0, v: 0, ran: 0, observed: 0 });
  b.defProc('body', [
    b.rep(b.num(8), [
      b.set('v', b.num(4)),
      b.if_(b.cmp('equals', b.v('abort'), b.num(1)), [
        b.stopThis(),
      ]),
      b.set('v', b.num(9)),
      b.chg('ran', b.num(1)),
    ]),
  ], true);
  b.flag([
    b.chg('frame', b.num(1)),
    b.if_(b.cmp('equals', b.v('frame'), b.num(99)), [b.set('v', b.str('x'))]),
    b.callStmt('body'),
    b.wait0(),
    b.callStmt('body'),
  ]);
  // Second script reads v on a later frame after script 1 stopped.
  b.flag([
    b.wait0(),
    b.wait0(),
    b.set('observed', b.v('v')),
  ]);
  return b.pack();
})();
failures.push(...await checkMatrix(
  '4b.stop_this_after_def',
  projStopAfterDef,
  [
    ...ALL_HOST_VALUES.map(x => [['abort', 1], ['v', x]]),
    [['abort', 0], ['v', 1.5]],
    [['abort', 0], ['v', 'abc']],
  ],
  ['v', 'ran', 'observed'],
));

// 4c: procedures_return BEFORE set v 1 (abort=1 must return pre-loop value & leave v untouched).
const projReturnBeforeDef = (() => {
  const b = makeBuilder({ frame: 0, abort: 0, v: 0, res: 0, out_v: 0 });
  b.defProc('calc', [
    b.rep(b.num(8), [
      b.if_(b.cmp('equals', b.v('abort'), b.num(1)), [
        b.ret(b.v('v')),
      ]),
      b.set('v', b.num(5)),
    ]),
    b.ret(b.op('add', b.v('v'), b.num(100))),
  ], true, true);
  b.flag([
    b.chg('frame', b.num(1)),
    b.if_(b.cmp('equals', b.v('frame'), b.num(99)), [b.set('v', b.str('x'))]),
    b.set('res', b.callExpr('calc')),
    b.set('out_v', b.v('v')),
    b.wait0(),
    b.set('res', b.callExpr('calc')),
    b.set('out_v', b.v('v')),
  ]);
  return b.pack();
})();
failures.push(...await checkMatrix(
  '4c.return_before_def',
  projReturnBeforeDef,
  [
    ...ALL_HOST_VALUES.map(x => [['abort', 1], ['v', x]]),
    [['abort', 0], ['v', 1.5]],
    [['abort', 0], ['v', 'abc']],
  ],
  ['res', 'v', 'out_v'],
));

// 4d: procedures_return AFTER set v 1 (abort=1 must return 15 and flush v=5).
const projReturnAfterDef = (() => {
  const b = makeBuilder({ frame: 0, abort: 0, v: 0, res: 0, out_v: 0 });
  b.defProc('calc', [
    b.rep(b.num(8), [
      b.set('v', b.num(5)),
      b.if_(b.cmp('equals', b.v('abort'), b.num(1)), [
        b.ret(b.op('add', b.v('v'), b.num(10))),
      ]),
      b.set('v', b.num(8)),
    ]),
    b.ret(b.op('add', b.v('v'), b.num(100))),
  ], true, true);
  b.flag([
    b.chg('frame', b.num(1)),
    b.if_(b.cmp('equals', b.v('frame'), b.num(99)), [b.set('v', b.str('x'))]),
    b.set('res', b.callExpr('calc')),
    b.set('out_v', b.v('v')),
    b.wait0(),
    b.set('res', b.callExpr('calc')),
    b.set('out_v', b.v('v')),
  ]);
  return b.pack();
})();
failures.push(...await checkMatrix(
  '4d.return_after_def',
  projReturnAfterDef,
  [
    ...ALL_HOST_VALUES.map(x => [['abort', 1], ['v', x]]),
    [['abort', 0], ['v', 1.5]],
    [['abort', 0], ['v', 'abc']],
  ],
  ['res', 'v', 'out_v'],
));

if (failures.length) {
  console.error('deadentry FAILURES:');
  for (const f of failures) console.error('  ' + f);
  process.exit(1);
}
console.log('deadentry: all dead-on-entry repeat loop tests matched interpreter');
