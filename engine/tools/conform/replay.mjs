// Replays recorded plays of real projects in TurboWarp and in FastWarp's engine, following
// projects/REPLAY.md in scratch-bench: virtual clock, seeded random numbers, the recording's passes
// per frame and inputs, checkpoint state hashes, and script time kept apart from draw time.
//
// The runner and the cut-at-bound bookkeeping are adapted from scratch-bench's
// runtimes/replay-runner.mjs (https://github.com/gradylink/scratch-bench, commit
// 2e07c81779cbc4d4af0880df99f39cae0358e2cb), MIT License, Copyright (c) 2026 Grady Link. The page
// side lives in replay-page.js with the full license text.
//
// usage: node tools/conform/replay.mjs --manifest jobs.json --recordings DIR [--ids a,b] [--reps 3]
//          [--engine both|tw|bw] [--corpus-root replay] [--out out/replay.json] [--draw]
//          [--native fastwarp-run]
//   --native  FastWarp Native too, by the command line that REPLAY.md asks of native runtimes. Its state is compared
//             with TurboWarp's, or with that of the first engine
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const LATE_MS = 3_000;
const round = (x, n = 3) => x == null ? null : +x.toFixed(n);
const median = xs => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[s.length >> 1];
};
const ms = x => Math.round(x * 10) / 10;

function parse(argv = process.argv.slice(2)) {
  const opt = {}, pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { pos.push(a); continue; }
    const eq = a.indexOf('=');
    if (eq > 0) opt[a.slice(2, eq)] = a.slice(eq + 1);
    else if (a === '--draw') opt.draw = true;
    else opt[a.slice(2)] = argv[++i];
  }
  return { opt, pos };
}

// Compares the records of two state texts: the first differing target and field.
const SPRITE_FIELDS = ['kind', 'name', 'x', 'y', 'direction', 'size', 'visible', 'rotationStyle', 'draggable', 'layer'];
const STAGE_FIELDS = ['kind', 'name'];
const EFFECTS = ['color', 'fisheye', 'whirl', 'pixelate', 'mosaic', 'brightness', 'ghost'];
function fieldName(stage, i) {
  const fixed = stage ? STAGE_FIELDS : SPRITE_FIELDS;
  if (i < fixed.length) return fixed[i];
  if (i === fixed.length) return 'costume';
  const e = i - fixed.length - 1;
  if (e >= 0 && e < EFFECTS.length) return `effect ${EFFECTS[e]}`;
  return `field ${i}`;
}
function describeField(stage, field, i) {
  if (field.includes('=')) return `variable ${field.slice(0, field.indexOf('='))}`;
  const list = parseListField(field);
  if (list) return `list ${list.name}`;
  return fieldName(stage, i);
}
// Names may themselves contain '#', so the first '#' is not necessarily the separator.
// A valid separator is followed by the decimal length, another '#', and then the encoded items.
function parseListField(field) {
  if (!field || !field.includes('#')) return null;
  if (field.includes('=') && field.indexOf('=') < field.indexOf('#')) return null;
  let fallback = null;
  for (let hash = field.indexOf('#'); hash >= 0; hash = field.indexOf('#', hash + 1)) {
    const match = /^#(\d+)#/.exec(field.slice(hash));
    if (!match) continue;
    const length = +match[1];
    const start = hash + match[0].length;
    const items = length === 0 ? [] : field.slice(start).split('\x1e');
    const parsed = { name: field.slice(0, hash), length, items };
    if (!fallback) fallback = parsed;
    // Long lists are sampled to 1000 entries by the state serializer; the others are complete.
    if (items.length === (length > 10000 ? 1000 : length)) return parsed;
  }
  return fallback;
}
function diffListField(twField, bwField, target) {
  const tw = parseListField(twField), bw = parseListField(bwField);
  if (!tw || !bw || tw.name !== bw.name) return null;
  if (tw.length !== bw.length) {
    return {
      target,
      field: `list ${tw.name} length`,
      tw: String(tw.length), bw: String(bw.length),
    };
  }
  for (let i = 0; i < Math.max(tw.items.length, bw.items.length); i++) {
    if (tw.items[i] === bw.items[i]) continue;
    return {
      target,
      field: `list ${tw.name}[${i + 1}]`,
      tw: (tw.items[i] ?? '(absent)').slice(0, 160),
      bw: (bw.items[i] ?? '(absent)').slice(0, 160),
      listIndex: i + 1,
      listLength: tw.length,
    };
  }
  return {
    target,
    field: `list ${tw.name}`,
    tw: twField.slice(0, 160),
    bw: bwField.slice(0, 160),
  };
}
function diffState(a, b) {
  if (a === b) return null;
  const ar = a.split('\x1d'), br = b.split('\x1d');
  // Stage record first when present.
  if ((ar[0]?.startsWith('stage\x1f') || '') !== (br[0]?.startsWith('stage\x1f') || '')) {
    return { target: 'records', field: 'first record', tw: ar[0]?.slice(0, 80), bw: br[0]?.slice(0, 80) };
  }
  const len = Math.max(ar.length, br.length);
  for (let k = 0; k < len; k++) {
    if (ar[k] === br[k]) continue;
    if (ar[k] === undefined || br[k] === undefined) {
      return { target: k === 0 ? 'Stage' : `record ${k}`, field: 'missing target', tw: (ar[k] ?? '(absent)').slice(0, 120), bw: (br[k] ?? '(absent)').slice(0, 120) };
    }
    const af = ar[k].split('\x1f'), bf = br[k].split('\x1f');
    const stage = af[0] === 'stage';
    const target = stage ? 'Stage' : `${af[0]} ${af[1]}`;
    for (let i = 0; i < Math.max(af.length, bf.length); i++) {
      if (af[i] !== bf[i]) {
        const list = af[i] !== undefined && bf[i] !== undefined ? diffListField(af[i], bf[i], target) : null;
        if (list) return list;
        return {
          target,
          field: describeField(stage, af[i] ?? bf[i] ?? '', i),
          tw: (af[i] ?? '(absent)').slice(0, 160),
          bw: (bf[i] ?? '(absent)').slice(0, 160),
        };
      }
    }
  }
  return { target: 'state', field: 'hash', tw: a.slice(0, 80), bw: b.slice(0, 80) };
}

async function runOnce(engine, entry, recording, { budget, draw, corpusId, maxFrames }) {
  const { serve } = await import('../ref/server.mjs');
  const { launch, pagePath } = await import('./common.mjs');
  const s = await serve(), br = await launch();
  const page = await br.newPage({ viewport: { width: 480, height: 360 } });
  page.setDefaultTimeout(120_000);
  const pageErrors = [];
  page.on('pageerror', e => pageErrors.push(String(e).slice(0, 600)));
  const result = { engine, id: entry.id, corpusId, cut: false, errors: pageErrors };
  let closeExplicitly = false;
  try {
    const session = await page.context().newCDPSession(page);
    if (+process.env.ROUND > 10) await session.send('Emulation.setCPUThrottlingRate', {rate:4});
    const startLoad = performance.now();
    await page.goto(`http://127.0.0.1:${s.address().port}/${pagePath(engine)}`);
    // A same-origin URL: FastWarp's page has a Content-Security-Policy that refuses inline scripts.
    await page.addScriptTag({ url: `http://127.0.0.1:${s.address().port}/tools/conform/replay-page.js` });
    await page.evaluate(async id => {
      Replay.install();
      window.loadStart = performance.now();
      return ref.load(id, { virtual: false, seed: 1 });
    }, corpusId);
    result.load = performance.now()-startLoad;
    result.rss = +readFileSync('/proc/meminfo','utf8').match(/MemAvailable:\s+(\d+)/)[1];
    result.heap = await session.send('Runtime.getHeapUsage');
    result.renderer = +((await import('node:child_process')).execSync("ps -eo rss,args | awk '/[c]hrome.*--type=renderer/ && !/awk/ {sum+=$1} END {print sum}'").toString());
    await page.evaluate(([kind, rec, withDrawing]) => Replay.prepare(kind, rec, { withDrawing }), [engine, recording, !!draw]);

    // Collect the page's replay log, so a frame that never finishes can be cut into a bound.
    let current = { frame: 0, scriptMs: 0, drawMs: 0, drifted: 0 };
    let stuck = null, resolveCut = null;
    const marks = [], states = {}, stateTexts = {}, checkpoints = {};
    const cutPromise = new Promise(res => { resolveCut = res; });
    page.on('console', m => {
      const text = m.text();
      if (!text.startsWith('[REPLAY] ')) return;
      const parts = text.slice(9).split(' ');
      if (parts[0] === 'frame') {
        const [frame, scriptMs, drawMs, drifted] = parts.slice(1).map(Number);
        current = { frame, scriptMs, drawMs, drifted };
      } else if (parts[0] === 'frames' && parts[1] === 'start') {
        stuck = setTimeout(() => {
          const { frame, scriptMs, drawMs, drifted } = current;
          const bound = `${frame + 1}:${ms(scriptMs + LATE_MS)}`;
          const line = `${entry.id} | ${ms(scriptMs + LATE_MS)} | ${ms(drawMs)} | ${ms(budget + LATE_MS)} | ${frame}/${recording.frames} | ${drifted} | unfinished | ${[...marks, bound].join(',')}`;
          resolveCut({
            cut: true, line, frames: frame, recorded: recording.frames, scriptMs: scriptMs + LATE_MS,
            drawMs, frameMs: budget + LATE_MS, drifted, checkpoints, states, stateTexts,
          });
        }, budget + LATE_MS);
      } else if (parts[0] === 'frames' && parts[1] === 'end') {
        clearTimeout(stuck);
      } else if (parts[0] === 'checkpoint') {
        const [frame, , scriptMs, , , hash] = parts.slice(1);
        marks.push(`${frame}:${ms(+scriptMs)}:${hash}`);
        checkpoints[+frame] = +scriptMs;
        states[+frame] = hash;
      } else if (parts[0] === 'statetext') {
        const frame = +parts[1];
        try { stateTexts[frame] = JSON.parse(parts.slice(2).join(' ')); } catch (_) { /* ignore */ }
      }
    });

    const evaluated = page.evaluate(([rec, id, budgetMs, withDrawing, maxFrames]) =>
      Replay.run(rec, { id, budgetMs, withDrawing, maxFrames }), [recording, entry.id, budget, !!draw, maxFrames || 0])
      .then(r => ({ ...r, cut: false }))
      .catch(e => ({ error: String(e && e.message || e).slice(0, 800) }));
    const outcome = await Promise.race([evaluated, cutPromise]);
    clearTimeout(stuck);
    Object.assign(result, outcome);
    result.errors = [...pageErrors];
    if (result.cut || result.error) closeExplicitly = true;
  } catch (e) {
    result.error = String(e && e.message || e).slice(0, 1000);
    result.errors = [...pageErrors];
    closeExplicitly = true;
  } finally {
    if (closeExplicitly) await Promise.race([br.close().catch(() => {}), new Promise(r => setTimeout(r, 3000))]);
    else await br.close().catch(() => {});
    s.close();
  }
  return result;
}

/** The same by a native runtime, which reports in one line. */
async function runNative(binary, entry, recording, { budget, corpusId, maxFrames }) {
  const dir = mkdtempSync(`${tmpdir()}/replay-`), result = { engine: 'native', id: entry.id, corpusId, cut: false, errors: [] };
  try {
    const file = `${dir}/recording.json`;
    // As short as the others play it.
    writeFileSync(file, JSON.stringify({ ...recording, frames: Math.min(recording.frames, maxFrames || Infinity) }));
    const project = resolve(new URL('../../corpus/', import.meta.url).pathname, corpusId);
    const args = [project, '--replay', file, '--replay-id', String(entry.id), '--replay-budget', String(budget), '--replay-states', dir];
    const { error, stdout, stderr } = await new Promise(done => execFile(binary, args, { timeout: 180_000, maxBuffer: 1 << 26 },
      (error, stdout, stderr) => done({ error, stdout, stderr })));
    result.log = stderr.trim().slice(-600);
    const line = stdout.split('\n').find(l => l.startsWith('[PROJECT] '))?.slice(10);
    if (!line) throw new Error(String(error?.message ?? 'no result').split('\n')[0].slice(0, 200) + ' ' + result.log);
    const [, scriptMs, drawMs, frameMs, frames, drifted, hash, marks] = line.split(' | ');
    if (scriptMs === 'error') throw new Error(drawMs);
    const checkpoints = {}, states = {}, stateTexts = {};
    for (const [frame, ms, state] of (marks ?? '').split(',').filter(Boolean).map(m => m.split(':'))) {
      checkpoints[frame] = +ms;
      if (state) states[frame] = state;
    }
    for (const name of readdirSync(dir).filter(n => n.endsWith('.txt'))) stateTexts[name.slice(0, -4)] = readFileSync(`${dir}/${name}`, 'utf8');
    const [reached, recorded] = frames.split('/').map(Number);
    Object.assign(result, { cut: hash === 'unfinished', line, scriptMs: +scriptMs, drawMs: +drawMs, frameMs: +frameMs, frames: reached, recorded, drifted: +drifted, checkpoints, states, stateTexts });
  } catch (e) {
    result.error = String(e?.message ?? e).slice(0, 800);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return result;
}

function runProblem(engine, run) {
  const name = engine === 'tw' ? 'TurboWarp' : 'FastWarp';
  if (!run) return `${name} did not run`;
  if (run.error) return `${name} error: ${run.error}`;
  if (run.errors?.length) return `${name} page error: ${run.errors[0]}`;
  if (run.cut) return `${name} cut after ${run.frames}/${run.recorded} frames (frame ${run.frames} did not finish)`;
  // TurboWarp regularly runs out of the recording's real-time budget; FastWarp stopping before the
  // end is an incomplete replay, not a pass.
  if (engine === 'bw' && run.frames < run.recorded) {
    return `${name} stopped at the time budget after ${run.frames}/${run.recorded} frames`;
  }
  return null;
}

function comparePair(tw, bw) {
  const problems = [runProblem('tw', tw), runProblem('bw', bw)].filter(Boolean);
  if (!tw || !bw) {
    return {
      compared: false, agreed: false, comparedThrough: null, reason: problems.join('; ') || 'missing run',
      furthest: undefined, scoreFrame: undefined, twMs: undefined, bwMs: undefined, ratio: null,
      agreedThrough: undefined, firstDiffFrame: null, detail: null, diffs: [], traceDiff: null, stepsDiff: null,
    };
  }
  const common = [...new Set([...Object.keys(tw.checkpoints ?? {}), ...Object.keys(bw.checkpoints ?? {})].map(Number))]
    .filter(f => f <= tw.frames && f <= bw.frames &&
      tw.states?.[f] !== undefined && bw.states?.[f] !== undefined)
    .sort((a, b) => a - b);
  const furthest = common.at(-1);
  let firstDiff = null, detail = null;
  const diffs = [];
  for (const f of common) {
    if (tw.states[f] !== bw.states[f]) {
      const d = (tw.stateTexts?.[f] && bw.stateTexts?.[f]) ? diffState(tw.stateTexts[f], bw.stateTexts[f]) : null;
      diffs.push({ frame: f, ...(d ?? {}) });
      if (firstDiff === null) {
        firstDiff = f;
        detail = d;
      }
    }
  }
  // The hat traces are the scheduling story next to the states: where they part ways is the
  // first frame one engine started a broadcast or input hat the other did not.
  let traceDiff = null;
  const tt = tw.trace ?? [], bt = bw.trace ?? [];
  if (tt.length || bt.length) {
    for (let i = 0; i < Math.max(tt.length, bt.length); i++) {
      if (tt[i] !== bt[i]) {
        traceDiff = {
          index: i,
          tw: tt.slice(Math.max(0, i - 2), i + 3),
          bw: bt.slice(Math.max(0, i - 2), i + 3),
        };
        break;
      }
    }
  }
  // Execution-order traces over the first frames: the step where they part ways names the
  // target whose thread one engine ran and the other did not (yet).
  let stepsDiff = null;
  const ts = tw.steps ?? [], bs = bw.steps ?? [];
  if (ts.length && bs.length) {
    // The pass counters of the two harnesses do not line up exactly; compare frame and target.
    const norm = s => s.replace(/^(\d+)\.\d+\./, '$1.');
    for (let i = 0; i < Math.max(ts.length, bs.length); i++) {
      if (norm(ts[i] ?? '') !== norm(bs[i] ?? '')) {
        stepsDiff = { index: i, tw: ts.slice(Math.max(0, i - 4), i + 5), bw: bs.slice(Math.max(0, i - 4), i + 5) };
        break;
      }
    }
  }
  const agreedThrough = firstDiff === null ? furthest : (common.filter(f => f < firstDiff).at(-1) ?? 0);
  // protocol: compare script time at the furthest checkpoint reached, only through the frames
  // whose states agreed (agreedThrough is the furthest when the whole state agreed).
  const scoreFrame = agreedThrough || furthest;
  const twMs = tw.checkpoints?.[scoreFrame], bwMs = bw.checkpoints?.[scoreFrame];
  const compared = furthest !== undefined;
  const agreed = problems.length === 0 && compared && firstDiff === null;
  let reason = problems.join('; ');
  if (!reason && firstDiff !== null) reason = `states differ at frame ${firstDiff}`;
  if (!reason && tw.frames < tw.recorded) {
    reason = `TurboWarp stopped at the time budget after ${tw.frames}/${tw.recorded} frames; compared through frame ${furthest ?? '-'}`;
  }
  if (!reason && !compared) reason = 'no common checkpoint compared';
  return {
    compared,
    agreed,
    comparedThrough: furthest ?? null,
    reason: reason || '-',
    furthest,
    scoreFrame,
    twMs, bwMs,
    ratio: twMs && bwMs ? round(twMs / bwMs, 3) : null,
    agreedThrough,
    firstDiffFrame: firstDiff,
    detail,
    diffs,
    traceDiff,
    stepsDiff,
  };
}

function medianOf(xs) {
  const v = xs.filter(x => typeof x === 'number' && Number.isFinite(x));
  return v.length ? median(v) : null;
}

function summarizeProject(project) {
  const pairs = project.pairs;
  const comp = pairs.filter(p => p.compared && p.agreed);
  const failedPairs = pairs.filter(p => !p.agreed);
  const runs = project.runs;
  const reasons = [];
  for (const p of pairs) if (p.reason && p.reason !== '-' && !reasons.includes(p.reason)) reasons.push(p.reason);
  for (const r of runs) {
    const problem = runProblem(r.engine, r);
    if (problem && !reasons.includes(problem)) reasons.push(problem);
  }
  if (!pairs.length) reasons.push('no pair was compared');
  return {
    twScriptMs: medianOf(pairs.map(p => p.twMs)),
    bwScriptMs: medianOf(pairs.map(p => p.bwMs)),
    ratio: medianOf(comp.map(p => p.ratio)),
    frames: { tw: runs.filter(r => r.engine === 'tw').map(r => r.frames), bw: runs.filter(r => r.engine === 'bw').map(r => r.frames) },
    comparedThrough: pairs.map(p => p.comparedThrough ?? null),
    agreed: pairs.length > 0 && pairs.every(p => p.compared && p.agreed),
    reason: reasons.length ? reasons.join(' | ') : '-',
    firstDiffFrame: failedPairs.find(p => p.firstDiffFrame != null)?.firstDiffFrame ?? null,
    detail: failedPairs.find(p => p.firstDiffFrame != null)?.detail ?? null,
    drifted: { tw: medianOf(runs.filter(r => r.engine === 'tw').map(r => r.drifted)), bw: medianOf(runs.filter(r => r.engine === 'bw').map(r => r.drifted)) },
  };
}

function projectFailed(project) {
  const s = project.summary;
  if (!s.agreed) return true;
  return project.runs.some(r => r.cut || r.error || r.errors?.length || (r.engine === 'bw' && r.frames < r.recorded));
}

async function main() {
  const { opt, pos } = parse();
  const engines = opt.engine === 'both' || !opt.engine ? ['tw', 'bw'] : [opt.engine];
  if (opt.native) engines.push('native');
  const reps = +(opt.reps ?? 1);
  let entries;
  if (opt.manifest) {
    entries = JSON.parse(readFileSync(opt.manifest, 'utf8'));
    if (!Array.isArray(entries)) entries = entries.projects ?? entries.jobs ?? [];
  } else {
    const ids = (opt.ids ?? opt.id ?? '').split(/[,\s]+/).filter(Boolean);
    if (!ids.length) throw new Error('give --manifest or --id/--ids');
    entries = ids.map(id => ({ id }));
  }
  const wanted = (opt.ids ?? pos.join(',')).split(/[,\s]+/).filter(Boolean);
  if (wanted.length) entries = entries.filter(e => wanted.includes(String(e.id)));
  if (opt.id && !opt.manifest) entries = entries.filter(e => String(e.id) === String(opt.id));
  if (!entries.length) throw new Error('no projects selected');
  const corpusRoot = opt['corpus-root'] ?? 'replay';
  const recordDir = opt.recordings ?? '.';

  const out = { options: { engines, reps, draw: !!opt.draw, lateMs: LATE_MS, recordedAt: new Date().toISOString() }, projects: {} };
  for (const entry of entries) {
    const recPath = resolve(entry.recording ?? opt.recording ?? `${recordDir}/${entry.id}.json`);
    const recording = JSON.parse(readFileSync(recPath, 'utf8'));
    if (entry.frames) recording.frames = Math.min(recording.frames, entry.frames);
    const recordingMs = Math.round(recording.frames * 1000 / (recording.framerate || 30));
    const budget = +(entry.budgetMs ?? opt.budget ?? recordingMs);
    const corpusId = `${corpusRoot}/${entry.project ?? entry.id}`;
    const project = out.projects[String(entry.id)] = {
      id: String(entry.id), title: entry.title ?? null, corpusId, recording: recPath,
      recordingMs, budgetMs: budget, runs: [], pairs: [], native: opt.native ? [] : undefined,
    };
    for (let rep = 0; rep < reps; rep++) {
      // Alternate which engine goes first. Fresh browser and page for every replay.
      const order = rep % 2 ? [...engines].reverse() : [...engines];
      const byEngine = {};
      for (const engine of order) {
        const how = { budget, draw: !!opt.draw, corpusId, maxFrames: +(opt.frames || 0) };
        const r = engine === 'native' ? await runNative(resolve(opt.native), entry, recording, how) : await runOnce(engine, entry, recording, how);
        byEngine[engine] = r;
        // Keep state texts out of the saved results; only the pair comparison needs them.
        // Frame-capped diagnostic runs keep them: their whole point is reading the difference.
        const { stateTexts, ...slim } = r;
        project.runs.push(opt.frames ? r : slim);
        console.error(`${entry.id} rep${rep + 1} ${engine}: ${r.error ? 'ERROR ' + r.error : (r.cut ? 'CUT ' : '') + `frames ${r.frames}/${r.recorded} script ${ms(r.scriptMs)} draw ${ms(r.drawMs)} frame ${ms(r.frameMs)} drift ${r.drifted} hash ${r.states?.[r.frames] ?? '?'}`}`);
      }
      if (byEngine.native) project.native.push(comparePair(byEngine[engines[0]], byEngine.native));
      if (byEngine.tw && byEngine.bw) {
        const pair = { rep: rep + 1, ...comparePair(byEngine.tw, byEngine.bw) };
        project.pairs.push(pair);
        console.error(`  pair rep${rep + 1}: compare@${pair.furthest} tw=${pair.twMs} bw=${pair.bwMs} x${pair.ratio} agreed=${pair.agreed}${pair.firstDiffFrame != null ? ' firstDiff=' + pair.firstDiffFrame + ' ' + JSON.stringify(pair.detail) : ''}`);
      }
    }
    if (opt.native) {
      const runs = project.runs.filter(r => r.engine === 'native');
      project.native = {
        engine: engines[0], ratio: medianOf(project.native.map(p => p.ratio)),
        scoreFrame: project.native[0]?.scoreFrame ?? null, theirMs: medianOf(project.native.map(p => p.twMs)), ms: medianOf(project.native.map(p => p.bwMs)),
        firstDiffFrame: project.native.find(p => p.firstDiffFrame != null)?.firstDiffFrame ?? null, detail: project.native.find(p => p.firstDiffFrame != null)?.detail ?? null,
        frames: runs.map(r => r.frames ?? null), recorded: recording.frames, drifted: medianOf(runs.map(r => r.drifted)), error: runs.find(r => r.error)?.error ?? null, cut: runs.some(r => r.cut), log: runs[0]?.log,
      };
    }
    project.summary = summarizeProject(project);
  }
  const outFile = opt.out ?? 'out/replay/replay.json';
  mkdirSync(dirname(resolve(outFile)), { recursive: true });
  // The whole states served the comparison. Written out, those of a project with long lists fill gigabytes.
  writeFileSync(resolve(outFile), JSON.stringify(out, (key, value) => key === 'stateTexts' ? undefined : value, 1));
  console.log('project\tTW ms\tFastWarp ms\tTW/FW\tstate agreed\treason\tcompared through\tfirst differing frame / field\tframes TW / FW');
  for (const p of Object.values(out.projects)) {
    const s = p.summary;
    const through = (s.comparedThrough ?? []).map(x => x ?? '-').join('/');
    console.log([p.id, s.twScriptMs ?? '-', s.bwScriptMs ?? '-', s.ratio ?? '-', s.agreed ? 'yes' : 'NO',
      s.reason ?? '-', through || '-',
      s.firstDiffFrame != null ? `${s.firstDiffFrame} ${s.detail?.target ?? ''} ${s.detail?.field ?? ''}` : '-',
      `${s.frames.tw.join('/')} | ${s.frames.bw.join('/')}`].join('\t'));
  }
  if (opt.native) {
    console.log(`\n| project | ${engines[0]} / native | ${engines[0]} ms | native ms | at frame | reached | first other state | drifted |\n| --- | ---: | ---: | ---: | ---: | --- | --- | ---: |`);
    for (const { id, title, native: n } of Object.values(out.projects)) {
      // The two values as well where they are numbers: a text may be the author's.
      const number = v => /(?:^|[=:])(-?[\d.]+(?:e[+-]?\d+)?|true|false|-?Infinity|NaN)$/.exec(v ?? '')?.[1], values = [number(n.detail?.tw), number(n.detail?.bw)];
      const other = n.error ? `ERROR ${n.error}` : n.firstDiffFrame === null ? '' : `${n.firstDiffFrame}: ${n.detail?.target ?? ''} ${n.detail?.field ?? ''}${values.every(v => v !== undefined) ? ` ${values.join(' / ')}` : ''}`;
      console.log(`| ${id} ${(title ?? '').replaceAll('|', '/')} | ${n.ratio ?? '-'} | ${n.theirMs ?? '-'} | ${n.ms ?? '-'} | ${n.scoreFrame ?? '-'} | ${n.frames.join(' ')} of ${n.recorded}${n.cut ? ' cut' : ''} | ${other.replaceAll('|', '/').slice(0, 160)} | ${n.drifted ?? '-'} |`);
    }
  }
  // With --native the table above is the result.
  const failed = opt.native ? [] : Object.values(out.projects).filter(projectFailed);
  if (failed.length) {
    console.error(`replay failed: ${failed.map(p => `${p.id} (${p.summary.reason})`).join('; ')}`);
    process.exitCode = 1;
  }
  console.log(`wrote ${outFile}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
export { comparePair, diffState, summarizeProject, projectFailed };
