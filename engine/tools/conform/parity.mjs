// Scratch Parity Test (2740 checks of what official Scratch does) in TurboWarp and in FastWarp's engine.
// usage: node tools/conform/parity.mjs [--min 0] [tw|bw...]   (corpus/parity/ holds the unpacked project)
// --min fails the run when FastWarp passes fewer checks than that.
import { serve } from '../ref/server.mjs';
import { launch, openProject, parseArgs } from './common.mjs';
const { opt, pos } = parseArgs(), LIMIT_MS = +(opt.limit ?? 300) * 1000;
const config = opt['list-limit'] ? {listLimit: true} : null;
async function run(engine) {
  const s = await serve(), br = await launch();
  try {
    const { page, errors } = await openProject(br, s, engine, 'parity', {config});
    const out = await page.evaluate(async limit => {
      const done = () => (ref.list('output') ?? []).some(x => /^\[(PASSED|FAILED)\] .*Tests? Were|All Tests/.test(String(x)));
      ref.flag();
      const start = performance.now(); let due = start;
      while (!done() && performance.now() - start < limit) {
        await ref.step(1, { gpu: false });
        due = Math.max(due + 1000 / 30, performance.now());
        await new Promise(ok => setTimeout(ok, due - performance.now()));
      }
      return { lines: (ref.list('output') ?? []).map(String), errors: (ref.errors ?? []).map(String), finished: done(), took: performance.now() - start };
    }, LIMIT_MS);
    return { ...out, errors: [...errors, ...out.errors] };
  } finally { await br.close(); s.close(); }
}
for (const engine of pos.length ? pos : ['tw', 'bw']) {
  const name = engine === 'bw' ? 'FastWarp' : 'TurboWarp', r = await run(engine), last = r.lines.at(-1) ?? '';
  const score = r.finished ? last.match(/(\d+)\/(\d+)/) : null;
  console.log(`## ${name}: ${score ? `${score[1]}/${score[2]} (${(score[1] / score[2] * 100).toFixed(2)}%)` : 'did not finish'}, ${Math.round(r.took / 1000)} s\n`);
  console.log('```\n' + [...r.lines, ...r.errors.slice(0, 10).map(e => `error: ${e.slice(0, 300)}`)].join('\n') + '\n```\n');
  if (engine === 'bw' && (!score || +score[1] < +(opt.min ?? 0))) process.exitCode = 1;
}
