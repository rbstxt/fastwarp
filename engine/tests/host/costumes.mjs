// Costumes and backdrops whose names are digits: a digit taken out of a text is a name, a number that was worked out is a
// position. usage: node costumes.mjs
import {get, run, set} from './project.mjs';
const names = [...'ABCxyz0123456789+/'], text = '0A9z15+0/7'; // "0" is the 7th
const letter = (i, x = text) => ['operator_letter_of', {LETTER: i, STRING: x}], plus = (a, b) => ['operator_add', {NUM1: a, NUM2: b}];
const push = (x, l) => ['data_addtolist', {ITEM: x}, {LIST: l}], at = (i, l) => ['data_itemoflist', {INDEX: i}, {LIST: l}];
const step = ['data_changevariableby', {VALUE: 1}, {VARIABLE: 'i'}], i = get('i');
const byName = [...text].map(c => names.indexOf(c) + 1);
// Scratch wraps a position that is out of range.
const byNumber = [...text].map(c => (((Number(c) || 0) - 1 + names.length) % names.length) + 1);
const ways = {
    'letter': [[], letter(i), byName],
    'variable': [[set('c', letter(i))], get('c'), byName],
    'two variables': [[set('c', letter(i)), set('d', get('c'))], get('d'), byName],
    'text variable': [[set('c', letter(i, get('t')))], get('c'), byName],
    'join': [[set('c', ['operator_join', {STRING1: letter(i), STRING2: ''}])], get('c'), byName],
    'list': [[push(letter(i), 'l')], at(i, 'l'), byName],
    'replaced item': [[['data_replaceitemoflist', {INDEX: 1, ITEM: letter(i)}, {LIST: 'one'}]], at(1, 'one'), byName],
    'inserted item': [[['data_insertatlist', {INDEX: 1, ITEM: letter(i)}, {LIST: 'one'}]], at(1, 'one'), byName],
    'list and variable': [[push(letter(i), 'l'), set('c', at(i, 'l'))], get('c'), byName],
    'first items': [[], at(i, 'in'), byName],
    'constant': [[set('c', '0')], get('c'), byName.map(() => 7)],
    'constant or letter': [[set('c', '0'), ['control_if', {CONDITION: ['operator_gt', {OPERAND1: i, OPERAND2: 1}], SUBSTACK: [set('c', letter(i))]}]], get('c'), byName],
    'number': [[set('c', plus(letter(i), 0))], get('c'), byNumber]
};
let count = 0, bad = 0;
for (const kind of ['costume', 'backdrop']) {
    const [opcode, field] = kind === 'costume' ? ['looks_switchcostumeto', 'COSTUME'] : ['looks_switchbackdropto', 'BACKDROP'];
    const now = kind === 'costume' ? 'looks_costumenumbername' : 'looks_backdropnumbername';
    for (const warp of [false, true]) for (const [way, [before, value, want]] of Object.entries(ways)) {
        const body = [...before, [opcode, {[field]: value}], push([now, {}, {NUMBER_NAME: 'number'}], 'out'), step];
        const got = await run(['i', 'c', 'd', 't'], {in: [...text], l: [], one: ['x'], out: []}, [set('t', text), set('i', 1), ['control_repeat', {TIMES: text.length, SUBSTACK: body}]],
            {warp, sprites: [{costumes: names}], backdrops: names});
        count += want.length;
        if (String(got) !== String(want)) { bad++; console.log(`${kind}, ${way}${warp ? ', warp' : ''}: want ${want}, got ${got}`); }
    }
}
console.log(`${count} switches, ${bad} ways bad`);
process.exit(bad ? 1 : 0);
