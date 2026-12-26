// Profiles the first frames of a replay: per-frame script time, a CPU profile of each frame, and
// (in a second run) a timing breakdown of the phases inside a frame. Diagnostics only; the numbers
// that count come from replay.mjs.
//
// usage: node tools/conform/first-prof.mjs --ids ID --recordings DIR [--frames 3] [--reps 1]
//          [--corpus-root replay] [--out out/first-ID.json] [--conditions base,trace,eager,nolazy,draw]
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve, basename } from 'node:path';
import { serve } from '../ref/server.mjs';
import { launch, pagePath } from './common.mjs';

const FIXED_GENERATED = new Set(['start', 'run', 'mod', 'stuck', 'more', 'send', 'busy', 'threads', 'num', 'eq', 'canon', 'digit', 'lt', 'gt', 'skip', 'settle', 'text', 'sin', 'cos', 'append', 'turn', 'random', 'pick', 'clone_at', 'clone_myself', 'delete_clone']);
const IGNORE = new Set(['(idle)', '(program)', '(root)']);
const round = (x, n = 3) => +(x ?? 0).toFixed(n);
const cleanWasmName = name => String(name || '(anonymous)')
  .replace(/^blood\$bwrt_bwrt\./, '')
  .replace(/^blood\$bwc_bwc\./, 'bwc.')
  .replace(/\$[0-9a-f]{32}\S*/g, '');
const locationOf = frame => {
  const url = frame.url || '';
  if (!url) return '';
  return `${basename(url.split('?')[0])}:${frame.lineNumber + 1}`;
};
const compilerKey = text => {
  const bytes = [...Buffer.from(String(text ?? ''), 'utf8')].map(b => b >= 32 && b < 127 ? b : 63);
  return Buffer.from(bytes.slice(0, 60)).toString('utf8');
};
const inputBlockIds = input => Array.isArray(input) ? [input[1], input[2]].filter(x => typeof x === 'string') : [];
const blocksOf = target => {
  const blocks = target?.blocks ?? {};
  return Array.isArray(blocks) ? Object.fromEntries(blocks.map((b, i) => [String(i), b])) : blocks;
};
function procedureLabels(project) {
  const labels = new Map();
  let n = 0;
  for (const target of project.targets ?? []) {
    const blocks = blocksOf(target);
    for (const block of Object.values(blocks)) {
      if (!block || typeof block !== 'object' || block.opcode !== 'procedures_definition') continue;
      const proto = blocks[inputBlockIds(block.inputs?.custom_block)[0]];
      const code = proto?.mutation?.proccode;
      if (code === undefined) continue;
      const key = compilerKey(code);
      if (!labels.has(key)) labels.set(key, `P${++n}`);
    }
  }
  return labels;
}
function analyzeProfile(profile, procLabels, frames) {
  const nodes = new Map((profile.nodes ?? []).map(n => [n.id, n]));
  const categories = {}, functions = {}, rawNames = {};
  let total = 0;
  const describe = frame => {
    const raw = frame.functionName || '(anonymous)';
    const name = cleanWasmName(raw);
    if (/^script \d+$/.test(name)) return { category: 'generated', name };
    if (FIXED_GENERATED.has(name)) return { category: 'generated', name: `generated ${name}` };
    const proc = procLabels.get(name);
    if (proc) return { category: 'generated', name: proc };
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
  (profile.samples ?? []).forEach((id, i) => {
    const node = nodes.get(id);
    if (!node) return;
    const ms = (profile.timeDeltas?.[i] ?? 0) / 1000;
    const d = describe(node.callFrame);
    if (d.category === 'ignore') return;
    total += ms;
    categories[d.category] = (categories[d.category] ?? 0) + ms;
    functions[d.name] = (functions[d.name] ?? 0) + ms;
    if (d.category === 'browser' || d.category === 'wasm-other' || d.category === 'host') {
      const raw = node.callFrame.functionName || '(anonymous)';
      rawNames[raw] = (rawNames[raw] ?? 0) + ms;
    }
  });
  const top = (obj, n = 30) => Object.entries(obj).sort((a, b) => b[1] - a[1]).slice(0, n)
    .map(([name, ms]) => ({ name, ms: round(ms), pct: total ? round(ms / total * 100, 1) : 0 }));
  return {
    frames,
    sampledMs: round(total),
    categories: Object.fromEntries(Object.entries(categories).sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, round(v)])),
    functions: top(functions),
    raw: top(rawNames, 30),
  };
}

const opt = {};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) opt[argv[i].slice(2)] = argv[++i];
const ids = (opt.ids ?? '').split(/[,\s]+/).filter(Boolean);
if (!ids.length) throw new Error('--ids is required');
const frames = +(opt.frames ?? 3);
const reps = +(opt.reps ?? 1);
const corpusRoot = opt['corpus-root'] ?? 'replay';
const recordDir = opt.recordings ?? 'corpus/first-recordings';
const conditions = (opt.conditions ?? 'base,nowarm,prof,trace,eager,draw').split(',').map(x => x.trim()).filter(Boolean);

const INSTRUMENT = () => {
  const ff = window.__ff = {
    recording: false, t: {}, c: {}, frames: [],
    begin() { this.t = {}; this.c = {}; this.recording = true; },
    add(name, ms, n = 1) {
      if (!this.recording) return;
      this.t[name] = (this.t[name] || 0) + ms;
      this.c[name] = (this.c[name] || 0) + n;
    },
    end(frame, script, draw, passes) {
      this.recording = false;
      const row = { frame, script: +script.toFixed(3), draw: +draw.toFixed(3), passes, t: {}, c: {} };
      for (const [k, v] of Object.entries(this.t)) row.t[k] = +v.toFixed(3);
      for (const [k, v] of Object.entries(this.c)) row.c[k] = v;
      this.frames.push(row);
      return row;
    },
  };
  const wrap = (obj, key, name) => {
    if (!obj || typeof obj[key] !== 'function' || obj[key].__ff) return;
    const orig = obj[key];
    const f = function (...args) {
      if (!ff.recording) return orig.apply(this, args);
      const t = performance.now();
      try { return orig.apply(this, args); } finally { ff.add(name, performance.now() - t); }
    };
    f.__ff = true;
    obj[key] = f;
  };
  const count = (obj, key, name) => {
    if (!obj || typeof obj[key] !== 'function' || obj[key].__ff) return;
    const orig = obj[key];
    const f = function (...args) {
      if (ff.recording) ff.add(name, 0);
      return orig.apply(this, args);
    };
    f.__ff = true;
    obj[key] = f;
  };
  for (const proto of [CanvasRenderingContext2D.prototype, typeof OffscreenCanvasRenderingContext2D !== 'undefined' && OffscreenCanvasRenderingContext2D.prototype]) {
    if (!proto) continue;
    wrap(proto, 'getImageData', 'getImageData');
    wrap(proto, 'drawImage', 'drawImage');
    wrap(proto, 'putImageData', 'putImageData');
    wrap(proto, 'createImageData', 'createImageData');
    wrap(proto, 'measureText', 'measureText');
    wrap(proto, 'fillText', 'fillText');
  }
  const gl = WebGL2RenderingContext.prototype;
  for (const k of ['compileShader', 'linkProgram', 'getProgramParameter', 'getShaderParameter', 'createShader', 'shaderSource', 'createProgram', 'getUniformLocation', 'uniform1f', 'uniform2f', 'uniform3f', 'uniform4f', 'uniform1i', 'uniformMatrix4fv', 'uniformMatrix3fv', 'bufferData', 'bufferSubData', 'createBuffer', 'bindBuffer', 'createTexture', 'bindTexture', 'texImage2D', 'texSubImage2D', 'createFramebuffer', 'bindFramebuffer', 'framebufferTexture2D', 'drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced', 'readPixels', 'clear', 'clearColor', 'viewport', 'enable', 'disable', 'blendFunc', 'blendFuncSeparate', 'getExtension', 'getParameter', 'finish', 'flush', 'fenceSync', 'clientWaitSync', 'deleteTexture', 'deleteBuffer', 'deleteProgram', 'deleteShader', 'pixelStorei', 'activeTexture', 'generateMipmap', 'texParameteri', 'createVertexArray', 'bindVertexArray', 'vertexAttribPointer', 'enableVertexAttribArray', 'getContextAttributes', 'isContextLost', 'createRenderbuffer', 'bindRenderbuffer', 'renderbufferStorage', 'framebufferRenderbuffer', 'checkFramebufferStatus']) {
    wrap(gl, k, `gl.${k}`);
  }
  if (typeof FontFaceSet !== 'undefined') wrap(FontFaceSet.prototype, 'load', 'fonts.load');
  if (typeof DOMParser !== 'undefined') wrap(DOMParser.prototype, 'parseFromString', 'svg.parse');
  if (typeof XMLSerializer !== 'undefined') wrap(XMLSerializer.prototype, 'serializeToString', 'svg.serialize');
  if (typeof createImageBitmap === 'function') {
    const orig = window.createImageBitmap;
    window.createImageBitmap = function (...args) {
      if (!ff.recording) return orig.apply(this, args);
      const t = performance.now();
      return orig.apply(this, args).finally(() => ff.add('createImageBitmap', performance.now() - t));
    };
  }
  ff.wrap = wrap;
  ff.count = count;
};

const TRACE = () => {
  const ff = window.__ff, runtime = window.__replayContext.runtime;
  const wrap = ff.wrap;
  for (const k of ['greenFlag', 'startHats', 'stopAll', 'syncClones', 'updateFrameIO', 'needsDraw', 'drawFrame', 'clearTargetDirty', 'syncVisualRedraw', 'targetPointersBackToFront', 'flushPendingMemoryFrees', 'requestRedraw', 'updateCurrentMSecs', '_setRedraw', '_syncTargets', 'layer', 'touchingObject', 'getSpriteTargetByName', 'placeOf', 'planFor', 'allocateHandle', 'disposeTarget', 'say', 'bounce', '_keepPromises', 'submitAnswer', 'random', 'warpNow', 'handleBusy', 'flushPenForReadback']) wrap(runtime, k, `rt.${k}`);
  wrap(runtime.scheduler, 'stepThreads', 'sched.stepThreads');
  wrap(runtime.scheduler, 'sweep', 'sched.sweep');
  wrap(runtime.scheduler, 'startHats', 'sched.startHats');
  wrap(runtime.scheduler, 'waitFor', 'sched.waitFor');
  wrap(runtime.scheduler, '_settle', 'sched._settle');
  wrap(runtime.scheduler, '_sweep', 'sched._sweep');
  wrap(runtime.scheduler, '_pass', 'sched._pass');
  wrap(runtime.scheduler, '_run', 'sched._run');
  if (runtime.monitors) {
    wrap(runtime.monitors, 'update', 'monitors.update');
    wrap(runtime.monitors, 'targetDisposed', 'monitors.targetDisposed');
  }
  if (runtime.rt) {
    for (const k of ['rt_gc_maybe', 'rt_cmd_reset', 'rt_alloc', 'rt_free', 'rt_clones_flush', 'rt_effects_clear', 'rt_goto_forced']) wrap(runtime.rt, k, `rt.${k}`);
  }
  const ex = runtime.projectExports;
  if (ex && typeof ex.threads === 'function') {
    const wrapped = Object.create(ex);
    wrapped.threads = function (...args) {
      if (!ff.recording) return ex.threads.apply(ex, args);
      const t = performance.now();
      try { return ex.threads.apply(ex, args); } finally { ff.add('wasm.threads', performance.now() - t); }
    };
    wrapped.run = function (...args) {
      if (!ff.recording) return ex.run.apply(ex, args);
      const t = performance.now();
      try { return ex.run.apply(ex, args); } finally { ff.add('wasm.run', performance.now() - t); }
    };
    runtime.projectExports = wrapped;
  }
  const r = runtime.renderer, cs = r && r.costumes;
  if (r) for (const k of ['touchingPoint', 'touchingEdge', 'touchingColor', 'touchingTargets', 'colorTouching', 'drawFrame', 'finish', 'flushPen', '_prepareQueryTarget', '_readyOutline', '_pointInPicture', '_plainOutline', '_sizeOutline', '_updatePenSilhouette', '_bindFramebuffer', '_store', '_evict']) wrap(r, k, `render.${k}`);
  if (cs) for (const k of ['silhouetteFor', '_outline', '_rasterizeSvgMIP', '_normalizeSvg', 'open', '_prepareOutlineInWorker', 'prepareOutline', 'finishOutlines', 'glimpse', 'variantFor', 'findCover', '_visibleRegion', '_levelFor', 'outlineScale', 'useNearest', 'openAll', 'openSome']) wrap(cs, k, `costumes.${k}`);
};

async function launchWith(flags) {
  if (!flags) return launch();
  const { chromium } = await import('./common.mjs');
  const { chromeExe } = await import('./common.mjs');
  return chromium.launch({
    executablePath: chromeExe(),
    args: [`--js-flags=${flags}`, '--autoplay-policy=no-user-gesture-required', '--ignore-gpu-blocklist', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });
}

async function runCondition(id, recording, projectJson, condition, opt) {
  const flags = condition === 'eager' ? '--no-wasm-lazy-compilation' : condition === 'nolazy' ? '--no-lazy' : null;
  const withDrawing = condition === 'draw';
  const trace = condition === 'trace';
  const profile = condition === 'prof';
  const s = await serve(), br = await launchWith(flags);
  const page = await br.newPage({ viewport: { width: 480, height: 360 } });
  page.setDefaultTimeout(120_000);
  const errors = [];
  page.on('pageerror', e => errors.push(String(e).slice(0, 400)));
  const out = { condition, id, errors };
  try {
    await page.goto(`http://127.0.0.1:${s.address().port}/${pagePath('bw')}`);
    await page.addScriptTag({ url: `http://127.0.0.1:${s.address().port}/tools/conform/replay-page.js` });
    await page.evaluate(INSTRUMENT);
    if (condition === 'nowarm') await page.evaluate(() => { window.ref.player.env.warm = false; });
    const loadStart = performance.now();
    out.loadInfo = await page.evaluate(async id => {
      Replay.install();
      return ref.load(id, { virtual: false, seed: 1 });
    }, `${opt.corpusRoot}/${id}`);
    out.loadMs = +(performance.now() - loadStart).toFixed(1);
    out.wasmMemory = await page.evaluate(() => window.ref.player.runtime.memory.buffer.byteLength);
    await page.evaluate(([rec, draw]) => Replay.prepare('bw', rec, { withDrawing: draw }), [recording, withDrawing]);
    if (trace) await page.evaluate(TRACE);
    const cdp = await page.context().newCDPSession(page);
    if (profile) {
      await cdp.send('Profiler.enable');
      await cdp.send('Profiler.setSamplingInterval', { interval: 200 });
    }
    const events = [], waiters = [];
    const waitFor = pred => new Promise((res, rej) => {
      const at = events.findIndex(pred);
      if (at >= 0) return res(events.splice(at, 1)[0]);
      const timer = setTimeout(() => rej(new Error(`timeout waiting for ${pred}`)), 60_000);
      waiters.push({ pred, resolve: t => { clearTimeout(timer); res(t); } });
    });
    const onConsole = m => {
      const text = m.text();
      if (!text.startsWith('[FF] ')) return;
      events.push(text);
      for (let i = waiters.length - 1; i >= 0; i--) if (waiters[i].pred(text)) { waiters[i].resolve(text); waiters.splice(i, 1); }
    };
    page.on('console', onConsole);
    const total = Math.min(recording.frames, recording.passes.length, frames);
    const runPromise = page.evaluate(async ([rec, n, draw]) => {
      const ctx = window.__replayContext, runtime = ctx.runtime, ff = window.__ff;
      let scriptMs = 0, drawMs = 0, next = 0;
      Replay.seed(1);
      const total = Math.min(rec.frames, rec.passes.length, n);
      for (let frame = 0; frame < total; frame++) {
        ctx.frame = frame;
        console.log(`[FF] ready ${frame}`);
        await new Promise(res => { window.__ffRelease = res; });
        ff.begin();
        Replay.setTime(Replay.EPOCH + frame * ctx.interval);
        runtime.currentMSecs = Date.now();
        ctx.beginFrame(rec.passes[frame] ?? 1);
        const t = performance.now();
        const drawBefore = ctx.drawInsideMs;
        while (next < rec.inputs.length && rec.inputs[next].frame <= frame) ctx.apply(rec.inputs[next++]);
        ctx.mouseHold();
        runtime.step();
        const stepped = performance.now();
        const drawInside = ctx.drawInsideMs - drawBefore;
        const script = stepped - t - drawInside;
        scriptMs += script;
        if (draw && ctx.drawInsideMs === drawBefore) ctx.drawTarget();
        const finishStart = performance.now();
        ctx.finishGpu();
        const drawNow = (ctx.drawInsideMs - drawBefore) + (performance.now() - finishStart);
        drawMs += drawNow;
        ff.end(frame, script, drawNow, ctx.passesOf());
        console.log(`[FF] done ${frame}`);
        await Replay.yieldToEventLoop();
      }
      const text = ctx.stateText();
      return { scriptMs: +scriptMs.toFixed(3), drawMs: +drawMs.toFixed(3), frames: total, perFrame: ff.frames, stateHash: Replay.fnv1aBytes(text), errors: runtime.errors.slice(0, 5) };
    }, [recording, frames, withDrawing]);
    const procLabels = procedureLabels(projectJson);
    const profiles = [];
    for (let f = 0; f < total; f++) {
      await waitFor(t => t === `[FF] ready ${f}`);
      if (profile) await cdp.send('Profiler.start');
      await page.evaluate(() => window.__ffRelease());
      await waitFor(t => t === `[FF] done ${f}`);
      if (profile) {
        const { profile: raw } = await cdp.send('Profiler.stop');
        profiles.push(analyzeProfile(raw, procLabels, 1));
      }
    }
    const result = await runPromise;
    page.off('console', onConsole);
    Object.assign(out, result);
    if (profile) out.profiles = profiles;
  } catch (e) {
    out.error = String(e?.stack || e).slice(0, 1200);
  } finally {
    await Promise.race([br.close().catch(() => {}), new Promise(r => setTimeout(r, 3000))]);
    s.close();
  }
  return out;
}

const out = { options: { ids, frames, reps, conditions, recordedAt: new Date().toISOString() }, projects: {} };
for (const id of ids) {
  const recording = JSON.parse(readFileSync(resolve(recordDir, `${id}.json`), 'utf8'));
  const projectJson = JSON.parse(readFileSync(resolve('corpus', `${opt['corpus-root'] ?? 'replay'}`, id, 'project.json'), 'utf8'));
  const entry = out.projects[id] = { id, runs: {} };
  for (let rep = 0; rep < reps; rep++) {
    for (const cond of conditions) {
      const r = await runCondition(id, recording, projectJson, cond, { ...opt, corpusRoot: opt['corpus-root'] ?? 'replay' });
      (entry.runs[cond] ??= []).push(r);
      console.error(`${id} ${cond}${reps > 1 ? '#' + rep : ''}: ${r.error ? 'ERROR ' + r.error.slice(0, 160) : `load ${r.loadMs} ms, script ${r.scriptMs} ms (${r.perFrame?.map(x => x.script).join(' / ')})`}`);
    }
  }
}
const outFile = opt.out ?? `out/first-${ids.join('-')}.json`;
mkdirSync(dirname(resolve(outFile)), { recursive: true });
writeFileSync(resolve(outFile), JSON.stringify(out, null, 1));
console.log(JSON.stringify({ projects: ids, out: outFile }));
