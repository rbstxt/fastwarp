// Three-way randomized check for compile-time loop folding:
// unmodified FastWarp input, folded FastWarp input, and real TurboWarp must agree.
// usage: node fold.mjs [seed] [count]
import { tw, bw } from './fuzz.mjs';
import { foldProjectData } from '../../web/host/fold.js';

let seed = +(process.argv[2] ?? 901);
const rnd = () => (seed = seed * 48271 % 2147483647) / 2147483647;
const ri = n => Math.floor(rnd() * n);
const pick = a => a[ri(a.length)];

const lits = ['0', '1', '-1', '2', '3', '0.5', '-2.5', '1.5', '007', '-0', '', ' ', 'abc', 'ABC', 'true', 'false', 'Infinity', '-Infinity', 'NaN', '0x10', '1e400', ' 5 ', '9007199254740993', '0.1', '0.30000000000000004', '1e-7', '1e21', '.5', '5.', '+3', '-'];
const counts = ['0', '1', '2', '3', '4', '5', '2.5', '1.4', '0.5', '-1', 'NaN', '', ' ', 'abc', '0x2'];

function generate() {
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
    if (rnd() < 0.12) {
      return B('control_repeat', { TIMES: [1, [6, '2']], SUBSTACK: [2, seq([assign()])] });
    }
    return assign();
  };

  const body = [
    B('data_setvariableto', { VALUE: lit(pick(['0', '1', '2.5', '-0', 'abc', ' 5 '])) }, { VARIABLE: ['a', 'id_a'] }),
    B('data_setvariableto', { VALUE: lit(pick(['0', '1', '-2', '0.1', 'true', '0x10'])) }, { VARIABLE: ['b', 'id_b'] }),
    B('data_setvariableto', { VALUE: lit(pick(['0', '3', '4', '1e-7', 'false', '007'])) }, { VARIABLE: ['c', 'id_c'] }),
    B('control_repeat', { TIMES: [1, [6, pick(counts)]], SUBSTACK: [2, seq(Array.from({ length: 1 + ri(4) }, statement))] }),
  ];

  const proto = B('procedures_prototype', {}, {}, { shadow: true, mutation: { tagName: 'mutation', children: [], proccode: 'f', argumentids: '[]', argumentnames: '[]', argumentdefaults: '[]', warp: 'true' } });
  const def = B('procedures_definition', { custom_block: [1, proto] }, {}, { topLevel: true, x: 40, y: 200 });
  blocks[proto].parent = def;
  def && (blocks[def].next = seq(body));
  if (blocks[def].next) blocks[blocks[def].next].parent = def;
  const call = B('procedures_call', {}, {}, { mutation: { tagName: 'mutation', children: [], proccode: 'f', argumentids: '[]', warp: 'true' } });
  const top = B('event_whenflagclicked', {}, {}, { topLevel: true, x: 40, y: 40 });
  blocks[top].next = call;
  blocks[call].parent = top;
  return {
    targets: [{ isStage: true, name: 'Stage', variables: { id_a: ['a', 0], id_b: ['b', 0], id_c: ['c', 0] }, lists: {}, broadcasts: {}, blocks, comments: {}, currentCostume: 0, costumes: [{ name: 'backdrop1', assetId: 'cd21514d0531fdffb22204e0ec5ed84a', md5ext: 'cd21514d0531fdffb22204e0ec5ed84a.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0 }], sounds: [], volume: 100, layerOrder: 0, tempo: 60 }],
    monitors: [], extensions: [], meta: { semver: '3.0.0', vm: '0.2.0', agent: '' },
  };
}


function generateClosed() {
  let id = 0;
  const blocks = {};
  const B = (opcode, inputs = {}, fields = {}, extra = {}) => {
    const k = 'c' + (id++);
    blocks[k] = { opcode, next: null, parent: null, inputs, fields, shadow: false, topLevel: false, ...extra };
    return k;
  };
  const variable = name => [3, B('data_variable', {}, { VARIABLE: [name, 'id_' + name] }), [10, '']];
  const initial = pick(['0', '1', '-2', '5', '2.5', 'abc', '', ' 5 ', '007']);
  const step = pick(['1', '2', '-3', '0', '2.5', 'abc', '007']);
  const count = pick(['0', '1', '2', '5', '-1', '2.5', 'abc', '3']);
  const useArgs = rnd() < 0.5;
  const argument = name => [3, B('argument_reporter_string_number', {}, { VALUE: [name, null] }), [10, '']];
  const stepInput = useArgs ? argument('step') : variable('step');
  const countInput = useArgs ? argument('n') : variable('n');
  const change = B('data_changevariableby', { VALUE: stepInput }, { VARIABLE: ['x', 'id_x'] });
  const loop = B('control_repeat', { TIMES: countInput, SUBSTACK: [2, change] });
  const proccode = useArgs ? 'f %s %s' : 'f';
  const argumentids = useArgs ? '["A","Q"]' : '[]';
  const argumentnames = useArgs ? '["n","step"]' : '[]';
  const argumentdefaults = useArgs ? '["",""]' : '[]';
  const proto = B('procedures_prototype', {}, {}, { shadow: true, mutation: { tagName: 'mutation', children: [], proccode, argumentids, argumentnames, argumentdefaults, warp: 'true' } });
  const def = B('procedures_definition', { custom_block: [1, proto] }, {}, { topLevel: true, x: 40, y: 200 });
  blocks[proto].parent = def;
  blocks[def].next = loop;
  blocks[loop].parent = def;
  const callInputs = useArgs ? { A: [1, [10, count]], Q: [1, [10, step]] } : {};
  const call = B('procedures_call', callInputs, {}, { mutation: { tagName: 'mutation', children: [], proccode, argumentids, warp: 'true' } });
  const top = B('event_whenflagclicked', {}, {}, { topLevel: true, x: 40, y: 40 });
  blocks[top].next = call;
  blocks[call].parent = top;
  return {
    targets: [{ isStage: true, name: 'Stage', variables: { id_x: ['x', initial], id_step: ['step', step], id_n: ['n', count] }, lists: {}, broadcasts: {}, blocks, comments: {}, currentCostume: 0, costumes: [{ name: 'backdrop1', assetId: 'cd21514d0531fdffb22204e0ec5ed84a', md5ext: 'cd21514d0531fdffb22204e0ec5ed84a.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0 }], sounds: [], volume: 100, layerOrder: 0, tempo: 60 }],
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
let foldedProjects = 0, foldedLoops = 0, closedForms = 0;
for (let i = 0; i < count; i++) {
  const original = generate();
  const foldedInput = structuredClone(original);
  const folded = foldProjectData(foldedInput);
  if (folded.stats.folded) foldedProjects++;
  foldedLoops += folded.stats.folded;
  const [reference, unoptimized, optimized] = [await tw(structuredClone(original)), bw(structuredClone(original)), bw(foldedInput)];
  const bad = compareValues('unoptimized/TurboWarp', reference, unoptimized) ||
    compareValues('folded/TurboWarp', reference, optimized) ||
    compareValues('folded/unoptimized', unoptimized, optimized);
  if (bad) {
    console.error(`seed ${seed} case ${i}: ${bad}`);
    console.error(JSON.stringify(original));
    process.exit(1);
  }

  const dynamicOriginal = generateClosed();
  const dynamicFoldedInput = structuredClone(dynamicOriginal);
  const dynamicResult = foldProjectData(dynamicFoldedInput);
  closedForms += dynamicResult.stats.closedForms;
  if (dynamicResult.stats.closedForms !== 1) {
    console.error(`seed ${seed} case ${i}: closed form coverage missing`);
    console.error(JSON.stringify(dynamicOriginal));
    process.exit(1);
  }
  const [dynamicReference, dynamicUnoptimized, dynamicOptimized] = [await tw(structuredClone(dynamicOriginal)), bw(structuredClone(dynamicOriginal)), bw(dynamicFoldedInput)];
  const dynamicBad = compareValues('closed unoptimized/TurboWarp', dynamicReference, dynamicUnoptimized) ||
    compareValues('closed folded/TurboWarp', dynamicReference, dynamicOptimized) ||
    compareValues('closed folded/unoptimized', dynamicUnoptimized, dynamicOptimized);
  if (dynamicBad) {
    console.error(`seed ${seed} case ${i}: ${dynamicBad}`);
    console.error(JSON.stringify(dynamicOriginal));
    process.exit(1);
  }
}
if (foldedProjects < count * 0.75) {
  console.error(`fold coverage too low: ${foldedProjects}/${count}`);
  process.exit(1);
}
console.log(`fold fuzz ok: ${count} projects, ${foldedLoops} folded loops in ${foldedProjects} projects, ${closedForms} closed forms`);
