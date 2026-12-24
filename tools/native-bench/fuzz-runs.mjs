// The same text joined to a variable over and over, which the engine makes in one go: texts of every length and kind,
// joined 0 to many times, with what the text shares its memory with before and after. The answers must be Scratch's.
// usage: node tools/native-bench/fuzz-runs.mjs [seed] [count] [--browser]   (--browser: without FastWarp Native)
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
    const v = ['var', 'v'], w = ['var', 'w'], texts = ['', 'a', 'ab', 'xyz', '1', '0', '-', '0.5', ' ', 'あ', '😀b', 'five5', 'a longer piece than that', 7, -0.25, 1e21];
    const start = () => ['set', pick(['v', 'w']), pick([...texts, v, w])];
    const times = () => pick([0, 1, 2, 3, 5, 9, 40, 700, 2.5, -1, 'x', ['+', ['var', 'n'], 1]]);
    const grow = (n = times()) => { const [name, own, other] = pick([['v', v, w], ['w', w, v]]); return ['repeat', n, [['set', name, ['join', own, pick([...texts, other])]]]]; };
    const small = () => grow(pick([0, 1, 2, 3, 5]));
    const steps = Array.from({length: 4 + int(6)}, () => pick([start, start, () => grow(), () => grow(), small, () => ['set', 'v', ['join', v, w]], () => ['repeat', 3, [small(), pick([start, small])()]],
        () => ['change', 'n', 1], () => ['log', ['join', v, ['join', '|', w]]], () => ['set', 'n', ['mod', ['+', v, w], 60]]])());
    // Both variables may double at every step, so they start small again now and then.
    const body = steps.flatMap((x, i) => (i % 3 === 2 ? [['log', ['join', v, ['join', '|', w]]], ['set', 'w', pick(texts)], x] : [x]));
    const tree = {frames: 3, sprites: [{name: 'Stage', vars: {}, scripts: []}, {name: 'A', hidden: true, vars: {v: 0, w: 0, n: 0}, procs: {p: {warp: true, body}},
        scripts: [[['flag'], ['call', 'p', 0], ['log', ['join', v, ['join', '|', w]]], ['log', ['var', 'n']]]]}], backdrops: ['one']};
    const spec = {project: project(tree), frames: tree.frames, seed: 1, trace: 'log'};
    const want = await official(spec).catch(e => e);
    if (want instanceof Error) { console.log(`SKIPPED ${k}: ${want.message}`); bad++; continue; }
    lines += want.trace.at(-1) ?? 0;
    const wrong = difference(want, await run(spec).catch(e => e), {looks: false});
    if (wrong && bad++ < 3) console.log(`project ${k}: ${wrong.slice(0, 400)}\n${show(tree)}`);
}
console.log(`${count} projects, ${lines} lines logged, ${bad} bad`);
process.exit(bad || !lines ? 1 : 0);
