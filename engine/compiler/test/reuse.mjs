// Differential check for the opt-in scalar warp cache.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {ProjectBuilder} from '../../tests/projects/builder.mjs';
import {compileProject} from '../../web/host/loader.js';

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
    for (const mode of ['reuse', 'checkReuse']) {
        const result = await run(bytes, {[mode]: true, random: () => 0.25});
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
    const {runtime} = await compileProject({projectBytes: Buffer.from(JSON.stringify(b.json())), rtBytes, bwcBytes, env: {[mode]: true}});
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
    const result = await run(Buffer.from(JSON.stringify(b.json())), {[mode]: true});
    assert.deepEqual(result.vars, [1500, 900, 1200, 900]);
    assert.equal(result.hits, 2n);
}
console.log('60 scalar cases, resumable loop and list edits passed');
