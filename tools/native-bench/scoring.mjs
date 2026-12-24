// ScratchBench's scores, as its site computes them: site/shared/scoring.ts and the ids and weights of
// site/shared/benchmarks.ts of github.com/gradylink/scratch-bench (commit 526b1a3), used under the MIT license,
// Copyright (c) 2026 Grady Link: "Permission is hereby granted, free of charge, to any person obtaining a copy of
// this software and associated documentation files (the "Software"), to deal in the Software without restriction [...]
// The above copyright notice and this permission notice shall be included in all copies or substantial portions of
// the Software. THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND [...]" (full text in its LICENSE).
// usage: node tools/native-bench/scoring.mjs CLONE   checks this copy against a clone of scratch-bench
//   (needs a Node that reads TypeScript, 22.18 or later, or Bun). It fails when upstream has changed its scoring.
import path from 'node:path';
import {pathToFileURL} from 'node:url';

export const MIN_COVERAGE = 0.8;
// Inside a category every benchmark weighs 1.
export const CATEGORIES = {
    loops: {label: 'Loops & control', weight: 1, benchmarks: ['loops_empty', 'loops_repeat', 'loops_until', 'loops_while', 'loops_foreach', 'loops_nested', 'loops_ifelse']},
    variables: {label: 'Variables', weight: 1, benchmarks: ['vars_setchange', 'vars_many', 'vars_local']},
    math: {label: 'Math & comparison', weight: 1, benchmarks: ['math_arith', 'math_round', 'math_trig', 'math_expsqrt', 'math_nbody', 'math_mandel', 'math_collatz', 'math_compare', 'math_strcompare']},
    strings: {label: 'Strings', weight: 1, benchmarks: ['str_join', 'str_letter', 'str_contains', 'str_cast']},
    lists: {label: 'Lists', weight: 1, benchmarks: ['list_append', 'list_read', 'list_replace', 'list_insdel', 'list_search']},
    algorithms: {label: 'Algorithms', weight: 1.25, benchmarks: ['algo_sort', 'algo_sieve', 'algo_matmul', 'algo_fib', 'algo_ack', 'algo_primes']},
    applications: {label: 'Applications', weight: 1.5, benchmarks: ['app_life', 'app_brainfuck', 'app_raycast', 'app_projection', 'app_ast']},
    scheduler: {label: 'Scheduler', weight: 1.25, benchmarks: ['sched_looptick', 'sched_pingpong', 'sched_restart', 'sched_clonechurn', 'sched_threads', 'sched_fanout', 'sched_fanwait', 'sched_waituntil']}
};
export const BENCHMARK_IDS = Object.values(CATEGORIES).flatMap(c => c.benchmarks);

export const usable = x => typeof x === 'number' && Number.isFinite(x) && x > 0;

export function geometricMean (items) {
    let sum = 0, total = 0;
    for (const {value, weight} of items) {
        if (!(weight > 0) || !(value > 0)) continue;
        sum += weight * Math.log(value);
        total += weight;
    }
    return total > 0 ? Math.exp(sum / total) : null;
}

/** `medians`: benchmark id -> median ops_per_ms. A category below 80% coverage has no score, and then neither has the total. */
export function scoreRuntime (medians) {
    const categories = {};
    let counted = 0, all = 0;
    for (const [id, {benchmarks}] of Object.entries(CATEGORIES)) {
        const values = benchmarks.filter(b => usable(medians[b])).map(b => ({value: medians[b], weight: 1}));
        const coverage = values.length / benchmarks.length;
        counted += values.length;
        all += benchmarks.length;
        categories[id] = {score: coverage >= MIN_COVERAGE ? geometricMean(values) : null, coverage, counted: values.length, total: benchmarks.length};
    }
    const parts = Object.entries(categories).map(([id, c]) => ({value: c.score, weight: CATEGORIES[id].weight}));
    return {total: parts.every(p => p.value !== null) ? geometricMean(parts) : null, coverage: counted / all, categories};
}

// The same medians through upstream's own TypeScript and through this copy: any difference is reported.
async function check (clone) {
    const fs = await import('node:fs'), os = await import('node:os');
    // Node wants the .ts files as an ES module package of their own; the site's package.json may say otherwise.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scoring-check-'));
    let bad = 0;
    try {
        fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
        for (const f of ['scoring.ts', 'benchmarks.ts']) fs.copyFileSync(path.join(clone, 'site/shared', f), path.join(dir, f));
        const up = await import(pathToFileURL(path.join(dir, 'scoring.ts')).href), {BENCHMARKS} = await import(pathToFileURL(path.join(dir, 'benchmarks.ts')).href);
        const theirs = BENCHMARKS.map(b => b.id);
        const report = what => { bad++; console.log(`DIFFERENT: ${what}`); };
        if (theirs.join() !== BENCHMARK_IDS.join()) report(`benchmarks: upstream has ${theirs.filter(x => !BENCHMARK_IDS.includes(x))} more, this copy ${BENCHMARK_IDS.filter(x => !theirs.includes(x))}`);
        let x = 1;
        const random = () => (x = x * 16807 % 2147483647) / 2147483647;
        for (let k = 0; k < 200; k++) {
            const missing = k % 4 * 0.05, medians = {};
            for (const id of theirs) if (random() >= missing) medians[id] = Math.exp(random() * 20 - 3);
            const a = JSON.stringify(up.scoreRuntime(medians)), b = JSON.stringify(scoreRuntime(medians));
            if (a !== b) { report(`scores of random medians ${k}:\n  upstream ${a}\n  here     ${b}`); break; }
        }
    } finally { fs.rmSync(dir, {recursive: true, force: true}); }
    console.log(bad ? 'tools/native-bench/scoring.mjs no longer matches scratch-bench' : `scoring.mjs matches scratch-bench's (${BENCHMARK_IDS.length} benchmarks, 200 random score sheets)`);
    process.exitCode = bad ? 1 : 0;
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    if (!process.argv[2]) { console.error('usage: node tools/native-bench/scoring.mjs CLONE-OF-SCRATCH-BENCH'); process.exit(2); }
    await check(process.argv[2]);
}
