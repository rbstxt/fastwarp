// The text "1" and the number 1 differ where a list is read as one text: only one-character texts are put together
// without spaces. Every way of putting a value into a list, with values whose kind is only known at run time.
import {tw, bw} from './fuzz.mjs';

function project(way, source, a, b, warp) {
  let id = 0; const blocks = {};
  const B = (opcode, inputs = {}, fields = {}, extra = {}) => { const k = 'b' + id++; blocks[k] = {opcode, next: null, parent: null, inputs, fields, shadow: false, topLevel: false, ...extra}; return k; };
  const chain = ids => { for (let i = 1; i < ids.length; i++) { blocks[ids[i - 1]].next = ids[i]; blocks[ids[i]].parent = ids[i - 1]; } return ids[0]; };
  const num = x => [1, [4, String(x)]], str = x => [1, [10, x]], v = k => [3, [12, k, k], [10, '']], R = (...a) => [3, B(...a), [10, '']];
  const L = l => ({LIST: [l, l]}), arg = () => R('argument_reporter_string_number', {}, {VALUE: ['p', null]});
  const x = () => ({
    join: () => R('operator_join', {STRING1: v('one'), STRING2: v('none')}), letter: () => R('operator_letter_of', {LETTER: v('one'), STRING: v('many')}),
    text: () => str('5'), variable: () => v('s'), item: () => R('data_itemoflist', {INDEX: v('one')}, L('from')), arg, number: () => R('operator_add', {NUM1: v('one'), NUM2: num(0)}),
  })[source]();
  const put = () => B('data_addtolist', {ITEM: x()}, L('L')), ins = i => B('data_insertatlist', {INDEX: i, ITEM: x()}, L('L'));
  const del = i => B('data_deleteoflist', {INDEX: i}, L('L')), rep = i => B('data_replaceitemoflist', {INDEX: i, ITEM: x()}, L('L'));
  const rounds = body => B('control_repeat', {TIMES: num(3), SUBSTACK: [2, chain(body)]}), step = () => B('data_changevariableby', {VALUE: num(1)}, {VARIABLE: ['i', 'i']});
  const body = ({
    add: () => [put()], insert: () => [ins(num(a))], 'insert at i': () => [ins(v('i'))], replace: () => [rep(num(a))], 'replace at i': () => [rep(v('i'))],
    'insert delete': () => [ins(num(a)), del(num(b))], 'insert delete at i': () => [ins(v('i')), del(v('j'))], 'delete insert': () => [del(num(a)), ins(num(b))], 'delete insert at i': () => [del(v('i')), ins(v('j'))],
    'insert last': () => [ins(str('last')), del(num(b))], 'delete last': () => [del(str('last')), ins(num(b))],
    'all replaced': () => [rounds([rep(v('i')), step()])], 'all added': () => [B('data_deletealloflist', {}, L('L')), rounds([put()])], 'turned over': () => [rounds([ins(num(1)), del(num(4))])], 'moved on': () => [rounds([del(num(1)), ins(num(3))])],
  })[way]();
  const mutation = {tagName: 'mutation', children: [], proccode: 'go %s', argumentids: '["p"]', warp: String(warp)};
  const proto = B('procedures_prototype', {}, {}, {shadow: true, mutation: {...mutation, argumentnames: '["p"]', argumentdefaults: '[""]'}});
  chain([B('procedures_definition', {custom_block: [1, proto]}, {}, {topLevel: true}), ...body]);
  const set = (k, y) => B('data_setvariableto', {VALUE: y}, {VARIABLE: [k, k]});
  const out = y => B('data_addtolist', {ITEM: y}, L('out'));
  chain([B('event_whenflagclicked', {}, {}, {topLevel: true}), set('one', num(1)), set('i', num(a)), set('j', num(b)), set('s', R('operator_join', {STRING1: v('one'), STRING2: v('none')})),
    B('procedures_call', {p: R('operator_join', {STRING1: v('one'), STRING2: v('none')})}, {}, {mutation}), out([3, [13, 'L', 'L'], [10, '']])]);
  return {targets: [{isStage: true, name: 'Stage', blocks, variables: {one: ['one', 0], none: ['none', ''], many: ['many', '78'], s: ['s', ''], i: ['i', 0], j: ['j', 0]}, lists: {L: ['L', ['a', 'b', 'c']], from: ['from', ['4', '5']], out: ['out', []]},
    broadcasts: {}, comments: {}, currentCostume: 0, costumes: [{name: 'c', assetId: 'cd21514d0531fdffb22204e0ec5ed84a', md5ext: 'cd21514d0531fdffb22204e0ec5ed84a.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0}], sounds: [], volume: 100, layerOrder: 0, tempo: 60}], monitors: [], extensions: [], meta: {semver: '3.0.0', vm: '0.2.0', agent: ''}};
}

let count = 0, bad = 0;
const ways = ['add', 'insert', 'insert at i', 'replace', 'replace at i', 'insert delete', 'insert delete at i', 'delete insert', 'delete insert at i', 'insert last', 'delete last', 'all replaced', 'all added', 'turned over', 'moved on'];
for (const way of ways) for (const source of ['join', 'letter', 'text', 'variable', 'item', 'arg', 'number']) for (const [a, b] of [[1, 2], [3, 1], [1, 4], [2, 3]]) for (const warp of [true, false]) {
  const p = project(way, source, a, b, warp), want = String((await tw(structuredClone(p), 6)).out), got = String(bw(p).out);
  count++;
  if (want !== got && ++bad < 20) console.log('DIFF', way, source, a, b, warp, JSON.stringify(want), JSON.stringify(got));
}
console.log(`digits as text in lists: ${count} projects, ${bad} bad`);
process.exit(bad ? 1 : 0);
