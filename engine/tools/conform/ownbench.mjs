// Runs the self-made problems (tools/conform/own-projects.mjs) in TurboWarp and FastWarp's engine
// in turns, checks every answer against the independent JavaScript answer, and records script time
// for each engine. Not derived from ScratchBench's test sources.
//
// usage: node tools/conform/ownbench.mjs --engine both [--reps 3] [--part 0/3] [--ids a,b]
//          [--corpus own] [--out out/ownbench-0.json] [--max-ms 60000]
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { serve } from '../ref/server.mjs';
import { launch, pagePath, median, round } from './common.mjs';

function parse(argv = process.argv.slice(2)) {
  const opt = {}, pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { pos.push(a); continue; }
    const eq = a.indexOf('=');
    if (eq > 0) opt[a.slice(2, eq)] = a.slice(eq + 1);
    else opt[a.slice(2)] = argv[++i];
  }
  return { opt, pos };
}

const readAnswers = async (page, engine) => page.evaluate(engine => {
  if (engine === 'tw') {
    for (const t of ref.vm.runtime.targets) for (const v of Object.values(t.variables)) {
      if (v.type === 'list' && v.name === 'answers') return v.value.slice();
    }
  } else {
    for (const t of ref.player.runtime.targets) {
      const l = (t.info.lists || []).find(x => x.name === 'answers' && (t.isStage || t.isOriginal));
      if (l) return t.readListItems(l, 0, t.listLength(l));
    }
  }
  return null;
}, engine);

const errorsOf = async (page, engine) => {
  const errs = await page.evaluate(engine => {
    if (engine === 'tw') return (ref.errors ?? []).slice();
    const rt = ref.player?.runtime;
    return [...(ref.errors ?? []), ...((rt?.errors ?? []).slice(0, 5))];
  }, engine).catch(() => []);
  return errs.map(String);
};

async function measure(engine, entry, corpusId, maxMs) {
  const s = await serve(), br = await launch();
  const page = await br.newPage({ viewport: { width: 480, height: 360 } });
  page.setDefaultTimeout(60_000);
  const pageErrors = [];
  page.on('pageerror', e => pageErrors.push(String(e).slice(0, 400)));
  const result = { engine, id: entry.id, title: entry.title, expected: entry.expected };
  try {
    await page.goto(`http://127.0.0.1:${s.address().port}/${pagePath(engine)}`);
    const started = Date.now();
    const info = await page.evaluate(async id => {
      const info = await ref.load(id, { virtual: false, seed: 1 });
      // Measure the engine's work, not drawing or UI monitors.
      if (typeof ref.vm !== 'undefined') {
        ref.render.draw = () => {};
      } else {
        const rt = ref.player.runtime;
        rt.drawFrame = () => {};
        if (ref.player.audio) ref.player.audio.dispose?.();
        ref.player.audio = null;
        rt.audio = null;
        rt.monitors = null;
        rt.onAsk = () => {};
      }
      return info;
    }, corpusId);
    await page.evaluate(() => ref.flag());
    let cpuMs = 0, frames = 0, answers = null;
    const t0 = performance.now();
    while (frames < 2000 && performance.now() - t0 < maxMs) {
      const r = await page.evaluate(() => ref.step(1, { gpu: false, budget: 60_000 }));
      cpuMs += r.cpu.reduce((a, b) => a + b, 0);
      frames += r.cpu.length;
      answers = await readAnswers(page, engine);
      if (answers && answers.length >= entry.expected.length) break;
      if (!r.threads) break;
    }
    if (!answers || answers.length < entry.expected.length) answers = await readAnswers(page, engine);
    const ok = Array.isArray(answers) && answers.length >= entry.expected.length &&
      entry.expected.every((exp, i) => (typeof answers[i] === 'number' ? answers[i] === exp : String(answers[i]).trim() !== '' && Number(answers[i]) === exp));
    const errors = [...pageErrors, ...await errorsOf(page, engine)];
    Object.assign(result, {
      ok, answers: answers ? answers.slice(0, entry.expected.length) : null,
      frames, cpuMs: round(cpuMs, 3), wallMs: Date.now() - started, loadMs: Math.round(info.load_ms ?? info.loadMs ?? 0), errors,
    });
  } catch (e) {
    result.ok = false;
    result.error = String(e && e.message || e).slice(0, 1000);
    result.errors = [...pageErrors];
  } finally {
    await br.close().catch(() => {});
    s.close();
  }
  return result;
}

async function main() {
  const { opt } = parse();
  const engines = opt.engine === 'both' || !opt.engine ? ['tw', 'bw'] : [opt.engine];
  const reps = +(opt.reps ?? 3), corpusRoot = opt.corpus ?? 'own', maxMs = +(opt['max-ms'] ?? 60000);
  const manifestPath = `corpus/${corpusRoot}/manifest.json`;
  if (!existsSync(manifestPath)) throw new Error(`${manifestPath} not found; run node tools/conform/own-projects.mjs first`);
  let entries = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const wanted = (opt.ids ?? '').split(/[,\s]+/).filter(Boolean);
  if (wanted.length) entries = entries.filter(e => wanted.includes(e.id));
  if (opt.part) {
    const [a, b] = opt.part.split('/').map(Number);
    entries = entries.filter((_, i) => i % b === a);
  }
  const out = { options: { engines, reps, corpusRoot, maxMs, part: opt.part ?? null, recordedAt: new Date().toISOString() }, problems: {} };
  for (let rep = 0; rep < reps; rep++) {
    for (let k = 0; k < entries.length; k++) {
      const entry = entries[k];
      const project = out.problems[entry.id] ??= { id: entry.id, title: entry.title, expected: entry.expected, runs: [] };
      // Interleave the engines: first engine alternates from problem to problem and from rep to rep.
      const order = (rep + k) % 2 ? [...engines].reverse() : [...engines];
      for (const engine of order) {
        const r = await measure(engine, entry, `${corpusRoot}/${entry.id}`, maxMs);
        project.runs.push({ ...r, rep: rep + 1 });
        console.error(`${entry.id} rep${rep + 1} ${engine}: ${r.ok ? 'ok' : 'WRONG/FAILED'} cpu=${r.cpuMs}ms frames=${r.frames}${r.answers ? ' answers=' + JSON.stringify(r.answers) : ''}${r.error ? ' ' + r.error : ''}`);
      }
    }
  }
  for (const p of Object.values(out.problems)) {
    const stats = engine => {
      const rs = p.runs.filter(r => r.engine === engine);
      return {
        ok: rs.length > 0 && rs.every(r => r.ok), runs: rs.length,
        cpuMs: rs.length ? median(rs.map(r => r.cpuMs)) : null,
        minMs: rs.length ? Math.min(...rs.map(r => r.cpuMs)) : null,
        maxMs: rs.length ? Math.max(...rs.map(r => r.cpuMs)) : null,
        frames: rs.map(r => r.frames),
      };
    };
    p.tw = stats('tw'); p.bw = stats('bw');
    p.ratio = p.tw.cpuMs && p.bw.cpuMs ? round(p.tw.cpuMs / p.bw.cpuMs, 3) : null;
    // Allowed only when the answer checked; a wrong FastWarp answer never counts as a speed-up.
    p.verdict = !p.tw.ok ? 'TurboWarp failed' : !p.bw.ok ? 'FastWarp WRONG/FAILED' : 'ok';
  }
  const outFile = opt.out ?? `out/ownbench-${(opt.part ?? 'all').replace('/', '-')}.json`;
  mkdirSync(dirname(resolve(outFile)), { recursive: true });
  writeFileSync(resolve(outFile), JSON.stringify(out, null, 1));
  console.log('problem | TurboWarp ms | FastWarp ms | TW/FW | TW ok | FW ok | verdict');
  for (const p of Object.values(out.problems)) {
    console.log(`${p.id} | ${p.tw.cpuMs ?? '-'} | ${p.bw.cpuMs ?? '-'} | ${p.ratio ?? '-'} | ${p.tw.ok} | ${p.bw.ok} | ${p.verdict}${p.bw.ok ? '' : ' answers=' + JSON.stringify(p.runs.filter(r => r.engine === 'bw').map(r => r.answers))}`);
  }
  console.log(`wrote ${outFile}`);
}

if (process.argv[1] && import.meta.url === new URL('file://' + resolve(process.argv[1])).href) await main();
