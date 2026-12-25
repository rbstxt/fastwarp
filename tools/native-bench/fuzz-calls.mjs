// Random custom blocks that call each other in circles, some without screen refresh, from inside ifs and loops, beside a
// script that counts the passes. Scratch looks at the last few blocks above a call to see whether it is recursive, and
// lets the other scripts go on when it is; the order of all lines, frame by frame, must be that of its interpreter.
// usage: node tools/native-bench/fuzz-calls.mjs [seed] [count] [--browser]   (--browser: without FastWarp Native)
import {browserEngine, difference, native, official} from './virtual.mjs';
import {project, show} from './scripts.mjs';

const args = process.argv.slice(2), browser = args.includes('--browser');
const [seed = 1, count = 100] = args.filter(x => !x.startsWith('--')).map(Number);
const run = browser ? browserEngine : native;
let bad = 0, lines = 0;
for (let k = 0; k < count; k++) {
    let s = (seed * 7919 + k * 104729 + 1) % 2147483647;
    for (let i = 0; i < 5; i++) s = s * 48271 % 2147483647;
    const random = () => (s = s * 48271 % 2147483647) / 2147483647, int = n => Math.floor(random() * n), pick = list => list[int(list.length)], chance = p => random() < p;
    const names = Array.from({length: 1 + int(4)}, (_, i) => `p${i}`), v = ['var', 'v'], a = ['var', 'a'];
    const log = tag => ['log', ['join', tag, ['join', ' ', pick([['arg'], v, a])]]];
    // Around a call: each is one more block above it.
    const wrap = list => pick([() => ['if', ['=', 1, 1], list], () => ['ifElse', ['>', ['arg'], 2], [log('more')], list], () => ['repeat', 1, list], () => ['repeat', pick([1, 2]), list]])();
    const call = (name, argument) => ['call', name, argument];
    const deeper = () => {
        // What it is called with is settled before the others go on.
        let list = [call(pick(names), ['+', ['arg'], chance(0.7) ? -1 : ['+', -1, ['*', a, 0.001]]])]; for (let n = pick([0, 0, 0, 1, 1, 2, 3, 4, 5, 6]); n--;) list = [chance(0.8) ? ['if', ['=', 1, 1], list] : wrap(list)];
        return list;
    };
    const body = name => [log(name), ...(chance(0.3) ? [['change', 'a', 1]] : []), ['if', ['>', ['arg'], 0], [...deeper(), ...(chance(0.3) ? deeper() : []), ...(chance(0.5) ? [log(name + ' end')] : [])]]];
    const procs = Object.fromEntries(names.map(name => [name, {warp: chance(0.15), body: body(name)}]));
    const tree = {frames: 4, sprites: [{name: 'Stage', vars: {a: 0, b: 0}, scripts: []},
        {name: 'A', hidden: true, vars: {v: 0}, procs, scripts: [[['flag'], call(pick(names), pick([3, 4, a])), log('A'), call(pick(names), 3), log('A end')]]},
        {name: 'B', hidden: true, vars: {v: 0}, scripts: [[['flag'], ['repeat', 30, [['change', 'a', 1], ['log', ['join', '.', a]]]]]]}], backdrops: ['one']};
    const spec = {project: project(tree), frames: tree.frames, seed: 1, trace: 'log'};
    const want = await official(spec).catch(e => e);
    if (want instanceof Error) { if (want.message !== 'too many turns') { console.log(`SKIPPED ${k}: ${want.message}`); bad++; } continue; }
    lines += want.trace.at(-1) ?? 0;
    const wrong = difference(want, await run(spec).catch(e => e), {looks: false});
    if (wrong && bad++ < 3) console.log(`project ${k}: ${wrong}\n${show(tree)}`);
}
console.log(`${count} projects, ${lines} lines logged, ${bad} bad`);
process.exit(bad || !lines ? 1 : 0);
