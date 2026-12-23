// Random projects made of what engine/compiler/test/fuzz.mjs's gen() never makes: text that is hard to read as a
// number (every JavaScript whitespace, 0b/0o/0x, the edges of f64, Infinity in other spellings), text whose
// lower case is surprising, very long text, list indexes that are fractions or text ("last", "any", "0x2", " 2 "),
// lists as reporters, odd loop counts, repeat until / while, stop, and random where the answer cannot vary.
// Nothing here depends on the clock, on Math.random or on a renderer.
//
// `avoid` leaves out what is known to differ already, so that a run can look past it (`known` is all of these;
// take one out once the engine's wasm has it right):
//   random  pick random of two literals that are not plain decimals ("0x10", " 5 "): the engine reads them as 0
//   wrap    list indexes of 2^31 and beyond: the engine and TurboWarp's compiler wrap them to 32 bits
//   contents  a list as a reporter: a one-digit number counts as a single letter in both, not in Scratch
//   radix   0x, 0o and 0b texts of more than 53 bits: the engine rounds them once a digit
//   space   = with a literal that begins with whitespace outside ASCII, or is Infinity and whitespace
//   nan     true or false beside NaN in < and >: compared as numbers here, as texts in Scratch
//   case    lower case that is not one unit for one: U+0130, a final sigma, letters beyond U+FFFF
//   half    repeat 0.49999999999999994: the engine runs it once

const ws = ['\t', '\n', '\v', '\f', '\r', ' ', '\u00a0', '\u1680', '\u2003', '\u2028', '\u2029', '\u202f', '\u205f', '\u3000', '\ufeff'];
const notWs = ['\u180e', '\u200b', '\u0085', '\0', '\u001c'];
const allNumbers = ['0', '1', '2', '3', '5', '-1', '1.5', '2.5', '-2.5', '0.1', '10', '100', '1e3', '.5', '5.', '-.5', '+3', '+.5', '5.e1', '1E3', '1e+3', '0x10', '0X1f', '0b11', '0B1', '0o17', '0O7', '00', '007', '-0', '-0.0', '+0', '0e5',
  '0x', '0b2', '0o8', '-0x10', '+0x10', '0x1.8', '0x1p3', '1e', '1e+', '.', '-.', '+', '-', '--1', '+-1', 'e5', '1n', '1_0', '1,000', '1 000', '1f', '\uff11', '\u0663',
  'Infinity', '-Infinity', '+Infinity', 'infinity', 'INFINITY', '-infinity', 'Inf', 'NaN', 'nan', '-NaN', 'Infinityx', '1e400', '-1e400', '1e-400', '-1e-400',
  '5e-324', '4.9e-324', '2.4703282292062327e-324', '2.4703282292062328e-324', '2.2250738585072011e-308', '1.7976931348623157e308', '1.7976931348623158e308', '1.7976931348623159e308', '1e308', '1e309',
  '9007199254740992', '9007199254740993', '9007199254740993.0000000000000000000000000000000001', '9007199254740992.99999999999999999', '-9007199254740993', '123456789012345678', '0.1000000000000000055511151231257827021181583404541015625', '0.30000000000000004', '0.3', '1e21', '1e20', '999999999999999999999', '1e-6', '1e-7', '0.000001', '0.0000001', '123e-20', '1.0', '1.50', '0x20000000000001', '0xffffffffffffffffffff',
  '4294967296', '4294967297', '2147483647', '2147483648', '-2147483649', '4294967295.5'];
const words = ['', 'abc', 'ABC', 'aBc', 'apple', 'true', 'True', 'TRUE', 'false', 'False', 'FALSE', ' false', 'null', 'undefined', 'last', 'Last', 'LAST', ' last', 'all', 'ALL', 'Any', 'Random',
  '\u0130', 'i\u0307', '\u0131', 'I', 'i', '\u03a3', 'A\u03a3', 'a\u03c2', 'a\u03c3', '\u03a3A', 'A\u03a3 B', '\u1e9e', '\u00df', 'SS', '\u212a', 'k', '\u212b', '\u00e5', '\u00c9', '\u00e9', 'e\u0301', '\u01c4', '\u01c5', '\u01c6', '\ud801\udc00', '\ud801\udc28', '\u1c80', '\u10a0', '\u2d00', '\u13a0', '\uab70',
  '\ud83d\ude00', '\ud83d', '\ude00', '\ud83d\ude00x', '\u65e5\u672c\u8a9e', 'a b', ' ', '  ', "'", '"', '\\', '${x}', '</script>', '\u007f'];
// Texts that some reading makes equal, or nearly: random pairs of the lists above hardly ever are.
const kin = [
  ['0', '-0', '0.0', ' 0', '\t', '', ' ', '\u00a00', '0\ufeff', '\ufeff', 'false', '0x0', '1e-400', '-1e-400', '.0', '0.', '+0'],
  ['5', ' 5', '5.0', '0x5', '05', '5\u00a0', '\u20285', '\u30005', '\t5\n', '5e0', '0b101', '.5e1', '\u200b5', '+5', '\u180e5'],
  ['Infinity', 'infinity', 'INFINITY', '1e400', ' Infinity', 'Infinity\u2003', '+Infinity', '1e309', '-Infinity', '1.8e308'],
  ['NaN', 'nan', ' NaN', 'NaN ', 'NAN'], ['true', 'TRUE', 'True', '1', ' true', 'true ', '01'], ['false', 'FALSE', 'False', '0', 'false\t', ''],
  ['\u0130', 'i\u0307', 'I\u0307', 'i', 'I', '\u0131', 'x'], ['\u0130\u0130x', 'i\u0307i\u0307X', 'ii', '\u0307i'],
  ['\u03a3', '\u03c3', '\u03c2'], ['A\u03a3', 'a\u03c2', 'a\u03c3', 'A\u03c2'], ['A\u03a3B', 'a\u03c3b', 'a\u03c2b'], ['A\u03a3 b', 'a\u03c2 B', 'a\u03c3 B'], ["A\u03a3'B", "a\u03c3'b", "a\u03c2'b"], ['1\u03a3', '1\u03c3', '1\u03c2'], ['A\u0301\u03a3', 'a\u0301\u03c2', 'a\u0301\u03c3'],
  ['\ud801\udc00', '\ud801\udc28', '\ud801', '\udc28'], ['\ud83c\udd70', '\ud83c\udd70\ufe0f'], ['\u212a', 'k', 'K'], ['\u212b', '\u00e5', 'A\u030a'], ['\u1e9e', '\u00df', 'ss', 'SS'], ['\u01c4', '\u01c5', '\u01c6', 'd\u017e'], ['\u00c9', '\u00e9', 'E\u0301', 'e\u0301'], ['STRASSE', 'strasse', 'stra\u00dfe'],
  ['9007199254740993', '9007199254740992', '9007199254740994', '9.007199254740993e15', '9007199254740993.0', '0x20000000000001'], ['0.1', '.1', '1e-1', '0.10000000000000000555', '0.1000000000000000055511151231257827021181583404541015625', '0.10000000000000001'],
  ['1e21', '1000000000000000000000', '1E+21', '999999999999999999999.9999'], ['0x2c25d28cbeff7180', '3181180213748789760', '3181180213748789248'], ['1e-7', '0.0000001', '.0000001'], ['10', '9', '9a', '0xa', '1e1', 'a'], ['abc', 'ABC', 'Abc ', 'ab', 'abcd'], ['last', '3', 'LAST'], ['a b', 'a\u00a0b', 'a  b', 'A B']
];
const long = ['9'.repeat(400), '0.' + '0'.repeat(330) + '1', '0'.repeat(500) + '7', '1' + '0'.repeat(22) + '.5', '1.' + '3'.repeat(800), '1' + '0'.repeat(400) + 'e-400', '0.' + '0'.repeat(400) + '1e401', ' '.repeat(3000), ' '.repeat(700) + '4', 'Ab'.repeat(3000), '\u0130'.repeat(300), 'A'.repeat(4095) + '\u03a3', 'x'.repeat(65537)];
const allIndexes = ['last', 'last', 'Last', ' last', 'all', 'any', 'random', '', ' ', 'abc', '1', '2', '3', '1.999999', '0.99999', '0.5', '2.5', '-0.5', '-1', '0', '-0', '1e0', '0x2', ' 2', '2\t', '\u00a02', '+2', '02', '2.', 'true', 'false', 'Infinity', '-Infinity', 'NaN', '1e-400', '4294967297', '4294967298.5', '2147483648', '2147483649', '-4294967295', '1e10', '1e308', '1e400', '0.9999999999999999', '0.99999999999999999', '1.9999999999999999999'];
const allTimes = ['0', '1', '2', '3', '2.5', '1.5', '0.5', '0.49999999999999994', '0.4', '1.4999', '-1', '-0.5', '', ' ', 'abc', ' 3 ', '0x2', '0b10', '1e0', 'true', 'NaN', '-Infinity', '1e-400', '\u00a02', '2,5'];
const mathops = ['abs', 'floor', 'ceiling', 'sqrt', 'sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'ln', 'log', 'e ^', '10 ^'];
const angles = ['30', '45', '60', '90', '-90', '270', '-270', '450', '180', '360', '720', '25', '1e15', '1e21', '1e300', '89.99999999', '1e-9', '3e-9', '0.0000000028647889756'];

export const known = ['random', 'wrap', 'contents', 'radix', 'space', 'nan', 'case', 'half'];

export function rng (seed) { let s = (seed * 48271 + 11) % 2147483647 || 1; return () => (s = s * 48271 % 2147483647) / 2147483647; }

export function genOdd (seed, size, avoid = []) {
  const rnd = rng(seed), ri = n => Math.floor(rnd() * n), pick = a => a[ri(a.length)];
  const indexes = avoid.includes('wrap') ? allIndexes.filter(x => !(Math.abs(Number(x)) >= 2 ** 31)) : allIndexes;
  const times = avoid.includes('half') ? allTimes.filter(x => x !== '0.49999999999999994') : allTimes;
  const lost = x => (avoid.includes('radix') && /^\s*0[xob][\da-f]{14}/i.test(x)) || (avoid.includes('space') && (/^[^\x00-\x7f]/.test(x) && x !== x.trimStart() || /^Infinity\s/.test(x))) || (avoid.includes('case') && /[\u0130\u03a3\ud801]/.test(x));
  let id = 0; const blocks = {}, V = ['a', 'b', 'c'], Ls = ['L', 'M', 'N'];
  const B = (opcode, inputs = {}, fields = {}, x = {}) => { const k = 'b' + id++; blocks[k] = { opcode, next: null, parent: null, inputs, fields, shadow: false, topLevel: false, ...x }; return k; };
  const numbers = avoid.includes('wrap') ? allNumbers.filter(x => !(Math.abs(Number(x)) >= 2 ** 31) || !isFinite(Number(x)) || Math.abs(Number(x)) >= 2 ** 84) : allNumbers;
  const text = () => { const t = anyText(); return lost(t) ? 'x' : t; };
  const anyText = () => { const r = rnd(); return r < .4 ? pick(numbers) : r < .55 ? pad(pick(numbers)) : r < .9 ? pick(words) : r < .93 ? pick(long) : r < .96 ? pick(indexes.filter(x => x !== 'any' && x !== 'random')) : pick(ws) + pick(ws); };
  const pad = s => { const a = rnd() < .85 ? ws : notWs; return (rnd() < .7 ? pick(a) : '') + s + (rnd() < .5 ? pick(a) : ''); };
  const lit = x => [1, [10, lost(x) ? 'x' : x]], use = b => [3, b, [10, '']];
  const list = (L = pick(Ls)) => ({ LIST: [L, 'id_' + L] }), variable = (v = pick(V)) => ({ VARIABLE: [v, 'id_' + v] });
  const index = d => (rnd() < .75 ? lit(pick(indexes)) : E(d - 1));
  const E = d => {
    if (d <= 0) return rnd() < .7 ? lit(text()) : use(B('data_variable', {}, variable()));
    switch (ri(16)) {
    case 0: case 1: return lit(text());
    case 2: return use(B('data_variable', {}, variable()));
    case 3: if (avoid.includes('contents')) return lit(text()); return use(B('data_listcontents', {}, list()));
    case 4: case 5: return use(B(pick(['operator_add', 'operator_subtract', 'operator_multiply', 'operator_divide', 'operator_mod']), { NUM1: E(d - 1), NUM2: E(d - 1) }));
    case 6: { const f = pick(mathops); return use(B('operator_mathop', { NUM: /sin|cos|tan/.test(f) && rnd() < .5 ? lit(pick(angles)) : E(d - 1) }, { OPERATOR: [f, null] })); }
    case 7: return use(B('operator_round', { NUM: E(d - 1) }));
    case 8: case 9: return use(B('data_itemoflist', { INDEX: safeIndex(d) }, list()));
    case 10: return use(B('operator_join', { STRING1: E(d - 1), STRING2: E(d - 1) }));
    case 11: return use(B('operator_letter_of', { LETTER: index(d), STRING: E(d - 1) }));
    case 12: return use(B('operator_length', { STRING: E(d - 1) }));
    case 13: return use(B('data_itemnumoflist', { ITEM: E(d - 1) }, list()));
    case 14: { const t = text(), x = () => (avoid.includes('random') || rnd() < .5 ? use(B('operator_join', { STRING1: lit(t), STRING2: lit('') })) : lit(t)); return use(B('operator_random', { FROM: x(), TO: x() })); }
    default: return [2, C(d - 1)];
    }
  };
  // "any" and "random" of a list with different items cannot be compared, so text() never makes them; the lists of
  // equal items in S1 ask for them.
  const safeIndex = d => { const x = index(d); return x[0] === 1 && (x[1][1] === 'any' || x[1][1] === 'random') ? lit('last') : [3, B('operator_join', { STRING1: x, STRING2: lit('') }), [10, '']]; };
  const two = d => { if (rnd() < .6) return avoid.includes('nan') ? [use(B('operator_join', { STRING1: E(d - 1), STRING2: lit('') })), E(d - 1)] : [E(d - 1), E(d - 1)]; const g = pick(kin); return [0, 1].map(() => { const x = lit(pick(g)); return rnd() < .6 ? x : use(B('operator_join', { STRING1: x, STRING2: lit('') })); }); };
  const pair = (op, d, n1 = 'OPERAND1', n2 = 'OPERAND2') => { const [x, y] = two(d); return B(op, { [n1]: x, [n2]: y }); };
  const C = d => {
    switch (ri(d > 0 ? 9 : 6)) {
    case 0: case 1: return pair('operator_equals', d);
    case 2: return pair('operator_lt', d);
    case 3: return pair('operator_gt', d);
    case 4: return pair('operator_contains', d, 'STRING1', 'STRING2');
    case 5: if (rnd() < .5) { // a list of texts that are nearly the item
      const g = pick(kin), o = use(B('operator_join', { STRING1: lit(pick(g)), STRING2: lit('') }));
      queue.push(B('data_deletealloflist', {}, list('R')), ...Array.from({ length: 1 + ri(4) }, () => B('data_addtolist', { ITEM: rnd() < .2 ? use(B('operator_add', { NUM1: lit(pick(g)), NUM2: lit('0') })) : lit(pick(g)) }, list('R'))), out(use(B('data_itemnumoflist', { ITEM: o }, list('R')))));
      return B('data_listcontainsitem', { ITEM: rnd() < .5 ? lit(pick(g)) : o }, list('R'));
    }
      return B('data_listcontainsitem', { ITEM: E(d - 1) }, list());
    case 6: return B('operator_not', { OPERAND: [2, C(d - 1)] });
    default: return B(pick(['operator_and', 'operator_or']), { OPERAND1: [2, C(d - 1)], OPERAND2: [2, C(d - 1)] });
    }
  };
  const seq = a => { a.forEach((k, i) => { while (blocks[k].next) k = blocks[k].next; blocks[k].next = a[i + 1] ?? null; if (a[i + 1]) blocks[a[i + 1]].parent = k; }); return a[0]; };
  const out = x => B('data_addtolist', { ITEM: x }, list('out'));
  const some = d => [2, seq(Array.from({ length: 1 + ri(3) }, () => S(d - 1)))];
  const bump = () => B('data_changevariableby', { VALUE: lit('1') }, variable('n'));
  const upTo = k => B('operator_gt', { OPERAND1: use(B('data_variable', {}, variable('n'))), OPERAND2: lit(String(k)) });
  const queue = []; // blocks an expression needs run before it
  const S = d => { const outer = queue.splice(0), k = S1(d), first = queue.splice(0); queue.push(...outer); return first.length ? seq([...first, k]) : k; };
  const S1 = d => {
    switch (ri(d > 0 ? 17 : 12)) {
    default: return out(E(3));
    case 4: return out([2, C(2)]);
    case 5: return B('data_setvariableto', { VALUE: E(2) }, variable());
    case 6: return B('data_changevariableby', { VALUE: E(1) }, variable());
    case 7: return B('data_addtolist', { ITEM: E(2) }, list());
    case 8: return B('data_insertatlist', { INDEX: safeIndex(1), ITEM: E(1) }, list());
    case 9: return B('data_replaceitemoflist', { INDEX: safeIndex(1), ITEM: E(1) }, list());
    case 10: return B('data_deleteoflist', { INDEX: safeIndex(1) }, list());
    case 11: { // a list of equal items: any random index gives the same list
      const x = lit(text()), at = () => lit(pick(['random', 'any'])), R = () => list('R');
      return seq([B('data_deletealloflist', {}, R()), ...Array.from({ length: ri(5) }, () => B('data_addtolist', { ITEM: x }, R())),
        ...Array.from({ length: 1 + ri(4) }, () => pick([() => B('data_insertatlist', { INDEX: at(), ITEM: x }, R()), () => B('data_replaceitemoflist', { INDEX: at(), ITEM: x }, R()), () => B('data_deleteoflist', { INDEX: at() }, R()), () => out(use(B('data_itemoflist', { INDEX: at() }, R())))])()),
        out(use(B('data_listcontents', {}, R()))), out(use(B('data_lengthoflist', {}, R())))]);
    }
    case 12: return B('control_repeat', { TIMES: rnd() < .5 ? lit(pick(times)) : use(B('operator_join', { STRING1: lit(pick(times)), STRING2: lit('') })), SUBSTACK: some(d) });
    case 13: return B('control_for_each', { VALUE: rnd() < .5 ? lit(pick(times)) : use(B('operator_join', { STRING1: lit(pick(times)), STRING2: lit('') })), SUBSTACK: some(d) }, variable(pick(['c', 'k'])));
    case 14: return B('control_if_else', { CONDITION: [2, C(2)], SUBSTACK: some(d), SUBSTACK2: some(d) });
    case 15: { const u = rnd() < .5, k = ri(4); return seq([B('data_setvariableto', { VALUE: lit(pick(['0', '', '-0', 'x'])) }, variable('n')),
      B(u ? 'control_repeat_until' : 'control_while', { CONDITION: [2, u ? upTo(k) : B('operator_not', { OPERAND: [2, upTo(k)] })], SUBSTACK: [2, seq([bump(), out(use(B('data_variable', {}, variable('n'))))])] })]); }
    case 16: return B('control_if', { CONDITION: [2, C(1)], SUBSTACK: some(d) });
    }
  };
  const start = B('event_whenflagclicked', {}, {}, { topLevel: true }); seq([start, ...Array.from({ length: size }, () => S(2))]);
  const value = () => { const r = rnd(); return r < .3 ? ri(20) - 5 : r < .4 ? pick([0.1, -0.5, 1e21, 1e-7, 123456789.125]) : r < .5 ? pick([true, false]) : text(); };
  const items = () => Array.from({ length: ri(7) }, () => (rnd() < .3 ? pick(['a', 'b', '1', ' ', 'É']) : value()));
  const costume = { name: 'c', assetId: 'cd21514d0531fdffb22204e0ec5ed84a', md5ext: 'cd21514d0531fdffb22204e0ec5ed84a.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0 };
  return { targets: [{ isStage: true, name: 'Stage', variables: Object.fromEntries([...V, 'n', 'k'].map(v => ['id_' + v, [v, value()]])),
    lists: Object.fromEntries([...Ls.map(l => ['id_' + l, [l, items()]]), ['id_R', ['R', []]], ['id_out', ['out', []]]]),
    broadcasts: {}, blocks, comments: {}, currentCostume: 0, costumes: [costume], sounds: [], volume: 100, layerOrder: 0, tempo: 60 }], monitors: [], extensions: [], meta: { semver: '3.0.0', vm: '0.2.0', agent: '' } };
}
