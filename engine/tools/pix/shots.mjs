// shots.mjs TREE ENGINE OUT PART/OF ids… : 録画を再生し、決めたフレームの画面をそのまま保存する
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
const [tree, engine, out, part, ...want] = process.argv.slice(2);
const { chromium } = await import(`${process.env.HOME_ENGINE}/tools/ref/node_modules/playwright-core/index.mjs`);
const { serve } = await import(`${tree}/tools/ref/server.mjs`);
const [p, of] = part.split('/').map(Number), ids = want.filter((_, i) => i % of === p);
mkdirSync(out, { recursive: true });
const s = await serve(), base = `http://127.0.0.1:${s.address().port}/`;
import { launch } from '../conform/common.mjs';
const open = launch;
let b = await open();
for (const id of ids) {
  const page = await b.newPage({ viewport: { width: 480, height: 360 } }), errors = [];
  page.on('pageerror', e => errors.push(String(e).slice(0, 200)));
  page.on('console', m => { const t = m.text(); if (m.type() === 'warning' && /WebGL|GL_/.test(t) && !/ReadPixels|stall/i.test(t)) errors.push('GL ' + t.slice(0, 200)); });
  let r;
  try {
    r = await Promise.race([(async () => {
      await page.addInitScript(() => {
        const get = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = function (k, o) { return get.call(this, k, /webgl/.test(k) ? { ...o, preserveDrawingBuffer: true } : o); };
      });
      await page.goto(base + (engine === 'tw' ? 'tools/ref/index.html' : 'web/index.html?headless'));
      await page.addScriptTag({ url: base + 'tools/conform/replay-page.js' });
      const rec = JSON.parse(readFileSync(`${process.env.RECORDINGS}/${id}.json`, 'utf8'));
      return page.evaluate(async ({ id, rec, engine }) => {
        window.Replay.install();
        await window.ref.load(`replay/${id}`, { virtual: false, seed: 1 });
        await window.Replay.prepare(engine === 'tw' ? 'tw' : 'bw', rec, { withDrawing: true });
        const ctx = window.__replayContext, gl = ctx.runtime.renderer.gl, finish = ctx.finishGpu, seen = new Set([0, 1, 2, 5, 10, 21, 33, 60, 100, 149, 220, 299]), shots = {}, max = {};
        ctx.finishGpu = () => {
          finish();
          if (!seen.delete(ctx.frame)) return;
          const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight, px = new Uint8Array(w * h * 4), fb = gl.getParameter(gl.FRAMEBUFFER_BINDING);
          gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px); gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
          const q = []; for (let i = 0; i < px.length; i += 8192) q.push(String.fromCharCode(...px.subarray(i, i + 8192)));
          shots[ctx.frame] = btoa(q.join('')); max.w = w; max.h = h;
        };
        const res = await window.Replay.run(rec, { id, budgetMs: engine === 'tw' ? 40000 : 9000, withDrawing: true, withStates: true });
        return { shots, ...max, frames: res.frames, states: res.states, err: gl.getError() };
      }, { id, rec, engine });
    })(), new Promise((_, n) => setTimeout(() => n(new Error('time')), engine === 'tw' ? 90000 : 50000))]);
    for (const [f, d] of Object.entries(r.shots)) writeFileSync(`${out}/${id}-${f}.rgba`, Buffer.from(d, 'base64'));
    r.shots = Object.keys(r.shots).map(Number);
  } catch (e) { r = { fail: String(e).slice(0, 200) }; await b.close().catch(() => {}); b = await open(); }
  writeFileSync(`${out}/${id}.json`, JSON.stringify({ ...r, errors }));
  console.log(engine, id, r.fail ?? r.frames, errors.length ? errors[0] : '');
  await page.close().catch(() => {});
}
await b.close(); s.close(); console.log('END', part);
