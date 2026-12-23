// ScratchBench (or any project with an `output` list of "id | ... | ... | rate | ... | checksum" rows) run by
// TurboWarp's VM in Node (tw-host.mjs) and by the engine's wasm + JS host in Node (v8-host.mjs), in turns,
// with the table of engine/tools/conform/scratchbench.mjs. Each run is a fresh process.
// usage: node tools/native-bench/compare.mjs DIR [--reps 3] [--limit SECONDS]
import {execFileSync} from 'node:child_process';

const args = process.argv.slice(2), flag = (name, fallback) => {
    const i = args.indexOf(name);
    return i === -1 ? fallback : args.splice(i, 2)[1];
};
const reps = +flag('--reps', 3), limit = flag('--limit', '420'), dir = args[0];
if (!dir) { console.error('usage: node tools/native-bench/compare.mjs DIR [--reps 3] [--limit SECONDS]'); process.exit(2); }
const here = new URL('.', import.meta.url).pathname;
const script = {tw: here + 'tw-host.mjs', v8: here + 'v8-host.mjs'};
const runs = {tw: {}, v8: {}}, sums = {tw: {}, v8: {}}, rss = {tw: [], v8: []};
const median = a => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : 0; };
for (let i = 0; i < reps; i++) {
    for (const e of i % 2 ? ['v8', 'tw'] : ['tw', 'v8']) {
        const out = JSON.parse(execFileSync(process.execPath, [script[e], dir, '--limit', limit, '--json'], {maxBuffer: 1 << 28}).toString());
        for (const {id, rate, sum} of out.rows) { (runs[e][id] ??= []).push(rate); (sums[e][id] ??= []).push(sum); }
        rss[e].push(out.rssPeakMB);
        console.error(e, out.rows.length, 'tests', Math.round(out.wallMs / 1000), 's', `${out.rssPeakMB} MB`, out.errors.join(' ; ').slice(0, 300));
    }
}
console.log('| test | TurboWarp (Node) ops/ms | engine + JS host (Node) ops/ms | ratio | checksum |\n| --- | ---: | ---: | ---: | --- |');
const groups = {};
for (const id of new Set([...Object.keys(runs.tw), ...Object.keys(runs.v8)])) {
    const a = median(runs.tw[id] ?? []), b = median(runs.v8[id] ?? []), [x, y] = [sums.tw[id]?.[0], sums.v8[id]?.[0]];
    if (a && b) (groups[id.split('_')[0]] ??= []).push(Math.log(b / a));
    // The scheduler's checksums are counts of what fitted in the time, so they differ from run to run.
    const same = x === y || id.startsWith('sched_') ? '' : `DIFFERENT: ${x} / ${y}`;
    if (same) process.exitCode = 1;
    console.log(`| ${id} | ${a} | ${b} | ${a && b ? (b / a).toFixed(2) : '-'} | ${same} |`);
}
console.log('\n| group | engine / TurboWarp (geometric mean) |\n| --- | ---: |');
for (const [name, logs] of Object.entries(groups)) console.log(`| ${name} | ${Math.exp(logs.reduce((p, q) => p + q, 0) / logs.length).toFixed(2)} |`);
console.log(`\npeak RSS (median): TurboWarp ${median(rss.tw)} MB, engine ${median(rss.v8)} MB; node ${process.version}`);
