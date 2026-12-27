import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
const root = process.env.PAIR_ROOT;
if (!root || !process.env.FW || !process.env.PIANOLA)
  throw new Error('PAIR_ROOT, FW and PIANOLA are required');
const { chromium } = createRequire(process.env.FW + '/engine/tools/ref/package.json')('playwright-core');
const frames = Number(process.env.FRAMES || 120),
  reps = Number(process.env.REPS || 2);
const server = createServer((req, res) => {
  const url = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  if (
    !/^\/(ttw\/(web|bench|dist)|assets|web|dist|tools\/conform|corpus\/replay)\//.test(url) ||
    url.includes('..')
  )
    return res.writeHead(404).end();
  const p = path.join(root, url.startsWith('/ttw/') ? '' : 'engine', url);
  if (!fs.existsSync(p) || !fs.statSync(p).isFile()) return res.writeHead(404).end();
  res.writeHead(200, {
    'Content-Type':
      {
        '.html': 'text/html',
        '.js': 'text/javascript',
        '.mjs': 'text/javascript',
        '.json': 'application/json',
        '.svg': 'image/svg+xml',
        '.wasm': 'application/wasm',
        '.png': 'image/png',
      }[path.extname(p)] || 'application/octet-stream',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'require-corp',
  });
  fs.createReadStream(p).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port;
const gpuArgs = (process.env.GPU_ARGS || '--enable-gpu --use-angle=metal').split(/\s+/).filter(Boolean);
const launch = { headless: true, args: gpuArgs };
if (process.env.CHROME) launch.executablePath = process.env.CHROME;
const browser = await chromium.launch(launch);
async function run(kind, id, rec) {
  const page = await browser.newPage({ viewport: { width: 480, height: 360 } }),
    errors = [];
  page.on('pageerror', (e) => errors.push(e.message.slice(0, 180)));
  page.on('response', (r) => {
    if (r.status() >= 400 && !r.url().includes('favicon')) errors.push(r.url().slice(-100));
  });
  let timer;
  try {
    await page.goto(base + (kind === 'bw' ? '/web/index.html?headless' : '/ttw/bench/replay.html'));
    await page.addScriptTag({ url: base + '/tools/conform/replay-page.js' });
    const result = await Promise.race([
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('timeout')), 60000);
      }),
      page.evaluate(
        async ({ kind, id, rec, sync, detail, trace }) => {
          const ttw = kind === 'ttw' || kind === 'noDirect';
          Replay.install();
          // Keep the browser below its simultaneous request limit on projects with thousands of assets.
          const realFetch = window.fetch,
            waiting = [];
          let active = 0;
          window.fetch = async (...args) => {
            if (active >= 32) await new Promise((resolve) => waiting.push(resolve));
            else active++;
            try {
              return await realFetch(...args);
            } finally {
              if (waiting.length) waiting.shift()();
              else active--;
            }
          };
          try {
            await window.ref.load('replay/' + id, { virtual: false, seed: 1 });
          } finally {
            window.fetch = realFetch;
          }
          if (ttw) {
            const { canvas, width, height } = window.ref.player;
            if (canvas.width !== width || canvas.height !== height) {
              canvas.width = width;
              canvas.height = height;
            }
          }
          if (ttw) window.ref.prepare(rec, false);
          else await Replay.prepare(kind, rec, { withDrawing: true });
          const ctx = window.__replayContext,
            p = window.ref.player,
            gl = p.renderer.gl;
          // Diagnostics only. A failed size test forces ttw to paint into the pen texture.
          if (kind === 'noDirect') p.renderer.fits = () => 0;
          const ext = gl.getExtension('WEBGL_debug_renderer_info'),
            gpu = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : 'unknown';
          const pixel = new Uint8Array(4);
          const fence = () => gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
          const timings = [],
            snaps = {},
            pixels = {};
          const counts = {};
          if (trace)
            for (const name of [
              'drawArrays',
              'drawElements',
              'drawArraysInstanced',
              'drawElementsInstanced',
              'bindFramebuffer',
              'bufferData',
              'bufferSubData',
              'clear',
              'clearBufferfv',
            ]) {
              const fn = gl[name].bind(gl);
              gl[name] = (...args) => {
                if (ctx.frame >= 20) counts[name] = (counts[name] || 0) + 1;
                return fn(...args);
              };
            }
          const breakdown = [];
          if (trace) {
            const measure = (obj, key) => {
              const original = obj[key];
              if (!original) return;
              obj[key] = function (...args) {
                const start = performance.now();
                try {return original.apply(this,args)} finally {
                  const entry = (breakdown[ctx.frame] ??= {});
                  entry[key] = (entry[key] || 0) + performance.now() - start;
                }
              }
            };
            for (const k of (ttw ? ['draw','penLines','penStamps','penClear','paint'] :
              ['drawFrame','_consumePen','_unchanged','_drawInstances'])) measure(p.renderer,k);
            if(!ttw) measure(ctx.runtime.scheduler, 'stepThreads');
          }
          let t = 0;
          const step = ctx.runtime.step.bind(ctx.runtime);
          ctx.runtime.step = () => {
            t = performance.now();
            step();
          };
          if (ttw) ctx.drawTarget = () => p.draw();
          ctx.finishGpu = () => {
            const issued = performance.now() - t;
            if (sync) fence();
            timings.push([issued, performance.now() - t]);
            if (timings.length === rec.frames || timings.length === 20) {
              const image = new Uint8Array(gl.drawingBufferWidth * gl.drawingBufferHeight * 4);
              gl.readPixels(
                0,
                0,
                gl.drawingBufferWidth,
                gl.drawingBufferHeight,
                gl.RGBA,
                gl.UNSIGNED_BYTE,
                image,
              );
              let data = '';
              for (let j = 0; j < image.length; j += 8192)
                data += String.fromCharCode(...image.subarray(j, j + 8192));
              pixels[timings.length] = btoa(data);
              let h = 2166136261;
              for (const x of image) h = Math.imul(h ^ x, 16777619);
              snaps[timings.length] = h >>> 0;
            }
          };
          const r = await Replay.run(rec, { id, budgetMs: 45000, withDrawing: true });
          return {
            breakdown, counts,
            detail: detail ? r.stateTexts[1] : undefined,
            scriptMs: r.scriptMs,
            wallMs: r.frameMs,
            gpu,
            size: [gl.drawingBufferWidth, gl.drawingBufferHeight],
            frames: r.frames,
            drift: r.drifted,
            states: r.states,
            snaps,
            pixels,
            timings,
            problem: String(p.error || window.ref.errors?.[0] || ''),
          };
        },
        {
          kind,
          id,
          rec,
          detail: !!process.env.DETAIL,
          trace: !!process.env.TRACE,
          sync: process.env.SYNC === '1',
        },
      ),
    ]);
    return { ...result, errors };
  } catch (e) {
    return { error: String(e).slice(0, 380), errors };
  } finally {
    clearTimeout(timer);
    await page.close();
  }
}
try {
  const pair = process.env.ABLATE ? ['noDirect', 'ttw'] : ['bw', 'ttw'];
  for (const id of process.argv.slice(2)) {
    const rec = JSON.parse(fs.readFileSync(process.env.PIANOLA + '/recordings/' + id + '.json'));
    rec.frames = Math.min(rec.frames, rec.passes.length, frames);
    let prev;
    for (let i = 0; i < reps; i++)
      for (const kind of i % 2 ? [...pair].reverse() : pair) {
        const result = await run(kind, id, rec);
        const pixels = result.pixels;
        delete result.pixels;
        if (prev && pixels) {
          result.pixelDiff = {};
          for (const f of Object.keys(pixels))
            if (prev[f]) {
              const a = Buffer.from(prev[f], 'base64'),
                b = Buffer.from(pixels[f], 'base64');
              if (a.length !== b.length) continue;
              let changed = 0,
                major = 0,
                max = 0;
              for (let j = 0; j < a.length; j += 4) {
                const d = Math.max(
                  Math.abs(a[j] - b[j]),
                  Math.abs(a[j + 1] - b[j + 1]),
                  Math.abs(a[j + 2] - b[j + 2]),
                );
                changed += d > 0;
                major += d > 4;
                max = Math.max(max, d);
              }
              result.pixelDiff[f] = { changed, major, max };
            }
        }
        prev = kind === pair[i % 2] ? pixels : null;
        console.log(
          JSON.stringify({ id, i, kind, wanted: rec.frames, sync: process.env.SYNC === '1', ...result }),
        );
      }
  }
} finally {
  await browser.close();
  server.close();
}
