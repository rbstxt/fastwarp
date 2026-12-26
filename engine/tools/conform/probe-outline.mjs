// Runs one FastWarp replay with instrumentation around costume outline reads and prints counts.
// usage: node tools/conform/probe-outline.mjs --manifest all.json --recordings DIR --ids a,b --corpus-root replay --out out.json
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { serve } from '../ref/server.mjs';
import { launch, pagePath } from './common.mjs';

const opt = {};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) opt[argv[i].slice(2)] = argv[++i];
const manifest = JSON.parse(readFileSync(opt.manifest, 'utf8'));
const ids = (opt.ids ?? '').split(/[,\s]+/).filter(Boolean);
const corpusRoot = opt['corpus-root'] ?? 'replay';

const instrument = () => {
  const P = window.__probe = { reads: [], outlines: [], glimpses: [], silCalls: 0, silBuilds: [], scaleCalls: 0, scaleChanges: [], prepCalls: [], readyCalls: 0, workerJobs: [], frame: 0, phase: 'load', stack: [] };
  const origGet = CanvasRenderingContext2D.prototype.getImageData;
  CanvasRenderingContext2D.prototype.getImageData = function (x, y, w, h, ...rest) {
    const t = performance.now();
    const res = origGet.call(this, x, y, w, h, ...rest);
    const dt = performance.now() - t;
    const frames = new Error().stack.split('\n').slice(2, 9).map(s => s.trim().replace(/^at /, '').replace(/ \(file:[^)]*\)/, '').replace(/file:[^)]*\//, ''));
    const entry = {phase: P.phase, frame: P.frame, cw: this.canvas && this.canvas.width, ch: this.canvas && this.canvas.height, w, h, ms: +dt.toFixed(3), stack: frames, ctx: P.stack[P.stack.length - 1] ?? null, outline: P.outlineCtx ?? null};
    // FNV-1a of the bytes read (pixel equality between builds).
    let h32 = 0x811c9dc5;
    const d = res.data;
    for (let i = 0; i < d.length; i++) { h32 ^= d[i]; h32 = Math.imul(h32, 0x01000193); }
    entry.hash = (h32 >>> 0).toString(16);
    P.reads.push(entry);
    return res;
  };
  const origLog = console.log;
  console.log = function (...a) {
    const s = String(a[0]);
    let m = /^\[REPLAY\] frame (\d+)/.exec(s);
    if (m) P.frame = +m[1];
    if (s.startsWith('[REPLAY] frames start')) P.phase = 'play';
    if (s.startsWith('[REPLAY] frames end')) P.phase = 'done';
    return origLog.apply(this, a);
  };
  return P;
};

async function runOne(entry, recording, corpusId, budget) {
  const s = await serve(), br = await launch();
  const page = await br.newPage({ viewport: { width: 480, height: 360 } });
  page.setDefaultTimeout(180_000);
  const errors = [];
  page.on('pageerror', e => errors.push(String(e).slice(0, 400)));
  try {
    await page.goto(`http://127.0.0.1:${s.address().port}/${pagePath('bw')}`);
    await page.addScriptTag({ url: `http://127.0.0.1:${s.address().port}/tools/conform/replay-page.js` });
    await page.evaluate(instrument);
    await page.evaluate(async () => {
      const P = window.__probe;
      const {CostumeStore} = await import('/web/render/costumes.js');
      const proto = CostumeStore.prototype;
      P.loadJobs = []; P.rasterCalls = []; P.copyCalls = [];
      const origJob = proto._prepareOutlineInWorker;
      proto._prepareOutlineInWorker = function (costume, scale, pixels) {
        const rec = {t0: performance.now(), costume: costume.id, scale, pixels, w: Math.floor(costume.width * scale), h: Math.floor(costume.height * scale), phase: P.phase, frame: P.frame, photo: !!costume.photo};
        P.loadJobs.push(rec);
        const res = origJob.call(this, costume, scale, pixels);
        const job = this.outlineTail;
        if (job && job.then) job.then(() => { rec.dur = +(performance.now() - rec.t0).toFixed(1); rec.early = costume.prepared && costume.prepared.size ? [...costume.prepared.keys()].join(',') : null; rec.sscale = costume.silhouetteScale; });
        return res;
      };
      const origRaster = proto._rasterizeSvgMIP;
      proto._rasterizeSvgMIP = function (costume, mipScale, ...rest) {
        const t0 = performance.now();
        const res = origRaster.call(this, costume, mipScale, ...rest);
        P.rasterCalls.push({phase: P.phase, frame: P.frame, costume: costume.id, scale: mipScale, ms: +(performance.now() - t0).toFixed(2), w: res && res.width, h: res && res.height});
        return res;
      };
      const origCopy = proto._copyOutlineInWorker;
      proto._copyOutlineInWorker = function (bitmap, width, height, nearest) {
        const rec = {phase: P.phase, frame: P.frame, w: width, h: height, t0: performance.now()};
        P.copyCalls.push(rec);
        const p = origCopy.call(this, bitmap, width, height, nearest);
        return p.then(v => { rec.ms = +(performance.now() - rec.t0).toFixed(2); return v; }, e => { rec.ms = +(performance.now() - rec.t0).toFixed(2); throw e; });
      };
    });
    await page.evaluate(async id => { Replay.install(); return ref.load(id, { virtual: false, seed: 1 }); }, corpusId);
    const snapshot = await page.evaluate(() => {
      const P = window.__probe, renderer = window.ref.player.runtime.renderer, store = renderer.costumes;
      const idx = new Map(), costumes = [];
      store.costumes.forEach((c, i) => {
        if (!c) return;
        idx.set(c, i);
        costumes.push({i, type: c.type, photo: !!c.photo, w: +c.width.toFixed(2), h: +c.height.toFixed(2), worn: !!c.worn, early: c.prepared && c.prepared.size ? [...c.prepared.keys()].join(',') : null, sscale: c.silhouetteScale, largest: c.largestMIPScale, loaded: !!c.imageLoaded, maxTex: c.maxTextureScale, prepPx: c.prepared && c.prepared.size ? [...c.prepared.values()].reduce((a,b)=>a+(b.pixels||0),0) : 0});
      });
      P.costumeCount = costumes.length;
      const stats = {costumes: costumes.length, svg: costumes.filter(c => c.type === 'svg').length, bitmap: costumes.filter(c => c.type === 'bitmap').length, photo: costumes.filter(c => c.photo).length, early: {}, sscale: {}, largest: {}, loaded: costumes.filter(c => c.loaded).length, prepPx: costumes.reduce((a,c)=>a+c.prepPx,0)};
      for (const c of costumes) {
        if (c.early != null) for (const k of c.early.split(',')) stats.early[k] = (stats.early[k] || 0) + 1;
        if (c.sscale) stats.sscale[c.sscale] = (stats.sscale[c.sscale] || 0) + 1;
        if (c.largest) stats.largest[c.largest] = (stats.largest[c.largest] || 0) + 1;
      }
      P.loadStats = stats;
      P.wornStart = costumes.filter(c => c.worn).map(c => ({i: c.i, w: c.w, h: c.h, largest: c.largest, early: c.early, sscale: c.sscale}));
      // Wrap public query entry points for context.
      const queryNames = ['touchingTargets', 'touchingColor', 'touchingPoint', 'touchBounds', 'touchingEdge', 'pick', '_findColor', '_see', '_colorBehind', '_pointInPicture', '_lookAhead'];
      for (const name of queryNames) {
        const orig = renderer[name];
        if (typeof orig !== 'function') continue;
        renderer[name] = function (...a) {
          P.stack.push(name);
          try { return orig.apply(this, a); } finally { P.stack.pop(); }
        };
      }
      const wrapStore = (name, hook) => {
        const orig = store[name];
        if (typeof orig !== 'function') return;
        store[name] = function (...a) {
          return hook.call(this, orig, a);
        };
      };
      wrapStore('_outline', function (orig, a) {
        const [costume, scale] = a, before = {largest: costume.largestMIPScale, sscale: costume.silhouetteScale, early: costume.prepared && costume.prepared.size ? [...costume.prepared.keys()].join(',') : null};
        const rec = {frame: P.frame, phase: P.phase, costume: idx.get(costume), scale, w: Math.floor(costume.width * scale), h: Math.floor(costume.height * scale), photo: !!costume.photo, before, ctx: P.stack[P.stack.length - 1] ?? null, stack: new Error().stack.split('\n').slice(2, 7).map(s => s.trim().replace(/^at /, '').replace(/ \(file:[^)]*\)/, ''))};
        P.outlines.push(rec);
        P.outlineCtx = rec;
        try {
          const res = orig.apply(this, a);
          rec.done = true;
          const data = res && res._colorData;
          if (data) {
            let h32 = 0x811c9dc5;
            for (let i = 0; i < data.length; i++) { h32 ^= data[i]; h32 = Math.imul(h32, 0x01000193); }
            rec.hash = (h32 >>> 0).toString(16);
          }
          return res;
        } finally { P.outlineCtx = null; }
      });
      wrapStore('glimpse', function (orig, a) {
        const [costume, x, y] = a;
        const rec = {frame: P.frame, phase: P.phase, costume: idx.get(costume), x, y, scale: costume.largestMIPScale};
        const res = orig.apply(this, a);
        rec.result = res;
        P.glimpses.push(rec);
        return res;
      });
      wrapStore('silhouetteFor', function (orig, a) {
        P.silCalls++;
        const [costume, sx, sy] = a, before = {largest: costume.largestMIPScale, sscale: costume.silhouetteScale, early: costume.prepared && costume.prepared.size ? [...costume.prepared.keys()].join(',') : null};
        const res = orig.apply(this, a);
        if (before.sscale !== costume.silhouetteScale || before.largest !== costume.largestMIPScale) {
          let h32 = 0x811c9dc5;
          const data = costume.silhouette && costume.silhouette._colorData;
          if (data) for (let i = 0; i < data.length; i++) { h32 ^= data[i]; h32 = Math.imul(h32, 0x01000193); }
          P.silBuilds.push({frame: P.frame, phase: P.phase, costume: idx.get(costume), sx, sy, before, after: {largest: costume.largestMIPScale, sscale: costume.silhouetteScale, early: costume.prepared && costume.prepared.size ? [...costume.prepared.keys()].join(',') : null}, ctx: P.stack[P.stack.length - 1] ?? null, hash: data ? (h32 >>> 0).toString(16) : null, stack: new Error().stack.split('\n').slice(2, 8).map(s => s.trim().replace(/^at /, '').replace(/ \(file:[^)]*\)/, ''))});
        }
        return res;
      });
      wrapStore('outlineScale', function (orig, a) {
        P.scaleCalls++;
        const costume = a[0], before = costume.largestMIPScale;
        const res = orig.apply(this, a);
        if (costume.largestMIPScale !== before) {
          P.scaleChanges.push({frame: P.frame, phase: P.phase, costume: idx.get(costume), from: before, to: costume.largestMIPScale, sx: a[1], sy: a[2], ctx: P.stack[P.stack.length - 1] ?? null, stack: new Error().stack.split('\n').slice(2, 8).map(s => s.trim().replace(/^at /, '').replace(/ \(file:[^)]*\)/, ''))});
        }
        return res;
      });
      wrapStore('_prepareOutlineInWorker', function (orig, a) {
        const [costume, scale] = a;
        const rec = {frame: P.frame, phase: P.phase, costume: idx.get(costume), scale, w: Math.floor(costume.width * scale), h: Math.floor(costume.height * scale), photo: !!costume.photo};
        P.workerJobs.push(rec);
        const res = orig.apply(this, a);
        // Record when the early outline actually arrives.
        const job = store.outlineTail;
        if (job && job.then) job.then(() => { rec.arrived = P.frame; rec.phaseAt = P.phase; rec.early = costume.prepared && costume.prepared.size ? [...costume.prepared.keys()].join(',') : null; });
        return res;
      });
      wrapStore('prepareOutline', function (orig, a) {
        const n = store.outlineTail;
        const res = orig.apply(this, a);
        return res;
      });
      return stats;
    });
    await page.evaluate(([rec, withDrawing]) => Replay.prepare('bw', rec, { withDrawing }), [recording, false]);
    const evaluated = page.evaluate(([rec, id, budgetMs]) => Replay.run(rec, { id, budgetMs, withDrawing: false, maxFrames: 0 }), [recording, entry.id, budget])
      .catch(e => ({ error: String(e && e.message || e).slice(0, 800) }));
    const outcome = await evaluated;
    const probe = await page.evaluate(() => {
      const P = window.__probe;
      delete P.stack; delete P.outlineCtx;
      return P;
    });
    return {id: String(entry.id), outcome: {frames: outcome.frames, recorded: outcome.recorded, scriptMs: outcome.scriptMs, drawMs: outcome.drawMs, error: outcome.error, cut: outcome.cut}, errors, probe};
  } finally {
    await Promise.race([br.close().catch(() => {}), new Promise(r => setTimeout(r, 3000))]);
    s.close();
  }
}

const out = {};
for (const entry of manifest) {
  if (ids.length && !ids.includes(String(entry.id))) continue;
  const recPath = resolve(`${opt.recordings}/${entry.id}.json`);
  const recording = JSON.parse(readFileSync(recPath, 'utf8'));
  if (entry.frames) recording.frames = Math.min(recording.frames, entry.frames);
  const budget = +(entry.budgetMs ?? opt.budget ?? Math.round(recording.frames * 1000 / (recording.framerate || 30)));
  const corpusId = `${corpusRoot}/${entry.project ?? entry.id}`;
  console.error(`${entry.id}: probing`);
  try {
    out[String(entry.id)] = await runOne(entry, recording, corpusId, budget);
    console.error(`${entry.id}: done ${out[String(entry.id)].outcome.frames} frames, ${out[String(entry.id)].probe.reads.length} reads`);
  } catch (e) {
    out[String(entry.id)] = {id: String(entry.id), error: String(e && e.stack || e).slice(0, 800)};
    console.error(`${entry.id}: error ${out[String(entry.id)].error}`);
  }
}
mkdirSync(dirname(resolve(opt.out)), { recursive: true });
writeFileSync(resolve(opt.out), JSON.stringify(out));
console.log('wrote', opt.out);
process.exit(0);
