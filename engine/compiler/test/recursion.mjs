// Random custom blocks that run themselves, compared with Scratch's interpreter: calls in the middle, at the
// end and inside loops, scripts stopped halfway, clones of a sprite, numbers and texts as arguments.
// usage: node recursion.mjs [seed] [projects]
import {bw, tw, norm, same} from './fuzz.mjs';
let s = +(process.argv[2] ?? 1);
const rnd = () => (s = s * 48271 % 2147483647) / 2147483647, ri = n => Math.floor(rnd() * n), pick = a => a[ri(a.length)];
const num = x => [1, [4, String(x)]], text = x => [1, [10, x]];

function project (wide = 0) {
    const blocks = {}, vars = ['a', 'b', 'c'], more = Array.from({length: wide}, (_, i) => 'w' + i); // arguments only handed on
    const B = (opcode, inputs = {}, fields = {}, extra = {}) => { const id = 'b' + Object.keys(blocks).length; blocks[id] = {opcode, next: null, parent: null, inputs, fields, shadow: false, topLevel: false, ...extra}; return id; };
    const seq = ids => { ids.forEach((id, i) => { blocks[id].next = ids[i + 1] ?? null; }); return ids[0]; };
    const plain = rnd() < 0.6; // only numbers: variables then travel in registers
    const from = id => [3, id, [10, '']];
    const get = () => from(B('data_variable', {}, {VARIABLE: [pick(vars), '']}));
    const arg = name => from(B('argument_reporter_string_number', {}, {VALUE: [name, null]}));
    const op = (o, x, y) => from(B('operator_' + o, {NUM1: x, NUM2: y}));
    const value = d => pick([get, get, () => arg('x'), () => arg('d'), () => num(ri(7) - 2), () => num(ri(9) / 4),
        ...(d ? [() => op(pick(['add', 'subtract', 'multiply']), value(d - 1), value(d - 1)), () => op('mod', value(d - 1), num(97)), ...(plain ? [] : [() => from(B('operator_join', {STRING1: from(B('operator_letter_of', {LETTER: num(1 + ri(3)), STRING: value(0)})), STRING2: text(pick(['', 'q', '1']))}))])] : [])])();
    const say = () => B('data_addtolist', {ITEM: value(1)}, {LIST: ['out', '']});
    // Kept small, for a product could double its digits at every step.
    const set = () => B('data_setvariableto', {VALUE: !plain && rnd() < 0.3 ? value(1) : op('mod', value(2), num(pick([101, 64, 7.5])))}, {VARIABLE: [pick(vars), '']});
    const test = () => [2, B(pick(['operator_lt', 'operator_gt', 'operator_equals']), {OPERAND1: value(1), OPERAND2: value(1)})];
    const stop = () => B('control_stop', {}, {STOP_OPTION: ['this script', null]}, {mutation: {tagName: 'mutation', children: [], hasnext: 'false'}});
    const some = (n, extra = []) => [2, seq([...Array.from({length: 1 + ri(n)}, () => pick([set, set, say])()), ...extra])];
    const procs = Array.from({length: 1 + ri(2)}, (_, i) => 'r' + i + ' %s'.repeat(2 + wide));
    const mutation = proccode => ({tagName: 'mutation', children: [], proccode, argumentids: JSON.stringify(['D', 'X', ...more]), warp: 'true'});
    const call = (code, down) => B('procedures_call', {D: down ? op('subtract', arg('d'), num(down)) : num(3 + ri(4)), X: value(1), ...Object.fromEntries(more.map(w => [w, down ? arg(w) : num(1)]))}, {}, {mutation: mutation(code)});
    const top = B('event_whenflagclicked', {}, {}, {topLevel: true});
    seq([top, ...procs.map(code => call(code, 0)), B('procedures_call', {D: num(2), X: num(1)}, {}, {mutation: mutation(procs[0])})]);
    procs.forEach((code, i) => {
        const proto = B('procedures_prototype', {}, {}, {shadow: true, mutation: {...mutation(code), argumentnames: JSON.stringify(['d', 'x', ...more]), argumentdefaults: JSON.stringify(['', '', ...more.map(() => '')])}});
        const next = () => call(rnd() < 0.8 ? code : pick(procs), 1 + ri(2));
        const wrap = () => pick([next, next, () => B('control_if', {CONDITION: test(), SUBSTACK: [2, seq([set(), next()])]}), () => B('control_repeat', {TIMES: num(ri(3)), SUBSTACK: [2, seq([next(), set()])]}),
            () => B('control_if_else', {CONDITION: test(), SUBSTACK: [2, seq([next()])], SUBSTACK2: some(2, [next()])})])();
        const deeper = () => [2, seq([...(rnd() < 0.5 ? [set()] : []), ...Array.from({length: 1 + ri(2)}, () => [wrap(), pick([set, say])()]).flat().slice(0, rnd() < 0.5 ? undefined : -1)])];
        const base = [2, B('operator_lt', {OPERAND1: arg('d'), OPERAND2: num(1)})];
        const body = rnd() < 0.5 ? [B('control_if_else', {CONDITION: base, SUBSTACK: some(2), SUBSTACK2: deeper()})] : [B('control_if', {CONDITION: base, SUBSTACK: some(2, [stop()])}), ...list(deeper()[1])];
        seq([B('procedures_definition', {custom_block: [1, proto]}, {}, {topLevel: true}), ...body, ...(rnd() < 0.3 ? [say()] : [])]);
    });
    function list (id) { const out = []; while (id) { out.push(id); id = blocks[id].next; } return out; }
    for (const b of Object.values(blocks)) for (const f of ['VARIABLE', 'LIST']) if (b.fields[f]) b.fields[f][1] = 'id_' + b.fields[f][0];
    const costumes = [{name: 'c', assetId: 'cd21514d0531fdffb22204e0ec5ed84a', md5ext: 'cd21514d0531fdffb22204e0ec5ed84a.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0}];
    const variables = Object.fromEntries(vars.map(v => ['id_' + v, [v, plain ? ri(9) : pick([0, 1.5, 'x', '7', ''])]]));
    const stage = {isStage: true, name: 'Stage', variables, lists: {id_out: ['out', []]}, broadcasts: {}, blocks, comments: {}, currentCostume: 0, costumes, sounds: [], volume: 100, layerOrder: 0, tempo: 60};
    const targets = [stage];
    if (rnd() < 0.5) { // on a sprite that could have clones, with a variable of its own
        const own = {id_b: variables.id_b}; delete variables.id_b;
        const menu = {opcode: 'control_create_clone_of_menu', next: null, parent: 'zc', inputs: {}, fields: {CLONE_OPTION: ['_myself_', null]}, shadow: true, topLevel: false};
        targets.push({...stage, isStage: false, name: 'S', variables: own, lists: {}, visible: true, x: 0, y: 0, size: 100, direction: 90, draggable: false, rotationStyle: 'all around', layerOrder: 1, blocks: {...blocks,
            zk: {opcode: 'event_whenkeypressed', next: 'zc', parent: null, inputs: {}, fields: {KEY_OPTION: ['z', null]}, shadow: false, topLevel: true}, zc: {opcode: 'control_create_clone_of', next: null, parent: 'zk', inputs: {CLONE_OPTION: [1, 'zm']}, fields: {}, shadow: false, topLevel: false}, zm: menu}});
        stage.blocks = {};
    }
    return {targets, monitors: [], extensions: [], meta: {semver: '3.0.0', vm: '0.2.0', agent: ''}};
}

// A small fibonacci-shaped warp recursion: one call in the middle and one at the end, with two variables carried through both.
function ladder () {
    const blocks = {};
    const B = (opcode, inputs = {}, fields = {}, extra = {}) => { const id = 'b' + Object.keys(blocks).length; blocks[id] = {opcode, next: null, parent: null, inputs, fields, shadow: false, topLevel: false, ...extra}; return id; };
    const seq = ids => { ids.forEach((id, i) => { blocks[id].next = ids[i + 1] ?? null; }); return ids[0]; };
    const from = id => [3, id, [10, '']];
    const v = name => from(B('data_variable', {}, {VARIABLE: [name, '']}));
    const arg = name => from(B('argument_reporter_string_number', {}, {VALUE: [name, null]}));
    const op = (o, x, y) => from(B('operator_' + o, {NUM1: x, NUM2: y}));
    const mutation = {tagName: 'mutation', children: [], proccode: 'u %s %s', argumentids: '["D","X"]', warp: 'true'};
    const call = (d, x) => B('procedures_call', {D: d, X: x}, {}, {mutation});
    const change = (name, x) => B('data_changevariableby', {VALUE: x}, {VARIABLE: [name, '']});
    const set = (name, x) => B('data_setvariableto', {VALUE: x}, {VARIABLE: [name, '']});
    const proto = B('procedures_prototype', {}, {}, {shadow: true, mutation: {...mutation, argumentnames: '["d","x"]', argumentdefaults: '["",""]'}});
    const top = B('event_whenflagclicked', {}, {}, {topLevel: true});
    seq([top, set('a', num(0)), call(num(7), num(1)), B('data_addtolist', {ITEM: v('a')}, {LIST: ['out', '']}), B('data_addtolist', {ITEM: v('r')}, {LIST: ['out', '']})]);
    const base = B('control_if_else', {CONDITION: [2, B('operator_lt', {OPERAND1: arg('d'), OPERAND2: num(2)})], SUBSTACK: [2, change('r', arg('x'))], SUBSTACK2: [2, seq([call(op('subtract', arg('d'), num(1)), arg('x')), call(op('subtract', arg('d'), num(2)), arg('x'))])]});
    seq([B('procedures_definition', {custom_block: [1, proto]}, {}, {topLevel: true}), change('a', num(1)), base]);
    for (const b of Object.values(blocks)) for (const f of ['VARIABLE', 'LIST']) if (b.fields[f]) b.fields[f][1] = 'id_' + b.fields[f][0];
    const costumes = [{name: 'c', assetId: 'cd21514d0531fdffb22204e0ec5ed84a', md5ext: 'cd21514d0531fdffb22204e0ec5ed84a.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0}];
    return {targets: [{isStage: true, name: 'Stage', variables: {id_a: ['a', 0], id_r: ['r', 0]}, lists: {id_out: ['out', []]}, broadcasts: {}, blocks, comments: {}, currentCostume: 0, costumes, sounds: [], volume: 100, layerOrder: 0, tempo: 60}], monitors: [], extensions: [], meta: {semver: '3.0.0', vm: '0.2.0', agent: ''}};
}

const count = +(process.argv[3] ?? 300);
let bad = 0, values = 0;
{
    const p = ladder(), want = await tw(p), got = bw(p);
    const [x, y] = [norm(want.out), norm(got.out)];
    const wrong = x.length !== y.length || x.some((v, i) => !same(v, y[i]));
    values += x.length;
    if (wrong) {
        bad++;
        console.log(`ladder: out\n  Scratch  ${JSON.stringify(want.out)}\n  FastWarp ${JSON.stringify(got.out)}`);
    }
}
for (let k = 0; k < count; k++) {
    const at = s, p = project(k % 4 === 3 ? 56 + ri(12) : 0), want = await tw(p), got = bw(p);
    const wrong = Object.keys(want).find(n => { const [x, y] = [norm(want[n]), norm(got[n])]; if (Array.isArray(x)) { values += x.length; return x.length !== y.length || x.some((v, i) => !same(v, y[i])); } return !same(x, y); });
    if (wrong && bad++ < 3) console.log(`project at ${at}: ${wrong}\n  Scratch  ${JSON.stringify(want[wrong]).slice(0, 300)}\n  FastWarp ${JSON.stringify(got[wrong]).slice(0, 300)}`);
}
console.log(`recursion: ${count} projects, ${values} values, ${bad} bad`);
process.exit(bad || !values ? 1 : 0);
