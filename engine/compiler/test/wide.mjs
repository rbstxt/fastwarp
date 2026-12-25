// Wider random projects: pausing custom blocks, clone-local lists, broadcasts, and the clock.
// They need the real runtime and scheduler, so these run through web/host instead of mockrt.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { loadProjectData } from '../../web/host/loader.js';
import HostAudio from '../../web/host/audio.js';
import createFallbackRenderer from '../../web/host/fallback-renderer.js';

const root = new URL('../../', import.meta.url).pathname;
const req = createRequire(import.meta.url);
const quietWarn = console.warn, quietInfo = console.info;
console.warn = console.info = () => {};
const VM = req(root + 'tools/ref/dist/vm.cjs');
console.warn = quietWarn; console.info = quietInfo;
const rtBytes = new Uint8Array(fs.readFileSync(root + 'dist/rt.wasm'));
const bwcBytes = new Uint8Array(fs.readFileSync(root + 'dist/bwc.wasm'));
const assetId = 'cd21514d0531fdffb22204e0ec5ed84a';
const costume = { name: 'c', assetId, md5ext: assetId + '.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0 };

class Blocks {
  constructor() { this.blocks = {}; this.id = 0; }
  B(opcode, inputs = {}, fields = {}, extra = {}) {
    const k = 'w' + this.id++;
    this.blocks[k] = { opcode, next: null, parent: null, inputs, fields, shadow: false, topLevel: false, ...extra };
    return k;
  }
  chain(ids) {
    ids = ids.flat().filter(Boolean);
    for (let i = 1; i < ids.length; i++) {
      this.blocks[ids[i - 1]].next = ids[i];
      blocksParent(this.blocks, ids[i], ids[i - 1]);
    }
    return ids[0] ?? null;
  }
  hat(opcode, fields = {}) { return this.B(opcode, {}, fields, { topLevel: true }); }
}
function blocksParent(blocks, k, parent) { blocks[k].parent = parent; }
const num = x => [1, [4, Object.is(x, -0) ? '-0' : String(x)]];
const text = x => [1, [10, String(x)]];
const boolText = x => [1, [10, x ? 'true' : 'false']];
const vid = name => 'id_' + name;
const variable = name => [3, [12, name, vid(name)], [10, '']];
const listContents = name => [3, [13, name, vid(name)], [10, '']];

function X(b, opcode, inputs = {}, fields = {}) { return [3, b.B(opcode, inputs, fields), [10, '']]; }
function C(b, opcode, inputs = {}, fields = {}) { return [2, b.B(opcode, inputs, fields)]; }
const join = (b, x, y) => X(b, 'operator_join', { STRING1: x, STRING2: y });
const add = (b, x, y) => X(b, 'operator_add', { NUM1: x, NUM2: y });
const sub = (b, x, y) => X(b, 'operator_subtract', { NUM1: x, NUM2: y });
const eq = (b, x, y) => C(b, 'operator_equals', { OPERAND1: x, OPERAND2: y });
const lt = (b, x, y) => C(b, 'operator_lt', { OPERAND1: x, OPERAND2: y });
const gt = (b, x, y) => C(b, 'operator_gt', { OPERAND1: x, OPERAND2: y });
const letter = (b, i, s) => X(b, 'operator_letter_of', { LETTER: i, STRING: s });
const length = (b, s) => X(b, 'operator_length', { STRING: s });
const item = (b, list, index) => X(b, 'data_itemoflist', { INDEX: index }, { LIST: [list, vid(list)] });
const listLength = (b, list) => X(b, 'data_lengthoflist', {}, { LIST: [list, vid(list)] });
const plainInput = x => Array.isArray(x) ? x : typeof x === 'boolean' ? boolText(x) : num(x);
const set = (b, name, value) => b.B('data_setvariableto', { VALUE: plainInput(value) }, { VARIABLE: [name, vid(name)] });
const change = (b, name, value) => b.B('data_changevariableby', { VALUE: plainInput(value) }, { VARIABLE: [name, vid(name)] });
const say = (b, value) => b.B('data_addtolist', { ITEM: value }, { LIST: ['out', 'id_out'] });
const pushList = (b, list, value) => b.B('data_addtolist', { ITEM: value }, { LIST: [list, vid(list)] });
const replace = (b, list, index, value) => b.B('data_replaceitemoflist', { INDEX: index, ITEM: value }, { LIST: [list, vid(list)] });
const insert = (b, list, index, value) => b.B('data_insertatlist', { INDEX: index, ITEM: value }, { LIST: [list, vid(list)] });
const del = (b, list, index) => b.B('data_deleteoflist', { INDEX: index }, { LIST: [list, vid(list)] });
const clear = (b, list) => b.B('data_deletealloflist', {}, { LIST: [list, vid(list)] });
const iff = (b, condition, body, elseBody = null) => {
  const inputs = { CONDITION: condition, SUBSTACK: [2, b.chain(body)] };
  if (elseBody) inputs.SUBSTACK2 = [2, b.chain(elseBody)];
  return b.B(elseBody ? 'control_if_else' : 'control_if', inputs);
};
const repeat = (b, times, body) => b.B('control_repeat', { TIMES: times, SUBSTACK: [2, b.chain(body)] });
const until = (b, condition, body) => b.B('control_repeat_until', { CONDITION: condition, SUBSTACK: [2, b.chain(body)] });
const stopThis = b => b.B('control_stop', {}, { STOP_OPTION: ['this script', null] }, { mutation: { tagName: 'mutation', children: [], hasnext: 'false' } });
const wait0 = b => b.B('control_wait', { DURATION: num(0) });
const timer = b => X(b, 'sensing_timer');
const days = b => X(b, 'sensing_dayssince2000');
const arg = (b, name) => X(b, 'argument_reporter_string_number', {}, { VALUE: [name, null] });

function procedure(b, name, names, warp, body) {
  const ids = names.map((_, i) => String.fromCharCode(65 + i));
  const mutation = { tagName: 'mutation', children: [], proccode: name + ' %s'.repeat(names.length), argumentids: JSON.stringify(ids), warp: String(warp) };
  const full = { ...mutation, argumentnames: JSON.stringify(names), argumentdefaults: JSON.stringify(names.map(() => '')) };
  const inputs = {};
  for (let i = 0; i < names.length; i++) {
    const shown = b.B('argument_reporter_string_number', {}, { VALUE: [names[i], null] }, { shadow: true });
    inputs[ids[i]] = [1, shown];
  }
  const proto = b.B('procedures_prototype', inputs, {}, { shadow: true, mutation: full });
  const def = b.B('procedures_definition', { custom_block: [1, proto] }, {}, { topLevel: true });
  blocksParent(b.blocks, proto, def);
  b.chain([def, ...body(mutation, ids)]);
  return mutation;
}
const call = (b, mutation, values) => {
  const ids = JSON.parse(mutation.argumentids);
  return b.B('procedures_call', Object.fromEntries(ids.map((id, i) => [id, values[i]])), {}, { mutation });
};

// repeat until whose condition is only a variable written inside the loop, with stop nested in another loop.
function flagLoopScenario(b, rnd, ri) {
  const limit = 2 + ri(4), stop = rnd() < 0.65;
  const body = [
    change(b, 'wi', 1),
    iff(b, gt(b, variable('wi'), num(limit)), [
      set(b, 'wflag', true),
      repeat(b, num(1 + ri(2)), [
        change(b, 'wj', 1),
        ...(stop ? [stopThis(b)] : [])
      ])
    ])
  ];
  return [
    set(b, 'wflag', false), set(b, 'wi', 0), set(b, 'wj', 0),
    until(b, variable('wflag'), body),
    say(b, text('loop')), say(b, variable('wi')), say(b, variable('wj'))
  ];
}

// Recursive warp and non-warp custom blocks sharing the same variables. Depth is small and explicit.
function recursionScenario(b, rnd, ri) {
  const sharedChange = () => [change(b, 'wshared', 1), pushList(b, 'W', variable('wshared'))];
  const makeBody = (mutation, plain) => [
    change(b, 'wshared', 1),
    iff(b, gt(b, arg(b, 'fuel'), num(0)), [
      call(b, mutation, [sub(b, arg(b, 'fuel'), num(1))]),
      ...(plain && rnd() < 0.7 ? [wait0(b)] : []),
      ...sharedChange()
    ], sharedChange())
  ];
  const warpMutation = procedure(b, 'rwarp', ['fuel'], true, m => makeBody(m, false));
  const plainMutation = procedure(b, 'rplain', ['fuel'], false, m => makeBody(m, true));
  const depth = 2 + ri(3);
  return [
    set(b, 'wshared', 0), clear(b, 'W'),
    call(b, warpMutation, [num(depth)]),
    call(b, plainMutation, [num(depth)]),
    say(b, text('rec')), say(b, variable('wshared')), say(b, listContents('W'))
  ];
}

// One list is read while the same edit is being made, with Scratch's odd index spellings.
function listScenario(b, rnd, ri, pick) {
  const oddIndex = () => pick([
    () => text('last'), () => text('all'), () => text('2.7'), () => text(' 2'), () => text('２'),
    () => text('0x2'), () => text('1e1'), () => text('-0'), () => num(ri(5) - 1), () => add(b, variable('widx'), num(1))
  ])();
  const statements = [
    clear(b, 'L'),
    pushList(b, 'L', text('a0')), pushList(b, 'L', text('b1')), pushList(b, 'L', text('c2')),
    set(b, 'widx', 1 + ri(2)),
    replace(b, 'L', add(b, variable('widx'), num(1)), join(b, item(b, 'L', add(b, variable('widx'), num(1))), text('!'))),
    insert(b, 'L', oddIndex(), item(b, 'L', text('last'))),
    rnd() < 0.5 ? del(b, 'L', oddIndex()) : replace(b, 'L', oddIndex(), item(b, 'L', oddIndex())),
    rnd() < 0.35 ? del(b, 'L', text('all')) : del(b, 'L', text('last')),
    // Every item is the same, so a random place is still deterministic in the output
    // while insert/replace/delete move a list with several items.
    clear(b, 'R'), pushList(b, 'R', text('only')), pushList(b, 'R', text('only')), pushList(b, 'R', text('only')),
    rnd() < 0.5 ? insert(b, 'R', text('random'), item(b, 'R', text('random'))) : replace(b, 'R', text('random'), item(b, 'R', text('random'))),
    ...(rnd() < 0.5 ? [del(b, 'R', text('random'))] : []),
    say(b, text('list')), say(b, listContents('L')), say(b, listLength(b, 'L')), say(b, listContents('R')), say(b, listLength(b, 'R'))
  ];
  return statements;
}

// Text built one letter at a time, including spellings whose numeric conversion is special.
function textScenario(b, rnd, ri, pick) {
  const alphabet = pick(['0123456789', '０１２３４５', ' 5x-0+', 'abc1e3x']);
  const count = 3 + ri(5);
  const spell = pick(['0x10', '1e3', ' 5', '-0', 'Infinity', '１２', '007', 'NaN']);
  return [
    set(b, 'ws', text('')), set(b, 'wi', 0),
    repeat(b, num(count), [
      change(b, 'wi', 1),
      set(b, 'ws', join(b, variable('ws'), letter(b, variable('wi'), text(alphabet))))
    ]),
    say(b, text('text')), say(b, variable('ws')), say(b, length(b, variable('ws'))),
    say(b, eq(b, text(spell), num(5))),
    say(b, eq(b, letter(b, num(1), text(spell)), text(spell[0] ?? ''))),
    say(b, eq(b, variable('ws'), variable('ws')))
  ];
}

// Broadcast and wait from inside custom blocks. Receivers yield once, so output order is meaningful.
function broadcastScenario(b, rnd, broadcasts) {
  const name = 'wide message';
  const bid = 'wide_broadcast';
  broadcasts[bid] = name;
  // A warp procedure waiting for a receiver that itself waits is a real 500 ms warp
  // timeout in scratch-vm. Keep that rare shape out of the bulk fuzzer; non-warp
  // procedures cover tick waits here.
  const waitsForReceivers = rnd() < 0.75;
  const warpSender = waitsForReceivers ? false : rnd() < 0.5;
  const receiver = b.chain([
    b.hat('event_whenbroadcastreceived', { BROADCAST_OPTION: [name, bid] }),
    say(b, text('recv1')),
    ...(!warpSender && rnd() < 0.8 ? [wait0(b)] : []),
    say(b, text('recv2'))
  ]);
  void receiver;
  const senderMutation = procedure(b, 'send', ['tag'], warpSender, () => [
    say(b, join(b, text('pre'), arg(b, 'tag'))),
    b.B(waitsForReceivers ? 'event_broadcastandwait' : 'event_broadcast', { BROADCAST_INPUT: [1, [11, name, bid]] }),
    ...(!warpSender && rnd() < 0.7 ? [wait0(b)] : []),
    say(b, join(b, text('post'), arg(b, 'tag')))
  ]);
  return [
    call(b, senderMutation, [text('x')]),
    ...(rnd() < 0.5 ? [call(b, senderMutation, [text('y')])] : []),
    say(b, text('after-send'))
  ];
}

// Timer and days since 2000 stay fixed while one frame's work is still running.
function clockScenario(b, ri) {
  return [
    set(b, 'wt0', timer(b)), set(b, 'wd0', days(b)), set(b, 'wi', 0),
    repeat(b, num(3 + ri(4)), [change(b, 'wi', 1), set(b, 'wj', add(b, variable('wi'), variable('wi')))]),
    say(b, text('clock')),
    say(b, eq(b, variable('wt0'), timer(b))),
    say(b, eq(b, variable('wd0'), days(b))),
    say(b, lt(b, timer(b), num(1))),
    say(b, gt(b, days(b), num(0)))
  ];
}

function cloneMenu(b) {
  const menu = b.B('control_create_clone_of_menu', {}, { CLONE_OPTION: ['_myself_', null] }, { shadow: true });
  return b.B('control_create_clone_of', { CLONE_OPTION: [1, menu] });
}

// A clone receives a deep copy of its local list, deletes it inside loops, and reports what it saw.
function cloneScripts(b, rnd, ri) {
  const cloneHat = b.hat('control_start_as_clone');
  b.chain([
    cloneHat,
    say(b, text('clone-start')),
    repeat(b, num(1 + ri(3)), [
      del(b, 'CL', rnd() < 0.5 ? text('last') : num(1)),
      insert(b, 'CL', num(1), listLength(b, 'CL')),
      ...(rnd() < 0.35 ? [clear(b, 'CL')] : [])
    ]),
    say(b, join(b, text('clone-seen'), listContents('CL'))),
    say(b, listLength(b, 'CL')),
    until(b, eq(b, listLength(b, 'CL'), num(0)), [del(b, 'CL', text('last'))]),
    say(b, join(b, text('clone-list'), listContents('CL'))),
    b.B('control_delete_this_clone')
  ]);
  return [
    clear(b, 'CL'), pushList(b, 'CL', text('c0')), pushList(b, 'CL', text('c1')), pushList(b, 'CL', text('c2')),
    say(b, join(b, text('before'), listContents('CL'))),
    cloneMenu(b),
    repeat(b, num(1 + ri(2)), [del(b, 'CL', text('last'))]),
    say(b, join(b, text('original'), listContents('CL')))
  ];
}

export function genWide(rnd) {
  const ri = n => Math.floor(rnd() * n), pick = a => a[ri(a.length)];
  const stage = new Blocks(), sprite = new Blocks();
  const broadcasts = {};
  const loopHat = sprite.hat('event_whenflagclicked');
  sprite.chain([loopHat, ...flagLoopScenario(sprite, rnd, ri)]);
  const flag = sprite.hat('event_whenflagclicked');
  const pieces = [
    ...recursionScenario(sprite, rnd, ri),
    ...listScenario(sprite, rnd, ri, pick),
    ...textScenario(sprite, rnd, ri, pick),
    ...broadcastScenario(sprite, rnd, broadcasts),
    ...clockScenario(sprite, ri),
    ...cloneScripts(sprite, rnd, ri)
  ];
  sprite.chain([flag, ...pieces]);
  for (const b of [stage, sprite]) for (const block of Object.values(b.blocks)) {
    // Statement inputs made by hand do not need parent links, but prototypes do. Scratch accepts either.
    if (block.opcode === 'procedures_prototype') block.shadow = true;
  }
  const targetBase = {
    broadcasts: {}, comments: {}, currentCostume: 0, costumes: [costume], sounds: [], volume: 100, tempo: 60
  };
  return {
    targets: [
      { ...targetBase, isStage: true, name: 'Stage', variables: {}, lists: { id_out: ['out', []] }, broadcasts, blocks: stage.blocks, layerOrder: 0 },
      { ...targetBase, isStage: false, name: 'S', variables: {
        id_wflag: ['wflag', false], id_wi: ['wi', 0], id_wj: ['wj', 0], id_widx: ['widx', 0], id_ws: ['ws', ''], id_wshared: ['wshared', 0], id_wt0: ['wt0', 0], id_wd0: ['wd0', 0]
      }, lists: { id_L: ['L', []], id_R: ['R', []], id_W: ['W', []], id_CL: ['CL', []] }, blocks: sprite.blocks, visible: true, x: 0, y: 0, size: 100, direction: 90, draggable: false, rotationStyle: 'all around', layerOrder: 1 }
    ],
    monitors: [], extensions: [], meta: { semver: '3.0.0', vm: '0.2.0', agent: '' }
  };
}

function fakeClock(start) {
  const RealDate = Date;
  const state = { now: start };
  class FakeDate extends RealDate {
    constructor(...args) { args.length ? super(...args) : super(state.now); }
    static now() { return state.now; }
  }
  return { state, FakeDate, RealDate };
}

function randomStream(seed) {
  let x = seed >>> 0 || 1;
  return () => (x = (x * 1664525 + 1013904223) >>> 0) / 0x100000000;
}

export async function twWide(p, frames = 14) {
  const clock = fakeClock(Date.UTC(2026, 2, 3, 4, 5, 6));
  const oldDate = global.Date, oldRandom = Math.random;
  global.Date = clock.FakeDate;
  Math.random = randomStream(9103);
  try {
    const vm = new VM();
    vm.setCompilerOptions({ enabled: false });
    vm.runtime.currentStepTime = 1000 / 30;
    let err;
    vm.on('COMPILE_ERROR', (t, e) => { err = e; });
    await vm.loadProject(JSON.stringify(p));
    vm.greenFlag();
    for (let i = 0; i < frames; i++) {
      vm.runtime._step();
      clock.state.now += 1000 / 30;
    }
    if (err) throw err;
    const stage = vm.runtime.getTargetForStage();
    const out = Object.values(stage.variables).find(v => v.name === 'out');
    return { out: out ? out.value : [], active: vm.runtime.threads.length };
  } finally {
    global.Date = oldDate;
    Math.random = oldRandom;
  }
}

export async function bwWide(p, frames = 14) {
  const clock = fakeClock(Date.UTC(2026, 2, 3, 4, 5, 6));
  const { runtime } = await loadProjectData({
    projectBytes: new TextEncoder().encode(JSON.stringify(p)),
    assetBytes: async () => null,
    rtBytes, bwcBytes,
    renderer: createFallbackRenderer(null),
    audio: new HostAudio({ headless: true }),
    monitors: null,
    env: { now: () => clock.state.now, random: randomStream(9103) }
  });
  runtime.greenFlag();
  for (let i = 0; i < frames; i++) {
    runtime.step();
    clock.state.now += 1000 / 30;
  }
  const stage = runtime.targets.find(t => t.isStage);
  const out = stage.info.lists.find(l => l.name === 'out');
  return { out: stage.readListItems(out, 0, stage.listLength(out)), active: runtime.threads.length };
}

const norm = v => Array.isArray(v) ? v.map(norm) : typeof v === 'string' && String(Number(v)) === v && v !== 'NaN' ? Number(v) : v;
const same = (a, b) => Object.is(a, b) || (a === 0 && b === 0);
const different = (x, y) => x.length !== y.length || x.some((v, i) => !same(norm(v), norm(y[i])));

export async function checkWide(rnd, n, { save = null } = {}) {
  let bad = 0, values = 0;
  for (let k = 0; k < n; k++) {
    const atProject = k;
    const p = genWide(rnd);
    let a, b;
    try { a = await twWide(p); } catch (x) {
      bad++;
      if (bad < 4) console.log('WIDE TW FAILED project', atProject, String(x.stack ?? x).slice(0, 400));
      continue;
    }
    try { b = await bwWide(p); } catch (x) {
      bad++;
      if (bad < 4) console.log('WIDE CRASH project', atProject, String(x.stack ?? x).slice(0, 400));
      if (save) fs.writeFileSync(`${save}/wide-${atProject}.json`, JSON.stringify(p));
      continue;
    }
    values += a.out.length;
    const active = a.active || b.active ? ` active ${a.active}/${b.active}` : '';
    if (active || different(a.out, b.out ?? [])) {
      bad++;
      if (bad < 5) {
        console.log(`WIDE DIFF project ${atProject}${active}\n  Scratch  ${JSON.stringify(a.out).slice(0, 500)}\n  FastWarp ${JSON.stringify(b.out).slice(0, 500)}`);
      }
      if (save) fs.writeFileSync(`${save}/wide-${atProject}.json`, JSON.stringify(p));
    }
  }
  console.log(`wide fuzz: ${n} projects, ${values} values, ${bad} bad`);
  return bad || !values;
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  let seed = +(process.argv[2] ?? 1), count = +(process.argv[3] ?? 20);
  const rnd = () => (seed = seed * 48271 % 2147483647) / 2147483647;
  process.exit(await checkWide(rnd, count, { save: root + 'out' }) ? 1 : 0);
}
