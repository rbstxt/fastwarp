// Writes a random project whose time goes into one very large custom block without screen refresh: many variables, nested
// ifs and loops, list items at computed places, calls with many arguments. There Native depends on how registers are given out.
// usage: node tools/native-bench/large.mjs SEED DIR [vars=30] [size=60] [depth=3] [args=6] [helpers=3] [hsize=6] [call=.08] [list=.25]
//          [loop=.12] [iff=.2] [inner=3] [n=20000] [reps=6] [pen=0]
//   Then `fastwarp-run run DIR` (with FASTWARP_LAZY=off) and `v8-host.mjs DIR --stream` print the milliseconds of each
//   repetition and a sum that must be the same. Slower than V8 were, before 2026-12-24: 7 size=60 depth=4 loop=.25 inner=20
//   list=.1 n=40, and 9 size=150 vars=16 list=0 n=8000.
import fs from 'node:fs';
export function make (seed, o = {}) {
  o = {vars: 30, size: 60, depth: 3, args: 6, helpers: 3, hsize: 6, call: .08, list: .25, loop: .12, iff: .2, pen: 0, inner: 3, n: 20000, reps: 6, ...o};
  let s = (seed * 48271 + 11) % 2147483647 || 1; const rnd = () => (s = s * 48271 % 2147483647) / 2147483647, ri = n => Math.floor(rnd() * n), pick = a => a[ri(a.length)];
  let id = 0; const blocks = {};
  const B = (opcode, inputs = {}, fields = {}, x = {}) => { const k = 'b' + id++; blocks[k] = {opcode, next: null, parent: null, inputs, fields, shadow: false, topLevel: false, ...x}; return k; };
  const num = x => [1, [4, String(x)]], use = b => [3, b, [10, '']], V = Array.from({length: o.vars}, (_, i) => 'v' + i), Ls = ['A', 'B', 'C', 'D'], LEN = 1024;
  const vr = v => use(B('data_variable', {}, {VARIABLE: [v, v]})), ar = a => use(B('argument_reporter_string_number', {}, {VALUE: [a, null]}));
  const op = (n, a, b) => use(B('operator_' + n, {NUM1: a, NUM2: b})), fn = (f, a) => use(B('operator_mathop', {NUM: a}, {OPERATOR: [f, null]}));
  const item = (l, i) => use(B('data_itemoflist', {INDEX: i}, {LIST: [l, l]}));
  const cmp = (n, a, b) => [2, B('operator_' + n, {OPERAND1: a, OPERAND2: b})];
  const set = (v, x) => B('data_setvariableto', {VALUE: x}, {VARIABLE: [v, v]}), chg = (v, x) => B('data_changevariableby', {VALUE: x}, {VARIABLE: [v, v]});
  const put = (l, i, x) => B('data_replaceitemoflist', {INDEX: i, ITEM: x}, {LIST: [l, l]});
  const seq = a => { a = a.flat(9); a.forEach((k, i) => { blocks[k].next = a[i + 1] ?? null; if (a[i + 1]) blocks[a[i + 1]].parent = k; }); return a[0]; };
  const sub = a => [2, seq(a)];
  const def = (code, names, warp, body) => { const ids = JSON.stringify(names.map((_, i) => 'i' + i)); const m = {tagName: 'mutation', children: [], proccode: code, argumentids: ids, argumentnames: JSON.stringify(names), argumentdefaults: JSON.stringify(names.map(() => '')), warp: String(warp)};
    const p = B('procedures_prototype', {}, {}, {shadow: true, mutation: m}), d = B('procedures_definition', {custom_block: [1, p]}, {}, {topLevel: true}); seq([d, ...body]); };
  const call = (code, args, warp = true) => B('procedures_call', Object.fromEntries(args.map((x, i) => ['i' + i, x])), {}, {mutation: {tagName: 'mutation', children: [], proccode: code, argumentids: JSON.stringify(args.map((_, i) => 'i' + i)), warp: String(warp)}});
  // Reads near variables more often, as code does.
  let near = 0; const some = () => V[(near + ri(rnd() < .7 ? 8 : V.length)) % V.length];
  const idx = pr => op('add', op('mod', fn('floor', rnd() < .5 ? vr(some()) : op('add', vr('i'), num(ri(200)))), num(LEN)), num(1));
  const E = (d, pr) => { if (d <= 0) { const r = rnd(); return r < .2 ? num(pick([0, 1, 2, 3, .5, 10, 240, 180, .01])) : pr && r < .6 ? ar(pick(pr)) : vr(some()); }
    const r = rnd(); if (r < o.list) return item(pick(Ls), idx(pr)); if (r < o.list + .06) return fn(pick(['abs', 'floor', 'sqrt']), E(d - 1, pr)); if (r < o.list + .1) return op('divide', E(d - 1, pr), op('add', num(3.5), fn('abs', E(d - 1, pr))));
    return op(pick(['add', 'subtract', 'multiply', 'add', 'subtract']), E(d - 1, pr), E(d - 1, pr)); };
  // Values stay small.
  const tame = x => op('mod', x, num(997));
  const C = (d, pr) => rnd() < .3 && d ? [2, B(pick(['operator_and', 'operator_or']), {OPERAND1: C(d - 1, pr), OPERAND2: C(d - 1, pr)})] : cmp(pick(['lt', 'gt', 'lt', 'gt', 'equals']), E(1, pr), E(1, pr));
  let loops = 0;
  const S = (d, pr, h) => { near = (near + ri(3)) % V.length; let r = rnd();
    if (d > 0 && (r -= o.iff) < 0) return rnd() < .5 ? B('control_if', {CONDITION: C(1, pr), SUBSTACK: sub(body(d - 1, 2 + ri(5), pr, h))}) : B('control_if_else', {CONDITION: C(1, pr), SUBSTACK: sub(body(d - 1, 2 + ri(5), pr, h)), SUBSTACK2: sub(body(d - 1, 1 + ri(5), pr, h))});
    if (d > 0 && !h && (r -= o.loop) < 0) return B('control_repeat', {TIMES: num(o.inner), SUBSTACK: sub(body(d - 1, 2 + ri(4), pr, h))});
    if (!h && o.helpers && (r -= o.call) < 0) return call('h' + ri(o.helpers) + ' %s'.repeat(o.args), Array.from({length: o.args}, () => E(1, pr)));
    if ((r -= o.pen) < 0) return B('motion_gotoxy', {X: E(1, pr), Y: E(1, pr)});
    if (rnd() < .15) return put(pick(Ls), idx(pr), tame(E(1, pr)));
    return rnd() < .3 ? chg(some(), num(pick([1, -1, .5]))) : set(some(), rnd() < .5 ? tame(E(2, pr)) : E(1, pr).length ? tame(E(2, pr)) : 0); };
  const body = (d, n, pr, h) => Array.from({length: n}, () => S(d, pr, h));
  const names = Array.from({length: o.args}, (_, i) => 'p' + i);
  for (let h = 0; h < o.helpers; h++) def('h' + h + ' %s'.repeat(o.args), names, true, body(1, o.hsize, names, true));
  def('big %s', ['n'], true, [set('i', num(0)), B('control_repeat', {TIMES: ar('n'), SUBSTACK: sub([chg('i', num(1)), ...body(o.depth, o.size, null, false)])})]);
  const out = x => B('data_addtolist', {ITEM: x}, {LIST: ['output', 'output']});
  const days = () => use(B('sensing_dayssince2000'));
  const flag = B('event_whenflagclicked', {}, {}, {topLevel: true});
  const sum = V.reduce((a, v) => op('add', a, vr(v)), num(0));
  seq([flag, call('big %s', [num(o.n / 4)]), B('control_wait', {DURATION: num(.4)}), B('control_repeat', {TIMES: num(o.reps), SUBSTACK: sub([set('t', days()), call('big %s', [num(o.n)]), out(fn('floor', op('multiply', op('subtract', days(), vr('t')), num(864e5)))), B('control_wait', {DURATION: num(.01)})])}), out(use(B('operator_join', {STRING1: [1, [10, 'sum ']], STRING2: sum}))), out([1, [10, 'DONE']])]);
  const costume = {name: 'c', assetId: 'cd21514d0531fdffb22204e0ec5ed84a', md5ext: 'cd21514d0531fdffb22204e0ec5ed84a.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0};
  return {targets: [{isStage: true, name: 'Stage', variables: Object.fromEntries([...V, 'i', 't'].map(v => [v, [v, 0]])), lists: Object.fromEntries([...Ls.map(l => [l, [l, Array.from({length: LEN}, () => ri(20000) / 16)]]), ['output', ['output', []]]]), broadcasts: {}, blocks: {}, comments: {}, currentCostume: 0, costumes: [costume], sounds: [], volume: 100, layerOrder: 0, tempo: 60},
    {isStage: false, name: 'S', variables: {}, lists: {}, broadcasts: {}, blocks, comments: {}, currentCostume: 0, costumes: [costume], sounds: [], volume: 100, visible: true, x: 0, y: 0, size: 100, direction: 90, draggable: false, rotationStyle: 'all around', layerOrder: 1}], monitors: [], extensions: [], meta: {semver: '3.0.0', vm: '0.2.0', agent: ''}};
}
const [seed, dir, ...rest] = process.argv.slice(2);
if (dir) { fs.mkdirSync(dir + '/assets', {recursive: true}); fs.writeFileSync(dir + '/assets/cd21514d0531fdffb22204e0ec5ed84a.svg', '<svg version="1.1" width="2" height="2" viewBox="-1 -1 2 2" xmlns="http://www.w3.org/2000/svg"></svg>'); fs.writeFileSync(dir + '/project.json', JSON.stringify(make(+seed, Object.fromEntries(rest.map(x => x.split('=')).map(([k, v]) => [k, +v]))))); }
