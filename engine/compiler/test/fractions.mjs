// List indexes "variable + number" where the variable is a fraction, in loops whose range is checked once ahead of
// them: -0.75 + 3 is the 2nd item, though -0.75 cut down to a whole number + 3 is the 3rd. Against the interpreter.
import {tw, bw} from './fuzz.mjs';

const lists = {L: [], M: []};
for (let i = 1; i <= 40; i++) { lists.L.push(i * 10 + 0.5); lists.M.push(-i); }

function project(less, k, shape, until) {
  let id = 0; const blocks = {};
  const B = (opcode, inputs = {}, fields = {}, extra = {}) => { const n = 'b' + id++; blocks[n] = {opcode, next: null, parent: null, inputs, fields, shadow: false, topLevel: false, ...extra}; return n; };
  const chain = ids => { for (let i = 1; i < ids.length; i++) { blocks[ids[i - 1]].next = ids[i]; blocks[ids[i]].parent = ids[i - 1]; } return ids[0]; };
  const num = x => [1, [4, String(x)]], v = n => [3, [12, n, n], [10, '']], R = (...a) => [2, B(...a)];
  const bin = (op, a, b) => R('operator_' + op, {NUM1: a, NUM2: b});
  const set = (n, x) => B('data_setvariableto', {VALUE: x}, {VARIABLE: [n, n]}), add = (n, x) => B('data_changevariableby', {VALUE: x}, {VARIABLE: [n, n]});
  const at = j => bin('add', v('h'), num(k + j)), item = (l, j) => R('data_itemoflist', {INDEX: at(j)}, {LIST: [l, l]});
  const body = [set('h', bin('subtract', v('i'), num(less)))];
  if (shape !== 'set') body.push(add('s', item('L', 0)), add('s', bin('multiply', item('L', 1), item('M', 0))));
  if (shape !== 'get') body.push(B('data_replaceitemoflist', {INDEX: at(0), ITEM: bin('add', v('i'), num(0.25))}, {LIST: ['L', 'L']}), B('data_replaceitemoflist', {INDEX: at(1), ITEM: v('i')}, {LIST: ['M', 'M']}));
  body.push(add('i', num(1)));
  const loop = until ? B('control_repeat_until', {CONDITION: R('operator_gt', {OPERAND1: v('i'), OPERAND2: v('n')}), SUBSTACK: [2, chain(body)]}) : B('control_repeat', {TIMES: v('n'), SUBSTACK: [2, chain(body)]});
  const mutation = {tagName: 'mutation', children: [], proccode: 'go', argumentids: '[]', argumentnames: '[]', argumentdefaults: '[]', warp: 'true'};
  const proto = B('procedures_prototype', {}, {}, {shadow: true, mutation}), def = B('procedures_definition', {custom_block: [1, proto]}, {}, {topLevel: true});
  blocks[proto].parent = def;
  chain([def, set('i', num(0)), loop]);
  // Something that changes how long the lists are, so that their length is not known beforehand.
  const grow = l => B('data_addtolist', {ITEM: num(7)}, {LIST: [l, l]});
  chain([B('event_whenflagclicked', {}, {}, {topLevel: true}), grow('L'), grow('M'), B('procedures_call', {}, {}, {mutation}), grow('L'), B('procedures_call', {}, {}, {mutation})]);
  const assetId = 'cd21514d0531fdffb22204e0ec5ed84a';
  return {targets: [{isStage: true, name: 'Stage', blocks, variables: {i: ['i', 0], h: ['h', 0], s: ['s', 0], n: ['n', 30]}, lists: {L: ['L', lists.L], M: ['M', lists.M]}, broadcasts: {}, comments: {}, currentCostume: 0,
    costumes: [{name: 'c', assetId, md5ext: assetId + '.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0}],
    sounds: [], volume: 100, layerOrder: 0, tempo: 60}], monitors: [], extensions: [], meta: {semver: '3.0.0', vm: '0.2.0', agent: ''}};
}

let bad = 0, cases = 0;
for (const less of [0, 0.25, 0.75, 1, 1.5, 2.75, -0.5]) for (const k of [1, 2, 3, 4, 5]) for (const shape of ['get', 'set', 'both']) for (const until of [false, true]) {
  const p = project(less, k, shape, until), a = await tw(structuredClone(p), 10), b = bw(p);
  cases++;
  for (const n of ['s', 'h', 'i', 'L', 'M']) if (String(a[n]) !== String(b[n])) {
    if (bad++ < 5) console.log(`h = i - ${less}, item h + ${k}, ${shape}, ${until ? 'until' : 'repeat'}: ${n}\n  Scratch  ${String(a[n]).slice(0, 160)}\n  FastWarp ${String(b[n]).slice(0, 160)}`);
  }
}
console.log(`fractional list indexes: ${cases} projects, ${bad} bad`);
process.exit(bad ? 1 : 0);
