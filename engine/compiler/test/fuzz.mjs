// ランダムなプロジェクトを本物のTurboWarpと自作コンパイラで走らせ、出力リストを突き合わせる
// usage: node fuzz.mjs [seed] [件数] [大きさ] [num|wide]   num: 数値の代入とifが続く形を多く作る(batch.blood用)   wide: スケジューラも通す広い形だけ
import fs from 'fs'; import { createRequire } from 'module'; import { mock, fill } from './mockrt.mjs'; import { check as checkHints } from './hints.mjs';
const root = new URL('../../', import.meta.url).pathname, req = createRequire(import.meta.url);
const quiet = console.warn; console.warn = console.info = () => {}; const VM = req(root + 'tools/ref/dist/vm.cjs');
const bwc = new WebAssembly.Module(fs.readFileSync(root + 'dist/bwc.wasm'));
let s = +(process.argv[2] ?? 1), rnd = () => (s = s * 48271 % 2147483647) / 2147483647, ri = n => Math.floor(rnd() * n), pick = a => a[ri(a.length)];
const lits = ['0', '1', '-1', '2', '3', '10', '0.5', '-2.5', '1.5', '100', '1e3', '1.0', '007', '-0', '', ' ', 'abc', 'ABC', 'Hello World', 'hello world', 'hellO wORLE', 'hello', 'HELLO wor\u00c9', 'hello wor\u00e9', '@bcdefgh', '`bcdefgh', 'true', 'false', 'Infinity', '-Infinity', 'NaN', '0x10', '1e400', ' 5 ', '9007199254740993', '0.1', '0.30000000000000004', '1e-7', '1e21', '123456789012345678', 'last', 'apple', '4296015872', '\t', 'é', 'É', '😀x', '5', '0.000001', '1e-6', '.5', '5.', '+3', '-', '1_0'];
const numeric = process.argv[5] === 'num';
const wide = process.argv[5] === 'wide';
export function gen(n) {
  let id = 0; const blocks = {}; const V = ['a', 'b', 'c', 'n'], Ls = ['L', 'M'], params = ['p', 'q'];
  const lit = () => [1, [10, pick(lits)]], B = (o, inputs = {}, fields = {}, x = {}) => { const k = 'b' + id++; blocks[k] = { opcode: o, next: null, parent: null, inputs, fields, shadow: false, topLevel: false, ...x }; return k; };
  const numop = ['operator_add', 'operator_subtract', 'operator_multiply', 'operator_divide', 'operator_mod'], fn = ['abs', 'floor', 'ceiling', 'sqrt', 'sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'ln', 'log', 'e ^', '10 ^'];
  const E = (d, pr) => { const k = numeric && rnd() < .93 ? (d <= 0 ? pick([1, 1, 1, 2]) : pick([1, 1, 2, 3, 3, 4, 9])) : d <= 0 ? ri(3) : ri(16); let b;
    if (k === 0) return lit(); if (k === 1) b = pr && rnd() < .6 ? B('argument_reporter_string_number', {}, { VALUE: [pick(params), null] }) : B('data_variable', {}, { VARIABLE: [pick(V), '']}); else if (k === 2) return [1, [4, String(ri(8))]];
    else if (k < 8) b = B(pick(numop), { NUM1: E(d - 1, pr), NUM2: E(d - 1, pr) }); else if (k === 8) b = B('operator_mathop', { NUM: E(d - 1, pr) }, { OPERATOR: [pick(fn), null] }); else if (k === 9) b = B('operator_round', { NUM: E(d - 1, pr) });
    else if (k < 12) b = B('data_itemoflist', { INDEX: E(d - 1, pr) }, { LIST: [pick([...Ls, 'K']), ''] }); else if (k === 12) b = B('operator_join', { STRING1: E(d - 1, pr), STRING2: E(d - 1, pr) }); else if (k === 13) b = B('operator_letter_of', { LETTER: E(d - 1, pr), STRING: E(d - 1, pr) });
    else if (k === 14) b = pick([() => B('operator_length', { STRING: E(d - 1, pr) }), () => B('data_itemnumoflist', { ITEM: E(d - 1, pr) }, { LIST: [pick(Ls), ''] }), () => B('data_lengthoflist', {}, { LIST: [pick(Ls), ''] })])(); else return C(d - 1, pr);
    return [3, b, [10, '']]; };
  const C = (d, pr) => { const k = numeric && rnd() < .95 ? pick([0, 1, 2, 5, 6, 6]) : d <= 0 ? ri(3) : ri(8); let b; if (k < 5) b = B(pick(['operator_lt', 'operator_gt', 'operator_equals', 'operator_equals']), { OPERAND1: E(d - 1, pr), OPERAND2: E(d - 1, pr) }); else if (k === 5) b = B('operator_not', { OPERAND: C(d - 1, pr) }); else if (k === 6) b = B(pick(['operator_and', 'operator_or']), { OPERAND1: C(d - 1, pr), OPERAND2: C(d - 1, pr) }); else b = pick([() => B('operator_contains', { STRING1: E(d - 1, pr), STRING2: pick([() => E(d - 1, pr), () => [1, [10, pick(['a', 'K', 'i', '.', '0', 'Z', '\u00e9'])]], () => [3, B('operator_letter_of', { LETTER: E(0, pr), STRING: E(d - 1, pr) }), [10, '']]])() }), () => B('data_listcontainsitem', { ITEM: E(d - 1, pr) }, { LIST: [pick(Ls), ''] })])(); return [2, b]; };
  const seq = a => { a.forEach((k, i) => { while (blocks[k].next) k = blocks[k].next; blocks[k].next = a[i + 1] ?? null; }); return a[0]; };
  const at = () => [1, [7, String(1 + ri(5))]], word = () => rnd() < .4 ? lit() : E(2);
  // 決まった番号に書いては読む、構造体のようなリストの使い方
  const R = pr => { const L = pick(['L', 'M', 'K', 'K']), get = () => [3, B('data_itemoflist', { INDEX: at() }, { LIST: [L, ''] }), [10, '']], put = x => L === 'K' ? B('data_replaceitemoflist', { INDEX: rnd() < .8 ? at() : E(1, pr), ITEM: x }, { LIST: [L, ''] }) : pick([() => B('data_replaceitemoflist', { INDEX: at(), ITEM: x }, { LIST: [L, ''] }), () => B('data_addtolist', { ITEM: x }, { LIST: [L, ''] })])(); const two = () => [3, B(pick(numop), { NUM1: rnd() < .7 ? get() : E(1, pr), NUM2: get() }), [10, '']];
    return seq([...(L !== 'K' && rnd() < .4 ? [B('data_deletealloflist', {}, { LIST: [L, ''] })] : []), ...Array.from({ length: 2 + ri(5) }, () => pick([() => put(word()), () => put(get()), () => put(two()), () => B('data_addtolist', { ITEM: pick([get, two])() }, { LIST: ['out', ''] }), () => B('data_setvariableto', { VALUE: pick([get, two])() }, { VARIABLE: [pick(V), ''] }), () => B('data_addtolist', { ITEM: [2, B(pick(['operator_equals', 'operator_lt']), { OPERAND1: pick([get, two])(), OPERAND2: pick([lit, get])() })] }, { LIST: ['out', ''] })])())]); };
  // One variable held against one character after another, as interpreters and parsers written in Scratch do.
  const chars = ['+', '-', '.', 'a', 'A', 'z', 'Z', 'k', 'K', '[', '0', '5', '9', ' ', '\t', '\u00a0', '\u00e9', '\u00c9', '\u212a', '\u0131', '\u3042', '\ud83d', '', 'ab', '10'];
  const G = (d, pr) => { const v = pick(['a', 'b', 'c']), get = () => [3, B('data_variable', {}, { VARIABLE: [v, ''] }), [10, '']], ch = () => [1, [10, pick(chars)]];
    const put = () => B('data_setvariableto', { VALUE: pick([ch, ch, () => [3, B('operator_letter_of', { LETTER: rnd() < .7 ? [1, [7, String(ri(8))]] : E(1, pr), STRING: rnd() < .6 ? [1, [10, pick(['+-a.K', 'zZ09 \t', '\u00e9\u00c9\u3042\u212ak', 'x'])]] : E(1, pr) }), [10, '']], () => [3, B('operator_length', { STRING: pick([get, () => E(1, pr), () => joined(1)])() }), [10, '']], () => E(1, pr)])() }, { VARIABLE: [v, ''] });
    // A few texts joined: letters around the seams, and the length.
    const joined = d => [3, B('operator_join', { STRING1: d && rnd() < .4 ? joined(d - 1) : piece(), STRING2: d && rnd() < .3 ? joined(d - 1) : piece() }), [10, '']], piece = () => pick([get, get, () => [1, [10, pick([' ', '', 'aZ', '7', '\u00e9x'])]], () => [3, B('data_itemoflist', { INDEX: at() }, { LIST: [pick(['L', 'K']), ''] }), [10, '']], () => E(1, pr)])();
    const all = '+-a.Zz09 \t\u00e9K\u212a\u3042b', one = () => [3, B('operator_letter_of', { LETTER: rnd() < .8 ? [1, [7, String(ri(rnd() < .5 ? 6 : 24))]] : E(1, pr), STRING: pick([() => [1, [10, all]], () => joined(1), () => [3, B('operator_join', { STRING1: [1, [10, all]], STRING2: get() }), [10, '']], get])() }), [10, '']];
    const sets = ['0123456789', '+-*/', 'abcdefghijklmnopqrstuvwxyz', 'aK. z9', 'Z', '', ' \t', '[]{}()', 'i\u0131', '+-5\u3042'];
    const test = () => { const side = rnd() < .5 ? one : get; if (rnd() < .3) return [2, B('operator_contains', { STRING1: [1, [10, pick(sets)]], STRING2: rnd() < .85 ? side() : E(1, pr) })]; const [x, y] = rnd() < .8 ? [side(), ch()] : [ch(), side()]; return [2, B(pick(['operator_equals', 'operator_equals', 'operator_equals', 'operator_lt', 'operator_gt']), { OPERAND1: x, OPERAND2: y })]; };
    const say = () => B('data_addtolist', { ITEM: test() }, { LIST: ['out', ''] }), some = () => [2, seq(Array.from({ length: 1 + ri(2) }, () => pick([say, say, put, () => S(0, pr)])()))];
    return seq([put(), ...Array.from({ length: 3 + ri(5) }, () => pick([say, say, put, () => B('control_if', { CONDITION: test(), SUBSTACK: some() }), () => B('control_if_else', { CONDITION: test(), SUBSTACK: some(), SUBSTACK2: some() }), () => d > 0 ? B('control_repeat', { TIMES: [1, [6, '2']], SUBSTACK: some() }) : say()])())]); };
  // An item moved inside a list: insert and delete side by side, whose positions may read the same list.
  const P = pr => { const l = { LIST: [pick(['L', 'M', 'K']), ''] }, len = () => [3, B('data_lengthoflist', {}, { LIST: [...l.LIST] }), [10, '']], where = () => pick([at, at, len, () => E(1, pr), () => [1, [10, pick(['last', 'random_', 'all', '0', '2.7', '-1'])]]])();
    const put = () => B('data_insertatlist', { INDEX: where(), ITEM: E(2, pr) }, { LIST: [...l.LIST] }), cut = () => B('data_deleteoflist', { INDEX: where() }, { LIST: [...l.LIST] });
    return seq(rnd() < .5 ? [put(), cut()] : [cut(), put()]); };
  // A short count, written as a number (the loop is laid out turn by turn) or as the length of a text (it stays a loop).
  const times = n => rnd() < .5 ? [1, [6, String(n)]] : [3, B('operator_length', { STRING: [1, [10, 'x'.repeat(n)]] }), [10, '']];
  // Text grown at its end inside a loop, with and without other places that may hold the same text.
  const T = pr => { const v = pick(['a', 'b', 'c']), w = pick(['a', 'b', 'c', 'd']), get = x => [3, B('data_variable', {}, { VARIABLE: [x, ''] }), [10, '']];
    const set = (x, y) => B('data_setvariableto', { VALUE: y }, { VARIABLE: [x, ''] }), join = (x, y) => [3, B('operator_join', { STRING1: x, STRING2: y }), [10, '']], letter = () => [3, B('operator_letter_of', { LETTER: at(), STRING: get(v) }), [10, '']];
    // Whole variables only in the last, short loop: elsewhere the text could double at every step.
    let whole = false; const piece = () => pick([() => [1, [10, pick(['x', 'ab', '', '7', 'long piece'])]], () => whole ? get(pick([v, w])) : letter(), letter, () => [1, [7, String(ri(200) / 4)]]])();
    const add = () => set(v, pick([() => join(get(v), piece()), () => join(get(v), piece()), () => join(join(get(v), piece()), piece()), () => join(get(v), join(piece(), piece())), () => join(piece(), get(v))])());
    const keep = () => pick([() => set(w, get(v)), () => set(w, join(get(v), [1, [10, '']])), () => set(v, get(w)), () => set(v, [1, [10, '']]), () => B('data_addtolist', { ITEM: get(v) }, { LIST: ['out', ''] }), () => B('data_addtolist', { ITEM: [3, B('operator_length', { STRING: get(v) }), [10, '']] }, { LIST: ['out', ''] }), () => B('control_if', { CONDITION: [2, B('operator_equals', { OPERAND1: get(v), OPERAND2: get(w) })], SUBSTACK: [2, add()] }), () => set(w, letter())])();
    const loop = depth => B('control_repeat', { TIMES: times(1 + ri(4)), SUBSTACK: [2, seq(Array.from({ length: 1 + ri(3) }, () => pick([add, add, add, () => rnd() < .5 ? keep() : add(), () => depth ? loop(0) : add()])()))] });
    const say = x => B('data_addtolist', { ITEM: get(x) }, { LIST: ['out', ''] });
    const first = [set(v, piece()), set(w, piece()), loop(1)]; whole = true;
    return seq([...first, ...(rnd() < .5 ? [set(w, get(v)), loop(0)] : []), say(v), say(w)]); };
  const S = (d, pr) => { if (d > 0 && rnd() < .08) return T(pr); if (rnd() < .06) return P(pr); if (rnd() < .12) return R(pr); if (rnd() < .1) return G(d, pr); const k = numeric && rnd() < .8 ? pick(d > 0 ? [4, 5, 5, 10, 11, 11, 12] : [4, 4, 5]) : ri(d > 0 ? 14 : 10); const o = x => B('data_addtolist', { ITEM: x }, { LIST: ['out', ''] });
    if (k < 4) return o(E(3, pr)); if (k === 4) return B('data_setvariableto', { VALUE: E(3, pr) }, { VARIABLE: [pick(V), ''] }); if (k === 5) return B('data_changevariableby', { VALUE: E(2, pr) }, { VARIABLE: [pick(V), ''] });
    if (k === 6) return B('data_replaceitemoflist', { INDEX: E(1, pr), ITEM: E(2, pr) }, { LIST: [pick(Ls), ''] }); if (k === 7) return pick([() => B('data_addtolist', { ITEM: E(2, pr) }, { LIST: [pick(Ls), ''] }), () => B('data_insertatlist', { INDEX: E(1, pr), ITEM: E(1, pr) }, { LIST: [pick(Ls), ''] }), () => B('data_deleteoflist', { INDEX: rnd() < .3 ? [1, [10, 'last']] : E(1, pr) }, { LIST: [pick(Ls), ''] })])();
    if (k === 8) return o(C(3, pr)); if (k === 9) return pr ? o(E(2, pr)) : B('procedures_call', { A: E(2), Q: C(1) }, {}, { mutation: { tagName: 'mutation', children: [], proccode: pick(['f %s %b', 'g %s %b']), argumentids: '["A","Q"]', warp: 'false' } });
    const sub = () => [2, seq(Array.from({ length: 1 + ri(3) }, () => S(d - 1, pr)))];
    if (k === 10) return B('control_if', { CONDITION: C(2, pr), SUBSTACK: sub() }); if (k === 11) return B('control_if_else', { CONDITION: C(2, pr), SUBSTACK: sub(), SUBSTACK2: sub() });
    if (k === 12) return B('control_repeat', { TIMES: rnd() < .6 ? times(ri(4)) : [1, [6, pick(['0', '1', '2', '3', '2.5', '1.4', '-1'])]], SUBSTACK: sub() }); return B('control_for_each', { VALUE: [1, [6, String(ri(4))]], SUBSTACK: sub() }, { VARIABLE: ['n', ''] }); };
  const top = B('event_whenflagclicked', {}, {}, { topLevel: true }); const call = () => B('procedures_call', { A: E(2), Q: C(1) }, {}, { mutation: { tagName: 'mutation', children: [], proccode: 'f %s %b', argumentids: '["A","Q"]', warp: 'true' } });
  seq([top, ...Array.from({ length: n }, () => S(2, false)), call()]);
  for (const [code, warp] of [['f %s %b', 'true'], ['g %s %b', 'false']]) { const p = B('procedures_prototype', {}, {}, { shadow: true, mutation: { tagName: 'mutation', children: [], proccode: code, argumentids: '["A","Q"]', argumentnames: '["p","q"]', argumentdefaults: '["","false"]', warp } }); const df = B('procedures_definition', { custom_block: [1, p] }, {}, { topLevel: true }); seq([df, ...(warp === 'true' && rnd() < .5 ? [T(true)] : []), ...Array.from({ length: 4 }, () => S(1, true))]); }
  for (const b of Object.values(blocks)) for (const f of ['VARIABLE', 'LIST']) if (b.fields[f]) b.fields[f][1] = 'id_' + b.fields[f][0];
  const vals = k => Array.from({ length: k }, () => rnd() < .5 ? ri(20) - 5 : pick(lits));
  const project = { targets: [{ isStage: true, name: 'Stage', variables: Object.fromEntries(V.map(v => ['id_' + v, [v, pick([0, 1.5, 'x', '7', ''])]])), lists: { id_L: ['L', vals(6)], id_M: ['M', Array.from({ length: 5 }, () => ri(100) / 4)], id_K: ['K', rnd() < .5 ? vals(ri(5)) : Array.from({ length: ri(6) }, () => ri(100) / 4)], id_out: ['out', []] }, broadcasts: {}, blocks, comments: {}, currentCostume: 0, costumes: [{ name: 'c', assetId: 'cd21514d0531fdffb22204e0ec5ed84a', md5ext: 'cd21514d0531fdffb22204e0ec5ed84a.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0 }], sounds: [], volume: 100, layerOrder: 0, tempo: 60 }], monitors: [], extensions: [], meta: { semver: '3.0.0', vm: '0.2.0', agent: '' } };
  // 半分は、変数とリストの一部を自分で持つ、クローンできるスプライトの上で動かす(番地がローカル経由になる)
  if (rnd() < .5) {
    const st = project.targets[0], sp = { ...st, isStage: false, name: 'S', variables: {}, lists: {}, broadcasts: {}, visible: true, x: 0, y: 0, size: 100, direction: 90, draggable: false, rotationStyle: 'all around', layerOrder: 1 };
    for (const v of ['id_b', 'id_c']) { sp.variables[v] = st.variables[v]; delete st.variables[v]; } sp.lists.id_M = st.lists.id_M; delete st.lists.id_M;
    sp.blocks = { ...blocks, zk: { opcode: 'event_whenkeypressed', next: 'zc', parent: null, inputs: {}, fields: { KEY_OPTION: ['z', null] }, shadow: false, topLevel: true }, zc: { opcode: 'control_create_clone_of', next: null, parent: 'zk', inputs: { CLONE_OPTION: [1, 'zm'] }, fields: {}, shadow: false, topLevel: false }, zm: { opcode: 'control_create_clone_of_menu', next: null, parent: 'zc', inputs: {}, fields: { CLONE_OPTION: ['_myself_', null] }, shadow: true, topLevel: false } };
    st.blocks = {}; project.targets.push(sp);
  }
  return project;
}
// Official Scratch runs the interpreter, with parseFloat(x.toFixed(10)) trig. TurboWarp's
// compiler folds numeric strings into numbers and rounds with Math.round, so use the
// interpreter and replace its trig with Scratch's math.
const castNum = v => { if (typeof v === 'number') return Number.isNaN(v) ? 0 : v; const n = Number(v); return Number.isNaN(n) ? 0 : n; };
const officialTrig = vm => {
  const prim = vm.runtime._primitives, orig = prim.operator_mathop;
  // The engine reports "is compiled?" as true (TurboWarp compatibility block); keep that
  // when the interpreter is used as the oracle with the compiler disabled.
  const origBool = prim.argument_reporter_boolean;
  if (origBool) prim.argument_reporter_boolean = (args, util) => {
    if (String(args.VALUE).toLowerCase() === 'is compiled?') {
      const old = vm.runtime.compilerOptions.enabled;
      vm.runtime.compilerOptions.enabled = true;
      try { return origBool(args, util); } finally { vm.runtime.compilerOptions.enabled = old; }
    }
    return origBool(args, util);
  };
  prim.operator_mathop = args => {
    const op = String(args.OPERATOR).toLowerCase();
    if (op !== 'sin' && op !== 'cos' && op !== 'tan') return orig(args);
    const n = castNum(args.NUM);
    if (op === 'sin') return parseFloat(Math.sin((Math.PI * n) / 180).toFixed(10));
    if (op === 'cos') return parseFloat(Math.cos((Math.PI * n) / 180).toFixed(10));
    let angle = n % 360;
    if (angle === -270 || angle === 90) return Infinity;
    if (angle === -90 || angle === 270) return -Infinity;
    return parseFloat(Math.tan((Math.PI * angle) / 180).toFixed(10));
  };
};
export async function tw(p, frames = 40) {
  const vm = new VM(); vm.setCompilerOptions({enabled: false}); officialTrig(vm);
  vm.runtime.currentStepTime = 1000 / 30; let err; vm.on('COMPILE_ERROR', (t, e) => { err = e; }); await vm.loadProject(JSON.stringify(p)); vm.greenFlag(); for (let i = 0; i < frames; i++) vm.runtime._step(); if (err) throw err;
  return Object.fromEntries(vm.runtime.targets.flatMap(t => Object.values(t.variables)).filter(v => v.type !== 'broadcast_msg').map(v => [v.name, v.value]));
}
// PAUSES=1: every custom block without screen refresh starts with a loop that never ends, behind a condition that never
// holds. Scratch would leave such a loop after 500 ms, so the whole block is compiled as one that can pause, and the
// loops in it that never pause must still answer the same.
// 2 lets only the first block of each project pause: a block that may pause calls ones that never do.
const pausing = p => {
  p = structuredClone(p);
  for (const { blocks } of p.targets) for (const [k, b] of Object.entries(blocks)) {
    if (b.opcode !== 'procedures_definition' || String(blocks[b.inputs.custom_block[1]].mutation.warp) !== 'true') continue;
    const block = (opcode, inputs, next = null) => ({ opcode, next, parent: null, inputs, fields: {}, shadow: false, topLevel: false });
    blocks[k + '_if'] = block('control_if', { CONDITION: [2, k + '_down'], SUBSTACK: [2, k + '_ever'] }, b.next);
    blocks[k + '_down'] = block('sensing_mousedown', {}); blocks[k + '_ever'] = block('control_forever', {});
    b.next = k + '_if';
    if (process.env.PAUSES === '2') break;
  }
  return p;
};
let paused = 0, hinted = 0, told = 0, untold = 0;
export function bw(p) {
  if (process.env.PAUSES) p = pausing(p);
  const e = new WebAssembly.Instance(bwc, {}).exports; e.__wasm_call_ctors?.(); const src = Buffer.from(JSON.stringify(p)), q = e.bwc_alloc(src.length) >>> 0; new Uint8Array(e.memory.buffer).set(src, q);
  // Relaxed SIMD in one of the two runs of every seed.
  const c = e.bwc_parse_for(q, src.length, process.env.PAUSES ? 0 : 1) >>> 0, m = mock(), base = m.alloc(e.bwc_size(c)); e.bwc_emit(c, base); const r = new Uint32Array(e.memory.buffer, c, 8), b = i => new Uint8Array(e.memory.buffer, r[i], r[i + 1]).slice();
  const h = checkHints(b(0)); hinted += h.hints; told += h.told; untold += h.bare;
  bw.mock = m;
  new Uint8Array(m.memory.buffer).set(b(2), base); const info = JSON.parse(new TextDecoder().decode(b(4))), mod = new WebAssembly.Module(b(0)), I = new WebAssembly.Instance(mod, fill(mod, m)).exports;
  paused += +info.scripts.some(x => x.hat === 'flag' && x.frame);
  const th = info.scripts.filter(x => x.hat === 'flag').map(x => ({ x, f: x.frame ? m.alloc(x.frame) : 0 })); for (let k = 0; k < 5000 && th.length; k++) if (!I.run(th[0].x.func, info.targets[th[0].x.target].ptr, th[0].f)) th.shift();
  const D = new DataView(m.memory.buffer), o = {}; for (const v of info.targets.flatMap(t => t.variables)) o[v.name] = m.dec(D.getBigInt64(v.addr, true)); for (const v of info.targets.flatMap(t => t.lists)) o[v.name] = m.L(v.addr); if (!m.intact()) throw Error('wrote outside a list'); return o;
}
// 整数化されやすい剰余漸化式を狙う小さなwarp作品。最後に変数と逆数を出し、±0まで比べる。
// nestedなら、入れ子のrepeatとfor eachの中で足し込む作品にする(整数の範囲の証明を外側のループ全体で試す)。
export function genModulo(nested = false) {
  let id = 0; const blocks = {};
  const B = (opcode, inputs = {}, fields = {}, extra = {}) => { const k = 'm' + id++; blocks[k] = { opcode, next: null, parent: null, inputs, fields, shadow: false, topLevel: false, ...extra }; return k; };
  const chain = (...ids) => { ids = ids.flat().filter(Boolean); for (let i = 1; i < ids.length; i++) { blocks[ids[i - 1]].next = ids[i]; blocks[ids[i]].parent = ids[i - 1]; } return ids[0]; };
  const value = x => [1, [10, String(x)]];
  const variable = name => [3, [12, name, name], [10, '']];
  const expr = (op, left, right) => [3, B('operator_' + op, { NUM1: left, NUM2: right }), [10, '']];
  const compare = (op, left, right) => [2, B('operator_' + op, { OPERAND1: left, OPERAND2: right })];
  const set = (name, x) => B('data_setvariableto', { VALUE: x }, { VARIABLE: [name, name] });
  const change = (name, x) => B('data_changevariableby', { VALUE: x }, { VARIABLE: [name, name] });
  const out = x => B('data_addtolist', { ITEM: x }, { LIST: ['out', 'out'] });
  const kind = pick(['repeat', 'until', 'while']);
  const wide = rnd() < .5;
  const vars = wide ? ['a', 'b', 'c', 'n'] : ['a', 'b', 'n'];
  const written = kind === 'repeat' ? [...vars] : vars.filter(v => v !== 'n');
  if (nested) { vars.push('j', 'k'); if (rnd() < .1) written.push('j'); }
  const smallInt = () => pick([0, 1, 2, 3, 5, 7, 11, -1, -2, -5, -7, -11]);
  const initial = () => {
    if (nested && rnd() < .5) return value(rnd() < .5 ? 2147483647 - ri(90) : ri(90) - 2147483648);
    const k = rnd();
    if (k < .09) return expr('multiply', value(0), value(-1));
    if (k < .18) return expr('add', value(0), value(pick([0.5, -2.5, 1.25, -0.75])));
    return expr('add', value(0), value(pick([0, 1, 2, 7, 21, -1, -7, -21, 2147483646, 2147483647, -2147483647, -2147483648, smallInt()])));
  };
  const atom = d => {
    const k = rnd();
    if (d <= 0 || k < .48) return variable(pick(vars));
    if (k < .72) return expr('add', value(0), value(pick([smallInt(), 2147483647, -2147483648, 1000003])));
    return expr(pick(['add', 'subtract', 'multiply']), atom(d - 1), atom(d - 1));
  };
  const divisor = () => rnd() < .68 ? pick([1, 2, 7, 13, 97, 1000003, 2097153]) : pick([1, 2, 7, 0, -2, -7, 2.5, -0.5, 1000003]);
  const assignment = () => {
    const v = pick(written), k = rnd();
    if (nested && k < .8) return rnd() < .7 ? change(v, rnd() < .5 ? value(smallInt()) : rnd() < .6 ? variable(pick(['j', 'k'])) : atom(1)) : set(v, rnd() < .5 ? expr('subtract', variable(v), atom(1)) : expr('add', atom(1), variable(v)));
    if (k < .46) {
      const inner = rnd() < .78 ? expr(pick(['add', 'subtract']), variable(v), atom(1)) : atom(2);
      return set(v, expr('mod', inner, value(divisor())));
    }
    if (k < .66) return change(v, rnd() < .65 ? value(smallInt()) : atom(1));
    if (k < .86) return set(v, expr(pick(['add', 'subtract', 'multiply']), rnd() < .7 ? variable(v) : atom(1), atom(1)));
    return set(v, atom(2));
  };
  const statement = depth => {
    if (nested && depth > 0 && rnd() < .5) {
      const inside = [2, chain(Array.from({ length: 1 + ri(3) }, () => statement(depth - 1)))];
      if (rnd() < .5) return B('control_repeat', { TIMES: rnd() < .8 || written.includes('j') ? value(pick([0, 1, 2, 3, 5, 9])) : variable('j'), SUBSTACK: inside });
      return B('control_for_each', { VALUE: value(pick([1, 2, 3, 5, 8, 0, 2.5])), SUBSTACK: inside }, (v => ({ VARIABLE: [v, v] }))(pick(['j', 'k'])));
    }
    if (depth > 0 && rnd() < .24) {
      const then = chain(Array.from({ length: 1 + ri(2) }, () => statement(depth - 1)));
      const input = { CONDITION: compare(pick(['lt', 'gt', 'equals']), atom(1), atom(1)), SUBSTACK: [2, then] };
      const both = rnd() < .6;
      if (both) input.SUBSTACK2 = [2, chain(Array.from({ length: 1 + ri(2) }, () => statement(depth - 1)))];
      return B(both ? 'control_if_else' : 'control_if', input);
    }
    return assignment();
  };
  const bodyIds = Array.from({ length: 3 + ri(4) }, () => statement(nested ? 3 : 1));
  if (kind !== 'repeat') bodyIds.push(change('n', value(1)));
  const body = chain(bodyIds);
  const times = 2 + ri(7);
  const loop = kind === 'repeat' ? B('control_repeat', { TIMES: value(times), SUBSTACK: [2, body] })
    : kind === 'until' ? B('control_repeat_until', { CONDITION: compare('gt', variable('n'), value(times - 1)), SUBSTACK: [2, body] })
      : B('control_while', { CONDITION: compare('lt', variable('n'), value(times)), SUBSTACK: [2, body] });
  const setup = vars.map(v => set(v, v === 'n' && kind !== 'repeat' ? value(0) : v === 'j' || v === 'k' ? value(ri(5)) : initial()));
  const results = vars.flatMap(v => [out(variable(v)), out(expr('divide', value(1), variable(v)))]);
  const mutation = { tagName: 'mutation', children: [], proccode: 'mix', argumentids: '[]', warp: 'true' };
  const proto = B('procedures_prototype', {}, {}, { shadow: true, mutation: { ...mutation, argumentnames: '[]', argumentdefaults: '[]' } });
  const definition = B('procedures_definition', { custom_block: [1, proto] }, {}, { topLevel: true });
  blocks[proto].parent = definition;
  chain(definition, setup, loop, results);
  chain(B('event_whenflagclicked', {}, {}, { topLevel: true }), B('procedures_call', {}, {}, { mutation }));
  const assetId = 'cd21514d0531fdffb22204e0ec5ed84a';
  return { targets: [{ isStage: true, name: 'Stage', blocks, variables: Object.fromEntries(vars.map(v => [v, [v, 0]])),
    lists: { out: ['out', []] }, broadcasts: {}, comments: {}, currentCostume: 0,
    costumes: [{ name: 'c', assetId, md5ext: assetId + '.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0 }],
    sounds: [], volume: 100, layerOrder: 0, tempo: 60 }], monitors: [], extensions: [],
    meta: { semver: '3.0.0', vm: '0.2.0', agent: '' } };
}

async function fuzzModulo(n, nested) {
  let bad = 0, values = 0;
  for (let k = 0; k < n; k++) {
    const at = s, p = genModulo(nested);
    let a, b;
    try { a = await tw(p, 2); } catch (x) { bad++; if (bad < 4) console.log('MOD TW FAILED', at, String(x.stack ?? x).slice(0, 300)); continue; }
    try { b = bw(p); } catch (x) { bad++; if (bad < 4) console.log('MOD CRASH seed', at, String(x).slice(0, 200)); fs.writeFileSync(root + `out/fuzz-mod-${at}.json`, JSON.stringify(p)); continue; }
    const x = a.out ?? [], y = b.out ?? [];
    values += x.length;
    let diff = x.length === y.length ? '' : `out length ${x.length} ${y.length}`;
    if (!diff) for (let i = 0; i < x.length; i++) { const xa = norm(x[i]), ya = norm(y[i]); if (!Object.is(xa, ya)) { diff = `out[${i}] TW ${JSON.stringify(x[i])} / BW ${JSON.stringify(y[i])}`; break; } }
    if (diff) {
      bad++;
      if (bad < 6) console.log('MOD DIFF seed', at, diff);
      fs.writeFileSync(root + `out/fuzz-mod-${at}.json`, JSON.stringify(p));
    }
  }
  console.log(`${nested ? 'nested sum' : 'modulo recurrence'} fuzz: ${n} projects, ${values} exact values, ${bad} bad`);
  return bad || !values;
}

// 正準な数字だけの文字列と数値は区別しない
export const norm = v => Array.isArray(v) ? v.map(norm) : typeof v === 'string' && String(Number(v)) === v && v !== 'NaN' ? Number(v) : v;
export const same = (a, b) => Object.is(a, b) || (a === 0 && b === 0);

// A fixed project for constant folding, appending text in pieces, and reading the item a
// replaceitemoflist overwrites, including string list indexes.
function targeted() {
  let id = 0; const blocks = {};
  const B = (o, inputs = {}, fields = {}, x = {}) => { const k = 't' + id++; blocks[k] = { opcode: o, next: null, parent: null, inputs, fields, shadow: false, topLevel: false, ...x }; return k; };
  const num = x => [1, [4, String(x)]], str = x => [1, [10, String(x)]];
  const v = n => [3, B('data_variable', {}, { VARIABLE: [n, 'id_' + n] }), [10, '']];
  const X = (o, inputs, fields = {}) => [3, B(o, inputs, fields), [10, '']];
  const l = n => ({ LIST: [n, 'id_' + n] });
  const seq = a => { const f = a.filter(Boolean); for (let i = 0; i < f.length - 1; i++) { let k = f[i]; while (blocks[k].next) k = blocks[k].next; blocks[k].next = f[i + 1]; blocks[f[i + 1]].parent = k; } return f[0]; };
  const op = (o, a, b) => X(o, o === 'operator_letter_of' ? { LETTER: a, STRING: b } : { NUM1: a, NUM2: b });
  const add = (a, b) => op('operator_add', a, b), sub = (a, b) => op('operator_subtract', a, b), mul = (a, b) => op('operator_multiply', a, b), div = (a, b) => op('operator_divide', a, b);
  const item = (n, i) => X('data_itemoflist', { INDEX: i }, l(n));
  const letter = (i, s) => X('operator_letter_of', { LETTER: i, STRING: s });
  const join = (a, b) => X('operator_join', { STRING1: a, STRING2: b });
  const set = (n, x) => B('data_setvariableto', { VALUE: x }, { VARIABLE: [n, 'id_' + n] });
  const change = (n, x) => B('data_changevariableby', { VALUE: x }, { VARIABLE: [n, 'id_' + n] });
  const replace = (n, i, x) => B('data_replaceitemoflist', { INDEX: i, ITEM: x }, l(n));
  const proto = B('procedures_prototype', {}, {}, { shadow: true, mutation: { tagName: 'mutation', children: [], proccode: 'build', argumentids: '[]', argumentnames: '[]', argumentdefaults: '[]', warp: 'true' } });
  const def = B('procedures_definition', { custom_block: [1, proto] }, {}, { topLevel: true, x: 40, y: 300 });
  blocks[proto].parent = def;
  blocks[def].next = seq([
    // 長さの分かるリストがあるときの、代入だけの繰り返し
    B('data_deletealloflist', {}, l('N')),
    B('control_repeat', { TIMES: num(3), SUBSTACK: [2, set('i', num(1))] }),
    set('s', str('')), set('t', str('')), set('i', num(1)),
    B('control_repeat', { TIMES: num(20), SUBSTACK: [2, seq([
      set('s', join(v('s'), letter(v('i'), str('abcdefghijklmnopqrst')))),
      set('t', join(v('t'), str('xy'))),
      change('i', num(1))
    ])] })
  ]);
  const call = B('procedures_call', {}, {}, { mutation: { tagName: 'mutation', children: [], proccode: 'build', argumentids: '[]', warp: 'true' } });
  const flag = B('event_whenflagclicked', {}, {}, { topLevel: true, x: 40, y: 40 });
  blocks[flag].next = seq([
    set('a', add(num(1), num(2))), set('b', div(num(7), num(2))), set('c', sub(num(0.5), num(0.25))),
    set('d', mul(num(-3), num(4))), set('e', add(num(1), num(0))),
    call,
    set('lcmpeq', X('operator_equals', { OPERAND1: letter(num(1), v('s')), OPERAND2: str('a') })),
    set('lcmplt', X('operator_lt', { OPERAND1: letter(num(2), v('s')), OPERAND2: str('a') })),
    set('lcmpgt', X('operator_gt', { OPERAND1: letter(num(2), v('s')), OPERAND2: str('a') })),
    set('lcmpabs', X('operator_lt', { OPERAND1: letter(num(30), v('s')), OPERAND2: str('a') })),
    set('ltab', X('operator_equals', { OPERAND1: letter(num(1), str('\t')), OPERAND2: num(0) })),
    set('ltablt', X('operator_lt', { OPERAND1: letter(num(1), str('\t')), OPERAND2: num(0) })),
    set('nbsp_eq', X('operator_equals', { OPERAND1: str('\u00a05'), OPERAND2: num(5) })),
    set('ideo_eq', X('operator_equals', { OPERAND1: str('\u30005'), OPERAND2: num(5) })),
    set('bom_eq', X('operator_equals', { OPERAND1: str('\ufeff5'), OPERAND2: num(5) })),
    set('sigma_eq', X('operator_equals', { OPERAND1: str('ΟΔΟΣ'), OPERAND2: str('οδος') })),
    set('sigma_neq', X('operator_equals', { OPERAND1: str('ΟΔΟΣ'), OPERAND2: str('οδοσ') })),
    set('idot_eq', X('operator_equals', { OPERAND1: str('İ'), OPERAND2: str('i\u0307') })),
    set('idx', num(2)),
    replace('L', add(v('idx'), num(1)), add(item('L', add(v('idx'), num(1))), num(10))),
    replace('L', str('last'), add(item('L', str('last')), num(5))),
    replace('L', str('last'), item('L', str('last'))),
    replace('L', num(99), add(item('L', num(99)), num(1))),
    set('len', X('operator_length', { STRING: v('s') })),
    set('lastletter', letter(num(17), v('s'))),
    set('has', X('operator_contains', { STRING1: v('s'), STRING2: str('m') })),
    set('joined', join(v('t'), str('!'))),
    set('chain', join(str('a'), join(v('s'), join(num(12), join(letter(num(1), v('s')), str('!')))))),
    set('chain3', join(str('x'), join(v('t'), num(7))))
  ]);
  const variables = { a: 0, b: 0, c: 0, d: 0, e: 0, s: '', t: '', i: 0, idx: 0, len: 0, lastletter: '', has: false, joined: '', chain: '', chain3: '', lcmpeq: false, lcmplt: false, lcmpgt: false, lcmpabs: false, ltab: false, ltablt: false, nbsp_eq: false, ideo_eq: false, bom_eq: false, sigma_eq: false, sigma_neq: false, idot_eq: false };
  const project = { targets: [{ isStage: true, name: 'Stage', variables: Object.fromEntries(Object.entries(variables).map(([k, x]) => ['id_' + k, [k, x]])), lists: { id_L: ['L', [1, 2, 3, 4, 5]], id_N: ['N', [1]] }, broadcasts: {}, blocks, comments: {}, currentCostume: 0, costumes: [{ name: 'c', assetId: 'cd21514d0531fdffb22204e0ec5ed84a', md5ext: 'cd21514d0531fdffb22204e0ec5ed84a.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0 }], sounds: [], volume: 100, layerOrder: 0, tempo: 60 }], monitors: [], extensions: [], meta: { semver: '3.0.0', vm: '0.2.0', agent: '' } };
  return project;
}
const show = (B, id) => { const b = B[id]; if (!b) return '?'; const a = Object.entries(b.inputs).map(([k, v]) => k + '=' + (typeof v[1] === 'string' ? '(' + (/SUBSTACK/.test(k) ? list(B, v[1]) : show(B, v[1])) + ')' : JSON.stringify(v[1]?.[1]))); return b.opcode.replace(/^(operator|data|control|argument_reporter)_/, '') + '[' + Object.values(b.fields).map(f => f[0]).concat(b.mutation?.proccode ?? []).join() + ']' + ' ' + a.join(' '); };
const list = (B, id) => { const r = []; while (id) { r.push(show(B, id)); id = B[id].next; } return r.join(' ; '); };
export function dump (p) { const B = p.targets.at(-1).blocks; return Object.entries(B).filter(([, b]) => b.topLevel).map(([k, b]) => (b.opcode === 'procedures_definition' ? B[b.inputs.custom_block[1]].mutation.proccode + ': ' : 'flag: ') + list(B, b.next)).join('\n  '); }
const differ = async p => { let a, b; a = await tw(p); try { b = bw(p); } catch (x) { return String(x); } for (const n of Object.keys(a)) if (JSON.stringify(norm(a[n])) !== JSON.stringify(norm(b[n]))) return n + ' TW ' + JSON.stringify(a[n]) + ' BW ' + JSON.stringify(b[n]); };
export async function shrink (p) { for (let again = true; again;) { again = false; const B = p.targets.at(-1).blocks; for (const k of Object.keys(B)) { const b = B[k]; if (!b?.next || b.shadow) continue; const q = structuredClone(p), Q = q.targets.at(-1).blocks; Q[k].next = Q[b.next].next; if (await differ(q)) { p = q; again = true; break; } }
  if (!again) for (const k of Object.keys(p.targets.at(-1).blocks)) { const b = p.targets.at(-1).blocks[k]; for (const i of Object.keys(b.inputs)) if (typeof b.inputs[i][1] === 'string' && i !== 'custom_block' && !/SUBSTACK/.test(i)) { for (const lit of [[1, [10, '1']], [1, [10, '']], [1, [10, 'x']]]) { const q = structuredClone(p); q.targets.at(-1).blocks[k].inputs[i] = lit; if (await differ(q)) { p = q; again = true; break; } } if (again) break; } if (again) break; } }
  return p; }
if (process.argv[1] === new URL(import.meta.url).pathname) {
  if (wide) {
    const wideBad = await (await import('./wide.mjs')).checkWide(rnd, +(process.argv[3] ?? 100), { save: root + 'out' });
    process.exit(wideBad ? 1 : 0);
  }
  if (!numeric) await (await import('./ranges.mjs')).checkRanges(bw, tw);
  (await import('./values.mjs')).checkValues(bw);
  (await import('./exact.mjs')).checkExact(bw);
  const modBad = +(await fuzzModulo(600)) + +(await fuzzModulo(600, true));
  const typeBad = +(await (await import('./types.mjs')).checkTypes(bw, tw, rnd, 400));
  const readBad = +(await (await import('./shared.mjs')).checkShared(bw, tw, rnd, 400));
  const steadyBad = +(await (await import('./steady.mjs')).checkSteady(bw, tw, rnd, 600));
  const aheadBad = +(await (await import('./ahead.mjs')).checkAhead(bw, tw, rnd, 600));
  const reachBad = +(await (await import('./reach.mjs')).checkReach(bw, tw, rnd, 400));
  const countBad = +(await (await import('./counting.mjs')).checkCounting(bw, tw, rnd, 600));
  const helpersBad = +(await (await import('./helpers.mjs')).checkHelpers(bw, tw, rnd, 1000));
  const listLoopsBad = +(await (await import('./listloops.mjs')).checkListLoops(bw, tw));
  const N = +(process.argv[3] ?? 200), size = +(process.argv[4] ?? 30); let bad = 0, items = 0, zero = 0;
  { const p = targeted(), a = await tw(p), b = bw(p); for (const n of Object.keys(a)) if (JSON.stringify(norm(a[n])) !== JSON.stringify(norm(b[n]))) { bad++; console.log('TARGETED DIFF', n, 'TW', JSON.stringify(a[n]), 'BW', JSON.stringify(b[n])); } }
  for (let k = 0; k < N; k++) { const at = s, p = gen(size); let a, b; try { a = await tw(p); } catch (x) { bad++; if (bad < 4) console.log('TW FAILED', at, String(x.stack ?? x).slice(0, 300)); continue; } try { b = bw(p); } catch (x) { bad++; if (bad < 6) { console.log('CRASH seed', at, String(x).slice(0, 200)); fs.writeFileSync(root + `out/fuzz-${at}.json`, JSON.stringify(p)); } continue; }
    let diff; for (const n of Object.keys(a)) { const x = norm(a[n]), y = norm(b[n]); if (Array.isArray(x)) { items += x.length; if (x.length !== y.length) diff ??= `${n} length ${x.length} ${y.length}`; x.forEach((q, i) => { if (!same(q, y[i])) diff ??= `${n}[${i}] TW ${JSON.stringify(q)} ${q} / BW ${JSON.stringify(y[i])} ${y[i]}`; else if (!Object.is(q, y[i])) zero++; }); } else if (!same(x, y)) diff ??= `${n} TW ${x} / BW ${y}`; }
    if (diff) { bad++; if (bad < 8) { console.log('DIFF seed', at, diff); if (bad < 5) { const m = await shrink(p); console.log('  ' + dump(m) + '\n  L=' + JSON.stringify(m.targets[0].lists.id_L[1]) + ' sprite ' + (m.targets.length > 1) + ' M=' + JSON.stringify(m.targets.at(-1).lists.id_M[1]) + ' vars ' + JSON.stringify(Object.values(m.targets[0].variables)) + '\n  ' + await differ(m)); } fs.writeFileSync(root + `out/fuzz-${at}.json`, JSON.stringify(p)); } } }
  console.log(`${N} projects, ${items} values, ${bad} bad, signed-zero-only ${zero}`); console.log(`${hinted} branch hints, all on their branches, in ${told} functions; ${untold} could have had some`); if (process.env.PAUSES) console.log(`${paused} projects compiled to pause`);
  process.exit(bad || (process.env.PAUSES && !paused) || !items || !hinted || untold * 100 > told || modBad || typeBad || readBad || steadyBad || aheadBad || reachBad || countBad || helpersBad || listLoopsBad ? 1 : 0);
}
