// "pick random" in the generated code: within its ends, whole between whole ones, evenly spread, and taken from
// Math.random when a page or the host replaced it.
import assert from 'node:assert/strict';
import {run, add, get, item, repeat, set} from './project.mjs';

const pick = (a, b) => ['operator_random', {FROM: a, TO: b}], out = x => ['data_addtolist', {ITEM: x}, {LIST: 'out'}];
// Ends known when compiling, plain numbers, and texts; [from, to, lowest, highest, whole].
const ends = [[1, 10, 1, 10, true], [10, 1, 1, 10, true], [-3, 3, -3, 3, true], [0, 1, 0, 1, true], ['1.0', 2, 1, 2, false], [0.5, 2, 0.5, 2, false], [5, 5, 5, 5, true]], N = 4000;
const script = ends.flatMap(([a, b]) => [set('a', ['operator_add', {NUM1: a, NUM2: 0}]), set('b', ['operator_add', {NUM1: b, NUM2: 0}]), set('s', ['operator_join', {STRING1: a, STRING2: ''}]),
    repeat(N, [out(pick(a, b)), out(pick(get('a'), get('b'))), out(pick(get('s'), get('b')))])]);
const project = [['a', 'b', 's'], {out: []}, script];
const values = await run(...project);
let at = 0;
for (const [a, b, low, high, whole] of ends) {
    const seen = [[], [], []];
    for (let i = 0; i < N; i++) for (const s of seen) s.push(Number(values[at++]));
    seen.forEach((s, k) => {
        const name = `random ${a} to ${b}, ${['constant', 'number', 'text'][k]}`;
        // A variable holds 1 for 1.0 + 0, so its ends are whole.
        const steps = whole || (k > 0 && Number.isInteger(low) && Number.isInteger(high) && !(k === 2 && String(a).includes('.')));
        assert.ok(s.every(x => x >= low && x <= high), name);
        assert.equal(s.every(Number.isInteger), steps, `${name}: whole`);
        const mean = s.reduce((x, y) => x + y, 0) / N, middle = (low + high) / 2;
        assert.ok(Math.abs(mean - middle) <= (high - low + 1) * 0.03, `${name}: mean ${mean}`);
        if (steps) for (let x = low; x <= high; x++) { const n = s.filter(y => y === x).length, want = N / (high - low + 1); assert.ok(Math.abs(n - want) <= 6 * Math.sqrt(want), `${name}: ${n} times ${x}`); }
        else assert.ok(new Set(s).size > N * 0.99, `${name}: repeats`);
    });
}
assert.notDeepEqual(await run(...project), values, 'the same numbers twice');

const usual = Math.random, some = () => { let x = 5; return () => (x = x * 16807 % 2147483647) / 2147483647; };
const seeded = await run(...project, {env: {random: some()}});
Math.random = some();
const replaced = await run(...project);
Math.random = usual;
assert.deepEqual(replaced, await (async () => { Math.random = some(); try { return await run(...project); } finally { Math.random = usual; } })(), 'a replaced Math.random is not asked');
assert.deepEqual(seeded, await run(...project, {env: {random: some()}}), 'the random numbers of the host are not asked for');
console.log(`${at} random numbers PASS`);
process.exit(0);
