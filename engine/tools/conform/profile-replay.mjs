// CPU-profiles a recorded play in FastWarp's engine in CI. The project itself is read only inside
// the job; the report keeps script/procedure identities as numbers and generic opcode histograms.
//
// usage: node tools/conform/profile-replay.mjs --manifest jobs.json --recordings DIR --ids a,b
//          [--corpus-root replay] [--early-end 20] [--steady-start 40] [--steady-end 100]
//          [--out out/profile-replay.json] [--profile-load]
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve, basename } from 'node:path';
import { serve } from '../ref/server.mjs';
import { launch, pagePath } from './common.mjs';

const HAT_OPS = new Set([
  'event_whenflagclicked', 'event_whenkeypressed', 'event_whenbroadcastreceived',
  'control_start_as_clone', 'event_whenthisspriteclicked', 'event_whenstageclicked',
  'event_whenbackdropswitchesto', 'event_whengreaterthan', 'videoSensing_whenMotionGreaterThan',
]);
const FIXED_GENERATED = new Set(['start', 'run', 'mod', 'stuck', 'more', 'send', 'busy', 'threads', 'num', 'eq', 'canon', 'digit', 'lt', 'gt']);
const IGNORE = new Set(['(idle)', '(program)', '(root)']);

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

const round = (x, n = 3) => +(x ?? 0).toFixed(n);
const shortOpcode = op => String(op || '?')
  .replace(/^(control|data|operator|looks|motion|sensing|sound|event|pen|videoSensing|procedures)_/, '');

function inputBlockIds(input) {
  if (!Array.isArray(input)) return [];
  return [input[1], input[2]].filter(x => typeof x === 'string');
}

// Counts every opcode reachable from a stack, including expressions and nested substacks. The
// result is deliberately generic: no field, input, variable, list, costume or procedure text.
function opcodeHistogram(blocks, start) {
  const counts = {}, seen = new Set();
  const visit = id => {
    if (!id || seen.has(id)) return;
    const block = blocks[id];
    if (!block || typeof block !== 'object' || Array.isArray(block)) return;
    seen.add(id);
    const op = shortOpcode(block.opcode);
    counts[op] = (counts[op] ?? 0) + 1;
    for (const input of Object.values(block.inputs || {})) {
      for (const child of inputBlockIds(input)) visit(child);
    }
    visit(block.next);
  };
  visit(start);
  return counts;
}

function sortedOps(counts) {
  return Object.fromEntries(Object.entries(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 30));
}

function blocksOf(target) {
  const blocks = target?.blocks ?? {};
  return Array.isArray(blocks) ? Object.fromEntries(blocks.map((b, i) => [String(i), b])) : blocks;
}

// The compiler writes the first 60 ASCII bytes of a procedure's proccode into the wasm name
// section. Reproduce that key here, but report only an assigned P<number> and opcode histogram.
function compilerKey(text) {
  const bytes = [...Buffer.from(String(text ?? ''), 'utf8')].map(b => b >= 32 && b < 127 ? b : 63);
  return Buffer.from(bytes.slice(0, 60)).toString('utf8');
}

function projectMaps(project) {
  const scripts = [], procedures = new Map();
  let procedureCount = 0;
  (project.targets ?? []).forEach((target, targetIndex) => {
    const blocks = blocksOf(target);
    for (const [id, block] of Object.entries(blocks)) {
      if (!block || typeof block !== 'object') continue;
      if (HAT_OPS.has(block.opcode)) {
        scripts.push({ target: targetIndex, hat: shortOpcode(block.opcode), ops: sortedOps(opcodeHistogram(blocks, block.next)) });
      }
      if (block.opcode === 'procedures_definition') {
        const protoId = inputBlockIds(block.inputs?.custom_block)[0];
        const proto = blocks[protoId];
        const code = proto?.mutation?.proccode;
        if (code === undefined) continue;
        const key = compilerKey(code);
        if (!procedures.has(key)) {
          procedureCount++;
          procedures.set(key, {
            label: `P${procedureCount}`, target: targetIndex,
            args: (String(code).match(/%[sb]/g) ?? []).length,
            ops: sortedOps(opcodeHistogram(blocks, block.next)),
          });
        }
      }
    }
  });
  return { scripts, procedures };
}

const cleanWasmName = name => String(name || '(anonymous)')
  .replace(/^blood\$bwrt_bwrt\./, '')
  .replace(/^blood\$bwc_bwc\./, 'bwc.')
  .replace(/\$[0-9a-f]{32}\S*/g, '');

function locationOf(frame) {
  const url = frame.url || '';
  if (!url) return '';
  const file = basename(url.split('?')[0]);
  return `${file}:${frame.lineNumber + 1}`;
}

function makeSanitizer(maps) {
  const procLabels = new Map();
  let anonymousProc = 0;
  const generatedKind = raw => {
    const name = cleanWasmName(raw);
    if (/^script \d+$/.test(name)) return { generated: true, label: name };
    if (FIXED_GENERATED.has(name)) return { generated: true, label: `generated ${name}` };
    const proc = maps.procedures.get(name);
    if (proc) return { generated: true, label: proc.label };
    return null;
  };
  return { generatedKind, procLabels, anonymousProc };
}

function analyzeProfile(profile, maps, frames) {
  const nodes = new Map((profile.nodes ?? []).map(n => [n.id, n]));
  const parent = new Map();
  for (const node of profile.nodes ?? []) for (const child of node.children ?? []) parent.set(child, node.id);
  const sanitizer = makeSanitizer(maps);
  const categories = {}, functions = {}, owners = {}, ownersByCategory = {}, paths = {};
  let total = 0, sampled = 0;

  const describe = frame => {
    const raw = frame.functionName || '(anonymous)';
    const name = cleanWasmName(raw);
    if (name === 'run' && /replay-page/.test(frame.url)) return {category:'harness', name:'Replay.run'};
    const generated = sanitizer.generatedKind(raw);
    if (generated) return { category: 'generated', name: generated.label, generated };
    if (/^rt_/.test(name)) return { category: 'runtime', name };
    if (/^bwc\.|^blood\$bwc/.test(raw)) return { category: 'compile', name };
    if (name === '(garbage collector)') return { category: 'gc', name };
    if (IGNORE.has(name)) return { category: 'ignore', name };
    const url = frame.url || '';
    if (/web\/render\//.test(url)) return { category: 'draw', name: `${name} ${locationOf(frame)}` };
    if (/web\/host\//.test(url)) return { category: 'host', name: `${name} ${locationOf(frame)}` };
    if (/web\/index\.html/.test(url) || /tools\/conform\/replay-page/.test(url)) return { category: 'harness', name: `${name} ${locationOf(frame)}` };
    if (/^wasm:/.test(url) || /^wasm-function/.test(raw) || !raw) return { category: 'wasm-other', name: 'wasm-other' };
    return { category: url ? 'host' : 'browser', name: `${name} ${locationOf(frame)}`.trim() };
  };

  const ownerOf = id => {
    for (let q = id, depth = 0; q && depth < 80; q = parent.get(q), depth++) {
      const frame = nodes.get(q)?.callFrame;
      if (!frame) continue;
      const generated = sanitizer.generatedKind(frame.functionName || '');
      if (generated && (/^script \d+$/.test(generated.label) || /^P\d+$/.test(generated.label))) return generated.label;
    }
    return null;
  };

  const pathOf = id => {
    const parts = [];
    for (let q = id, depth = 0; q && depth < 16 && parts.length < 5; q = parent.get(q), depth++) {
      const frame = nodes.get(q)?.callFrame;
      if (!frame) continue;
      const d = describe(frame);
      if (d.category === 'ignore') continue;
      const label = `${d.name} [${d.category}]`;
      if (parts[parts.length - 1] !== label) parts.push(label);
      if (d.category === 'generated' && parts.length > 1) break;
    }
    return parts.join(' <- ');
  };

  (profile.samples ?? []).forEach((id, i) => {
    const node = nodes.get(id);
    if (!node) return;
    const ms = (profile.timeDeltas?.[i] ?? 0) / 1000;
    const d = describe(node.callFrame);
    if (d.category === 'ignore') return;
    sampled += ms;
    total += ms;
    categories[d.category] = (categories[d.category] ?? 0) + ms;
    functions[d.name] = (functions[d.name] ?? 0) + ms;
    if (d.category !== 'browser' && d.category !== 'wasm-other') {
      const key = d.category + ' | ' + d.name;
      paths[key] = (paths[key] || 0) + ms;
    }
    const owner = ownerOf(id);
    if (owner) {
      owners[owner] = (owners[owner] ?? 0) + ms;
      const key = `${owner} / ${d.category}`;
      ownersByCategory[key] = (ownersByCategory[key] ?? 0) + ms;
    }
    if (d.category === 'browser' || d.category === 'wasm-other') {
      const path = pathOf(id);
      if (path) paths[path] = (paths[path] ?? 0) + ms;
    }
  });

  const top = (obj, n = 30) => Object.entries(obj).sort((a, b) => b[1] - a[1]).slice(0, n)
    .map(([name, ms]) => ({ name, ms: round(ms), pct: total ? round(ms / total * 100, 1) : 0 }));
  return {
    frames,
    sampledMs: round(sampled),
    categories: Object.fromEntries(Object.entries(categories).sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, round(v)])),
    functions: top(functions, 10000),
    owners: top(owners),
    ownersByCategory: top(ownersByCategory, 40),
    paths: top(paths, 10000),
  };
}

const withTimeout = (promise, ms, label) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
  promise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
});

async function startProfiler(cdp) {
  await cdp.send('Profiler.enable');
  await cdp.send('Profiler.setSamplingInterval', { interval: 100 });
  await cdp.send('Profiler.start');
}
async function stopProfiler(cdp) {
  const { profile } = await cdp.send('Profiler.stop');
  return profile;
}

function frameTracker(page) {
  let frame = -1;
  const waiting = [];
  page.on('console', message => {
    const text = message.text();
    if (!text.startsWith('[REPLAY] frame ')) return;
    const n = +text.split(' ')[2];
    if (!Number.isFinite(n)) return;
    frame = n;
    for (let i = waiting.length - 1; i >= 0; i--) {
      if (frame >= waiting[i].frame) {
        waiting[i].resolve(frame);
        waiting.splice(i, 1);
      }
    }
  });
  return {
    waitFor(target, done) {
      if (frame >= target) return Promise.resolve(frame);
      return new Promise(resolve => {
        const item = { frame: target, resolve };
        waiting.push(item);
        done.then(() => {
          const at = waiting.indexOf(item);
          if (at >= 0) {
            waiting.splice(at, 1);
            resolve(-1);
          }
        });
      });
    },
  };
}

async function profileOne(entry, recording, corpusId, opt) {
  const server = await serve();
  const browser = await launch();
  const page = await browser.newPage({ viewport: { width: 480, height: 360 } });
  page.setDefaultTimeout(120_000);
  const errors = [];
  page.on('pageerror', e => errors.push(String(e).slice(0, 500)));
  const result = { id: String(entry.id), errors };
  try {
    let release;
    const gate = new Promise(resolve => release = resolve);
    await page.exposeFunction('holdProfile', () => gate);
    if (opt.count) await page.addInitScript(() => { window.importCounts = {}; });
    await page.goto(`http://127.0.0.1:${server.address().port}/${pagePath('bw')}`);
    await page.addScriptTag({ url: `http://127.0.0.1:${server.address().port}/tools/conform/replay-page.js` });
    await page.evaluate(() => {
      const stats = window.__fwPixelStats = { getImageDataCalls: 0, getImageDataPixels: 0, getImageDataCanvases: 0, readPixelsCalls: 0, readPixelsPixels: 0 };
      const canvases = new Set();
      const getImageData = CanvasRenderingContext2D.prototype.getImageData;
      CanvasRenderingContext2D.prototype.getImageData = function (x, y, w, h, ...rest) {
        stats.getImageDataCalls++;
        stats.getImageDataPixels += w * h;
        canvases.add(this.canvas);
        stats.getImageDataCanvases = canvases.size;
        return getImageData.call(this, x, y, w, h, ...rest);
      };
      const readPixels = WebGL2RenderingContext.prototype.readPixels;
      WebGL2RenderingContext.prototype.readPixels = function (x, y, w, h, ...rest) {
        stats.readPixelsCalls++;
        stats.readPixelsPixels += w * h;
        return readPixels.call(this, x, y, w, h, ...rest);
      };
    });

    // Read project.json in the job only to turn wasm names into generic opcode histograms.
    // It is neither printed nor copied into the report.
    const projectJson = JSON.parse(readFileSync(resolve('corpus', corpusId, 'project.json'), 'utf8'));
    const maps = projectMaps(projectJson);

    const cdp = await page.context().newCDPSession(page);
    const profileLoad = ['1', 'true', 'yes'].includes(String(opt['profile-load'] ?? '').toLowerCase());
    if (profileLoad) await startProfiler(cdp);
    console.error(`${entry.id}: loading`);
    const loadTimeout = +(opt['load-timeout'] ?? 180_000);
    let loadInfo, loadProfile = { nodes: [], samples: [], timeDeltas: [] };
    try {
      loadInfo = await withTimeout(page.evaluate(async id => {
        Replay.install();
        return ref.load(id, { virtual: false, seed: 1 });
      }, corpusId), loadTimeout, 'project load');
      if (profileLoad) loadProfile = await stopProfiler(cdp);
    } catch (error) {
      if (profileLoad) {
        const partial = await withTimeout(stopProfiler(cdp), 10_000, 'load profiler stop').catch(() => null);
        if (partial) result.windows = { load: analyzeProfile(partial, maps, 0), partialLoad: true };
      }
      throw error;
    }
    console.error(`${entry.id}: loaded compile ${Math.round(loadInfo.compile ?? 0)} ms, assets ${Math.round(loadInfo.assets ?? 0)} ms`);

    await page.evaluate(([rec]) => Replay.prepare('bw', rec, { withDrawing: false }), [recording]);

    const total = Math.min(recording.frames, recording.passes.length);
    const earlyEnd = Math.min(+(opt['early-end'] ?? 20), total);
    const steadyStart = Math.min(+(opt['steady-start'] ?? 40), total);
    const steadyEnd = Math.min(+(opt['steady-end'] ?? 100), total);
    const steadyTrailingMs = +(opt['steady-trailing'] ?? 0);
    const budgetMs = +(opt.budget ?? Math.max(10_000, Math.round(total * 1000 / (recording.framerate || 30)) + 8_000));
    const tracker = frameTracker(page);
    console.error(`${entry.id}: replaying`);
    await startProfiler(cdp);
    const done = page.evaluate(([rec, id, budget]) => Replay.run(rec, { id, budgetMs: budget, withDrawing: false, withStates: false }), [recording, entry.id, budgetMs])
      .catch(error => ({ error: String(error && error.message || error).slice(0, 800) }));

    const waitForFrame = async target => {
      try {
        return await withTimeout(tracker.waitFor(target, done), budgetMs + 5_000, `frame ${target}`);
      } catch (_) {
        return -1;
      }
    };
    const earlyStopped = await waitForFrame(earlyEnd);
    const earlyProfile = await stopProfiler(cdp);

    let steadyProfile = null;
    if (earlyStopped >= 0 && steadyEnd > steadyStart) {
      const began = await waitForFrame(steadyStart);
      if (began >= 0) {
        await startProfiler(cdp);
        release();
        await waitForFrame(steadyEnd);
        if (steadyTrailingMs > 0) await new Promise(resolve => setTimeout(resolve, steadyTrailingMs));
        steadyProfile = await stopProfiler(cdp);
      }
    }
    // A single long frame can keep Replay.run alive beyond its own frame budget. Keep the
    // profiles already collected instead of throwing the whole measurement away.
    let run, runError = null;
    try {
      run = await withTimeout(done, budgetMs + 10_000, 'replay');
    } catch (error) {
      runError = String(error && error.message || error).slice(0, 800);
      run = { error: runError, frames: 0, recorded: total };
      if (!steadyProfile) {
        const partial = await withTimeout(stopProfiler(cdp), 10_000, 'replay profiler stop').catch(() => null);
        if (partial) steadyProfile = partial;
      }
    }
    result.counts = await page.evaluate(() => window.importCounts);
    result.pixelStats = await withTimeout(page.evaluate(() => window.__fwPixelStats), 3_000, 'pixel statistics').catch(() => null);
    console.error(`${entry.id}: replay finished ${run.frames ?? 0}/${total} frames${runError ? ` (${runError})` : ''}`);

    const procedures = {};
    for (const proc of maps.procedures.values()) procedures[proc.label] = { target: proc.target, args: proc.args, ops: proc.ops };
    result.loadTiming = {
      fetchMs: round(loadInfo.fetch_ms ?? loadInfo.fetch),
      compileMs: round(loadInfo.compile),
      instantiateMs: round(loadInfo.instantiate),
      assetsMs: round(loadInfo.assets),
      loadMs: round(loadInfo.load_ms),
    };
    result.run = {
      frames: run.frames ?? 0, recorded: run.recorded ?? total,
      scriptMs: round(run.scriptMs), drawMs: round(run.drawMs), frameMs: round(run.frameMs),
      cut: !!run.cut, error: run.error ?? null,
      checkpoints: Object.fromEntries(Object.entries(run.checkpoints ?? {}).map(([k, v]) => [k, round(v)])),
    };
    result.windows = {
      load: analyzeProfile(loadProfile, maps, 0),
      early: analyzeProfile(earlyProfile, maps, earlyEnd),
      steady: steadyProfile ? analyzeProfile(steadyProfile, maps, Math.max(0, steadyEnd - steadyStart)) : null,
    };
    result.frameWindows = { early: [0, earlyEnd], steady: steadyProfile ? [steadyStart, steadyEnd] : null };
    result.scripts = maps.scripts.map((s, i) => ({ script: i, target: s.target, hat: s.hat, ops: s.ops }));
    result.procedures = procedures;
  } catch (error) {
    result.error = String(error && error.message || error).slice(0, 1000);
  } finally {
    await Promise.race([browser.close().catch(() => {}), new Promise(resolve => setTimeout(resolve, 5_000))]);
    server.close();
  }
  return result;
}

async function main() {
  const { opt, pos } = parse();
  let entries;
  if (opt.manifest) {
    entries = JSON.parse(readFileSync(opt.manifest, 'utf8'));
    if (!Array.isArray(entries)) entries = entries.projects ?? entries.jobs ?? [];
  } else {
    entries = (opt.ids ?? pos.join(',')).split(/[,\s]+/).filter(Boolean).map(id => ({ id }));
  }
  const wanted = (opt.ids ?? pos.join(',')).split(/[,\s]+/).filter(Boolean);
  if (wanted.length) entries = entries.filter(e => wanted.includes(String(e.id)));
  if (!entries.length) throw new Error('no projects selected');
  const corpusRoot = opt['corpus-root'] ?? 'replay';
  const recordDir = opt.recordings ?? '.';
  const out = { options: { recordedAt: new Date().toISOString() }, projects: {} };
  for (const entry of entries) {
    const recording = JSON.parse(readFileSync(resolve(entry.recording ?? opt.recording ?? `${recordDir}/${entry.id}.json`), 'utf8'));
    if (entry.frames) recording.frames = Math.min(recording.frames, entry.frames);
    const corpusId = `${corpusRoot}/${entry.project ?? entry.id}`;
    console.error(`${entry.id}: profiling`);
    out.projects[String(entry.id)] = await profileOne(entry, recording, corpusId, opt);
    const p = out.projects[String(entry.id)];
    process.env.NO_INLINE = '1';
    p.noInline = (await profileOne(entry, recording, corpusId, opt)).windows?.steady;
    delete process.env.NO_INLINE;
    console.error(`${entry.id}: run frames ${p.run?.frames}/${p.run?.recorded} script ${p.run?.scriptMs}ms; steady ${p.windows?.steady?.sampledMs ?? '-'}ms`);
    const partial = opt.out ?? 'out/profile-replay.json';
    mkdirSync(dirname(resolve(partial)), { recursive: true });
    writeFileSync(resolve(partial), JSON.stringify(out, null, 1));
  }
  const outFile = opt.out ?? 'out/profile-replay.json';
  mkdirSync(dirname(resolve(outFile)), { recursive: true });
  writeFileSync(resolve(outFile), JSON.stringify(out, null, 1));
  console.log(JSON.stringify({ projects: Object.keys(out.projects), out: outFile }));
}

await main();
