// What the compiler computes another way than Scratch does, bit for bit: remainders of a division by a constant
// (with its inverse), division by a power of two, sin and cos (rounded to ten decimals anyway), and comparisons of
// texts that stay the same during a loop (asked once). What Scratch answers is worked out here in JavaScript.
// usage: imported by fuzz.mjs; `run` is its bw(). Alone: node exact.mjs
import assert from 'node:assert/strict';
import { inspect } from 'node:util';

const mod = (n, k) => { const r = n % k; return r / k < 0 ? r + k : r; };
const degrees = f => n => parseFloat(f((Math.PI * n) / 180).toFixed(10));
const number = x => { const n = Number(x); return n !== n ? 0 : n; };
// Cast.compare
const compare = (a, b) => {
  let x = Number(a), y = Number(b);
  if (x === 0 && !/[0-9\t]/.test(a)) x = NaN; else if (y === 0 && !/[0-9\t]/.test(b)) y = NaN;
  if (x !== x || y !== y) { const s = String(a).toLowerCase(), t = String(b).toLowerCase(); return s < t ? -1 : +(s > t); }
  return x === y ? 0 : x - y;
};

/** A project of blocks written as arrays: [opcode, inputs, fields, more]. A string or number is a constant. */
export function project (lists, vars, script) {
  const blocks = {}; let id = 0;
  const input = (x, k) => (Array.isArray(x) ? [2, /^SUBSTACK/.test(k) ? chain(x) : make(x)] : [1, [10, String(x)]]);
  function make ([opcode, inputs = {}, fields = {}, more = {}]) {
    const k = 'b' + id++;
    blocks[k] = { opcode, next: null, parent: null, fields: Object.fromEntries(Object.entries(fields).map(([n, x]) => [n, [x, x]])), shadow: false, topLevel: false, ...more, inputs: {} };
    for (const [n, x] of Object.entries(inputs)) blocks[k].inputs[n] = input(x, n);
    return k;
  }
  function chain (list) { const ids = list.map(make); ids.forEach((k, i) => { blocks[k].next = ids[i + 1] ?? null; blocks[k].parent = ids[i - 1] ?? null; }); return ids[0]; }
  const mutation = { tagName: 'mutation', children: [], proccode: 'test %s', argumentids: '["w"]', warp: 'true' };
  const proto = make(['procedures_prototype', {}, {}, { shadow: true, mutation: { ...mutation, argumentnames: '["word"]', argumentdefaults: '[""]' } }]);
  const head = make(['procedures_definition', {}, {}, { topLevel: true }]);
  blocks[head].inputs.custom_block = [1, proto]; blocks[proto].parent = head;
  blocks[head].next = chain(script);
  chain([['event_whenflagclicked', {}, {}, { topLevel: true }], ['procedures_call', { w: 'Hello World' }, {}, { mutation }]]);
  const assetId = 'cd21514d0531fdffb22204e0ec5ed84a';
  return { targets: [{ isStage: true, name: 'Stage', variables: Object.fromEntries(vars.map(v => [v, [v, 0]])), lists: Object.fromEntries(Object.entries({ ...lists, out: [] }).map(([k, x]) => [k, [k, x]])), broadcasts: {}, blocks, comments: {}, currentCostume: 0, costumes: [{ name: 'c', assetId, md5ext: assetId + '.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0 }], sounds: [], volume: 100, layerOrder: 0, tempo: 60 }], monitors: [], extensions: [], meta: { semver: '3.0.0', vm: '0.2.0', agent: '' } };
}
const get = v => ['data_variable', {}, { VARIABLE: v }], set = (v, x) => ['data_setvariableto', { VALUE: x }, { VARIABLE: v }], add = (v, x) => ['data_changevariableby', { VALUE: x }, { VARIABLE: v }];
const item = (l, i) => ['data_itemoflist', { INDEX: i }, { LIST: l }], out = x => ['data_addtolist', { ITEM: x }, { LIST: 'out' }];
const math = (f, x) => ['operator_mathop', { NUM: x }, { OPERATOR: f }], two = (o, a, b) => ['operator_' + o, { NUM1: a, NUM2: b }];
const same = (a, b) => ['operator_equals', { OPERAND1: a, OPERAND2: b }], less = (a, b) => ['operator_lt', { OPERAND1: a, OPERAND2: b }], more = (a, b) => ['operator_gt', { OPERAND1: a, OPERAND2: b }];
const has = (a, b) => ['operator_contains', { STRING1: a, STRING2: b }], repeat = (n, body) => ['control_repeat', { TIMES: n, SUBSTACK: body }];
const when = (c, a, b) => (b ? ['control_if_else', { CONDITION: c, SUBSTACK: a, SUBSTACK2: b }] : ['control_if', { CONDITION: c, SUBSTACK: a }]);

function numbers (run) {
  let seed = 7; const random = () => (seed = seed * 48271 % 2147483647) / 2147483647;
  const near = [0, 0.5, 1, 1.5, 2, 3, 7, 1e-9, 1e-300, 5e-324, 44.99999, 45, 90, 135, 180, 270, 359.9999999, 360, 540, 1e5, 2 ** 31 - 1, 2 ** 31 - 0.25, 2 ** 31, 2 ** 31 + 1, 2 ** 32, 1e10, 2 ** 53 - 1, 2 ** 53, 2 ** 53 + 2, 1e21, 1e300, Number.MAX_VALUE];
  const ks = [1, 2, 3, 7, 10, 49, 64, 100, 360, 1000003, 2097143, 2097151, 2097152, 2097153, 0.5, 2.5, -3, 0];
  const values = [...near, ...near.map(x => -x), NaN, Infinity, -Infinity, '-0', 'x', ' 12 ', '0x10', '-7.25'];
  for (let i = 0; i < 60; i++) { const k = ks[1 + i % 12], q = Math.floor(random() * 2 ** 31 / k), s = i % 3 ? 1 : -1; values.push(s * q * k, s * (q * k + 1), s * (q * k - 1), s * q * k * (1 + 2 ** -52), s * random() * 1000, s * Math.floor(random() * 7200) / 10); }
  const divisors = [2, 4, 0.5, -8, 1024, 2 ** 1000, 2 ** -1000, 2 ** 1023, 2 ** -1022, 2 ** -1023, 3, 0];
  const checks = [
    ...ks.map(k => [`mod ${k}`, x => two('mod', x, k), n => mod(n, k)]),
    // By a number that is only known while running.
    ...[360, 1, 7, 0.1, 2.5, 1e9, 1e11, 1e-11, -3].map(k => [`mod variable ${k}`, x => two('mod', x, two('add', two('multiply', get('i'), 0), k)), n => mod(n, k)]),
    ...ks.slice(0, 9).map(k => [`mod ${k} = 0`, x => same(two('mod', x, k), 0), n => mod(n, k) === 0]),
    ...divisors.map(k => [`/ ${k}`, x => two('divide', x, k), n => n / k]),
    ['sin', x => math('sin', x), degrees(Math.sin)], ['cos', x => math('cos', x), degrees(Math.cos)],
    // Of the same angle, both are worked out at once.
    ['sin - cos', x => two('subtract', math('sin', x), math('cos', x)), n => number(degrees(Math.sin)(n)) - number(degrees(Math.cos)(n))],
    // By zero: the infinities, and NaN, which counts as 0 in the next block.
    ...[['mod 3', x => two('mod', x, 3), n => mod(n, 3)], ['/ 2', x => two('divide', x, 2), n => n / 2], ['cos', x => math('cos', x), degrees(Math.cos)]]
      .map(([name, block, answer]) => [`/ 0 ${name}`, x => block(two('divide', x, 0)), n => answer(number(n / 0))])
  ];
  // Read from their texts, since -0, NaN and the infinities cannot stand in a project file as numbers.
  let count = 0;
  for (const [name, block, answer] of checks) {
    const got = run(project({ in: values.map(v => (Object.is(v, -0) ? '-0' : String(v))) }, ['i', 'x'], [set('i', 1), repeat(values.length, [set('x', two('multiply', item('in', get('i')), 1)), out(block(get('x'))), add('i', 1)])])).out;
    values.forEach((v, i) => { const want = answer(number(v)); assert.ok(Object.is(got[i], want), `${name} of ${inspect(v)}: Scratch ${inspect(want)} / FastWarp ${inspect(got[i])}`); count++; });
  }
  return count;
}

// The answer for the last angle is kept: the same blocks for the same variable or expression share it. Each pair of
// angles takes turns, also with an angle seen before, so that a kept answer has to be told from the one that is wanted.
function angles (run) {
  const values = [0, '-0', 30, 90, 180, 360, -90, 1e-300, 0.1, 47.3, 1234567.8, 1e9, 1e300, 'NaN', 'x', '', ' 30 ', 'Infinity', '-Infinity'], turn = two('add', get('a'), 5);
  const uses = [math('sin', get('a')), math('cos', get('a')), math('cos', get('b')), math('sin', get('b')), math('sin', get('a')), math('sin', turn), math('cos', turn), math('sin', turn), math('cos', two('subtract', get('b'), get('a')))];
  let count = 0;
  for (const x of values) {
    const got = run(project({ in: values.map(String) }, ['a', 'b', 'i'], [...uses.map(out), set('i', 1), repeat(values.length, [
      set('a', item('in', get('i'))), set('b', x), repeat(2, uses.map(out)), set('b', get('a')), set('a', x), ...uses.map(out), add('i', 1)
    ])])).out;
    const sin = degrees(Math.sin), cos = degrees(Math.cos), want = [];
    const all = (p, q) => { const a = number(p), b = number(q); want.push(sin(a), cos(a), cos(b), sin(b), sin(a), sin(a + 5), cos(a + 5), sin(a + 5), cos(number(b - a))); };
    all(0, 0); for (const y of values) { all(y, x); all(y, x); all(x, y); }
    got.forEach((g, i) => assert.ok(Object.is(g, want[i]), `angles with ${inspect(x)}, ${i}: Scratch ${inspect(want[i])} / FastWarp ${inspect(g)}`));
    assert.equal(got.length, want.length); count += want.length;
  }
  return count;
}

function texts (run) {
  const words = ['Hello World', 'hello world', 'abc', 'ABD', 'abd', '', ' ', '10', '1e1', '9', 'a', 'A', 'É', 'é', 'İstanbul', 'i̇stanbul', '\t', 'true', 'NaN', 'Infinity'], arg = 'Hello World';
  let count = 0;
  for (const a of words) for (const b of words) {
    // p and q stay the same during the loops, r only during the inner one; the answers of the first round are kept.
    const tests = [[same(get('p'), get('q')), () => compare(a, b) === 0], [less(get('p'), get('q')), () => compare(a, b) < 0], [more(get('p'), get('q')), () => compare(a, b) > 0], [less(get('p'), 'abd'), () => compare(a, 'abd') < 0],
      [['operator_not', { OPERAND: same(get('p'), 'Hello') }], () => compare(a, 'Hello') !== 0], [has(get('p'), get('q')), () => a.toLowerCase().includes(b.toLowerCase())],
      [same(get('p'), ['argument_reporter_string_number', {}, { VALUE: 'word' }]), () => compare(a, arg) === 0], [same(get('r'), get('q')), i => compare(i < 1 ? a : i < 2 ? b : 'Hello World', b) === 0], [more(get('r'), 'abc'), i => compare(i < 1 ? a : i < 2 ? b : 'Hello World', 'abc') > 0]];
    const script = [set('p', item('in', 1)), set('q', item('in', 2)), set('r', get('p')), set('i', 0), repeat(3, [
      ...tests.map(([t], k) => when(t, [out('y' + k)], [out('n' + k)])),
      repeat(2, [when(['operator_and', { OPERAND1: same(get('i'), 1), OPERAND2: tests[7][0] }], [out('r')]), set('x', tests[1][0])]), out(get('x')),
      when(same(get('i'), 0), [set('r', get('q'))], [set('r', arg)]), add('i', 1)
    ]), ['control_repeat_until', { CONDITION: ['operator_or', { OPERAND1: same(get('p'), get('q')), OPERAND2: more(get('i'), 4) }], SUBSTACK: [out('again'), add('i', 1), when(more(get('i'), 4), [set('p', get('q'))])] }]];
    const want = [];
    for (let i = 0; i < 3; i++) { tests.forEach(([, f], k) => want.push((f(i) ? 'y' : 'n') + k)); if (i === 1) for (let k = 0; k < 2; k++) if (tests[7][1](i)) want.push('r'); want.push(tests[1][1]()); }
    if (!tests[0][1]()) want.push('again', 'again');
    const got = run(project({ in: [a, b] }, ['p', 'q', 'r', 'i', 'x'], script)).out;
    assert.deepEqual(got, want, JSON.stringify([a, b])); count += want.length;
  }
  return count;
}

// Texts that grow at their end, some of them kept elsewhere while they do.
function growing (run) {
  const pieces = ['a', 'xy', 'é水!', 'four', 'fives', '', '7', '\t', '\\"\n'], join = (a, b) => ['operator_join', { STRING1: a, STRING2: b }], letter = (i, t) => ['operator_letter_of', { LETTER: i, STRING: t }], length = x => ['operator_length', { STRING: x }];
  let count = 0;
  for (const a of pieces) for (const b of pieces) {
    const got = run(project({ in: [a, b] }, ['p', 'q', 'r', 'i'], [set('p', ''), set('q', item('in', 1)), set('r', ''), set('i', 0), repeat(300, [
      set('p', join(get('p'), a)), set('p', join(get('p'), get('q'))), set('p', join(get('p'), letter(two('mod', get('i'), 5), 'word'))), add('i', 1), when(same(length(get('p')), 40), [out('40')])
    ]), out(get('p')), set('r', get('p')), repeat(9, [set('p', join(get('p'), b)), set('r', join(get('r'), 'z')), when(same(get('p'), get('r')), [out('same')])]), out(get('p')), out(get('r'))])).out;
    let p = '', q = a, r; const want = [];
    for (let i = 0; i < 300; i++) { p += a + q + 'word'.charAt(i % 5 - 1); if (p.length === 40) want.push('40'); }
    want.push(p); r = p;
    for (let i = 0; i < 9; i++) { p += b; r += 'z'; if (compare(p, r) === 0) want.push('same'); }
    want.push(p, r);
    assert.deepEqual(got.map(String), want, JSON.stringify([a, b])); count += want.length;
  }
  return count;
}

// Numbers spelled out, read back, and written into texts, for all lengths of digits and every form of String(x).
function spelled (run) {
  const join = (a, b) => ['operator_join', { STRING1: a, STRING2: b }], values = [0, -0, 5e-324, 2 ** -1022, 1.7976931348623157e308, 1e21, 1e20, 123456789012345680000, 1e-6, 1e-7, 1.5e-7, 9007199254740993, 1e23, 1 / 3, 0.1 + 0.2, NaN, Infinity, -Infinity];
  for (let i = 0; i < 40; i++) values.push((i * 7919 + 1) / 4, -(i * 37 + 1) / 100, 10 ** i, 10 ** -i, (10 ** (i % 16) - 1) / 1000, Math.sin(i) * 10 ** (i % 25 - 4), 2 ** (i * 25), 2 ** (i * -26));
  const got = run(project({ in: values.map(v => (Object.is(v, -0) ? '-0' : String(v))) }, ['i', 'x', 't', 'p', 'q'], [set('i', 1), set('p', ''), repeat(values.length, [
    set('x', two('multiply', item('in', get('i')), 1)), set('t', join(get('x'), '')), out(get('t')), out(two('add', get('t'), 0)), out(two('divide', 1, two('multiply', get('t'), 1))),
    out(join(get('x'), ' px')), out(join('x = ', get('x'))), out(join('a text of more than forty-eight characters, to be sure: ', get('x'))), out(less(get('t'), 5)), out(same(get('t'), get('x'))),
    set('p', join(join(get('p'), get('x')), ',')), add('i', 1)
  ]), out(get('p')), set('q', get('p')), repeat(9, [set('p', join(get('p'), get('x')))]), out(get('p')), out(get('q'))])).out;
  const want = [];
  let p = '';
  for (const v of values) {
    // An infinity times 1 is one; a NaN does not outlive the multiplication as a number that is read again.
    const x = number(v) * 1, t = String(x), n = number(t);
    want.push(t, n + 0, 1 / (n * 1), t + ' px', 'x = ' + t, 'a text of more than forty-eight characters, to be sure: ' + t, compare(t, 5) < 0, true);
    p += t + ',';
  }
  want.push(p, p + String(number(values.at(-1))).repeat(9), p);
  // A list may hold a number for a text that is spelled the same; -0 has no such text.
  got.forEach((g, i) => assert.ok(String(g) === String(want[i]) && !(Object.is(g, -0) && typeof want[i] === 'string') && (typeof want[i] !== 'number' || Object.is(number(g), number(want[i]))), `spelled ${i}: Scratch ${inspect(want[i])} / FastWarp ${inspect(g)}`));
  assert.equal(got.length, want.length);
  return want.length;
}

export function checkExact (run) { console.log(`exact numbers: ${numbers(run)}, angles: ${angles(run)}, comparisons in loops: ${texts(run)}, growing texts: ${growing(run)}, numbers as texts: ${spelled(run)}`); }
if (process.argv[1] === new URL(import.meta.url).pathname) checkExact((await import('./fuzz.mjs')).bw);
