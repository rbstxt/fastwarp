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
const mul = (b, x, y) => X(b, 'operator_multiply', { NUM1: x, NUM2: y });
const div = (b, x, y) => X(b, 'operator_divide', { NUM1: x, NUM2: y });
const mod = (b, x, y) => X(b, 'operator_mod', { NUM1: x, NUM2: y });
const eq = (b, x, y) => C(b, 'operator_equals', { OPERAND1: x, OPERAND2: y });
const lt = (b, x, y) => C(b, 'operator_lt', { OPERAND1: x, OPERAND2: y });
const gt = (b, x, y) => C(b, 'operator_gt', { OPERAND1: x, OPERAND2: y });
const and = (b, x, y) => C(b, 'operator_and', { OPERAND1: x, OPERAND2: y });
const or = (b, x, y) => C(b, 'operator_or', { OPERAND1: x, OPERAND2: y });
const not = (b, x) => C(b, 'operator_not', { OPERAND: x });
const letter = (b, i, s) => X(b, 'operator_letter_of', { LETTER: i, STRING: s });
const length = (b, s) => X(b, 'operator_length', { STRING: s });
const item = (b, list, index) => X(b, 'data_itemoflist', { INDEX: index }, { LIST: [list, vid(list)] });
const listLength = (b, list) => X(b, 'data_lengthoflist', {}, { LIST: [list, vid(list)] });
const plainInput = x => Array.isArray(x) ? x : typeof x === 'boolean' ? boolText(x) : num(x);
// Inputs that are needed in two places still need two block nodes: Scratch projects do not share one node.
function cloneInput(b, input) {
  if (!Array.isArray(input)) return input;
  return input.map(part => {
    if (typeof part === 'string' && b.blocks[part]) return cloneBlock(b, part);
    return Array.isArray(part) ? [...part] : part;
  });
}
function cloneBlock(b, id) {
  const src = b.blocks[id], inputs = {};
  for (const [key, value] of Object.entries(src.inputs || {})) inputs[key] = cloneInput(b, value);
  return b.B(src.opcode, inputs, structuredClone(src.fields || {}), {
    shadow: src.shadow,
    ...(src.mutation ? { mutation: structuredClone(src.mutation) } : {})
  });
}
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
const whileDo = (b, condition, body) => b.B('control_while', { CONDITION: condition, SUBSTACK: [2, b.chain(body)] });
const forever = (b, body) => b.B('control_forever', { SUBSTACK: [2, b.chain(body)] });
const stopThis = b => b.B('control_stop', {}, { STOP_OPTION: ['this script', null] }, { mutation: { tagName: 'mutation', children: [], hasnext: 'false' } });
const wait0 = b => b.B('control_wait', { DURATION: num(0) });
const waitUntil = (b, condition) => b.B('control_wait_until', { CONDITION: condition });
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

function weighted(rnd, entries) {
  let total = 0;
  for (const e of entries) total += e[0];
  let x = rnd() * total;
  for (const e of entries) {
    x -= e[0];
    if (x <= 0) return e[1];
  }
  return entries.at(-1)[1];
}

const grammarVars = ['a', 'h', 'flag', 's', 't', 'i', 'j', 'n'];
const numericVars = ['a', 'h', 'i', 'j', 'n', 'flag'];
const mixedLists = ['L', 'M'];
const allLists = ['L', 'M', 'N', 'F'];
const fuelNames = Array.from({ length: 14 }, (_, i) => 'f' + i);
const flagNames = ['lf0', 'lf1', 'lf2', 'lf3'];
const counterNames = ['ci0', 'ci1', 'ci2', 'ci3', 'ci4', 'ci5'];
const fracNames = ['h', 'fh0', 'fh1', 'fh2', 'fh3'];

function numConst(rnd, ri, pick) {
  return num(pick([
    () => ri(7) - 2,
    () => pick([-0.75, -0.5, 0.25, 0.5, 0.75, 1.5, 2.75]),
    () => pick([0, 1, 2, 3, 10, -0]),
    () => pick(['0x2', '1e1', ' 2', '２', '-0'])
  ])());
}

function digitTextExpr(b, rnd, ri, pick) {
  return pick([
    () => join(b, variable('one'), variable('none')),
    () => letter(b, num(1 + ri(3)), variable('many')),
    () => variable(pick(['s', 't'])),
    () => item(b, 'F', num(1 + ri(2))),
    () => join(b, variable(pick(['s', 't'])), text('')),
    () => letter(b, variable('one'), text('0123456789'))
  ])();
}

function indexExpr(b, ctx, depth, simple = false) {
  const { rnd, ri, pick } = ctx;
  const v = () => variable(pick(numericVars));
  const linear = () => add(b, variable(pick(['h', 'h', 'a', 'i', 'j', 'n'])), num(1 + ri(4)));
  const choices = [
    [simple ? 24 : 16, linear],
    [simple ? 18 : 12, v],
    [18, () => num(ri(6))],
    [8, () => num(pick([-0.75, -0.5, 0.25, 0.75, 1.5, 2.7]))],
    [8, () => text('last')],
    [5, () => text('all')],
    [6, () => text(pick([' 2', '２', '0x2', '1e1', '-0', '2.7']))]
  ];
  if (!simple && depth > 0) {
    choices.push([4, () => add(b, indexExpr(b, ctx, 0, true), num(1))]);
    choices.push([3, () => add(b, variable('widx'), num(1))]);
  }
  return weighted(rnd, choices)();
}

function numericExpr(b, ctx, depth) {
  const { rnd, ri, pick } = ctx;
  const choices = [
    [18, () => numConst(rnd, ri, pick)],
    [20, () => variable(pick(numericVars))],
    [12, () => listLength(b, pick(allLists))],
    [14, () => item(b, pick(['N', 'N', 'M', 'L']), indexExpr(b, ctx, Math.max(0, depth - 1)))]
  ];
  if (depth > 0) {
    choices.push([12, () => add(b, numericExpr(b, ctx, depth - 1), numericExpr(b, ctx, depth - 1))]);
    choices.push([9, () => sub(b, numericExpr(b, ctx, depth - 1), numericExpr(b, ctx, depth - 1))]);
    choices.push([6, () => mul(b, numericExpr(b, ctx, depth - 1), num(1 + ri(3)))]);
    choices.push([4, () => div(b, numericExpr(b, ctx, depth - 1), num(1 + ri(4)))]);
    choices.push([4, () => mod(b, numericExpr(b, ctx, depth - 1), num(2 + ri(4)))]);
  }
  return weighted(rnd, choices)();
}

function valueExpr(b, ctx, depth) {
  const { rnd, pick } = ctx;
  const choices = [
    [18, () => numericExpr(b, ctx, depth)],
    [16, () => digitTextExpr(b, rnd, ctx.ri, pick)],
    [12, () => variable(pick(grammarVars))],
    [9, () => text(pick(['a', 'x', '5', '07', '', 'true', 'false', 'Infinity', 'NaN']))],
    [9, () => item(b, pick(allLists), indexExpr(b, ctx, Math.max(0, depth - 1)))]
  ];
  if (depth > 0) {
    choices.push([10, () => join(b, valueExpr(b, ctx, depth - 1), valueExpr(b, ctx, depth - 1))]);
    choices.push([5, () => letter(b, numericExpr(b, ctx, depth - 1), valueExpr(b, ctx, depth - 1))]);
  }
  return weighted(rnd, choices)();
}

function boolExpr(b, ctx, depth) {
  const { rnd, ri, pick } = ctx;
  const left = () => rnd() < 0.65 ? variable(pick(numericVars)) : numericExpr(b, ctx, 0);
  const right = () => rnd() < 0.55 ? num(ri(5) - 1) : numericExpr(b, ctx, 0);
  const choices = [
    [18, () => gt(b, left(), right())],
    [18, () => lt(b, left(), right())],
    [16, () => eq(b, left(), right())],
    [8, () => eq(b, valueExpr(b, ctx, 0), valueExpr(b, ctx, 0))],
    [5, () => variable(pick(grammarVars))]
  ];
  if (depth > 0) {
    choices.push([8, () => and(b, boolExpr(b, ctx, depth - 1), boolExpr(b, ctx, depth - 1))]);
    choices.push([8, () => or(b, boolExpr(b, ctx, depth - 1), boolExpr(b, ctx, depth - 1))]);
    choices.push([5, () => not(b, boolExpr(b, ctx, depth - 1))]);
  }
  return weighted(rnd, choices)();
}

function editPair(b, ctx, depth) {
  const { rnd, pick } = ctx;
  const list = pick(['L', 'L', 'M']);
  const at1 = indexExpr(b, ctx, 0, true);
  const at2 = indexExpr(b, ctx, 0, true);
  const value = rnd() < 0.68 ? digitTextExpr(b, rnd, ctx.ri, pick) : valueExpr(b, ctx, depth);
  return rnd() < 0.62
    ? [insert(b, list, at1, value), del(b, list, at2)]
    : [del(b, list, at1), insert(b, list, at2, value)];
}

function boundedLoop(b, ctx, depth) {
  const { rnd, ri, pick } = ctx;
  const fuel = fuelNames[ctx.fuel++ % fuelNames.length];
  const target = 1 + ri(4);
  const start = pick([-1, -0.5, 0, 0.25, 1, 2, 3, 4, 5]);
  const step = 1 + ri(2);
  const inc = change(b, fuel, step);
  const nested = pick([
    () => repeat(b, num(1), [inc]),
    () => repeat(b, num(1 + ri(2)), [inc]),
    () => iff(b, boolExpr(b, ctx, 0), [change(b, fuel, step)], [change(b, fuel, step)])
  ])();
  const body = [
    nested,
    ...randomStatements(b, ctx, Math.max(0, depth - 1), 1 + ri(3))
  ];
  const useUntil = rnd() < 0.65;
  const condition = useUntil ? gt(b, variable(fuel), num(target)) : lt(b, variable(fuel), num(target));
  const loop = useUntil ? until(b, condition, body) : whileDo(b, condition, body);
  return [set(b, fuel, num(start)), loop];
}

// Until/while loops whose exit flag is written only inside branches or inner loops, always with
// integer values. A fuel variable written in every round keeps the loop finite however the flag read
// behaves, so even a wrong flag read ends the loop, just at a wrong round.
function flagLoop(b, ctx, depth) {
  const { rnd, ri, pick } = ctx;
  const flag = pick(flagNames);
  const fuel = fuelNames[ctx.fuel++ % fuelNames.length];
  const limit = 1 + ri(3);
  const writeFlag = rnd() < 0.5 ? () => set(b, flag, num(1)) : () => change(b, flag, num(1));
  const guard = pick([
    () => gt(b, variable(fuel), num(limit)),
    () => lt(b, num(limit), variable(fuel)),
    () => gt(b, variable(fuel), num(0.5 + ri(3)))
  ])();
  let writer = writeFlag();
  if (rnd() < 0.5) writer = rnd() < 0.5
    ? iff(b, boolExpr(b, ctx, 0), [writer])
    : repeat(b, num(1), [writer]);
  const body = [
    change(b, fuel, num(1)),
    iff(b, guard, [writer]),
    ...randomStatements(b, ctx, Math.max(0, depth - 1), ri(2))
  ];
  const flagTest = rnd() < 0.5 ? eq(b, variable(flag), num(1)) : gt(b, variable(flag), num(0));
  const escape = lt(b, num(limit + 2), variable(fuel));
  const condition = rnd() < 0.5 ? or(b, flagTest, escape) : or(b, escape, flagTest);
  const loop = rnd() < 0.72 ? until(b, condition, body) : whileDo(b, not(b, condition), body);
  return [set(b, flag, num(0)), set(b, fuel, num(0)), loop];
}

// Counted loops over a counter variable. Inside, a fraction-holding variable is derived from the
// counter and used in list indexes as "variable + constant", mixed with ordinary statements.
function counterIndexLoop(b, ctx, depth) {
  const { rnd, ri, pick } = ctx;
  const counter = pick(counterNames);
  const frac = pick(['fh0', 'fh1', 'fh2', 'fh3', 'fh0', 'h']);
  const acc = pick(['sa0', 'sa1', 'sa2']);
  const count = 6 + ri(5);
  const start = pick([0, 0, 1]);
  const less = pick([0.25, 0.25, 0.5, 0.75, -0.5]);
  const derive = pick([
    () => set(b, frac, sub(b, variable(counter), num(less))),
    () => set(b, frac, sub(b, variable(counter), num(less))),
    () => set(b, frac, add(b, variable(counter), num(-less)))
  ])();
  const k = 2 + ri(2);
  const l1 = pick(['G', 'G', 'H']);
  const l2 = pick(['H', 'H', 'G']);
  const at = j => add(b, variable(frac), num(k + j));
  // Several list reads and writes in every round, all indexed linearly in the derived variable.
  // Reads accumulate into a variable; writes go to the scanned lists themselves.
  const read1 = change(b, acc, item(b, l1, cloneInput(b, at(0))));
  const second = rnd() < 0.5
    ? mul(b, item(b, l1, cloneInput(b, at(1))), item(b, l2, cloneInput(b, at(0))))
    : item(b, l2, cloneInput(b, at(1)));
  const read2 = change(b, acc, second);
  const repVal = rnd() < 0.5 ? add(b, variable(counter), num(pick([0.25, 0.5, 1]))) : numericExpr(b, ctx, 0);
  const write1 = replace(b, l1, cloneInput(b, at(0)), repVal);
  const write2 = replace(b, l2, cloneInput(b, at(1)), rnd() < 0.5 ? variable(counter) : numericExpr(b, ctx, 0));
  const use = rnd() < 0.5 ? [read1, read2, write1, write2] : [read1, write1, read2, write2];
  // Extra noise in the body writes variables only: a list write or a call in the loop would keep
  // the list analysis away from the scan, which is exactly what these loops are meant to exercise.
  const noise = [];
  for (let i = 0, n = ri(2); i < n; i++) {
    noise.push(rnd() < 0.5
      ? change(b, pick(numericVars), numericExpr(b, ctx, 0))
      : set(b, pick(numericVars), numericExpr(b, ctx, Math.max(0, depth - 1))));
  }
  const body = [
    derive,
    ...use,
    ...noise,
    change(b, counter, num(1))
  ];
  // Lists whose length changes in the same script are the interesting case, so grow or shrink the
  // target list before scanning it.
  const resize = [];
  if (rnd() < 0.8) resize.push(pushList(b, l1, numericExpr(b, ctx, 0)));
  if (rnd() < 0.4) resize.push(rnd() < 0.5 ? pushList(b, l2, valueExpr(b, ctx, 0)) : del(b, l2, text('last')));
  return [...resize, set(b, counter, num(start)), repeat(b, num(count), body)];
}

function procedureCall(b, ctx, depth) {
  const { rnd, ri, pick } = ctx;
  if (!ctx.callable.length) return null;
  const p = pick(ctx.callable);
  const values = p.names.map((name, i) => {
    if (i === 0) return num(1 + ri(3));
    return valueExpr(b, ctx, Math.max(0, depth - 1));
  });
  return call(b, p.mutation, values);
}

function simpleStatement(b, ctx, depth) {
  const { rnd, ri, pick } = ctx;
  return weighted(rnd, [
    [15, () => set(b, pick(grammarVars), valueExpr(b, ctx, depth))],
    [10, () => change(b, pick(numericVars), numericExpr(b, ctx, Math.max(0, depth - 1)))],
    [8, () => pushList(b, pick(mixedLists), valueExpr(b, ctx, depth))],
    [8, () => insert(b, pick(mixedLists), indexExpr(b, ctx, depth), valueExpr(b, ctx, depth))],
    [7, () => del(b, pick(mixedLists), indexExpr(b, ctx, depth))],
    [10, () => {
      const list = pick(['N', 'N', 'L', 'M']);
      const at = indexExpr(b, ctx, depth);
      const value = list === 'N' && rnd() < 0.6
        ? add(b, item(b, list, cloneInput(b, at)), numericExpr(b, ctx, 0))
        : valueExpr(b, ctx, depth);
      return replace(b, list, at, value);
    }],
    [12, () => editPair(b, ctx, depth)],
    [8, () => say(b, valueExpr(b, ctx, depth))],
    [5, () => say(b, listContents(pick(allLists)))],
    [4, () => set(b, 'widx', numericExpr(b, ctx, depth))]
  ])();
}

function randomStatement(b, ctx, depth) {
  const { rnd, ri } = ctx;
  const choices = [
    [48, () => [simpleStatement(b, ctx, depth)]],
    [8, () => [simpleStatement(b, ctx, depth), simpleStatement(b, ctx, depth)]]
  ];
  if (depth > 0) {
    choices.push([11, () => {
      const body = randomStatements(b, ctx, depth - 1, 1 + ri(3));
      return [rnd() < 0.5 ? iff(b, boolExpr(b, ctx, depth), body) : iff(b, boolExpr(b, ctx, depth), body, randomStatements(b, ctx, depth - 1, 1 + ri(2)))];
    }]);
    choices.push([10, () => [repeat(b, num(1 + ri(3)), randomStatements(b, ctx, depth - 1, 1 + ri(3)))],
    ]);
    choices.push([13, () => boundedLoop(b, ctx, depth)]);
    choices.push([11, () => flagLoop(b, ctx, depth)]);
    choices.push([ctx.inWarp ? 15 : 6, () => counterIndexLoop(b, ctx, depth)]);
    choices.push([7, () => {
      const c = procedureCall(b, ctx, depth);
      return c ? [c] : [simpleStatement(b, ctx, depth)];
    }]);
    choices.push([2, () => [stopThis(b)]]);
  }
  return weighted(rnd, choices)();
}

function randomStatements(b, ctx, depth, count) {
  const out = [];
  for (let i = 0; i < count; i++) out.push(...randomStatement(b, ctx, depth));
  return out;
}

function makeProcedure(b, ctx, index) {
  const { rnd, ri } = ctx;
  const names = ['fuel'];
  if (rnd() < 0.45) names.push('x');
  if (rnd() < 0.18) names.push('y');
  const warp = rnd() < 0.68;
  const recursive = rnd() < 0.78;
  const oldWarp = ctx.inWarp, oldProcedure = ctx.inProcedure;
  ctx.inWarp = warp;
  ctx.inProcedure = true;
  const mutation = procedure(b, 'rp' + index, names, warp, (m) => {
    // Some warp procedures scan a list in one counted loop instead of recursing. The loop is the
    // whole body: a counter, a fraction derived from it, and list indexes built on both.
    if (warp && rnd() < 0.3) return counterIndexLoop(b, ctx, 2);
    if (!recursive) return randomStatements(b, ctx, 2, 2 + ri(4));
    const recValues = names.map((name, i) => i === 0 ? sub(b, arg(b, 'fuel'), num(1)) : valueExpr(b, ctx, 0));
    const rec = call(b, m, recValues);
    const thenBody = [
      ...randomStatements(b, ctx, 1, 1 + ri(3)),
      ...(rnd() < 0.86 ? [rec] : []),
      ...randomStatements(b, ctx, 1, ri(2))
    ];
    const elseBody = randomStatements(b, ctx, 0, 1 + ri(2));
    return [iff(b, gt(b, arg(b, 'fuel'), num(0)), thenBody, elseBody)];
  });
  ctx.inWarp = oldWarp;
  ctx.inProcedure = oldProcedure;
  ctx.callable.push({ mutation, names, warp });
  return mutation;
}

// Broadcast and wait from inside custom blocks. Receivers yield once, so output order is meaningful.
function broadcastScenario(b, rnd, broadcasts) {
  const name = 'wide message';
  const bid = 'wide_broadcast';
  broadcasts[bid] = name;
  const waitsForReceivers = rnd() < 0.75;
  const warpSender = waitsForReceivers ? false : rnd() < 0.5;
  b.chain([
    b.hat('event_whenbroadcastreceived', { BROADCAST_OPTION: [name, bid] }),
    say(b, text('recv1')),
    ...(!warpSender && rnd() < 0.8 ? [wait0(b)] : []),
    say(b, text('recv2'))
  ]);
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
  const hat = b.hat('event_whenflagclicked');
  b.chain([
    hat,
    set(b, 'wt0', timer(b)), set(b, 'wd0', days(b)), set(b, 'wi', 0),
    repeat(b, num(3 + ri(4)), [change(b, 'wi', 1), set(b, 'wj', add(b, variable('wi'), variable('wi')))]),
    say(b, text('clock')),
    say(b, not(b, lt(b, sub(b, days(b), variable('wd0')), num(0)))),
    say(b, lt(b, sub(b, days(b), variable('wd0')), num(0.001))),
    say(b, lt(b, timer(b), num(1))),
    say(b, gt(b, days(b), num(0)))
  ]);
  return [];
}

// A warp loop that waits by the clock. A parked script keeps one-thread shortcuts visible.
function clockWarpScenario(b, rnd, ri) {
  const threshold = 12 + ri(22);
  const hold = procedure(b, 'holdclock', [], true, () => [
    set(b, 'wt0', days(b)),
    until(b, gt(b, mul(b, sub(b, days(b), variable('wt0')), num(86400000)), num(threshold)), [
      change(b, 'wc', 1)
    ])
  ]);
  const runner = b.hat('event_whenflagclicked');
  b.chain([
    runner,
    repeat(b, num(25 + ri(20)), [
      call(b, hold, []),
      change(b, 'wdone', 1)
    ])
  ]);
  const parked = b.hat('event_whenflagclicked');
  b.chain([parked, waitUntil(b, gt(b, variable('wdone'), num(4 + ri(5))))]);
  return rnd() < 0.5 ? [say(b, text('clockwarp'))] : [];
}

// Random indexes move items whose order cannot be seen. Their execution and list lengths are checked
// without letting different numbers of hidden random reads become a false difference.
function randomIndexScenario(b, rnd) {
  return [
    clear(b, 'R'), pushList(b, 'R', text('only')), pushList(b, 'R', text('only')), pushList(b, 'R', text('only')),
    rnd() < 0.5 ? insert(b, 'R', text('random'), item(b, 'R', text('random'))) : replace(b, 'R', text('random'), item(b, 'R', text('random'))),
    ...(rnd() < 0.5 ? [del(b, 'R', text('random'))] : []),
    say(b, listContents('R')), say(b, listLength(b, 'R'))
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

function initialValue(name, rnd, ri, pick) {
  if (name === 'one') return 1;
  if (name === 'none') return '';
  if (name === 'many') return pick(['0123456789', '789xyz', '４５６78']);
  if (name === 's' || name === 't') return '';
  if (fuelNames.includes(name)) return 0;
  if (name === 'widx') return ri(3);
  if (name === 'h' && rnd() < 0.48) return pick([-0.75, -0.5, 0.25, 0.75, 1.5]);
  if (name === 'flag') return pick([0, 0, 1, 2, true, false]);
  if (name === 'wt0' || name === 'wd0' || name === 'wc' || name === 'wdone' || name === 'other') return 0;
  if (flagNames.includes(name) || counterNames.includes(name) || name.startsWith('sa')) return 0;
  if (name.startsWith('fh')) return pick([-0.75, -0.5, 0.25, 0.75, 1.5]);
  return pick([
    () => ri(7) - 2,
    () => pick([-0.75, -0.5, 0.25, 0.75, 1.5, 2.75]),
    () => pick(['0', '1', '5', '07', 'x', '']),
    () => pick([true, false])
  ])();
}

function shuffled(values, rnd) {
  const a = values.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export function genWide(rnd) {
  const ri = n => Math.floor(rnd() * n), pick = a => a[ri(a.length)];
  const stage = new Blocks(), sprite = new Blocks();
  const broadcasts = {};
  const ctx = { rnd, ri, pick, fuel: 0, callable: [], inWarp: false, inProcedure: false };
  const procCount = 1 + ri(3);
  for (let i = 0; i < procCount; i++) makeProcedure(sprite, ctx, i);

  const init = [];
  if (rnd() < 0.86) init.push(set(sprite, 's', join(sprite, variable('one'), variable('none'))));
  if (rnd() < 0.76) init.push(set(sprite, 't', letter(sprite, num(1 + ri(3)), variable('many'))));
  for (const name of shuffled(grammarVars, rnd).slice(0, 2 + ri(4))) {
    if (name !== 's' && name !== 't') init.push(set(sprite, name, valueExpr(sprite, ctx, 0)));
  }

  const mainCalls = [];
  const callCount = 1 + ri(3);
  for (let i = 0; i < callCount; i++) {
    const p = pick(ctx.callable);
    mainCalls.push(call(sprite, p.mutation, p.names.map((name, k) => k === 0 ? num(1 + ri(3)) : valueExpr(sprite, ctx, 0))));
  }

  const chunks = [
    mainCalls,
    randomStatements(sprite, ctx, 2, 2 + ri(4))
  ];
  if (rnd() < 0.48) chunks.push(broadcastScenario(sprite, rnd, broadcasts));
  if (rnd() < 0.48) chunks.push(cloneScripts(sprite, rnd, ri));
  if (rnd() < 0.36) chunks.push(randomIndexScenario(sprite, rnd));
  if (rnd() < 0.38) chunks.push(clockScenario(sprite, ri));
  let clockRate = false;
  if (rnd() < 0.32) {
    clockRate = true;
    chunks.push(clockWarpScenario(sprite, rnd, ri));
  }

  const pieces = [...init];
  for (const chunk of shuffled(chunks, rnd)) pieces.push(...chunk);
  pieces.push(
    say(sprite, text('end')),
    say(sprite, variable('a')), say(sprite, variable('h')), say(sprite, variable('flag')), say(sprite, variable('s')), say(sprite, variable('t')),
    say(sprite, listContents('L')), say(sprite, listLength(sprite, 'L')),
    say(sprite, listContents('M')), say(sprite, listLength(sprite, 'M')),
    say(sprite, listContents('N')), say(sprite, listLength(sprite, 'N')),
    say(sprite, listContents('F')), say(sprite, variable('sa0')), say(sprite, variable('sa1')), say(sprite, variable('sa2')),
    say(sprite, listContents('G'))
  );
  const flag = sprite.hat('event_whenflagclicked');
  sprite.chain([flag, ...pieces]);

  if (rnd() < 0.58) {
    const other = sprite.hat('event_whenflagclicked');
    sprite.chain([other, ...randomStatements(sprite, ctx, 1, 1 + ri(4))]);
  }

  const targetBase = {
    broadcasts: {}, comments: {}, currentCostume: 0, costumes: [costume], sounds: [], volume: 100, tempo: 60
  };
  const variableNames = [
    ...grammarVars, 'one', 'none', 'many', 'widx', 'wshared', 'wi', 'wj', 'ws', 'wt0', 'wd0', 'wc', 'wdone', 'other', ...fuelNames, ...flagNames, ...counterNames, 'fh0', 'fh1', 'fh2', 'fh3', 'sa0', 'sa1', 'sa2'
  ];
  return {
    targets: [
      { ...targetBase, isStage: true, name: 'Stage', variables: {}, lists: { id_out: ['out', []] }, broadcasts, blocks: stage.blocks, layerOrder: 0 },
      { ...targetBase, isStage: false, name: 'S', variables: Object.fromEntries(variableNames.map(name => [vid(name), [name, initialValue(name, rnd, ri, pick)]])),
        lists: {
          id_L: ['L', ['a', 'b', 'c', 'd']], id_M: ['M', ['x', 'y', 'z']], id_N: ['N', [10.5, 20.5, 30.5, 40.5, 50.5]],
          id_F: ['F', ['4', '5']], id_W: ['W', []], id_CL: ['CL', []], id_R: ['R', []],
          id_G: ['G', Array.from({ length: 16 }, (_, i) => i * 10 + 3.5)],
          id_H: ['H', Array.from({ length: 16 }, (_, i) => -(i * 7 + 2))]
        }, blocks: sprite.blocks, visible: true, x: 0, y: 0, size: 100, direction: 90, draggable: false, rotationStyle: 'all around', layerOrder: 1 }
    ],
    monitors: [], extensions: [], meta: { semver: '3.0.0', vm: '0.2.0', agent: '' }, wideClockRate: clockRate
  };
}

function fakeClock(start, stepPerRead = 0) {
  const RealDate = Date;
  const state = { now: start, step: stepPerRead };
  const read = () => {
    const at = state.now;
    state.now += state.step;
    return at;
  };
  class FakeDate extends RealDate {
    constructor(...args) { args.length ? super(...args) : super(read()); }
    static now() { return read(); }
  }
  return { state, FakeDate, RealDate };
}

function randomStream(seed) {
  let x = seed >>> 0 || 1;
  return () => (x = (x * 1664525 + 1013904223) >>> 0) / 0x100000000;
}

export async function twWide(p, frames = 24) {
  const clock = fakeClock(Date.UTC(2026, 2, 3, 4, 5, 6), p.wideClockRate ? 1 : 0);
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
      if (!clock.state.step) clock.state.now += 1000 / 30;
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

export async function bwWide(p, frames = 24) {
  const clock = fakeClock(Date.UTC(2026, 2, 3, 4, 5, 6), p.wideClockRate ? 1 : 0);
  const { runtime } = await loadProjectData({
    projectBytes: new TextEncoder().encode(JSON.stringify(p)),
    assetBytes: async () => null,
    rtBytes, bwcBytes,
    renderer: createFallbackRenderer(null),
    audio: new HostAudio({ headless: true }),
    monitors: null,
    env: { now: () => clock.FakeDate.now(), random: randomStream(9103) }
  });
  runtime.greenFlag();
  for (let i = 0; i < frames; i++) {
    runtime.step();
    if (!clock.state.step) clock.state.now += 1000 / 30;
  }
  const stage = runtime.targets.find(t => t.isStage);
  const out = stage.info.lists.find(l => l.name === 'out');
  return { out: stage.readListItems(out, 0, stage.listLength(out)), active: runtime.threads.length };
}

const norm = v => Array.isArray(v) ? v.map(norm) : typeof v === 'string' && String(Number(v)) === v && v !== 'NaN' ? Number(v) : v;
const same = (a, b) => Object.is(norm(a), norm(b));
const different = (x, y) => x.length !== y.length || x.some((v, i) => !same(v, y[i]));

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
    const active = !p.wideClockRate && (a.active || b.active) ? ` active ${a.active}/${b.active}` : '';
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
