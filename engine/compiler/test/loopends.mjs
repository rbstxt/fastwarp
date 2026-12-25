// Variables kept as integers in a loop, with a block in the round that makes every variable be written to memory
// (effects, timer, monitors): what the variables hold after the loop. Against the interpreter.
import {tw, bw} from './fuzz.mjs';

function project(kind, order, n, change, after, nested) {
  let id = 0; const blocks = {};
  const B = (opcode, inputs = {}, fields = {}, extra = {}) => { const k = 'b' + id++; blocks[k] = {opcode, next: null, parent: null, inputs, fields, shadow: false, topLevel: false, ...extra}; return k; };
  const chain = ids => { for (let i = 1; i < ids.length; i++) { blocks[ids[i - 1]].next = ids[i]; blocks[ids[i]].parent = ids[i - 1]; } return ids[0]; };
  const num = x => [1, [4, String(x)]], v = k => [3, [12, k, k], [10, '']], R = (...a) => [2, B(...a)];
  const bin = (op, a, b) => R('operator_' + op, {NUM1: a, NUM2: b});
  const set = (k, x) => B('data_setvariableto', {VALUE: x}, {VARIABLE: [k, k]}), add = (k, x) => B('data_changevariableby', {VALUE: x}, {VARIABLE: [k, k]});
  const noisy = () => ({
    effect: () => B('looks_changeeffectby', {CHANGE: num(1)}, {EFFECT: ['GHOST', null]}),
    timer: () => B('sensing_resettimer'),
    show: () => B('data_showvariable', {}, {VARIABLE: ['i', 'i']}),
    none: () => add('s', num(0)),
  })[kind]();
  const step = change === 'count' ? [add('i', num(1))] : change === 'const' ? [set('i', num(3))] :
    change === 'flip' ? [B('control_if_else', {CONDITION: R('operator_gt', {OPERAND1: v('i'), OPERAND2: num(0)}), SUBSTACK: [2, set('i', num(-1))], SUBSTACK2: [2, set('i', num(2))]})] :
    [add('i', num(2)), set('j', bin('mod', bin('add', v('j'), num(3)), num(7)))];
  const use = add('s', bin('multiply', v('i'), num(2)));
  const round = order === 'last' ? [...step, use, noisy()] : order === 'first' ? [noisy(), ...step, use] : order === 'mid' ? [use, ...step, noisy(), add('s', v('j'))] :
    [...step, B('control_if', {CONDITION: R('operator_gt', {OPERAND1: v('s'), OPERAND2: num(40)}), SUBSTACK: [2, noisy()]})];
  const times = n === 'n' ? v('n') : num(n);
  const loop = B('control_repeat', {TIMES: times, SUBSTACK: [2, chain(round)]});
  const all = nested ? B('control_repeat', {TIMES: num(4), SUBSTACK: [2, chain([loop, add('t', v('i'))])]}) : loop;
  const mutation = {tagName: 'mutation', children: [], proccode: 'go', argumentids: '[]', argumentnames: '[]', argumentdefaults: '[]', warp: 'true'};
  const proto = B('procedures_prototype', {}, {}, {shadow: true, mutation}), def = B('procedures_definition', {custom_block: [1, proto]}, {}, {topLevel: true});
  blocks[proto].parent = def;
  const start = change === 'const' || change === 'flip' ? [] : [set('i', num(0))];
  chain([def, ...start, set('j', num(1)), all, ...(after ? [set('o', bin('add', v('i'), v('j'))), add('i', num(0.5))] : [])]);
  chain([B('event_whenflagclicked', {}, {}, {topLevel: true}), B('procedures_call', {}, {}, {mutation}), set('u', bin('multiply', v('i'), num(3))), B('procedures_call', {}, {}, {mutation})]);
  const assetId = 'cd21514d0531fdffb22204e0ec5ed84a';
  return {targets: [{isStage: true, name: 'Stage', blocks, variables: {i: ['i', 1], j: ['j', 0], s: ['s', 0], t: ['t', 0], o: ['o', 0], u: ['u', 0], n: ['n', 30]}, lists: {}, broadcasts: {}, comments: {}, currentCostume: 0,
    costumes: [{name: 'c', assetId, md5ext: assetId + '.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0}],
    sounds: [], volume: 100, layerOrder: 0, tempo: 60}], monitors: [], extensions: [], meta: {semver: '3.0.0', vm: '0.2.0', agent: ''}};
}

let bad = 0, cases = 0;
for (const kind of ['effect', 'timer', 'show', 'none']) for (const order of ['last', 'first', 'mid', 'if']) for (const n of [0, 1, 30, 'n'])
  for (const change of ['count', 'const', 'flip', 'two']) for (const after of [true, false]) for (const nested of [false, true]) {
    const p = project(kind, order, n, change, after, nested), a = await tw(structuredClone(p), 10), b = bw(p);
    cases++;
    const wrong = ['i', 'j', 's', 't', 'o', 'u'].filter(k => String(a[k]) !== String(b[k]));
    if (wrong.length && bad++ < 6) console.log(`${kind} ${order}, repeat ${n}, ${change}${nested ? ', nested' : ''}${after ? ', used after' : ''}: ${wrong.map(k => `${k} ${a[k]} / ${b[k]}`).join(', ')}`);
  }
console.log(`variables after loops: ${cases} projects, ${bad} bad`);
process.exit(bad ? 1 : 0);
