// Randomized check for compile-time loop folding inside the compiler:
// compiled FastWarp (folding always on) and real TurboWarp must agree, and
// loops that can be precomputed must actually be reported folded.
// usage: node fold.mjs [seed] [count]
import fs from 'fs';
import { tw } from './fuzz.mjs';
import { mock, fill } from './mockrt.mjs';

const bwcMod = new WebAssembly.Module(fs.readFileSync(new URL('../../dist/bwc.wasm', import.meta.url)));
function bwStats(p) {
  const e = new WebAssembly.Instance(bwcMod, {}).exports; e.__wasm_call_ctors?.();
  const src = Buffer.from(JSON.stringify(p)), q = e.bwc_alloc(src.length) >>> 0; new Uint8Array(e.memory.buffer).set(src, q);
  const c = e.bwc_parse(q, src.length) >>> 0, m = mock(), base = m.alloc(e.bwc_size(c)); e.bwc_emit(c, base);
  const r = new Uint32Array(e.memory.buffer, c, 8), b = i => new Uint8Array(e.memory.buffer, r[i], r[i + 1]).slice();
  new Uint8Array(m.memory.buffer).set(b(2), base);
  const stats = { folded: r[6] & 0xffff, closed: r[6] >>> 16 };
  const info = JSON.parse(new TextDecoder().decode(b(4))), mod = new WebAssembly.Module(b(0)), I = new WebAssembly.Instance(mod, fill(mod, m)).exports;
  const th = info.scripts.filter(x => x.hat === 'flag').map(x => ({ x, f: x.frame ? m.alloc(x.frame) : 0 }));
  for (let k = 0; k < 5000 && th.length; k++) if (!I.run(th[0].x.func, info.targets[th[0].x.target].ptr, th[0].f)) th.shift();
  const D = new DataView(m.memory.buffer), o = {};
  for (const v of info.targets.flatMap(t => t.variables)) o[v.name] = m.dec(D.getBigInt64(v.addr, true));
  for (const v of info.targets.flatMap(t => t.lists)) o[v.name] = m.L(v.addr);
  return { out: o, stats };
}

let seed = +(process.argv[2] ?? 901);
const rnd = () => (seed = seed * 48271 % 2147483647) / 2147483647;
const ri = n => Math.floor(rnd() * n);
const pick = a => a[ri(a.length)];

const lits = ['0', '1', '-1', '2', '3', '0.5', '-2.5', '1.5', '007', '-0', '', ' ', 'abc', 'ABC', 'true', 'false', 'Infinity', '-Infinity', 'NaN', '0x10', '1e400', ' 5 ', '9007199254740993', '0.1', '0.30000000000000004', '1e-7', '1e21', '.5', '5.', '+3', '-'];
const counts = ['0', '1', '2', '3', '4', '5', '2.5', '1.4', '0.5', '-1', 'NaN', '', ' ', 'abc', '0x2'];

export function generate() {
  let id = 0;
  const blocks = {};
  const B = (opcode, inputs = {}, fields = {}, extra = {}) => {
    const k = 'f' + (id++);
    blocks[k] = { opcode, next: null, parent: null, inputs, fields, shadow: false, topLevel: false, ...extra };
    return k;
  };
  const seq = a => {
    a = a.filter(Boolean);
    a.forEach((k, i) => { blocks[k].next = a[i + 1] ?? null; });
    return a[0] ?? null;
  };
  const lit = (v = pick(lits), type = 10) => [1, [type, String(v)]];
  const variable = name => [3, B('data_variable', {}, { VARIABLE: [name, 'id_' + name] }), [10, '']];
  const numop = ['operator_add', 'operator_subtract', 'operator_multiply', 'operator_divide', 'operator_mod'];
  const mathops = ['abs', 'floor', 'ceiling', 'sqrt', 'sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'ln', 'log', 'e ^', '10 ^'];
  const E = d => {
    if (d <= 0 || rnd() < 0.28) return rnd() < 0.65 ? variable(pick(['a', 'b', 'c'])) : lit();
    const k = ri(9);
    if (k < 5) return [3, B(pick(numop), { NUM1: E(d - 1), NUM2: E(d - 1) }), [10, '']];
    if (k === 5) return [3, B('operator_mathop', { NUM: E(d - 1) }, { OPERATOR: [pick(mathops), null] }), [10, '']];
    if (k === 6) return [3, B('operator_round', { NUM: E(d - 1) }), [10, '']];
    if (k === 7) return [3, B('operator_join', { STRING1: E(d - 1), STRING2: E(d - 1) }), [10, '']];
    return [3, B('operator_letter_of', { LETTER: E(d - 1), STRING: E(d - 1) }), [10, '']];
  };
  const C = d => {
    if (d <= 0 || rnd() < 0.5) return [2, B(pick(['operator_lt', 'operator_gt', 'operator_equals']), { OPERAND1: E(1), OPERAND2: E(1) })];
    if (rnd() < 0.5) return [2, B('operator_not', { OPERAND: C(d - 1) })];
    return [2, B(pick(['operator_and', 'operator_or']), { OPERAND1: C(d - 1), OPERAND2: C(d - 1) })];
  };
  const assign = () => {
    const v = pick(['a', 'b', 'c']);
    return rnd() < 0.55
      ? B('data_setvariableto', { VALUE: E(2) }, { VARIABLE: [v, 'id_' + v] })
      : B('data_changevariableby', { VALUE: E(1) }, { VARIABLE: [v, 'id_' + v] });
  };
  const statement = () => {
    if (rnd() < 0.22) {
      return B('control_if', { CONDITION: C(1), SUBSTACK: [2, seq([assign(), rnd() < 0.5 ? assign() : null])] });
    }
    if (rnd() < 0.1) return B('control_for_each', { VALUE: [1, [6, pick(['2', '3', '2.5', '0', 'abc'])]], SUBSTACK: [2, seq([assign()])] }, { VARIABLE: ['c', 'id_c'] });
    if (rnd() < (calls ? 0.4 : 0.12)) {
      return B('control_repeat', { TIMES: [1, [6, '2']], SUBSTACK: [2, seq([assign()])] });
    }
    return assign();
  };
  // A loop that calls another custom block, which writes the same variables: what was known before the loop
  // is not known in its second turn.
  const mutation = (proccode, more = {}) => ({ mutation: { tagName: 'mutation', children: [], proccode, argumentids: '[]', warp: 'true', ...more } });
  const calls = rnd() < 0.4;

  const body = [
    B('data_setvariableto', { VALUE: lit(pick(['0', '1', '2.5', '-0', 'abc', ' 5 '])) }, { VARIABLE: ['a', 'id_a'] }),
    B('data_setvariableto', { VALUE: lit(pick(['0', '1', '-2', '0.1', 'true', '0x10'])) }, { VARIABLE: ['b', 'id_b'] }),
    B('data_setvariableto', { VALUE: lit(pick(['0', '3', '4', '1e-7', 'false', '007'])) }, { VARIABLE: ['c', 'id_c'] }),
    B('control_repeat', { TIMES: [1, [6, pick(counts)]], SUBSTACK: [2, seq([...Array.from({ length: 1 + ri(4) }, statement), calls ? B('procedures_call', {}, {}, mutation('g')) : null])] }),
    calls ? B('control_repeat', { TIMES: [1, [6, '2']], SUBSTACK: [2, seq([assign()])] }) : null,
    // what may follow: loops that disappear, loops inside loops, a loop that calls a block, assignments
    ...Array.from({ length: ri(4) }, () => {
      const each = pick(['', '', 'a', 'c']);
      const loop = (times, inside) => each ? B('control_for_each', { VALUE: [1, [6, times]], SUBSTACK: [2, seq(inside)] }, { VARIABLE: [each, 'id_' + each] })
        : B('control_repeat', { TIMES: [1, [6, times]], SUBSTACK: [2, seq(inside)] });
      const some = () => Array.from({ length: 1 + ri(3) }, statement);
      const k = ri(calls ? 4 : 3);
      if (k === 0) return loop('0', some());
      if (k === 1) return loop(pick(counts), [...some(), loop(pick(counts), some())]);
      if (k === 2) return assign();
      return loop(pick(counts), [...some(), B('procedures_call', {}, {}, mutation('g')), ...some()]);
    }),
  ];

  const proto = B('procedures_prototype', {}, {}, { shadow: true, mutation: { tagName: 'mutation', children: [], proccode: 'f', argumentids: '[]', argumentnames: '[]', argumentdefaults: '[]', warp: 'true' } });
  const def = B('procedures_definition', { custom_block: [1, proto] }, {}, { topLevel: true, x: 40, y: 200 });
  blocks[proto].parent = def;
  def && (blocks[def].next = seq(body));
  if (blocks[def].next) blocks[blocks[def].next].parent = def;
  if (calls) {
    const inner = B('procedures_prototype', {}, {}, { shadow: true, ...mutation('g', { argumentnames: '[]', argumentdefaults: '[]' }) });
    const head = B('procedures_definition', { custom_block: [1, inner] }, {}, { topLevel: true, x: 40, y: 400 });
    blocks[inner].parent = head;
    blocks[head].next = seq([assign(), assign()]);
    blocks[blocks[head].next].parent = head;
  }
  const proto2 = B('procedures_prototype', {}, {}, { shadow: true, mutation: { tagName: 'mutation', children: [], proccode: 'g', argumentids: '[]', argumentnames: '[]', argumentdefaults: '[]', warp: 'true' } });
  const def2 = B('procedures_definition', { custom_block: [1, proto2] }, {}, { topLevel: true, x: 400, y: 200 });
  blocks[proto2].parent = def2;
  blocks[def2].next = assign();
  blocks[blocks[def2].next].parent = def2;
  const call = B('procedures_call', {}, {}, { mutation: { tagName: 'mutation', children: [], proccode: 'f', argumentids: '[]', warp: 'true' } });
  const top = B('event_whenflagclicked', {}, {}, { topLevel: true, x: 40, y: 40 });
  blocks[top].next = call;
  blocks[call].parent = top;
  return {
    targets: [{ isStage: true, name: 'Stage', variables: { id_a: ['a', 0], id_b: ['b', 0], id_c: ['c', 0] }, lists: {}, broadcasts: {}, blocks, comments: {}, currentCostume: 0, costumes: [{ name: 'backdrop1', assetId: 'cd21514d0531fdffb22204e0ec5ed84a', md5ext: 'cd21514d0531fdffb22204e0ec5ed84a.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0 }], sounds: [], volume: 100, layerOrder: 0, tempo: 60 }],
    monitors: [], extensions: [], meta: { semver: '3.0.0', vm: '0.2.0', agent: '' },
  };
}

const norm = v => Array.isArray(v) ? v.map(norm) : typeof v === 'string' && String(Number(v)) === v && v !== 'NaN' ? Number(v) : v;
const canon = v => JSON.stringify(norm(v));
function compareValues(label, a, b) {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) if (canon(a[k]) !== canon(b[k])) return `${label} ${k}: ${JSON.stringify(a[k])} != ${JSON.stringify(b[k])}`;
  return null;
}

const count = +(process.argv[3] ?? 120);
let foldedProjects = 0, foldedLoops = 0, closedLoops = 0;
for (let i = 0; i < count; i++) {
  const original = generate();
  const reference = await tw(structuredClone(original));
  const { out, stats } = bwStats(structuredClone(original));
  if (stats.folded) foldedProjects++;
  foldedLoops += stats.folded;
  closedLoops += stats.closed;
  const bad = compareValues('compiled/TurboWarp', reference, out);
  if (bad) {
    console.error(`seed ${seed} case ${i}: ${bad}`);
    console.error(JSON.stringify(original));
    process.exit(1);
  }
}
// Coverage gate: folding must actually fire often enough for the comparison to test it.
// The generator still emits join/letter_of and host-math ops (sin/ln/...) on purpose --
// the compiler never folds those (their text or rounding needs the runtime), so most
// projects keep plain loops and the gate is only a smoke check against silent breakage.
if (foldedProjects < count * 0.1) {
  console.error(`fold coverage too low: ${foldedProjects}/${count}`);
  process.exit(1);
}
console.log(`fold fuzz ok: ${count} projects, ${foldedLoops} folded loops + ${closedLoops} closed forms in ${foldedProjects} projects`);
