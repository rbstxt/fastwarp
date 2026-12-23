// ScratchBench's performance suite in TurboWarp and in FastWarp's engine, on one machine and in turns.
// usage: node tools/conform/scratchbench.mjs [--reps 3]   (corpus/scratchbench/ holds the unpacked suite)
import { serve } from '../ref/server.mjs';
import { launch, openProject, parseArgs, median } from './common.mjs';
const { opt } = parseArgs(), reps = +(opt.reps ?? 3), LIMIT_MS = 420000;
const runs = { tw: {}, bw: {} }, sums = { tw: {}, bw: {} };
async function run(engine) {
  const s = await serve(), br = await launch();
  try {
    const { page, errors } = await openProject(br, s, engine, 'scratchbench');
    const out = await page.evaluate(async limit => {
      ref.flag();
      // A real 30 fps clock: the scheduler's tests count what fits in a frame and the wait after it.
      const start = performance.now(); let due = start, threads = 1;
      while (threads && performance.now() - start < limit) {
        ({ threads } = await ref.step(1, { gpu: false }));
        due = Math.max(due + 1000 / 30, performance.now());
        await new Promise(done => setTimeout(done, due - performance.now()));
      }
      return { lines: ref.list('output') ?? [], errors: ref.errors ?? [], took: performance.now() - start };
    }, LIMIT_MS);
    const flat = out.lines.map(String).filter(x => / \| /.test(x) && !x.startsWith('id |'));
    for (const line of flat) {
      const [id, , , rate, , sum] = line.split(' | ');
      (runs[engine][id] ??= []).push(+rate); (sums[engine][id] ??= []).push(sum);
    }
    console.error(engine, flat.length, 'tests', Math.round(out.took / 1000), 's', [...errors, ...out.errors].join(' ; ').slice(0, 400));
    if (!flat.length) throw new Error('no results');
  } finally { await br.close(); s.close(); }
}
for (let i = 0; i < reps; i++) for (const e of i % 2 ? ['bw', 'tw'] : ['tw', 'bw']) await run(e);
console.log('| test | TurboWarp ops/ms | FastWarp ops/ms | ratio | checksum |\n| --- | ---: | ---: | ---: | --- |');
const groups = {};
for (const id of new Set([...Object.keys(runs.tw), ...Object.keys(runs.bw)])) {
  const a = median(runs.tw[id] ?? []), b = median(runs.bw[id] ?? []), [x, y] = [sums.tw[id]?.[0], sums.bw[id]?.[0]];
  if (a && b) (groups[id.split('_')[0]] ??= []).push(Math.log(b / a));
  // The scheduler's checksums are counts of what fitted in the time, so they differ from run to run.
  const same = x === y || id.startsWith('sched_') ? '' : `DIFFERENT: ${x} / ${y}`;
  if (same) process.exitCode = 1;
  console.log(`| ${id} | ${a} | ${b} | ${a && b ? (b / a).toFixed(2) : '-'} | ${same} |`);
}
console.log('\n| group | FastWarp / TurboWarp (geometric mean) |\n| --- | ---: |');
for (const [name, logs] of Object.entries(groups)) console.log(`| ${name} | ${Math.exp(logs.reduce((p, q) => p + q, 0) / logs.length).toFixed(2)} |`);
