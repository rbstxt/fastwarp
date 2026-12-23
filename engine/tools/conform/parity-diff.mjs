// Runs the scratch-parity test project (https://git.rotur.dev/Mist/scratch-parity, pinned in the
// workflow) in one engine and saves its output list. The project itself is fetched and built in the
// workflow and never committed (no license file was found beside its sources).
//
// usage: node tools/conform/parity.mjs --engine tw|bw [--seconds 240] [--fps 30] [--out out/parity-tw.json] [--corpus parity]
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { serve } from '../ref/server.mjs';
import { launch, pagePath } from './common.mjs';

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

// Parses the output list: "[FAILED] <group>: p/t (...)"; "┣ <failure>"; "┗ <failure>".
export function parseParity(lines) {
  const groups = {}, summary = [], other = [];
  let current = null;
  let header = null, passed = null;
  for (const raw of lines) {
    const line = String(raw);
    if (!line.trim()) continue;
    if (/^Scratch Parity Test: \d+ tests in \d+ groups/.test(line)) { header = line; continue; }
    if (/^\[PASSED\]/.test(line)) { passed = true; summary.push(line); current = null; continue; }
    if (/^\[FAILED\]/.test(line)) {
      if (/tests ran, in \d+ of \d+ groups|groups ran the wrong|Some Tests Were Not Successful/.test(line)) {
        summary.push(line); current = null; continue;
      }
      const m = line.match(/^\[FAILED\] (.+?): (\d+)\/(\d+) \(/);
      const name = m ? m[1] : line.replace(/^\[FAILED\] /, '');
      current = groups[name] = groups[name] || { name, line, passed: m ? +m[2] : null, expected: m ? +m[3] : null, failures: [] };
      continue;
    }
    if (/^[┣┗]/.test(line)) {
      if (current) current.failures.push(line.replace(/^[┣┗]\s*/, ''));
      else other.push(line);
      continue;
    }
    other.push(line);
  }
  const tests = header?.match(/(\d+) tests in (\d+) groups/);
  return {
    header, passed: passed === true, expectedTests: tests ? +tests[1] : null, expectedGroups: tests ? +tests[2] : null,
    groups, groupCount: Object.keys(groups).length,
    failures: Object.values(groups).reduce((n, g) => n + g.failures.length, 0),
    summary, other,
  };
}

async function main() {
  const { opt } = parse();
  const engine = opt.engine ?? 'tw';
  if (!['tw', 'bw'].includes(engine)) throw new Error('--engine tw|bw');
  const seconds = +(opt.seconds ?? 240), fps = +(opt.fps ?? 30), corpusId = opt.corpus ?? 'parity';
  const s = await serve(), br = await launch();
  const page = await br.newPage({ viewport: { width: 480, height: 360 } });
  page.setDefaultTimeout(120_000);
  const pageErrors = [];
  page.on('pageerror', e => pageErrors.push(String(e).slice(0, 800)));
  let result;
  try {
    await page.goto(`http://127.0.0.1:${s.address().port}/${pagePath(engine)}`);
    await page.evaluate(id => ref.load(id, { virtual: false, seed: 1 }), corpusId);
    if (engine === 'tw') {
      // scratch-audio's context starts suspended without a gesture; resume it for the sound tests.
      await page.evaluate(async () => {
        const ae = ref.vm.runtime.audioEngine;
        if (ae && ae.audioContext && ae.audioContext.resume) await ae.audioContext.resume().catch(() => {});
      });
    }
    const out = await page.evaluate(async ({ limitMs, fps }) => {
      const list = () => {
        if (typeof ref.vm !== 'undefined') {
          for (const t of ref.vm.runtime.targets) {
            for (const v of Object.values(t.variables)) if (v.type === 'list' && v.name === 'output') return v.value;
          }
          return null;
        }
        for (const t of ref.player.runtime.targets) {
          for (const l of t.info.lists || []) if (l.name === 'output' && (t.isStage || t.isOriginal)) {
            return t.readListItems(l, 0, t.listLength(l));
          }
        }
        return null;
      };
      ref.flag();
      const start = performance.now();
      let due = start, frames = 0, last = '';
      while (performance.now() - start < limitMs) {
        await ref.step(1, { gpu: false, budget: 10000 });
        frames++;
        const l = list();
        const tail = l && l.length ? String(l[l.length - 1]) : '';
        if (tail !== last) last = tail;
        if (/Tests Were (Not )?Successful/.test(tail)) break;
        due = Math.max(due + 1000 / fps, performance.now());
        await new Promise(done => setTimeout(done, Math.max(0, due - performance.now())));
      }
      return { lines: (list() ?? []).map(String), frames, took: performance.now() - start, timedOut: !/Tests Were (Not )?Successful/.test(last), errors: (ref.errors ?? []).slice(0, 20) };
    }, { limitMs: seconds * 1000, fps });
    const parsed = parseParity(out.lines);
    result = {
      engine, seconds, fps, corpusId, timedOut: out.timedOut, frames: out.frames, tookMs: Math.round(out.took),
      errors: [...pageErrors, ...out.errors],
      ...parsed, lines: out.lines,
    };
  } catch (e) {
    result = { engine, error: String(e && e.message || e).slice(0, 1500), errors: pageErrors };
  } finally {
    await br.close().catch(() => {});
    s.close();
  }
  const outFile = opt.out ?? `out/parity-${engine}.json`;
  mkdirSync(dirname(resolve(outFile)), { recursive: true });
  writeFileSync(resolve(outFile), JSON.stringify(result, null, 1));
  if (result.error) {
    console.error(`${engine}: ERROR ${result.error}`);
    process.exitCode = 1;
  } else {
    console.log(`${engine}: ${result.header ?? '(no header)'} | passed=${result.passed} timedOut=${result.timedOut} groups failed=${result.groupCount} test failures=${result.failures} frames=${result.frames} took=${(result.tookMs / 1000).toFixed(1)}s`);
    for (const g of Object.values(result.groups)) console.log(`  [FAILED] ${g.name}: ${g.line.replace(/^\[FAILED\] ([^:]+: )?/, '')} (${g.failures.length} listed)`);
    console.log(`wrote ${outFile}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
