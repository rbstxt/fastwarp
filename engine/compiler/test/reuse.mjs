// Differential check for the opt-in scalar warp cache.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {ProjectBuilder} from '../../tests/projects/builder.mjs';
import {compileProject, compileProjectArtifacts} from '../../web/host/loader.js';
import {check} from './hints.mjs';

const wasm = name => readFileSync(new URL('../../dist/' + name + '.wasm', import.meta.url));
const rtBytes = wasm('rt'), bwcBytes = wasm('bwc');
async function run (projectBytes, env) {
    const {runtime} = await compileProject({projectBytes, rtBytes, bwcBytes, env});
    runtime.greenFlag();
    runtime.step();
    const vars = runtime.targets.flatMap(t => t.info.variables.map(v => t.readVariable(v)));
    return {vars, hits: runtime.projectExports.reuse_hits?.value};
}

for (let i = 0; i < 60; i++) {
    const b = new ProjectBuilder();
    const impure = i % 10 === 0;
    const input = () => impure ? b.expr('operator_random', {FROM: 1, TO: 2}) : b.variableExpr('input');
    const p = b.procedure('compute', [['x', 's']], [
        b.setVar('a', b.argExpr('x')),
        b.setVar('b', b.variableExpr('a')),
        b.stmt('control_repeat', {TIMES: 128 + i, SUBSTACK: b.chain([
            b.changeVar('a', input()),
            b.setVar('b', b.expr('operator_multiply', {NUM1: b.variableExpr('a'), NUM2: i - 30}))
        ])})
    ], {warp: true});
    const call = n => b.callProc(p, [n]);
    b.flag([b.setVar('input', 1), call(i), b.setVar('a', -1), b.setVar('b', -2), call(i),
        b.setVar('first', b.variableExpr('b')), call(i + 1), b.setVar('second', b.variableExpr('a')),
        b.setVar('input', 1.0000000000000002), call(i + 1), call(i + 1)]);
    const bytes = Buffer.from(JSON.stringify(b.json()));
    const off = await run(bytes, {random: () => 0.25});
    // The three more imports move every function: the branch hints must move with them.
    check((await compileProjectArtifacts({projectBytes: bytes, rtBytes, bwcBytes, featureFlags: 3})).output.wasm);
    for (const mode of ['reuse', 'checkReuse']) {
        const result = await run(bytes, {[mode]: mode === 'reuse' ? 'all' : true, random: () => 0.25});
        assert.deepEqual(result.vars, off.vars);
        assert.equal(result.hits, impure ? undefined : 2n);
    }
}

// The wait makes the procedure resumable. Only the straight-through loop is reusable.
for (const mode of ['reuse', 'checkReuse']) {
    const b = new ProjectBuilder();
    const p = b.procedure('pause', [], [
        b.stmt('control_wait', {DURATION: 0}),
        b.setVar('n', b.expr('sensing_mousex')),
        b.stmt('control_repeat', {TIMES: 501, SUBSTACK: b.chain([b.setVar('n', b.expr('operator_subtract', {NUM1: 1, NUM2: b.variableExpr('n')}))])}),
        b.changeVar('total', b.variableExpr('n'))
    ], {warp: true});
    b.flag([b.stmt('control_repeat', {TIMES: 3, SUBSTACK: b.callProc(p, [])})]);
    const {runtime} = await compileProject({projectBytes: Buffer.from(JSON.stringify(b.json())), rtBytes, bwcBytes, env: {[mode]: mode === 'reuse' ? 'all' : true}});
    runtime.greenFlag();
    for (let i = 0; i < 10; i++) runtime.step();
    const t = runtime.targets.find(t => !t.isStage);
    assert.equal(t.readVariable(t.info.variables.find(v => v.name === 'total')), 3);
    assert.equal(runtime.projectExports.reuse_hits?.value, 2n);
}

for (const mode of ['reuse', 'checkReuse']) {
    const b = new ProjectBuilder();
    b.list('data', [1, 2]);
    const p = b.procedure('read', [['seed', 's']], [
        b.setVar('value', b.argExpr('seed')),
        b.stmt('control_repeat', {TIMES: 300, SUBSTACK: b.changeVar('value', b.itemExpr('data', 1))})
    ], {warp: true});
    const call = () => b.callProc(p, [0]);
    b.flag([call(), call(), b.replaceList('data', 1, 3), call(), b.setVar('afterReplace', b.variableExpr('value')),
        b.insertList('data', 1, 4), call(), b.setVar('afterInsert', b.variableExpr('value')),
        b.deleteList('data', 1), call(), b.setVar('afterDelete', b.variableExpr('value')),
        b.clearList('data'), b.addList('data', 5), call(), call()]);
    const result = await run(Buffer.from(JSON.stringify(b.json())), {[mode]: mode === 'reuse' ? 'all' : true});
    assert.deepEqual(result.vars, [1500, 900, 1200, 900]);
    assert.equal(result.hits, 2n);
}
console.log('60 scalar cases, resumable loop and list edits passed');

// Change externally visible values between identical calls, including boxed text.
let seed = 113;
const pick = a => a[(seed = (seed * 48271) % 2147483647) % a.length];
for (let i = 0; i < 40; i++) {
    const b = new ProjectBuilder();
    const op = pick(['operator_add', 'operator_subtract', 'operator_multiply', 'operator_divide']);
    const p = b.procedure('work', [['x', 's']], [
        b.setVar('a', b.argExpr('x')),
        b.stmt('control_repeat', {TIMES: pick([129, 175, 200]), SUBSTACK: b.chain([
            b.setVar('a', b.expr(op, {NUM1: b.variableExpr('a'), NUM2: b.variableExpr('input')})),
            b.stmt('control_if', {CONDITION: b.expr('operator_lt', {OPERAND1: b.variableExpr('a'), OPERAND2: 0}),
                SUBSTACK: b.setVar('sometimes', b.variableExpr('a'))})
        ])})
    ], {warp: true});
    b.flag([b.callProc(p, [pick([1, 2, 3])])]);
    const projectBytes = Buffer.from(JSON.stringify(b.json()));
    const runs = [];
    for (const env of [{}, {reuse: 'all'}, {checkReuse: true}]) {
        const {runtime} = await compileProject({projectBytes, rtBytes, bwcBytes, env});
        const t = runtime.targets.find(t => !t.isStage);
        runs.push({runtime, t, entry: name => t.info.variables.find(v => v.name === name)});
    }
    for (const x of [0, -0, 1, 1 + Number.EPSILON, NaN, Infinity, -Infinity, '007', 'abc', -2, 3]) {
        for (let j = 0; j < 3; j++) {
            const states = runs.map(({runtime, t, entry}) => {
                t.writeVariable(entry('input'), x);
                t.writeVariable(entry('sometimes'), 42);
                runtime.greenFlag();
                runtime.step();
                return t.info.variables.map(v => t.readVariable(v));
            });
            assert.deepEqual(states[1], states[0]);
            assert.deepEqual(states[2], states[0]);
        }
    }
    assert.ok(runs[1].runtime.projectExports.reuse_hits.value > 0n);
}
console.log('40 generated projects with external edits passed');

// The same list is visible to another sprite. Replay must write the new counter,
// preserve untouched cells and distinguish both calls made in one frame.
for (const unsafe of [false, true]) {
    const b = new ProjectBuilder();
    b.variable('frame', 'initial');
    b.list('marks', [0, 0, 0, 0]);
    const counter = () => b.variableExpr('frame');
    const index = () => b.argExpr('cell');
    const equal = () => b.expr('operator_equals', {OPERAND1: b.itemExpr('marks', index()), OPERAND2: counter()});
    const p = b.procedure('mark', [['cell', 's']], [
        b.setVar('count', 0),
        b.stmt('control_repeat', {TIMES: 3, SUBSTACK: b.chain([
            b.stmt('control_if', {CONDITION: b.expr('operator_not', {OPERAND: equal()}),
                SUBSTACK: b.chain([b.changeVar('count', 1), b.replaceList('marks', index(), counter())])})
        ])}),
        ...(unsafe ? [b.setVar('copy', counter())] : [])
    ], {warp: true});
    b.flag([b.callProc(p, [1]), b.setVar('first', b.variableExpr('count')), b.callProc(p, [2])]);
    const json = b.json();
    const [stage, sprite] = json.targets;
    stage.lists = sprite.lists;
    sprite.lists = {};
    const writer = new ProjectBuilder();
    writer.flag([writer.replaceList('marks', 1, 7)]);
    const other = writer.json().targets[1];
    other.lists = {};
    other.name = 'writer';
    json.targets.push(other);
    const projectBytes = Buffer.from(JSON.stringify(json));
    const runs = [];
    for (const env of [{}, {reuse: 'all'}, {checkReuse: true}]) {
        const {runtime, info} = await compileProject({projectBytes, rtBytes, bwcBytes, env});
        // compileProject skips loadProjectData's root registration.
        for (const target of info.targets) {
            if (target.varsSize) runtime.rt.rt_root_add(target.vars, target.varsSize);
            for (const list of target.lists) runtime.rt.rt_list_root(list.addr);
        }
        const t = runtime.targets.find(t => t.info.name === 'tester');
        const l = runtime.targets[0].info.lists[0].addr;
        runs.push({runtime, t, l, info});
    }
    let prior = 0n;
    for (const [i, v] of [1, 2, 3, 4, 7, 2, '8', 9, 10, 11, -0, 0, NaN, 12, 13,
        'frame-A', 'frame-B', 'frame-C', 'frame-A', 'FRAME-A', '', ' ', 'NaN', 'Infinity', '0', 1, '印', '印2', '印'].entries()) {
        const states = runs.map(({runtime: r, t, l}) => {
            t.writeVariable(t.info.variables.find(x => x.name === 'frame'), v);
            if (i === 7) r.rt.rt_list_delete(l, r.values.jsToBits(2));
            if (i === 8) r.rt.rt_list_clear(l);
            if (i === 9) for (const x of [0, 0, '']) r.rt.rt_list_push(l, r.values.jsToBits(x));
            if (i === 13) r.rt.rt_list_replace(l, r.values.jsToBits(1), r.values.jsToBits('012'));
            if (i >= 15) {
                // Force a moving collection with both the variable and list rooted.
                const mem = new DataView(r.memory.buffer);
                mem.setBigUint64(1024 + 104, 0n, true);
                r.rt.rt_gc_maybe();
            }
            r.greenFlag();
            r.step();
            return [t.info.variables.map(x => t.readVariable(x)), r.values.listItems(l)];
        });
        assert.deepEqual(states[1], states[0]);
        assert.deepEqual(states[2], states[0]);
        if (i === 15) prior = runs[2].runtime.projectExports.reuse_hits.value;
        if (i === 17 && !unsafe) assert.ok(runs[2].runtime.projectExports.reuse_hits.value > prior);
        if (i === 3 && !unsafe) assert.ok(runs[2].runtime.projectExports.reuse_hits.value >= 4n);
    }
}
console.log('stamp sets and call positions passed');

// A second call may append to a run begun before the unit.
{
    const b = new ProjectBuilder();
    const move = x => b.stmt('motion_gotoxy', {X: x, Y: 10});
    const p = b.procedure('draw', [['x', 's']], [
        b.stmt('control_repeat', {TIMES: 12, SUBSTACK: b.chain([move(b.argExpr('x')), move(0)])})
    ], {warp: true});
    b.flag([b.stmt('control_forever', {SUBSTACK: b.chain([
        b.stmt('pen_clear'), b.stmt('pen_penUp'), move(0), b.stmt('pen_penDown'),
        b.callProc(p, [10]), b.callProc(p, [20]), b.stmt('pen_penUp')
    ])})]);
    const projectBytes = Buffer.from(JSON.stringify(b.json()));
    const runs = [];
    for (const env of [{}, {reuse: 'all'}, {checkReuse: true}]) {
        const {runtime: r} = await compileProject({projectBytes, rtBytes, bwcBytes, env});
        const frames = [];
        const draw = r.drawFrame.bind(r);
        r.drawFrame = () => {
            const mem = new DataView(r.memory.buffer);
            frames.push([40, 64, 12].map((stride, k) => {
                const h = r.cmdPtr + 12 * k;
                return Buffer.from(new Uint8Array(r.memory.buffer, mem.getUint32(h, true), stride * mem.getUint32(h + 4, true)));
            }));
            draw();
        };
        r.scheduler.passLimit = 1;
        r.greenFlag();
        for (let i = 0; i < 10; i++) r.step();
        assert.ok(frames.some(f => f[0].length >= 48 * 40));
        runs.push(frames);
        if (env.reuse || env.checkReuse) assert.ok(r.projectExports.reuse_hits.value >= 12n);
    }
    assert.deepEqual(runs[1], runs[0]);
    assert.deepEqual(runs[2], runs[0]);
}
console.log('pen command streams passed');

// A text that grows in place: the kept input must stay as it was when the procedure began.
for (const mode of ['reuse', 'checkReuse']) {
    const b = new ProjectBuilder();
    const grow = (name, n, piece) => b.stmt('control_repeat', {TIMES: n, SUBSTACK: b.setVar(name, b.expr('operator_join', {STRING1: b.variableExpr(name), STRING2: piece}))});
    const p = b.procedure('grow', [], [grow('text', 40, 'ab'), b.changeVar('total', 1)], {warp: true});
    const start = b.procedure('start', [], [b.setVar('text', 'begin'), grow('text', 30, 'xy')], {warp: true});
    const body = [];
    for (let k = 0; k < 6; k++) body.push(b.callProc(start, []), b.setVar('total', 0), b.callProc(p, []), b.setVar(`out${k}`, b.variableExpr('text')), grow('text', 3, 'z'), b.setVar(`more${k}`, b.variableExpr('text')));
    b.flag(body);
    const bytes = Buffer.from(JSON.stringify(b.json()));
    const off = await run(bytes, {}), on = await run(bytes, {[mode]: mode === 'reuse' ? 'all' : true});
    assert.deepEqual(on.vars, off.vars);
    assert.ok(on.hits > 0n, 'the growing text is used again');
}
console.log('reuse PASS');
