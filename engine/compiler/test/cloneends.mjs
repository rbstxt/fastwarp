// A clone deleted inside a custom block ends its script there. What its caller and the block had put in variables by
// then must be in memory, also where values travel as hidden results of the call. Real host, against the interpreter.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { loadProjectData } from '../../web/host/loader.js';
import HostAudio from '../../web/host/audio.js';
import createFallbackRenderer from '../../web/host/fallback-renderer.js';

const root = new URL('../../', import.meta.url).pathname;
console.warn = console.info = () => {};
const VM = createRequire(import.meta.url)(root + 'tools/ref/dist/vm.cjs');
const rtBytes = new Uint8Array(fs.readFileSync(process.env.RT || root + 'dist/rt.wasm'));
const bwcBytes = new Uint8Array(fs.readFileSync(process.env.BWC || root + 'dist/bwc.wasm'));

function project(pad, order, loops, ending) {
  let id = 0; const blocks = {};
  const B = (opcode, inputs = {}, fields = {}, extra = {}) => { const k = 'b' + id++; blocks[k] = { opcode, next: null, parent: null, inputs, fields, shadow: false, topLevel: false, ...extra }; return k; };
  const chain = ids => { for (let i = 1; i < ids.length; i++) { blocks[ids[i - 1]].next = ids[i]; blocks[ids[i]].parent = ids[i - 1]; } return ids[0]; };
  const num = x => [1, [4, String(x)]], v = k => [3, [12, k, k], [10, '']], R = (...a) => [3, B(...a), [10, '']];
  const arg = () => R('argument_reporter_string_number', {}, { VALUE: ['a', null] });
  const plus = (a, b) => R('operator_add', { NUM1: a, NUM2: b }), above = (a, b) => [2, B('operator_gt', { OPERAND1: a, OPERAND2: b })];
  const set = (k, x) => B('data_setvariableto', { VALUE: x }, { VARIABLE: [k, k] }), add = (k, x) => B('data_changevariableby', { VALUE: x }, { VARIABLE: [k, k] });
  const note = x => set('log', R('operator_join', { STRING1: v('log'), STRING2: R('operator_join', { STRING1: x, STRING2: [1, [10, ',']] }) }));
  const iff = (c, body) => B('control_if', { CONDITION: c, SUBSTACK: [2, chain(body)] });
  const kill = () => ending === 'delete' ? B('control_delete_this_clone') : B('control_stop', {}, { STOP_OPTION: ['this script', null] }, { mutation: { tagName: 'mutation', children: [], hasnext: 'false' } });
  const fill = () => Array.from({ length: pad }, (_, i) => add('w', num(i)));
  const proc = (name, args, body) => {
    const mutation = { tagName: 'mutation', children: [], proccode: name + args.map(() => ' %s').join(''), argumentids: JSON.stringify(args), warp: 'true' };
    const proto = B('procedures_prototype', {}, {}, { shadow: true, mutation: { ...mutation, argumentnames: JSON.stringify(args), argumentdefaults: JSON.stringify(args.map(() => '')) } });
    chain([B('procedures_definition', { custom_block: [1, proto] }, {}, { topLevel: true }), ...body]);
    return (...x) => B('procedures_call', Object.fromEntries(args.map((a, i) => [a, x[i]])), {}, { mutation });
  };
  const deeper = proc('deeper', ['a'], [set('z', plus(arg(), num(100))), ...fill(), kill(), set('z', num(300))]);
  const p = proc('gone', ['a'], ({
    before: () => [kill(), set('z', num(50)), ...fill()],
    after: () => [set('z', arg()), ...fill(), kill(), set('z', num(51))],
    between: () => [set('z', arg()), kill(), ...fill(), add('z', num(3))],
    nested: () => [set('z', num(9)), ...fill(), deeper(v('z')), add('z', num(1))],
    sometimes: () => [iff(above(arg(), num(2)), [kill()]), set('z', plus(arg(), num(40))), ...fill()],
    reads: () => [add('z', num(2)), ...fill(), iff(above(v('z'), num(8)), [kill()]), add('z', num(10))],
  })[order]());
  const step = () => [set('z', plus(v('z'), num(2))), p(v('w')), add('w', v('z'))];
  const run = proc('run', [], [...(loops ? [B('control_repeat', { TIMES: num(4), SUBSTACK: [2, chain(step())] })] : step()), note(v('z')), set('z', num(77))]);
  const menu = B('control_create_clone_of_menu', {}, { CLONE_OPTION: ['_myself_', null] }, { shadow: true });
  chain([B('event_whenflagclicked', {}, {}, { topLevel: true }), B('control_create_clone_of', { CLONE_OPTION: [1, menu] }), B('control_wait', { DURATION: num(0) }), note(v('z')), B('control_wait', { DURATION: num(0) }), note(v('w'))]);
  chain([B('control_start_as_clone', {}, {}, { topLevel: true }), run(), note(v('z')), set('z', num(88))]);
  const assetId = 'cd21514d0531fdffb22204e0ec5ed84a', costumes = [{ name: 'c', assetId, md5ext: assetId + '.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0 }];
  const target = { lists: {}, broadcasts: {}, comments: {}, currentCostume: 0, costumes, sounds: [], volume: 100 };
  return { targets: [
    { ...target, isStage: true, name: 'Stage', blocks: {}, variables: { z: ['z', 5], w: ['w', 1], log: ['log', ''] }, layerOrder: 0, tempo: 60 },
    { ...target, isStage: false, name: 'S', blocks, variables: {}, layerOrder: 1, visible: true, x: 0, y: 0, size: 100, direction: 90, draggable: false, rotationStyle: 'all around' },
  ], monitors: [], extensions: [], meta: { semver: '3.0.0', vm: '0.2.0', agent: '' } };
}

async function compiled(p) {
  const { runtime } = await loadProjectData({ projectBytes: new TextEncoder().encode(JSON.stringify(p)), assetBytes: async () => null, rtBytes, bwcBytes, renderer: createFallbackRenderer(null), audio: new HostAudio({ headless: true }), monitors: null, env: {} });
  runtime.greenFlag();
  for (let i = 0; i < 6; i++) runtime.step();
  const stage = runtime.getTargetForStage();
  return Object.fromEntries(stage.info.variables.map(v => [v.name, stage.readVariable(v)]));
}

async function interpreted(p) {
  const vm = new VM();
  vm.setCompilerOptions({ enabled: false });
  vm.runtime.currentStepTime = 1000 / 30;
  await vm.loadProject(JSON.stringify(p));
  vm.greenFlag();
  for (let i = 0; i < 6; i++) vm.runtime._step();
  return Object.fromEntries(Object.values(vm.runtime.getTargetForStage().variables).map(v => [v.name, v.value]));
}

let count = 0, bad = 0;
for (const pad of [0, 30]) for (const order of ['before', 'after', 'between', 'nested', 'sometimes', 'reads']) for (const loops of [false, true]) for (const ending of ['delete', 'stop']) {
  const p = project(pad, order, loops, ending), a = await interpreted(p), b = await compiled(p);
  count++;
  if (['z', 'w', 'log'].some(k => String(a[k]) !== String(b[k]))) { bad++; console.log('DIFF', pad, order, loops, ending, JSON.stringify(a), JSON.stringify(b)); }
}
console.log(`scripts ended inside blocks: ${count} projects, ${bad} bad`);
process.exit(bad ? 1 : 0);
