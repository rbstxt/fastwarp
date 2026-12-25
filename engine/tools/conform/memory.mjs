// Memory of a project in FastWarp's player page and in TurboWarp's, after loading and after a
// recorded play of some seconds. Real projects are fetched separately (fetch-replay.mjs) and are
// never committed or uploaded: only numbers go into the result JSON.
//
// usage: node tools/conform/memory.mjs --manifest jobs.json --recordings DIR --ids a,b
//          [--reps 3] [--seconds 60] [--corpus-root replay] [--out out/memory.json]
//        node tools/conform/memory.mjs --summary RESULT.json...
//
// Per run a fresh browser is started, so the renderer and GPU processes are new. RSS comes from
// /proc (Linux), the JS heap from CDP after a forced collection, textures from wrapped GL calls.
import {readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, readdirSync, existsSync, statSync, realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {chromium, chromeExe} from './common.mjs';

const MB = 1024 * 1024;
const median = xs => {
  const v = xs.filter(x => typeof x === 'number' && Number.isFinite(x));
  if (!v.length) return null;
  const s = [...v].sort((a, b) => a - b);
  return s[s.length >> 1];
};
const round = (x, n = 2) => x == null ? null : +x.toFixed(n);
const mb = x => x == null ? '-' : (x / MB).toFixed(1);

// ---- process memory -------------------------------------------------------------------------

const readProc = () => {
  if (!existsSync('/proc')) return null;
  const out = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    let cmd, status;
    try {
      cmd = readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0').join(' ');
      status = readFileSync(`/proc/${name}/status`, 'utf8');
    } catch (_) { continue; }
    out.push({
      pid: +name,
      ppid: +(/PPid:\s+(\d+)/.exec(status)?.[1] || 0),
      rss: +(/VmRSS:\s+(\d+)/.exec(status)?.[1] || 0) * 1024,
      cmd
    });
  }
  return out;
};

// All processes of the browser whose --user-data-dir is `dir`, by kind.
const browserMemory = dir => {
  const all = readProc();
  if (!all) return null;
  const main = all.find(p => p.cmd.includes(dir) && !/--type=/.test(p.cmd));
  if (!main) return null;
  const kids = new Map();
  for (const p of all) {
    if (!kids.has(p.ppid)) kids.set(p.ppid, []);
    kids.get(p.ppid).push(p);
  }
  const tree = [];
  for (const stack = [main]; stack.length;) {
    const p = stack.pop();
    tree.push(p);
    for (const k of kids.get(p.pid) || []) stack.push(k);
  }
  const by = {renderer: 0, gpu: 0, browser: 0, other: 0};
  for (const p of tree) {
    const type = /--type=([a-z-]+)/.exec(p.cmd)?.[1];
    const kind = !type ? 'browser' : type === 'gpu-process' ? 'gpu' : type === 'renderer' ? 'renderer' : 'other';
    by[kind] += p.rss;
  }
  return {...by, total: tree.reduce((sum, p) => sum + p.rss, 0), processes: tree.length};
};

// ---- GL calls, to count live textures and their bytes ---------------------------------------

const GL_INIT = `(() => {
  const proto = window.WebGL2RenderingContext && WebGL2RenderingContext.prototype;
  if (!proto) return;
  const live = new Map();
  const st = window.__glMem = {live, created: 0, deleted: 0};
  const FORMAT_BYTES = {6408: 4, 6407: 3, 6409: 2, 6406: 1, 6403: 1, 33321: 1, 33329: 1, 32856: 4, 34842: 8, 34843: 12, 34836: 4, 34837: 8, 35898: 4};
  const bytesFor = (format, w, h) => w * h * (FORMAT_BYTES[format] || 4);
  const dims = source => {
    if (!source) return [0, 0];
    if (typeof source.videoWidth === 'number' && source.videoWidth) return [source.videoWidth, source.videoHeight];
    if (typeof source.naturalWidth === 'number' && source.naturalWidth) return [source.naturalWidth, source.naturalHeight];
    if (typeof source.width === 'number' && typeof source.height === 'number') return [source.width, source.height];
    return [0, 0];
  };
  const entryOf = tex => {
    if (!tex) return null;
    let e = live.get(tex);
    if (!e) { e = {w: 0, h: 0, bytes: 0}; live.set(tex, e); }
    return e;
  };
  const grow = (tex, w, h, bytes) => {
    const e = entryOf(tex);
    if (!e) return;
    if (w > e.w) e.w = w;
    if (h > e.h) e.h = h;
    const next = Math.max(e.bytes, bytes);
    e.bytes = next;
  };
  const wrap = (name, fn) => {
    const orig = proto[name];
    if (!orig) return;
    proto[name] = function (...args) { return fn(orig, this, args); };
  };
  wrap('createTexture', (orig, gl, args) => { const t = orig.apply(gl, args); if (t) { st.created++; entryOf(t); } return t; });
  wrap('deleteTexture', (orig, gl, args) => {
    const t = args[0], e = t && live.get(t);
    if (e) { live.delete(t); st.deleted++; }
    return orig.apply(gl, args);
  });
  wrap('texImage2D', (orig, gl, args) => {
    const t = gl.getParameter(gl.TEXTURE_BINDING_2D);
    if (args.length >= 9) grow(t, +args[3] || 0, +args[4] || 0, bytesFor(args[2], +args[3] || 0, +args[4] || 0));
    else if (args.length === 6) { const [w, h] = dims(args[5]); grow(t, w, h, bytesFor(args[2], w, h)); }
    return orig.apply(gl, args);
  });
  wrap('texStorage2D', (orig, gl, args) => {
    const t = gl.getParameter(gl.TEXTURE_BINDING_2D);
    grow(t, +args[3] || 0, +args[4] || 0, bytesFor(args[2], +args[3] || 0, +args[4] || 0));
    return orig.apply(gl, args);
  });
  wrap('texSubImage2D', (orig, gl, args) => {
    const t = gl.getParameter(gl.TEXTURE_BINDING_2D);
    const e = t && live.get(t);
    if (e && args.length >= 9) {
      const x = +args[2] || 0, y = +args[3] || 0, w = +args[4] || 0, h = +args[5] || 0;
      if (x + w > e.w || y + h > e.h) grow(t, x + w, y + h, bytesFor(args[6], x + w, y + h));
    }
    return orig.apply(gl, args);
  });
})();`;

// ---- one engine, one run --------------------------------------------------------------------

const launchArgs = () => {
  const mac = process.platform === 'darwin';
  const angle = process.env.SOFT ? '' : process.env.ANGLE ?? (mac ? 'metal' : '');
  const soft = !angle;
  return ['--autoplay-policy=no-user-gesture-required', '--ignore-gpu-blocklist',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
    ...(!soft ? [`--use-angle=${angle}`, '--enable-gpu', ...(angle === 'vulkan' ? ['--enable-features=Vulkan', '--disable-vulkan-surface'] : [])]
      : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'])];
};

const contentType = name => /\.json$/.test(name) ? 'application/json' : /\.(svg)$/.test(name) ? 'image/svg+xml' : 'application/octet-stream';

async function runOnce(engine, entry, recording, {seconds, corpusId, corpusDir}) {
  const userDataDir = realpathSync(mkdtempSync(join(tmpdir(), 'bw-mem-')));
  const context = await chromium.launchPersistentContext(userDataDir, {
    executablePath: chromeExe(),
    args: launchArgs(),
    viewport: engine === 'bw' ? {width: 560, height: 490} : {width: 480, height: 360},
    deviceScaleFactor: 1
  });
  const result = {engine, rep: null, seconds, errors: [], load: null, play: null, playFrames: 0};
  let page;
  try {
    page = context.pages()[0] || await context.newPage();
    page.setDefaultTimeout(180_000);
    page.on('pageerror', e => result.errors.push(String(e).slice(0, 400)));
    await context.addInitScript(GL_INIT);
    if (engine === 'bw') {
      const projectBytes = readFileSync(join(corpusDir, 'project.json'));
      await page.route('**/api/project/**', route => route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({title: entry.title || 'project', author: '', token: '0', modified: 'memory-bench'})
      }));
      await page.route('**/projects.scratch.mit.edu/**', route => route.fulfill({status: 200, contentType: 'application/json', body: projectBytes}));
      await page.route('**/assets.scratch.mit.edu/internalapi/asset/**', route => {
        const url = new URL(route.request().url());
        const name = decodeURIComponent(url.pathname.split('/asset/')[1] || '').replace(/\/get\/?$/, '');
        const file = join(corpusDir, 'assets', name);
        if (!existsSync(file)) return route.fulfill({status: 404, body: 'missing'});
        return route.fulfill({status: 200, contentType: contentType(name), body: readFileSync(file)});
      });
    }
    const cdp = await context.newCDPSession(page);
    await cdp.send('HeapProfiler.enable');
    await cdp.send('Runtime.enable');
    const port = entry.port;
    const pageUrl = engine === 'bw'
      ? `http://127.0.0.1:${port}/web/index.html?id=${encodeURIComponent(entry.id)}`
      : `http://127.0.0.1:${port}/tools/ref/index.html`;
    await page.goto(pageUrl, {waitUntil: 'domcontentloaded'});
    await page.addScriptTag({url: `http://127.0.0.1:${port}/tools/conform/memory-page.js`});

    if (engine === 'bw') {
      await page.waitForSelector('.cover-start:not([hidden])', {timeout: 180_000});
      await page.evaluate(() => MemoryBench.settleBW(45_000));
    } else {
      await page.evaluate(id => ref.load(id, {virtual: false}), corpusId);
      await page.evaluate(() => MemoryBench.settleTW(45_000));
    }

    const measure = async () => {
      await page.evaluate(() => MemoryBench.finish());
      await new Promise(done => setTimeout(done, 300));
      const data = await page.evaluate(engine => MemoryBench.snapshot(engine), engine);
      await cdp.send('HeapProfiler.collectGarbage');
      await cdp.send('HeapProfiler.collectGarbage');
      const heap = await cdp.send('Runtime.getHeapUsage');
      data.heap = {used: heap.usedSize, total: heap.totalSize, embedder: heap.embedderHeapUsedSize, backing: heap.backingStorageSize};
      data.proc = browserMemory(userDataDir);
      return data;
    };

    result.load = await measure();
    if (engine === 'bw') await page.evaluate(rec => MemoryBench.driveBW(rec), recording);
    else await page.evaluate(rec => MemoryBench.driveTW(rec), recording);
    if (engine === 'bw') {
      await page.evaluate(() => MemoryBench.startBW());
      await page.click('.cover-start');
    } else {
      await page.evaluate(() => MemoryBench.startTW());
    }
    await new Promise(done => setTimeout(done, seconds * 1000));
    result.playFrames = await page.evaluate(engine => engine === 'bw' ? MemoryBench.stopBW() : MemoryBench.stopTW(), engine);
    result.play = await measure();
  } catch (error) {
    result.error = String(error && error.stack || error).slice(0, 1200);
  } finally {
    await Promise.race([context.close().catch(() => {}), new Promise(done => setTimeout(done, 10_000))]);
    try { rmSync(userDataDir, {recursive: true, force: true}); } catch (_) { /* best effort */ }
  }
  return result;
}

// ---- project statistics (numbers only) ------------------------------------------------------

const projectStats = dir => {
  const json = readFileSync(join(dir, 'project.json'));
  let p;
  try { p = JSON.parse(json); } catch (_) { return {jsonBytes: json.length}; }
  const assets = new Set();
  let costumes = 0, sounds = 0, targets = 0;
  for (const t of p.targets || []) {
    targets++;
    for (const c of [...(t.costumes || [])]) { costumes++; assets.add(c.md5ext || `${c.assetId}.${c.dataFormat}`); }
    for (const s of [...(t.sounds || [])]) { sounds++; assets.add(s.md5ext || `${s.assetId}.${s.dataFormat}`); }
  }
  let assetBytes = 0, svgBytes = 0, bitmapBytes = 0, soundBytes = 0, missing = 0;
  for (const name of assets) {
    const file = join(dir, 'assets', name);
    if (!existsSync(file)) { missing++; continue; }
    const size = statSync(file).size;
    assetBytes += size;
    if (/\.svg$/i.test(name)) svgBytes += size;
    else if (/\.(wav|mp3)$/i.test(name)) soundBytes += size;
    else bitmapBytes += size;
  }
  return {jsonBytes: json.length, targets, costumes, sounds, assets: assets.size, assetBytes, svgBytes, bitmapBytes, soundBytes, missing};
};

// ---- summary --------------------------------------------------------------------------------

const metricsOf = run => ({
  renderer: run.proc ? run.proc.renderer : null,
  gpu: run.proc ? run.proc.gpu : null,
  rw: run.proc ? run.proc.renderer + run.proc.gpu : null,
  browser: run.proc ? run.proc.browser : null,
  total: run.proc ? run.proc.total : null,
  heap: run.heap ? run.heap.used : null,
  wasm: run.wasmBytes,
  pictures: run.pictures ? run.pictures.bytes : null,
  picCount: run.pictures ? run.pictures.count : null,
  silhouettes: run.silhouettes,
  encoded: run.encodedBytes,
  text: run.textBytes,
  textures: run.textures ? run.textures.bytes : null,
  texCount: run.textures ? run.textures.count : null,
  sounds: run.sounds ? run.sounds.bytes : null,
  soundCount: run.sounds ? run.sounds.count : null
});

const ratioOf = (a, b) => a == null || b == null ? null : a / Math.max(b, 64 * 1024);

function summarize(files) {
  const projects = new Map();
  for (const file of files) {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    for (const p of Object.values(data.projects)) {
      const prev = projects.get(p.id) || {...p, runs: []};
      prev.runs = [...(prev.runs || []), ...(p.runs || [])];
      projects.set(p.id, prev);
    }
  }
  const rows = [];
  for (const p of projects.values()) {
    const row = {id: p.id, title: p.title || '', stats: p.stats || {}, phases: {}};
    for (const phase of ['load', 'play']) {
      const med = engine => {
        const runs = p.runs.filter(r => r.engine === engine && r[phase]);
        const all = runs.map(r => metricsOf(r[phase]));
        const out = {};
        for (const key of Object.keys(all[0] || {})) out[key] = median(all.map(m => m[key]));
        out.frames = median(runs.map(r => r.playFrames));
        out.runs = runs.length;
        return out;
      };
      const tw = med('tw'), bw = med('bw');
      row.phases[phase] = {tw, bw, ratio: ratioOf(bw.rw, tw.rw), ratios: {
        renderer: ratioOf(bw.renderer, tw.renderer), gpu: ratioOf(bw.gpu, tw.gpu), rw: ratioOf(bw.rw, tw.rw),
        heap: ratioOf(bw.heap, tw.heap), pictures: ratioOf(bw.pictures, tw.pictures),
        textures: ratioOf(bw.textures, tw.textures), sounds: ratioOf(bw.sounds, tw.sounds)
      }};
    }
    rows.push(row);
  }
  const table = phase => {
    const sorted = [...rows].filter(r => r.phases[phase].tw.runs || r.phases[phase].bw.runs)
      .sort((a, b) => (b.phases[phase].ratio ?? -1) - (a.phases[phase].ratio ?? -1));
    const lines = [];
    lines.push(`### ${phase === 'play' ? 'After the recorded play' : 'After loading'} (median of runs, MB; ratio = FastWarp / TurboWarp, worst first)`);
    lines.push('');
    lines.push('| project | title | renderer TW | renderer FW | GPU TW | GPU FW | R+G TW | R+G FW | ratio | JS heap TW | JS heap FW | wasm FW | pics TW | pics FW | tex TW | tex FW | sounds TW | sounds FW | frames TW/FW |');
    lines.push('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|');
    for (const r of sorted) {
      const p = r.phases[phase], tw = p.tw, bw = p.bw;
      lines.push(`| ${r.id} | ${String(r.title).replace(/\|/g, '/').slice(0, 32)} | ${mb(tw.renderer)} | ${mb(bw.renderer)} | ${mb(tw.gpu)} | ${mb(bw.gpu)} | ${mb(tw.rw)} | ${mb(bw.rw)} | ${p.ratio == null ? '-' : p.ratio.toFixed(2)} | ${mb(tw.heap)} | ${mb(bw.heap)} | ${mb(bw.wasm)} | ${mb(tw.pictures)} | ${mb(bw.pictures)} | ${mb(tw.textures)} (${tw.texCount ?? '-'}) | ${mb(bw.textures)} (${bw.texCount ?? '-'}) | ${mb(tw.sounds)} (${tw.soundCount ?? '-'}) | ${mb(bw.sounds)} (${bw.soundCount ?? '-'}) | ${tw.frames ?? '-'} / ${bw.frames ?? '-'} |`);
    }
    return lines.join('\n');
  };
  const out = [];
  out.push(table('play'));
  out.push('');
  out.push(table('load'));
  out.push('');
  out.push('### Extra columns (after the recorded play)');
  out.push('');
  out.push('| project | silhouettes TW | silhouettes FW | encoded kept TW | encoded kept FW | SVG text FW | textures bytes TW | textures bytes FW |');
  out.push('|---|---:|---:|---:|---:|---:|---:|---:|');
  for (const r of rows) {
    const tw = r.phases.play.tw, bw = r.phases.play.bw;
    out.push(`| ${r.id} | ${mb(tw.silhouettes)} | ${mb(bw.silhouettes)} | ${mb(tw.encoded)} | ${mb(bw.encoded)} | ${mb(bw.text)} | ${mb(tw.textures)} | ${mb(bw.textures)} |`);
  }
  out.push('');
  out.push('### Project sizes (numbers only)');
  out.push('');
  out.push('| project | title | JSON kB | targets | costumes | sounds | asset MB | SVG MB | bitmap MB | sound MB |');
  out.push('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const r of [...rows].sort((a, b) => (b.stats.assetBytes || 0) - (a.stats.assetBytes || 0))) {
    const s = r.stats;
    out.push(`| ${r.id} | ${String(r.title).replace(/\|/g, '/').slice(0, 32)} | ${((s.jsonBytes || 0) / 1024).toFixed(0)} | ${s.targets ?? '-'} | ${s.costumes ?? '-'} | ${s.sounds ?? '-'} | ${((s.assetBytes || 0) / MB).toFixed(2)} | ${((s.svgBytes || 0) / MB).toFixed(2)} | ${((s.bitmapBytes || 0) / MB).toFixed(2)} | ${((s.soundBytes || 0) / MB).toFixed(2)} |`);
  }
  const play = rows.filter(r => r.phases.play.tw.runs && r.phases.play.bw.runs);
  const ratios = play.map(r => r.phases.play.ratio).filter(x => x != null);
  if (ratios.length) {
    const geo = Math.exp(ratios.reduce((a, x) => a + Math.log(x), 0) / ratios.length);
    out.push('');
    out.push(`${play.length} projects compared: R+G ratio geometric mean ${geo.toFixed(3)}, ${ratios.filter(x => x > 1).length} with FastWarp above TurboWarp.`);
  }
  return out.join('\n');
}

// ---- main -----------------------------------------------------------------------------------

function parseArgs(argv) {
  const opt = {}, pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { pos.push(a); continue; }
    const eq = a.indexOf('=');
    if (eq > 0) opt[a.slice(2, eq)] = a.slice(eq + 1);
    else if (a === '--summary') opt.summary = true;
    else opt[a.slice(2)] = argv[++i];
  }
  return {opt, pos};
}

async function main() {
  const {opt, pos} = parseArgs(process.argv.slice(2));
  if (opt.summary) {
    console.log(summarize(pos));
    return;
  }
  const {serve} = await import('../ref/server.mjs');
  const entries = JSON.parse(readFileSync(opt.manifest, 'utf8'));
  const wanted = (opt.ids ?? pos.join(',')).split(/[,\s]+/).filter(Boolean);
  const chosen = entries.filter(e => wanted.includes(String(e.id)));
  if (!chosen.length) throw new Error('no projects selected');
  const reps = +(opt.reps ?? 3);
  const seconds = +(opt.seconds ?? 60);
  const corpusRoot = opt['corpus-root'] ?? 'replay';
  const recordDir = opt.recordings ?? '.';
  const outFile = opt.out ?? 'out/memory.json';
  const server = await serve();
  const port = server.address().port;
  const out = {options: {reps, seconds, engines: ['tw', 'bw'], recordedAt: new Date().toISOString()}, projects: {}};
  try {
    for (const entry of chosen) {
      const id = String(entry.id);
      const corpusId = `${corpusRoot}/${entry.project ?? id}`;
      const corpusDir = resolve('corpus', corpusId);
      const recording = JSON.parse(readFileSync(resolve(recordDir, `${id}.json`), 'utf8'));
      const project = out.projects[id] = {id, title: entry.title ?? null, corpusId, recordingFrames: recording.frames, stats: projectStats(corpusDir), runs: []};
      for (let rep = 0; rep < reps; rep++) {
        const order = rep % 2 ? ['bw', 'tw'] : ['tw', 'bw'];
        for (const engine of order) {
          const r = await runOnce(engine, {...entry, port}, recording, {seconds, corpusId, corpusDir});
          r.rep = rep + 1;
          project.runs.push(r);
          const m = r.play ? metricsOf(r.play) : null;
          console.error(`${id} rep${rep + 1} ${engine}: ${r.error ? 'ERROR ' + r.error.split('\n')[0] : `frames ${r.playFrames} R+G ${mb(m.rw)} MB (renderer ${mb(m.renderer)}, GPU ${mb(m.gpu)}), heap ${mb(m.heap)}, wasm ${mb(m.wasm)}, pics ${mb(m.pictures)}, tex ${m.texCount ?? '-'}/${mb(m.textures)}, sounds ${m.soundCount ?? '-'}/${mb(m.sounds)}`}`);
        }
      }
      mkdirSync(dirname(resolve(outFile)), {recursive: true});
      writeFileSync(resolve(outFile), JSON.stringify(out, null, 1));
    }
  } finally {
    server.close();
  }
  console.log(`wrote ${outFile}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
export {summarize, metricsOf};
