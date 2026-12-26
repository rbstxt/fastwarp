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
console.log('60 cases passed');
