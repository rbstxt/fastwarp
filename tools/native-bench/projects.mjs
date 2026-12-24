// ScratchBench's "projects" suite: real Scratch projects, each with a recording of someone using it baked in by
// ScratchBench's own bake.ts, played in real time by each runner.
// The projects are other people's work. They are downloaded into a temporary directory outside the repository that is
// deleted at the end, and must never be committed, cached or uploaded.
// usage: node tools/native-bench/projects.mjs [--runners tw,v8,native] [--reps 1] [--ids 318213127,324569477] [--json OUT.json]
//          [--native-args "..."] [--bench CLONE] [--download]   (needs bun)
//   --bench     an existing clone of scratch-bench outside the repository, projects already fetched into it included; it is kept
//   --download  allows the download outside CI
import { fileURLToPath } from 'node:url';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {hostInfo, median, openProject, outsideRepo, parseArgs, parseRunners, round, runOnce} from './measure.mjs';

// src/suites.ts: id | ms | ticks/recorded ticks | worst gap ms | long frames | recorded ms
const PROJECT_RESULT = /^(\d+) \| ([\d.]+) \| (\d+)\/(\d+) \| ([\d.]+) \| (\d+) \| (\d+)$/;
const {opt} = parseArgs(process.argv.slice(2), ['runners', 'reps', 'ids', 'json', 'native-args', 'bench'], ['download']);
if (!opt.bench && !opt.download && !process.env.CI) { console.error('This downloads projects from scratch.mit.edu; outside CI, say --download.'); process.exit(2); }
const runners = parseRunners(opt.runners ?? 'tw,v8,native', opt['native-args']?.split(/\s+/).filter(Boolean)), reps = +(opt.reps ?? 1);
const tmp = fs.mkdtempSync(path.join(outsideRepo(os.tmpdir()), 'native-projects-'));
process.on('exit', () => fs.rmSync(tmp, {recursive: true, force: true}));

let clone = opt.bench && outsideRepo(opt.bench);
if (!clone) {
    clone = path.join(tmp, 'scratch-bench');
    execFileSync('git', ['clone', '-q', '--depth', '1', 'https://github.com/gradylink/scratch-bench', clone], {stdio: 'inherit'});
}
const here = path.dirname(fileURLToPath(import.meta.url));
const {baked, missing} = JSON.parse(execFileSync('bun', [path.join(here, 'bake-projects.mjs'), clone, ...(opt.ids ?? '').split(',').filter(Boolean)], {maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'inherit']}).toString().trim().split('\n').at(-1));

const results = {schema: 1, date: new Date().toISOString(), host: hostInfo(), projects: {}, missing};
for (const [k, p] of baked.entries()) {
    const project = await openProject(p.sb3, tmp), out = results.projects[p.id] = {title: p.title, ticks: p.ticks, recordedMs: p.recordedMs, needsRenderer: p.needsRenderer, runners: {}};
    for (let i = 0; i < reps; i++) for (let j = 0; j < runners.length; j++) {
        const r = runners[(i + j + k) % runners.length];
        // The replay stops itself after 30 s; the rest is for loading and a stuck frame, as in src/build.ts.
        const run = await runOnce(r.command(project), {isDone: line => line === 'DONE', timeoutMs: 150000});
        const m = run.lines.map(line => PROJECT_RESULT.exec(line)).find(Boolean);
        (out.runners[r.name] ??= []).push(m && run.ok ?
            {ms: +m[2], ticks: +m[3], worst_ms: +m[5], long_frames: +m[6], load_ms: run.startup_ms, peak_rss_mb: run.peak_rss_mb} : {error: run.error ?? 'no result line'});
        console.error(p.id, r.name, JSON.stringify(out.runners[r.name].at(-1)));
    }
    fs.rmSync(project.dir, {recursive: true, force: true});
}
if (opt.json) fs.writeFileSync(opt.json, JSON.stringify(results, null, 1)); // numbers only

const rows = [];
let done = 0;
for (const [id, p] of Object.entries(results.projects)) for (const r of runners) {
    const ok = p.runners[r.name].filter(x => !x.error), of = key => median(ok.map(x => x[key]));
    if (!ok.length) { rows.push([p.title, r.label, p.runners[r.name][0].error, '', '', '', '', '', '']); continue; }
    if (r.native) done++;
    rows.push([`${p.title} (${id})`, r.label, round(of('ms') / 1000, 2), round(p.recordedMs / 1000, 2), `${of('ticks')}/${p.ticks}`, of('worst_ms'), of('long_frames'), of('load_ms'), of('peak_rss_mb')]);
}
const head = ['project', 'runner', 'time s', 'recorded s', 'ticks', 'worst gap ms', 'frames > 50 ms', 'load ms', 'peak RSS MB'];
console.log(`### ScratchBench's recorded projects\n\n${[head, head.map((_, i) => i < 2 ? '---' : '---:'), ...rows].map(r => `| ${r.join(' | ')} |`).join('\n')}`);
console.log(`\nCoverage: ${baked.length} of ${baked.length + missing.length} projects fetched and baked${missing.length ? ` (not: ${missing.map(p => p.title).join(', ')})` : ''}; ` +
    `${runners.filter(r => r.native).map(r => `${r.name} finished ${Object.values(results.projects).filter(p => p.runners[r.name].some(x => !x.error)).length}`).join(', ') || 'no native runner'}. ` +
    'The Node hosts have no renderer: "touching" is false there and nothing is drawn, so clicks do not reach sprites and the projects can take another path than in the recording.');
for (const p of Object.values(results.projects)) {
    const needs = Object.entries(p.needsRenderer);
    console.log(`- ${p.title}: ${needs.length ? `asks a renderer in ${needs.map(([op, n]) => `${op} x${n}`).join(', ')}` : 'asks nothing of a renderer, apart from clicks'}`);
}
if (!baked.length || (runners.some(r => r.native) && !done)) process.exitCode = 1;
