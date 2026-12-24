// "<text> contains (letter i of <text>)?" in loops, where the compiler keeps a table of the letters a text has.
// usage: node letters.mjs [seed] [projects]
import {get, run, set} from './project.mjs';
let s = +(process.argv[2] ?? 1) || 1;
const rnd = () => (s = s * 48271 % 2147483647) / 2147483647, ri = n => Math.floor(rnd() * n), pick = a => a[ri(a.length)];
const chars = [...'abkizABKIZ019 .,;()[]@`{}~_-+?/\t\u007f\u00e9\u00c9\u212a\u0130\u0131\u3042\u03a3', '\ud83d\ude00'];
const text = n => Array.from({length: n}, () => pick(chars)).join('');
const lower = x => x.toLowerCase(), has = (a, b) => lower(String(a)).includes(lower(b));
let values = 0, bad = 0;
const rounds = +(process.argv[3] ?? 300);
for (let round = 0; round < rounds; round++) {
    const seed = s, words = {t: text(ri(40)), a: pick([text(ri(5)), text(ri(5)), ',; ', 'k', 'I', text(60 + ri(12)), text(300), 12.5, '']), b: text(1 + ri(9)), c: ''};
    const letter = (i, x) => ['operator_letter_of', {LETTER: i, STRING: x}], join = (x, y) => ['operator_join', {STRING1: x, STRING2: y}], put = x => ['data_addtolist', {ITEM: x}, {LIST: 'out'}];
    const contains = (x, i) => ['operator_contains', {STRING1: x, STRING2: letter(i, get('t'))}], when = (c, a, b) => ['control_if_else', {CONDITION: c, SUBSTACK: a, SUBSTACK2: b}];
    const changes = rnd() < .3, constant = pick([',. ', 'kI', 'abc']), start = pick([0, 1, 1, 3]), step = pick([1, 1, 0.5, 2]);
    // The text in "b" may change on the way; the one in "a" never does.
    const body = [
        when(contains(get('a'), get('i')), [put(get('c')), set('c', '')], [set('c', join(get('c'), letter(get('i'), get('t'))))]),
        when(contains(get('b'), get('i')), [put(1)], [put(0)]),
        when(['operator_and', {OPERAND1: ['operator_not', {OPERAND: contains(constant, get('i'))}], OPERAND2: ['operator_or', {OPERAND1: contains(get('a'), get('i')), OPERAND2: contains(get('b'), get('i'))}]}], [put('x')], [put('y')]),
        ...(changes ? [set('b', join(get('b'), letter(get('i'), get('t'))))] : []),
        ['data_changevariableby', {VALUE: step}, {VARIABLE: 'i'}]
    ];
    const times = 45, got = await run(['i', 't', 'a', 'b', 'c'], {out: []}, [...Object.entries(words).map(([v, x]) => set(v, x)), set('i', start), ['control_repeat', {TIMES: times, SUBSTACK: body}], put(get('c'))], {warp: rnd() < .8});
    const want = [];
    let {a, b, c} = words, i = start;
    for (let k = 0; k < times; k++, i += step) {
        const ch = words.t[Math.floor(i) - 1] ?? '';
        if (has(a, ch)) { want.push(c); c = ''; } else c += ch;
        want.push(has(b, ch) ? 1 : 0, !has(constant, ch) && (has(a, ch) || has(b, ch)) ? 'x' : 'y');
        if (changes) b += ch;
    }
    want.push(c);
    values += want.length;
    const at = want.findIndex((x, k) => String(x) !== String(got[k]));
    if (at !== -1 || got.length !== want.length) { if (bad++ < 5) console.log(`seed ${seed}: at ${at}, want ${JSON.stringify(want[at])}, got ${JSON.stringify(got[at])}`, JSON.stringify(words)); }
}
console.log(`${rounds} projects, ${values} values, ${bad} bad`);
process.exit(bad ? 1 : 0);
