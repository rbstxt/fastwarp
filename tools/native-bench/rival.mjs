// ScratchBench's suite in FastWarp Native and in another program that prints the same lines, in turns on one machine.
// usage: node tools/native-bench/rival.mjs SUITE_DIR RIVAL_BINARY [--reps 3]     (FASTWARP_RUN names our binary)
import {spawnSync} from 'node:child_process';
import {CATEGORIES} from './scoring.mjs';
import {median, parseArgs} from './measure.mjs';
const {opt, pos: [suite, rival]} = parseArgs(process.argv.slice(2), ['reps'], []);
const LINE = /(\w+) \| ([\d.\-e+]+) \| ([\d.\-e+]+) \| ([\d.\-e+]+) \| ([\d.\-e+]+) \| (.*)$/;
const commands = {
    native: [process.env.FASTWARP_RUN, ['--engine', 'engine/dist', 'run', suite]],
    rival: [rival, process.env.RIVAL_ARGS?.split(' ') ?? ['--headless', '--print-say', '--exit-when-done']]
};
const speeds = {native: {}, rival: {}};
for (let rep = 0; rep < (opt.reps ?? 3); rep++) for (const [name, [file, args]] of Object.entries(commands)) {
    const {stdout, stderr} = spawnSync(file, args, {encoding: 'utf8', timeout: 150_000, maxBuffer: 1 << 28});
    let n = 0;
    for (const line of stdout.split('\n')) {
        const m = LINE.exec(line);
        if (m) n++, (speeds[name][m[1]] ??= []).push(+m[4]);
    }
    console.error(`${name}: ${n} benchmarks${n ? '' : ` ${stderr.slice(0, 300)}`}`);
}
const geomean = list => Math.exp(list.reduce((sum, x) => sum + Math.log(x), 0) / list.length);
console.log('| benchmark | rival | FastWarp Native | Native / rival |\n| --- | ---: | ---: | ---: |');
const ratios = {};
for (const id of Object.keys(speeds.native)) {
    if (!speeds.rival[id]) continue;
    const [a, b] = [median(speeds.rival[id]), median(speeds.native[id])];
    ratios[id] = b / a;
    console.log(`| ${id} | ${a} | ${b} | ${(b / a).toFixed(2)}${b < a ? ' behind' : ''} |`);
}
console.log('\n| category | Native / rival |\n| --- | ---: |');
for (const {label, benchmarks} of Object.values(CATEGORIES)) {
    const list = benchmarks.map(id => ratios[id]).filter(r => r);
    if (list.length) console.log(`| ${label} | ${geomean(list).toFixed(2)} |`);
}
// 1057
// native/all: 1316
