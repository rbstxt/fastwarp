// Verify compiled code against the Scratch/TurboWarp interpreter when the host
// writes arbitrary values (slider monitors, debugger/editor pushVariable, cloud)
// into variables between frames.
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
const NUM_HOST_VALUES = [1.5, -0, 500, 1e10, Infinity];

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
  const v = name => [3, [12, name, 'id_' + name], [10, '']];
  const op = (name, a, b) => [3, B('operator_' + name, { NUM1: a, NUM2: b }), [10, '']];
  const cmp = (name, a, b) => [2, B('operator_' + name, { OPERAND1: a, OPERAND2: b })];
  const not = a => [2, B('operator_not', { OPERAND: a })];
  const mathop = (fn, a) => [3, B('operator_mathop', { NUM: a }, { OPERATOR: [fn, null] }), [10, '']];
  const item = (list, idx) => [3, B('data_itemoflist', { INDEX: idx }, { LIST: [list, 'id_' + list] }), [10, '']];
  const set = (name, val) => B('data_setvariableto', { VALUE: val }, { VARIABLE: [name, 'id_' + name] });
  const chg = (name, val) => B('data_changevariableby', { VALUE: val }, { VARIABLE: [name, 'id_' + name] });
  const if_ = (cond, body) => B('control_if', { CONDITION: cond, SUBSTACK: [2, chain(body)] });
  const rep = (n, body) => B('control_repeat', { TIMES: n, SUBSTACK: [2, chain(body)] });
  const until = (cond, body) => B('control_repeat_until', { CONDITION: cond, SUBSTACK: [2, chain(body)] });
  const wait0 = () => B('control_wait', { DURATION: num(0) });

  function finish(procBody) {
    const mutation = { tagName: 'mutation', children: [], proccode: 'go', argumentids: '[]', warp: 'true' };
    const proto = B('procedures_prototype', {}, {}, { shadow: true, mutation: { ...mutation, argumentnames: '[]', argumentdefaults: '[]' } });
    const def = B('procedures_definition', { custom_block: [1, proto] }, {}, { topLevel: true });
    blocks[proto].parent = def;
    chain(def, procBody);
    const call1 = B('procedures_call', {}, {}, { mutation });
    const call2 = B('procedures_call', {}, {}, { mutation });
    chain(B('event_whenflagclicked', {}, {}, { topLevel: true }), call1, wait0(), call2);
    const assetId = 'cd21514d0531fdffb22204e0ec5ed84a';
    return {
      targets: [{
        isStage: true, name: 'Stage', blocks,
        variables: Object.fromEntries(Object.entries(vars).map(([k, val]) => ['id_' + k, [k, val]])),
        lists: Object.fromEntries(Object.entries(lists).map(([k, arr]) => ['id_' + k, [k, arr]])),
        broadcasts: {}, comments: {}, currentCostume: 0,
        costumes: [{ name: 'c', assetId, md5ext: assetId + '.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0 }],
        sounds: [], volume: 100, layerOrder: 0, tempo: 60,
      }],
      monitors: [], extensions: [],
      meta: { semver: '3.0.0', vm: '0.2.0', agent: '' },
    };
  }
  return { num, str, v, op, cmp, not, mathop, item, set, chg, if_, rep, until, finish };
}

async function runCompiled(project, varName, hostVal) {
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
  const entry = stage.variableByName(varName);
  assert.ok(entry, `compiled missing variable ${varName}`);
  stage.writeVariable(entry, hostVal);
  for (let i = 0; i < 5; i++) runtime.step();
  const out = {};
  for (const v of stage.info.variables) out[v.name] = stage.readVariable(v);
  return out;
}

async function runInterpreter(project, varName, hostVal) {
  const vm = new VM();
  vm.setCompilerOptions({ enabled: false });
  vm.runtime.currentStepTime = 1000 / 30;
  await vm.loadProject(JSON.stringify(project));
  vm.greenFlag();
  vm.runtime._step();
  const stage = vm.runtime.getTargetForStage();
  const v = stage.variables['id_' + varName];
  assert.ok(v, `vm missing variable ${varName}`);
  v.value = hostVal;
  for (let i = 0; i < 5; i++) vm.runtime._step();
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
  return a === b;
}

async function checkCase(label, project, varName, fields, values = ALL_HOST_VALUES) {
  const failures = [];
  for (const val of values) {
    const got = await runCompiled(project, varName, val);
    const want = await runInterpreter(project, varName, val);
    for (const f of fields) {
      if (!sameVal(got[f], want[f])) {
        const fmt = x => Object.is(x, -0) ? '-0' : typeof x === 'number' && !Number.isFinite(x) ? String(x) : JSON.stringify(x);
        failures.push(`${label} [${varName}=${fmt(val)}] field ${f}: compiled=${fmt(got[f])}, vm=${fmt(want[f])}`);
      }
    }
  }
  return failures;
}

// Case 1a: Variable whose Scratch code only ever assigns small integer constants (-1 / 1)
// inside a non-unrolled repeat 10 loop. Tests slider/numeric host writes (including 500 * 5000000
// which overflows i32 if wrongly bounded to [-1, 1]).
const projConstVarNum = (() => {
  const b = makeBuilder({ k: 1, frame: 0, sum: 0, prod: 0, inv: 0, eq1: 0, out_k: 0 });
  return b.finish([
    b.chg('frame', b.num(1)),
    b.set('sum', b.num(0)),
    b.set('prod', b.num(0)),
    b.rep(b.num(10), [
      b.chg('sum', b.v('k')),
      b.set('prod', b.op('multiply', b.v('k'), b.num(5000000))),
      b.set('inv', b.op('divide', b.num(1), b.v('k'))),
      b.set('eq1', b.cmp('equals', b.v('k'), b.num(1))),
      b.if_(b.cmp('equals', b.v('frame'), b.num(1)), [
        b.set('k', b.num(-1)),
      ]),
    ]),
    b.set('out_k', b.op('multiply', b.v('k'), b.num(10))),
  ]);
})();

// Case 1b: Same loop-local constant-int pattern, with static type widened outside the loop
// so all 7 host values (including NaN and "abc") are checked against the interpreter.
const projConstVarWide = (() => {
  const b = makeBuilder({ k: 1, frame: 0, sum: 0, prod: 0, inv: 0, eq1: 0, out_k: 0 });
  return b.finish([
    b.chg('frame', b.num(1)),
    b.if_(b.cmp('equals', b.v('frame'), b.num(99)), [
      b.set('k', b.str('x')),
    ]),
    b.set('sum', b.num(0)),
    b.set('prod', b.num(0)),
    b.rep(b.num(10), [
      b.chg('sum', b.v('k')),
      b.set('prod', b.op('multiply', b.v('k'), b.num(5000000))),
      b.set('inv', b.op('divide', b.num(1), b.v('k'))),
      b.set('eq1', b.cmp('equals', b.v('k'), b.num(1))),
      b.if_(b.cmp('equals', b.v('frame'), b.num(1)), [
        b.set('k', b.num(-1)),
      ]),
    ]),
    b.set('out_k', b.op('multiply', b.v('k'), b.num(10))),
  ]);
})();

// Case 2: Variables relied on by float_guards (sdx in non_nan, ddx in finite).
const projFloatGuards = (() => {
  const b = makeBuilder(
    { frame: 0, sdx: 0.5, ddx: 1.0, mx: 0, hit: 0, steps: 0, out_sdx: 0, out_inv: 0 },
    { map: [0, 0, 0, 0, 1] },
  );
  return b.finish([
    b.chg('frame', b.num(1)),
    b.if_(b.cmp('equals', b.v('frame'), b.num(99)), [
      b.set('sdx', b.op('divide', b.num(0), b.num(0))),
      b.set('ddx', b.op('divide', b.num(0), b.num(0))),
    ]),
    b.set('mx', b.num(0)),
    b.set('hit', b.num(0)),
    b.set('steps', b.num(0)),
    b.until(b.cmp('equals', b.v('hit'), b.num(1)), [
      b.chg('sdx', b.v('ddx')),
      b.chg('mx', b.num(1)),
      b.chg('steps', b.num(1)),
      b.if_(b.not(b.cmp('equals', b.item('map', b.op('add', b.v('mx'), b.num(1))), b.num(0))), [
        b.set('hit', b.num(1)),
      ]),
    ]),
    b.set('out_sdx', b.v('sdx')),
    b.set('out_inv', b.op('divide', b.num(1), b.v('sdx'))),
  ]);
})();

// Case 3a: Variable relied on by remember_floors in a non-unrolled repeat 10 loop (pure-num static type).
// Floor result itself (mx, sum, inv_mx) must match the interpreter on all 7 host values.
const projRememberFloorsNum = (() => {
  const b = makeBuilder({ px: 2.25, mx: 0, sum: 0, inv_mx: 0 });
  return b.finish([
    b.set('sum', b.num(0)),
    b.rep(b.num(10), [
      b.set('mx', b.mathop('floor', b.v('px'))),
      b.set('inv_mx', b.op('divide', b.num(1), b.v('mx'))),
      b.chg('sum', b.v('mx')),
    ]),
  ]);
})();

// Case 3b: Variable relied on by remember_floors with widened static type (all 7 values including lo = px - mx).
const projRememberFloorsWide = (() => {
  const b = makeBuilder({ frame: 0, px: 2.25, mx: 0, lo: 0, sum: 0, inv_mx: 0 });
  return b.finish([
    b.chg('frame', b.num(1)),
    b.if_(b.cmp('equals', b.v('frame'), b.num(99)), [
      b.set('px', b.str('x')),
    ]),
    b.set('sum', b.num(0)),
    b.rep(b.num(10), [
      b.set('mx', b.mathop('floor', b.v('px'))),
      b.set('lo', b.op('subtract', b.v('px'), b.v('mx'))),
      b.set('inv_mx', b.op('divide', b.num(1), b.v('mx'))),
      b.chg('sum', b.v('mx')),
    ]),
  ]);
})();

const allFailures = [
  ...(await checkCase('const_var(num)', projConstVarNum, 'k', ['sum', 'prod', 'inv', 'eq1', 'out_k', 'k'], NUM_HOST_VALUES)),
  ...(await checkCase('const_var(wide)', projConstVarWide, 'k', ['sum', 'prod', 'inv', 'eq1', 'out_k', 'k'], ALL_HOST_VALUES)),
  ...(await checkCase('float_guards(sdx)', projFloatGuards, 'sdx', ['steps', 'mx', 'out_sdx', 'out_inv'], ALL_HOST_VALUES)),
  ...(await checkCase('float_guards(ddx)', projFloatGuards, 'ddx', ['steps', 'mx', 'out_sdx', 'out_inv'], ALL_HOST_VALUES)),
  ...(await checkCase('remember_floors(num)', projRememberFloorsNum, 'px', ['mx', 'sum', 'inv_mx'], ALL_HOST_VALUES)),
  ...(await checkCase('remember_floors(wide)', projRememberFloorsWide, 'px', ['mx', 'lo', 'sum', 'inv_mx'], ALL_HOST_VALUES)),
];

if (allFailures.length) {
  console.error('hostwrites FAILURES:');
  for (const f of allFailures) console.error('  ' + f);
  process.exit(1);
}
console.log('hostwrites: all host-written variable tests matched interpreter');
