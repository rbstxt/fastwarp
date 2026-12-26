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
let chromium = null, chromeExe = null;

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
    let pss = 0;
    try {
      pss = +(/^Pss:\s+(\d+)/m.exec(readFileSync(`/proc/${name}/smaps_rollup`, 'utf8'))?.[1] || 0) * 1024;
    } catch (_) { /* no smaps_rollup */ }
    out.push({
      pid: +name,
      ppid: +(/PPid:\s+(\d+)/.exec(status)?.[1] || 0),
      rss: +(/VmRSS:\s+(\d+)/.exec(status)?.[1] || 0) * 1024,
      pss,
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
  const by = {renderer: 0, gpu: 0, browser: 0, other: 0, rendererPss: 0, gpuPss: 0, totalPss: 0};
  for (const p of tree) {
    const type = /--type=([a-z-]+)/.exec(p.cmd)?.[1];
    const kind = !type ? 'browser' : type === 'gpu-process' ? 'gpu' : type === 'renderer' ? 'renderer' : 'other';
    by[kind] += p.rss;
    by.totalPss += p.pss;
    if (kind === 'renderer') by.rendererPss += p.pss;
    if (kind === 'gpu') by.gpuPss += p.pss;
  }
  return {...by, total: tree.reduce((sum, p) => sum + p.rss, 0), processes: tree.length};
};

// Stops the browser of a run that did not close in time (and everything it started).
const killBrowser = dir => {
  const all = readProc();
  if (!all) return;
  const main = all.find(p => p.cmd.includes(dir) && !/--type=/.test(p.cmd));
  if (!main) return;
  const kids = new Map();
  for (const p of all) {
    if (!kids.has(p.ppid)) kids.set(p.ppid, []);
    kids.get(p.ppid).push(p);
  }
  const stack = [main];
  while (stack.length) {
    const p = stack.pop();
    for (const k of kids.get(p.pid) || []) stack.push(k);
    try { process.kill(p.pid, 'SIGKILL'); } catch (_) { /* already gone */ }
  }
};

// ---- GL calls, to count live textures and their bytes ---------------------------------------

const GL_INIT = `(() => {
  const proto = window.WebGL2RenderingContext && WebGL2RenderingContext.prototype;
  if (!proto) return;
  const live = new Map();
  const st = window.__glMem = {live, created: 0, deleted: 0, peak: 0, programs: {created: 0, linked: 0, deleted: 0}, buffers: 0};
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
    if (next > e.bytes) {
      let total = 0;
      for (const x of live.values()) total += x.bytes;
      if (total > st.peak) st.peak = total;
    }
    e.bytes = next;
  };
  const wrap = (name, fn) => {
    const orig = proto[name];
    if (!orig) return;
    proto[name] = function (...args) { return fn(orig, this, args); };
  };
  wrap('createTexture', (orig, gl, args) => { const t = orig.apply(gl, args); if (t) { st.created++; entryOf(t); } return t; });
  wrap('createProgram', (orig, gl, args) => { st.programs.created++; return orig.apply(gl, args); });
  wrap('linkProgram', (orig, gl, args) => { st.programs.linked++; return orig.apply(gl, args); });
  wrap('deleteProgram', (orig, gl, args) => { st.programs.deleted++; return orig.apply(gl, args); });
  wrap('createBuffer', (orig, gl, args) => { st.buffers++; return orig.apply(gl, args); });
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

const withTimeout = (promise, ms, what) => {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what}: no answer in ${ms} ms`)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

async function runOnce(engine, entry, recording, {seconds, corpusId, corpusDir}) {
  const userDataDir = realpathSync(mkdtempSync(join(tmpdir(), 'bw-mem-')));
  const result = {engine, rep: null, seconds, errors: [], load: null, play: null, playFrames: 0};
  const started = Date.now();
  const log = what => console.error(`[memory ${engine} ${entry.id}] ${what} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
  let page, context;
  try {
    context = await withTimeout(chromium.launchPersistentContext(userDataDir, {
      executablePath: chromeExe(),
      args: launchArgs(),
      viewport: engine === 'bw' ? {width: 560, height: 490} : {width: 480, height: 360},
      deviceScaleFactor: 1
    }), 60_000, 'launch');
    log('launched');
    page = context.pages()[0] || await context.newPage();
    page.setDefaultTimeout(180_000);
    page.on('pageerror', e => result.errors.push(String(e).slice(0, 400)));
    await context.addInitScript(GL_INIT);
    if (engine === 'bw') {
      // The player page loads a project the way the site does; the corpus of this run takes the
      // place of Scratch's servers (same-origin reads, so no big bodies travel through Playwright).
      await context.addInitScript(({corpusId, title}) => {
        const realFetch = window.fetch.bind(window);
        const base = `/corpus/${corpusId}`;
        window.fetch = (input, init) => {
          const url = typeof input === 'string' ? input : input && input.url || '';
          if (/\/api\/project\//.test(url)) {
            return Promise.resolve(new Response(JSON.stringify({title, author: '', token: '0', modified: 'memory-bench'}),
              {status: 200, headers: {'content-type': 'application/json'}}));
          }
          if (/projects\.scratch\.mit\.edu\//.test(url)) return realFetch(`${base}/project.json`);
          const asset = /assets\.scratch\.mit\.edu\/internalapi\/asset\/([^/]+)\/get/.exec(url);
          if (asset) return realFetch(`${base}/assets/${decodeURIComponent(asset[1])}`);
          return realFetch(input, init);
        };
      }, {corpusId, title: entry.title || 'project'});
    }
    const cdp = await context.newCDPSession(page);
    await cdp.send('HeapProfiler.enable');
    await cdp.send('Runtime.enable');
    const port = entry.port;
    const pageUrl = engine === 'bw'
      ? `http://127.0.0.1:${port}/web/index.html?id=${encodeURIComponent(entry.id)}`
      : `http://127.0.0.1:${port}/tools/ref/index.html`;
    await page.goto(pageUrl, {waitUntil: 'domcontentloaded'});
    if (engine === 'bw') {
      // The same stage size on screen as TurboWarp's reference page: 480 by 360 CSS pixels, so both
      // draw the same picture at the same size (the player otherwise fills the window).
      await page.addStyleTag({content: '.stage-box { width: 480px !important; height: 360px !important; }'});
    }
    await page.addScriptTag({url: `http://127.0.0.1:${port}/tools/conform/memory-page.js`});

    if (engine === 'bw') {
      await page.waitForSelector('.cover-start:not([hidden])', {timeout: 120_000});
      await withTimeout(page.evaluate(() => MemoryBench.settleBW(25_000)), 35_000, 'settleBW');
    } else {
      await withTimeout(page.evaluate(id => ref.load(id, {virtual: false}), corpusId), 120_000, 'load');
      await withTimeout(page.evaluate(() => MemoryBench.settleTW(25_000)), 35_000, 'settleTW');
    }
    log('loaded');

    const measure = async () => {
      await withTimeout(page.evaluate(() => MemoryBench.finish()), 30_000, 'finish');
      await new Promise(done => setTimeout(done, 300));
      const data = await withTimeout(page.evaluate(engine => MemoryBench.snapshot(engine), engine), 30_000, 'snapshot');
      await withTimeout(cdp.send('HeapProfiler.collectGarbage'), 30_000, 'collectGarbage');
      await withTimeout(cdp.send('HeapProfiler.collectGarbage'), 30_000, 'collectGarbage');
      const heap = await withTimeout(cdp.send('Runtime.getHeapUsage'), 30_000, 'getHeapUsage');
      data.heap = {used: heap.usedSize, total: heap.totalSize, embedder: heap.embedderHeapUsedSize, backing: heap.backingStorageSize};
      data.proc = browserMemory(userDataDir);
      return data;
    };

    result.load = await measure();
    log('load measured');
    if (engine === 'bw') await withTimeout(page.evaluate(rec => MemoryBench.driveBW(rec), recording), 30_000, 'driveBW');
    else await withTimeout(page.evaluate(rec => MemoryBench.driveTW(rec), recording), 30_000, 'driveTW');
    if (engine === 'bw') {
      await withTimeout(page.evaluate(() => MemoryBench.startBW()), 30_000, 'startBW');
      await withTimeout(page.click('.cover-start'), 30_000, 'flag');
    } else {
      await withTimeout(page.evaluate(() => MemoryBench.startTW()), 30_000, 'startTW');
    }
    log('playing');
    await new Promise(done => setTimeout(done, seconds * 1000));
    result.playFrames = await withTimeout(page.evaluate(engine => engine === 'bw' ? MemoryBench.stopBW() : MemoryBench.stopTW(), engine), 30_000, 'stop');
    log(`stopped after ${result.playFrames} frames`);
    result.play = await measure();
    log('play measured');
  } catch (error) {
    result.error = String(error && error.stack || error).slice(0, 1200);
    log(`error: ${result.error.split('\n')[0]}`);
  } finally {
    if (context) {
      const closed = await Promise.race([
        context.close().then(() => true).catch(() => true),
        new Promise(done => setTimeout(() => done(false), 10_000))
      ]);
      if (!closed) log('browser did not close; stopping it');
    }
    killBrowser(userDataDir);
    await new Promise(done => setTimeout(done, 150));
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
  rendererPss: run.proc ? run.proc.rendererPss : null,
  gpuPss: run.proc ? run.proc.gpuPss : null,
  heap: run.heap ? run.heap.used : null,
  wasm: run.wasmBytes,
  pictures: run.pictures ? run.pictures.bytes : null,
  picCount: run.pictures ? run.pictures.count : null,
  silhouettes: run.silhouettes,
  encoded: run.encodedBytes,
  text: run.textBytes,
  textures: run.textures ? run.textures.bytes : null,
  texCount: run.textures ? run.textures.count : null,
  texCreated: run.textures ? run.textures.created : null,
  texDeleted: run.textures ? run.textures.deleted : null,
  texPeak: run.textures ? run.textures.peak : null,
  texturesKinds: run.textures ? run.textures.kinds : null,
  programs: run.textures && run.textures.programs ? run.textures.programs.created : null,
  programsLinked: run.textures && run.textures.programs ? run.textures.programs.linked : null,
  programsDeleted: run.textures && run.textures.programs ? run.textures.programs.deleted : null,
  buffers: run.textures ? run.textures.buffers : null,
  workBytes: run.workBytes ?? null,
  wasmInfo: run.wasmInfo ?? null,
  wasmPeaks: run.wasmPeaks ?? null,
  listLenBytes: run.lists ? run.lists.lenBytes : null,
  listCount: run.lists ? run.lists.count : null,
  scriptErrors: run.scriptErrors ?? null,
  unsupported: run.unsupported ?? null,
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
  out.push('| project | silhouettes TW | silhouettes FW | encoded kept TW | encoded kept FW | SVG text FW | tex bytes TW | tex bytes FW | tex created TW/FW | tex peak TW | tex peak FW | PSS R+G TW | PSS R+G FW | programs linked TW/FW | work canvas FW |');
  out.push('|---|---:|---:|---:|---:|---:|---:|---:|---|---:|---:|---:|---:|---|---:|');
  for (const r of rows) {
    const tw = r.phases.play.tw, bw = r.phases.play.bw;
    const pss = m => m.rendererPss == null ? null : m.rendererPss + m.gpuPss;
    out.push(`| ${r.id} | ${mb(tw.silhouettes)} | ${mb(bw.silhouettes)} | ${mb(tw.encoded)} | ${mb(bw.encoded)} | ${mb(bw.text)} | ${mb(tw.textures)} | ${mb(bw.textures)} | ${tw.texCreated ?? '-'}/${bw.texCreated ?? '-'} | ${mb(tw.texPeak)} | ${mb(bw.texPeak)} | ${mb(pss(tw))} | ${mb(pss(bw))} | ${tw.programsLinked ?? '-'}/${bw.programsLinked ?? '-'} | ${mb(bw.workBytes)} |`);
    if (tw.texturesKinds || bw.texturesKinds) out.push(`| ${r.id} live textures TW: ${tw.texturesKinds ?? '-'} | FW: ${bw.texturesKinds ?? '-'} |`);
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
  ({chromium, chromeExe} = await import('./common.mjs'));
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
