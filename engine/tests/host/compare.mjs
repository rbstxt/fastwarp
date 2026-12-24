// Compares every pair of many values in the generated code with the real runtime, several times over: a text remembers
// how it reads as a number once it was compared, and the answers must stay those of Scratch's Cast.compare.
import assert from 'node:assert/strict';
import {inspect} from 'node:util';
import {run, add, get, item, repeat, set} from './project.mjs';

const compare = (a, b) => {
    let x = Number(a), y = Number(b);
    const blank = v => v === null || (typeof v === 'string' && v.trim().length === 0);
    if (x === 0 && blank(a)) x = NaN; else if (y === 0 && blank(b)) y = NaN;
    if (x !== x || y !== y) { const s = String(a).toLowerCase(), t = String(b).toLowerCase(); return s < t ? -1 : +(s > t); }
    return x === y ? 0 : x - y;
};
const values = [0, 1, -1, 5, 10, 0.5, 1e21, -2.5, '0', '-0', '00', '0.0', '+0', '1', '01', '1.0', '1e0', '5', ' 5', '5 ', '10', '9', '.5', '-1', '1e21', '1E3', 1000, '0x10', 16, '0b11', 3,
    '', ' ', '  ', 'none', 'NONE', 'block', 'index', 'a', 'Z', 'NaN', 'nan', 'Infinity', '-Infinity', 'infinity', 'true', 'false', '-', '+', '.', 'e5', '5e', '1 2', 'é', 'É', '１'];

const text = x => ['operator_join', {STRING1: x, STRING2: ''}];
const test = (a, b) => ['equals', 'lt', 'gt'].map(o => ['data_addtolist', {ITEM: [`operator_${o}`, {OPERAND1: a, OPERAND2: b}]}, {LIST: 'out'}]);
const sides = [[get('a'), get('b')], [get('s'), get('b')], [get('a'), get('t')], [get('s'), get('t')], [item('i'), item('j')]];
const ROUNDS = 3;
const got = await run(['i', 'j', 'a', 'b', 's', 't'], {in: values, out: []}, [repeat(ROUNDS, [set('i', 1), repeat(values.length, [set('a', item('i')), set('s', text(get('a'))), set('j', 1), repeat(values.length, [
    set('b', item('j')), set('t', text(get('b'))), ...sides.flatMap(([a, b]) => test(a, b)), add('j')
]), add('i')])])]);
let at = 0;
for (let r = 0; r < ROUNDS; r++) for (const a of values) for (const b of values) for (const [x, y] of [[a, b], [String(a), b], [a, String(b)], [String(a), String(b)], [a, b]]) {
    const c = compare(x, y), want = [c === 0, c < 0, c > 0];
    want.forEach((w, k) => assert.equal(String(got[at++]), String(w), `round ${r}: ${inspect(x)} ${'=<>'[k]} ${inspect(y)}`));
}
assert.equal(got.length, at);
console.log(`${at} comparisons PASS`);
process.exit(0);
