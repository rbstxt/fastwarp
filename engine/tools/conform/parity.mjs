// Scratch Parity Test (2740 checks of what official Scratch does) in TurboWarp and in FastWarp's engine.
// usage: node tools/conform/parity.mjs [--min 0] [tw|bw...]   (corpus/parity/ holds the unpacked project)
// --min fails a FastWarp run when it passes fewer checks than that.
// FastWarp runs twice: Web default (no list limit) and with the listLimit option (200000-item limit).
// The two runs must differ on exactly the eight list-limit checks.
import { serve } from '../ref/server.mjs';
import { launch, openProject, parseArgs } from './common.mjs';
const { opt, pos } = parseArgs(), LIMIT_MS = +(opt.limit ?? 300) * 1000;
const LIST_LIMIT_TESTS = new Set([
  'Data: List Limit #1', 'Data: List Limit #3', 'Data: List Limit #5',
  'Data: List Limit #8', 'Data: List Limit #9', 'Data: List Limit #10', 'Data: List Limit #11',
  'Variable and List Tests #11',
]);
async function run(engine, config = null) {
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
function parseResult(r) {
  const last = r.lines.at(-1) ?? '';
  const score = r.finished ? last.match(/(\d+)\/(\d+)/) : null;
  const failed = new Set();
  let group = null;
  for (const raw of r.lines) {
    const line = String(raw);
    const gm = line.match(/^\[FAILED\] (.*): \d+\/\d+/);
    if (gm) { group = gm[1]; continue; }
    if (/^\[(PASSED|SKIPPED)/.test(line)) { group = null; continue; }
    const tm = line.match(/^[┣┗] Test (\d+) Failed:/);
    if (tm && group) failed.add(`${group} #${tm[1]}`);
  }
  return {score, failed, last};
}
function report(label, r, parsed) {
  console.log(`## ${label}: ${parsed.score ? `${parsed.score[1]}/${parsed.score[2]} (${(+parsed.score[1] / +parsed.score[2] * 100).toFixed(2)}%)` : 'did not finish'}, ${Math.round(r.took / 1000)} s\n`);
  console.log('```\n' + [...r.lines, ...r.errors.slice(0, 10).map(e => `error: ${e.slice(0, 300)}`)].join('\n') + '\n```\n');
}
const requested = pos.length ? pos : ['tw', 'bw'];
const runs = [];
for (const engine of requested) {
  if (engine === 'tw') runs.push({label: 'TurboWarp', engine: 'tw', config: null, check: false});
  else if (engine === 'bw') {
    runs.push({label: 'FastWarp', engine: 'bw', config: null, check: true});
    runs.push({label: 'FastWarp (listLimit)', engine: 'bw', config: {listLimit: true}, check: true});
  } else throw new Error(`unknown engine ${engine}`);
}
let defaultRun = null, limitRun = null;
for (const spec of runs) {
  const r = await run(spec.engine, spec.config), parsed = parseResult(r);
  report(spec.label, r, parsed);
  if (spec.check) {
    if (!parsed.score || +parsed.score[1] < +(opt.min ?? 0)) process.exitCode = 1;
    if (spec.config) limitRun = parsed; else defaultRun = parsed;
  }
}
if (defaultRun && limitRun) {
  const missingDefault = [...LIST_LIMIT_TESTS].filter(t => !defaultRun.failed.has(t));
  const stillFailing = [...LIST_LIMIT_TESTS].filter(t => limitRun.failed.has(t));
  const otherDefault = new Set([...defaultRun.failed].filter(t => !LIST_LIMIT_TESTS.has(t)));
  const otherLimit = new Set([...limitRun.failed].filter(t => !LIST_LIMIT_TESTS.has(t)));
  const appeared = [...otherLimit].filter(t => !otherDefault.has(t));
  const disappeared = [...otherDefault].filter(t => !otherLimit.has(t));
  const ok = missingDefault.length === 0 && stillFailing.length === 0 && appeared.length === 0 && disappeared.length === 0;
  console.log(`## List limit check: ${ok ? 'pass' : 'FAIL'}\n`);
  console.log('```');
  console.log(`Web default fails the ${LIST_LIMIT_TESTS.size} list-limit checks: ${missingDefault.length === 0 ? 'yes' : `NO (missing ${missingDefault.join(', ')})`}`);
  console.log(`listLimit:true passes all ${LIST_LIMIT_TESTS.size} list-limit checks: ${stillFailing.length === 0 ? 'yes' : `NO (still failing ${stillFailing.join(', ')})`}`);
  console.log(`Other failures unchanged by the option: ${ok && appeared.length === 0 && disappeared.length === 0 ? 'yes' : 'NO'} (${otherLimit.size} remaining)`);
  if (appeared.length) console.log(`Newly failing with listLimit: ${appeared.join(', ')}`);
  if (disappeared.length) console.log(`Fixed by listLimit outside the 8: ${disappeared.join(', ')}`);
  console.log('```\n');
  if (!ok) process.exitCode = 1;
}
