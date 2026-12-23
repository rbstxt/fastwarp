// ScratchBench's performance suite in FastWarp Native, in the engine's wasm under V8 and in TurboWarp's VM: a fresh
// process per run, in turns, scored with ScratchBench's own weights (scoring.mjs) and timed as its harness does (measure.mjs).
// It shows which abilities are slow. The engine must never recognize a test.
// usage: node tools/native-bench/scratchbench.mjs PROJECT [--runners tw,v8,native] [--reps 3] [--json OUT.json]
//          [--startup-reps 10] [--limit SECONDS] [--native-args "--seed 1"] [--baseline OLD.json] [--max-regress 1.10] [--min-lead 1.0]
//        node tools/native-bench/scratchbench.mjs --results NEW.json --baseline OLD.json [--max-regress 1.10]   (measures nothing)
//   PROJECT    directory from suite.sh, or an .sb3
//   --runners  tw, v8, native (FASTWARP_RUN or crates/rw-native-engine/target/{release,fast}/fastwarp-run) and any number of
//              NAME=/path/to/fastwarp-run: "old=/tmp/a,new=/tmp/b" compares two builds
//   --limit    seconds per run. Without it a run that does not reach DONE in 300 s is an error; with it, what was reached counts
//   --baseline fails when a category, startup or peak memory of a native runner is worse than in OLD.json by more than
//              --max-regress. Where both files have a TurboWarp run, speeds and startup are compared as ratios to it, so
//              that a faster or slower machine cancels out
//   --min-lead fails when a native runner's score in any category is below this multiple of the best other runner's
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {CATEGORIES, scoreRuntime, usable} from './scoring.mjs';
import {hostInfo, median, openProject, parseArgs, parseRunners, round, runOnce, timingOf} from './measure.mjs';

// src/suites.ts: id | total_ms | ops | ops_per_ms | best_ops_per_ms | checksum
const PERF_LINE = /^(\S+) \| ([\d.\-e+]+) \| ([\d.\-e+]+) \| ([\d.\-e+]+) \| ([\d.\-e+]+) \| (.*)$/;
// The scheduler's checksums are counts of what fitted in the time, so they differ from run to run.
const isCount = id => id.startsWith('sched_');

const usage = message => { console.error(`${message ? `${message}\n` : ''}usage: node tools/native-bench/scratchbench.mjs PROJECT [--runners tw,v8,native] [--reps 3] [--json OUT.json] [--baseline OLD.json] [--max-regress 1.10] (more in the file's head)`); process.exit(2); };

async function measure (project, opt) {
    const reps = +(opt.reps ?? 3), startupReps = +(opt['startup-reps'] ?? 10), partial = !!opt.limit, timeoutMs = +(opt.limit ?? 300) * 1000;
    const runners = parseRunners(opt.runners ?? 'tw,v8,native', opt['native-args']?.split(/\s+/).filter(Boolean));
    const commit = path.join(project.dir, 'COMMIT');
    const results = {
        schema: 1, date: new Date().toISOString(), host: hostInfo(), suite: fs.existsSync(commit) ? fs.readFileSync(commit, 'utf8').trim() : null,
        commit: process.env.GITHUB_SHA ?? null, reps, partial, nativeInput: project.sb3 ? 'sb3' : 'directory', runners: {}
    };
    for (const r of runners) results.runners[r.name] = {label: r.label, native: r.native, finished: 0, errors: [], startup_ms: [], run_ms: [], peak_rss_mb: [], ops_per_ms: {}, checksums: {}, timing: []};
    // Each turn starts with the next runner, so none always runs on a machine warmed up by the same other one.
    const turns = async (n, f) => { for (let i = 0; i < n; i++) for (let k = 0; k < runners.length; k++) await f(runners[(i + k) % runners.length], i); };

    await turns(reps, async (r, i) => {
        const out = results.runners[r.name], run = await runOnce(r.command(project), {isDone: line => line === 'DONE', timeoutMs});
        const seen = {}; // the native binary may print a line for the log block and for the list
        for (const line of run.lines) { const m = PERF_LINE.exec(line); if (m && m[1] !== 'id') seen[m[1]] = {rate: +m[4], sum: m[6]}; }
        for (const [id, {rate, sum}] of Object.entries(seen)) { (out.ops_per_ms[id] ??= []).push(rate); (out.checksums[id] ??= []).push(sum); }
        if (run.ok) { out.finished++; out.run_ms.push(run.run_ms); } else out.errors.push(run.error);
        if (run.startup_ms !== null) out.startup_ms.push(run.startup_ms);
        if (run.peak_rss_mb !== null && (run.ok || partial)) out.peak_rss_mb.push(run.peak_rss_mb);
        console.error(`run ${i + 1}/${reps} ${r.name}: ${Object.keys(seen).length} benchmarks, startup ${run.startup_ms} ms, run ${run.run_ms} ms, peak ${run.peak_rss_mb} MB${run.ok ? '' : `, ${run.error}`}`);
    });
    // The same startup_ms, more often than the long runs allow: killed at the first line.
    await turns(startupReps, async r => {
        const run = await runOnce(r.command(project), {isDone: () => true, timeoutMs: 60000});
        if (run.ok) results.runners[r.name].startup_ms.push(run.startup_ms);
    });
    // Where the startup goes, by the runner's own account.
    await turns(3, async r => {
        const run = await runOnce(r.command(project, ['--frames', '1', '--timing']), {untilExit: true, timeoutMs: 60000}), t = timingOf(run);
        if (t) results.runners[r.name].timing.push(t);
    });
    results.host.loadAfter = hostInfo().load;
    return results;
}

const medians = r => Object.fromEntries(Object.entries(r.ops_per_ms).map(([id, v]) => [id, median(v)]));
const fmt = x => x === null || x === undefined || Number.isNaN(x) ? '-' : x >= 1000 ? Math.round(x).toLocaleString('en-US') : String(+x.toPrecision(4));
const times = x => usable(x) ? x.toFixed(2) : '-';
const spread = v => v?.length > 1 && median(v) > 0 ? (Math.max(...v) - Math.min(...v)) / median(v) * 100 : null;
const range = v => v.length ? `${fmt(median(v))} (${fmt(Math.min(...v))}-${fmt(Math.max(...v))}, n=${v.length})` : '-';
const table = (head, rows, left = 1) => [head, head.map((_, i) => i < left ? '---' : '---:'), ...rows].map(r => `| ${r.join(' | ')} |`).join('\n');

/** Scores over the benchmarks every runner has a result for, so that a runner cannot gain by failing a slow one. */
export function score (results) {
    const names = Object.keys(results.runners), all = Object.fromEntries(names.map(n => [n, medians(results.runners[n])]));
    const common = Object.values(CATEGORIES).flatMap(c => c.benchmarks).filter(id => names.every(n => usable(all[n][id])));
    const scores = Object.fromEntries(names.map(n => [n, scoreRuntime(Object.fromEntries(common.map(id => [id, all[n][id]])))]));
    return {medians: all, common, scores};
}

function report (results) {
    const names = Object.keys(results.runners), label = n => results.runners[n].label, base = names.includes('tw') ? 'tw' : names[0];
    const {medians: all, common, scores} = score(results), others = names.filter(n => n !== base), problems = [], out = [];
    const known = Object.values(CATEGORIES).flatMap(c => c.benchmarks), extra = [...new Set(names.flatMap(n => Object.keys(all[n])))].filter(id => !known.includes(id));
    const ratio = (a, b) => usable(a) && usable(b) ? a / b : null;

    const best = id => Object.fromEntries(names.map(n => [n, id === 'total' ? scores[n].total : scores[n].categories[id].score]));
    const lead = values => { // a native runner against the best runner that is not native
        const rest = names.filter(n => !results.runners[n].native).map(n => values[n]).filter(usable), mine = names.filter(n => results.runners[n].native);
        return mine.map(n => rest.length ? times(ratio(values[n], Math.max(...rest))) : '-');
    };
    const natives = names.filter(n => results.runners[n].native), row = (title, id, n, count) => {
        const v = best(id);
        return [title, String(n), ...names.map(x => fmt(v[x])), ...others.map(x => times(ratio(v[x], v[base]))), ...lead(v), count];
    };
    out.push('### Categories (ScratchBench\'s weights; geometric means of ops/ms, higher is better)\n', table(
        ['category', 'weight', ...names.map(label), ...others.map(n => `${n} / ${base}`), ...natives.map(n => `${n} / best other`), 'counted'],
        [...Object.entries(CATEGORIES).map(([id, c]) => row(c.label, id, c.weight, `${scores[base].categories[id].counted}/${c.benchmarks.length}`)), row('**Total**', 'total', '', `${common.length}/${known.length}`)]));
    out.push(`\nOnly benchmarks that every runner finished are counted (${common.length} of ${known.length}); a category needs 80% of its benchmarks to have a score.` +
        (extra.length ? ` Not in ScratchBench's list, so not counted: ${extra.join(', ')}.` : ''));

    const r = results.runners;
    out.push('\n### Startup and memory (lower is better): median (min-max, runs)\n', table(
        ['runner', 'startup ms', 'peak RSS MB', 'suite s', 'finished'],
        names.map(n => [label(n), range(r[n].startup_ms), range(r[n].peak_rss_mb), r[n].run_ms.length ? fmt(median(r[n].run_ms) / 1000) : '-', `${r[n].finished}/${results.reps}`])));
    out.push('\nStartup: from starting the process to its first line of output, as ScratchBench measures it. The first line comes in the project\'s first frame.' +
        (natives.length ? ` The native binary was given the ${results.nativeInput === 'sb3' ? '.sb3' : 'unpacked directory (no suite.sb3 there), so unzipping is not in its startup'}.` : ''));

    const keys = ['engine_ms', 'compile_ms', 'codegen_ms', 'load_ms', 'first_step_ms'], timed = names.filter(n => r[n].timing.length);
    if (timed.length) out.push('\n### Where startup goes, by each runner\'s own clock (medians, ms)\n', table(['runner', ...keys.map(k => k.replace('_ms', ''))],
        timed.map(n => [label(n), ...keys.map(k => fmt(median(r[n].timing.map(t => t[k]))))])));

    out.push('\n### Benchmarks (median ops/ms; spread = (max - min) / median over the runs)\n', table(
        ['benchmark', ...names, ...others.map(n => `${n} / ${base}`), 'spread', 'checksum'],
        [...known, ...extra].filter(id => names.some(n => id in all[n])).map(id => {
            const sums = names.filter(n => r[n].checksums[id]).map(n => [n, [...new Set(r[n].checksums[id])]]), distinct = new Set(sums.flatMap(([, s]) => s));
            let note = '';
            if (distinct.size > 1 && !isCount(id)) { note = `DIFFERENT: ${sums.map(([n, s]) => `${n} ${s.join('/')}`).join(', ')}`; problems.push(`checksum of ${id} differs`); }
            return [id, ...names.map(n => fmt(all[n][id])), ...others.map(n => times(ratio(all[n][id], all[base][id]))), names.map(n => { const s = spread(r[n].ops_per_ms[id]); return s === null ? '-' : `${Math.round(s)}%`; }).join(' '), note];
        })));
    for (const n of names) {
        if (!Object.keys(all[n]).length) problems.push(`${n} has no results`);
        else if (!results.partial && r[n].finished < results.reps) problems.push(`${n} finished ${results.reps ? `${r[n].finished} of ${results.reps} runs` : 'no run'}`);
        const missing = [...known, ...extra].filter(id => !(id in all[n]) && names.some(x => id in all[x]));
        if (missing.length && !results.partial) problems.push(`${n} has no result for ${missing.join(', ')}`);
        for (const e of new Set(r[n].errors)) out.push(`\n${label(n)}: ${e}`);
    }
    const h = results.host;
    out.push(`\n${h.cpu}, ${h.cores} cores, load ${h.load[0]} before and ${h.loadAfter?.[0]} after; ${h.platform}, node ${h.node}; ${results.reps} runs each, in turns; suite ${results.suite?.slice(0, 7) ?? '?'}; ${results.date}` +
        (results.partial ? '; **time-limited: not a full run**' : ''));
    return {text: out.join('\n'), problems};
}

/** Ratios of how much worse `now` is than `old` (1.10: 10% worse), for every native runner in both. */
function regressions (old, now, limit) {
    const rows = [], problems = [], relative = 'tw' in old.runners && 'tw' in now.runners;
    // Only benchmarks both files have for every runner: a benchmark that is new or gone changes no score.
    const both = score(old).common.filter(id => score(now).common.includes(id)), only = r => Object.fromEntries(Object.entries(medians(r)).filter(([id]) => both.includes(id)));
    const scoreOf = (f, n) => scoreRuntime(only(f.runners[n])), start = (f, n) => median(f.runners[n].startup_ms);
    for (const n of Object.keys(now.runners).filter(x => now.runners[x].native && x in old.runners)) {
        const a = scoreOf(old, n), b = scoreOf(now, n), ta = relative && scoreOf(old, 'tw'), tb = relative && scoreOf(now, 'tw');
        const add = (what, before, after, worse) => {
            const over = worse > limit;
            rows.push([n, what, fmt(before), fmt(after), Number.isFinite(worse) ? worse.toFixed(2) : '-', over ? '**WORSE**' : '']);
            if (over) problems.push(`${n}: ${what} is ${worse.toFixed(2)} times worse than the baseline`);
            else if (usable(before) && !usable(after)) problems.push(`${n}: ${what} has no result any more`);
        };
        for (const id of [...Object.keys(CATEGORIES), 'total']) {
            const pick = s => id === 'total' ? s.total : s.categories[id].score, before = relative ? pick(a) / pick(ta) : pick(a), after = relative ? pick(b) / pick(tb) : pick(b);
            add(id === 'total' ? 'total' : CATEGORIES[id].label, before, after, before / after);
        }
        const s0 = relative ? start(old, n) / start(old, 'tw') : start(old, n), s1 = relative ? start(now, n) / start(now, 'tw') : start(now, n);
        add('startup', s0, s1, s1 / s0);
        const m0 = median(old.runners[n].peak_rss_mb), m1 = median(now.runners[n].peak_rss_mb);
        add('peak RSS MB', m0, m1, m1 / m0);
    }
    if (!now.partial) for (const n of Object.keys(now.runners).filter(x => now.runners[x].native && x in old.runners)) {
        const lost = Object.keys(old.runners[n].ops_per_ms).filter(id => !(id in now.runners[n].ops_per_ms));
        if (lost.length) problems.push(`${n} has no result for ${lost.join(', ')} any more`);
    }
    if (!rows.length) problems.push('the baseline has no native runner of the same name');
    const text = `\n### Against the baseline (${old.commit?.slice(0, 8) ?? old.date}, ${old.host.cpu})\n\n${table(['runner', 'what', 'before', 'now', 'times worse', ''], rows, 2)}\n\n` +
        `${relative ? 'Speeds and startup are ratios to TurboWarp in the same run' : 'Raw values: only meaningful on the same machine'}; the limit is ${limit}; ${both.length} benchmarks compared.`;
    return {text, problems};
}

const {opt, pos} = (() => { try { return parseArgs(process.argv.slice(2), ['runners', 'reps', 'json', 'startup-reps', 'limit', 'native-args', 'baseline', 'max-regress', 'min-lead', 'results']); } catch (e) { return usage(e.message); } })();
if (!pos.length === !opt.results || (opt.results && !opt.baseline)) usage();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scratchbench-'));
process.on('exit', () => fs.rmSync(tmp, {recursive: true, force: true}));
const results = opt.results ? JSON.parse(fs.readFileSync(opt.results, 'utf8')) : await measure(await openProject(pos[0], tmp), opt);
if (opt.json) fs.writeFileSync(opt.json, JSON.stringify(results, null, 1));
const problems = [];
const say = part => { console.log(part.text); problems.push(...part.problems); };
if (!opt.results) say(report(results));
if (opt.baseline) say(regressions(JSON.parse(fs.readFileSync(opt.baseline, 'utf8')), results, +(opt['max-regress'] ?? 1.1)));
if (opt['min-lead']) {
    const {scores} = score(results), names = Object.keys(results.runners);
    for (const id of Object.keys(CATEGORIES)) for (const n of names.filter(x => results.runners[x].native)) {
        const rest = Math.max(...names.filter(x => !results.runners[x].native).map(x => scores[x].categories[id].score ?? 0)), mine = scores[n].categories[id].score ?? 0;
        if (mine < rest * opt['min-lead']) problems.push(`${n} is ${(mine / rest).toFixed(2)} times the best other runner in ${CATEGORIES[id].label}, below ${opt['min-lead']}`);
    }
}
if (problems.length) {
    console.log(`\n**Problems**\n\n${problems.map(p => `- ${p}`).join('\n')}`);
    process.exitCode = 1;
}
