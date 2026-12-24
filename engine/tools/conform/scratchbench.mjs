// ScratchBench's performance suite in TurboWarp and in FastWarp's engine, on one machine and in turns.
// usage: node tools/conform/scratchbench.mjs [--reps 3] [--sb3c SUITE_BINARY]   (corpus/scratchbench/ holds the
// unpacked suite, and SUITE_BINARY is the same suite compiled to a program by sb3c; see scratchbench.yml)
import { spawnSync } from 'node:child_process';
import { serve } from '../ref/server.mjs';
import { launch, openProject, parseArgs, median } from './common.mjs';
const { opt } = parseArgs(), reps = +(opt.reps ?? 3), LIMIT_MS = 420000;
const engines = ['tw', 'bw', ...(opt.sb3c ? ['sb3c'] : [])];
const runs = { tw: {}, bw: {}, sb3c: {} }, sums = { tw: {}, bw: {}, sb3c: {} };
function keep(engine, lines) {
  const flat = lines.filter(x => / \| /.test(x) && !x.startsWith('id |'));
  for (const line of flat) {
    const [id, , , rate, , sum] = line.split(' | ');
    (runs[engine][id] ??= []).push(+rate); (sums[engine][id] ??= []).push(sum);
  }
  if (!flat.length) throw new Error(`no results from ${engine}`);
  return flat.length;
}
async function run(engine) {
  if (engine === 'sb3c') {
    const { stdout } = spawnSync(opt.sb3c, ['--headless', '--print-say', '--exit-when-done'], { encoding: 'utf8', timeout: LIMIT_MS });
    console.error(engine, keep(engine, (stdout ?? '').split('\n').filter(x => x.startsWith('say: ')).map(x => x.slice(5))), 'tests');
    return;
  }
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
    const count = keep(engine, out.lines.map(String));
    console.error(engine, count, 'tests', Math.round(out.took / 1000), 's', [...errors, ...out.errors].join(' ; ').slice(0, 400));
  } finally { await br.close(); s.close(); }
}
for (let i = 0; i < reps; i++) for (const e of i % 2 ? [...engines].reverse() : engines) await run(e);
console.log('| test | TurboWarp ops/ms | FastWarp ops/ms | ratio | checksum |\n| --- | ---: | ---: | ---: | --- |');
const groups = {}, rival = {};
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

if (opt.sb3c) {
  console.log('\n| test | sb3c / TurboWarp | FastWarp / TurboWarp | FastWarp / sb3c | checksum |\n| --- | ---: | ---: | ---: | --- |');
  for (const id of Object.keys(runs.sb3c)) {
    const [a, b, c] = ['tw', 'bw', 'sb3c'].map(engine => median(runs[engine][id] ?? []));
    if (!a || !b || !c) continue;
    (rival[id.split('_')[0]] ??= []).push([Math.log(c / a), Math.log(b / a)]);
    const same = sums.tw[id]?.[0] === sums.sb3c[id][0] || id.startsWith('sched_') ? '' : `sb3c DIFFERENT: ${sums.sb3c[id][0]}`;
    console.log(`| ${id} | ${(c / a).toFixed(2)} | ${(b / a).toFixed(2)} | ${(b / c).toFixed(2)}${b < c ? ' behind' : ''} | ${same} |`);
  }
  for (const [name, logs] of Object.entries(rival)) {
    const [c, b] = [0, 1].map(k => Math.exp(logs.reduce((p, q) => p + q[k], 0) / logs.length));
    console.log(`| **${name}** | ${c.toFixed(2)} | ${b.toFixed(2)} | ${(b / c).toFixed(2)}${b < c ? ' behind' : ''} | |`);
  }
}
