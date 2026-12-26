// Per project, three rounds each: load, flag to first frame, longest gap between frames in the first 10 s,
// the spans over 20 ms with their names, and the memory of the browser at the end. Only numbers are printed.
import {chromium} from 'playwright';
import {execSync} from 'node:child_process';
const ROUNDS = 3, BUILDS = process.env.NEW_ONLY ? ['new'] : (process.env.HAS_NEW === '0' ? ['base'] : ['base', 'new']);
const PORT = {base: 8124, new: 8125};
const rss = () => {
    let sum = 0; const by = {};
    for (const line of execSync('ps -axo rss=,command=').toString().split('\n')) {
        if (!/Google Chrome/.test(line)) continue;
        const kb = parseInt(line, 10) || 0, kind = (line.match(/--type=([\w-]+)/) || [0, 'browser'])[1];
        sum += kb; by[kind] = (by[kind] || 0) + kb;
    }
    rss.by = Object.entries(by).map(([k, v]) => `${k}=${Math.round(v / 1024)}`).join(' ');
    return Math.round(sum / 1024);
};
const online = async port => { try { return (await fetch(`http://localhost:${port}/`)).ok; } catch { return false; } };
const TRACE = process.env.TRACE === '1';
const builds = [];
for (const b of ['base', 'new']) if (await online(PORT[b])) builds.push(b);
for (const id of process.argv.slice(2)) for (let round = 1; round <= (TRACE ? 1 : ROUNDS); round++) for (const name of TRACE ? ['base'] : builds.flatMap(b => [b, b + 'split'])) {
    const browser = await chromium.launch({channel: 'chrome', args: ['--ignore-gpu-blocklist', '--use-angle=metal']});
    try {
        const page = await browser.newPage({viewport: {width: 1280, height: 800}});
        await page.addInitScript(() => {
            const spans = window.spans = [], origin = window.origin0 = performance.now();
            const note = (name, t, ms, info) => { if (ms > 20) spans.push([name, Math.round(t - origin), +ms.toFixed(1), info]); };
            const size = s => s ? (s.width ? `${s.width}x${s.height}` : s.size ? `${s.size}B` : '?') : '-';
            const sync = (proto, key, label, info) => {
                const own = proto[key];
                proto[key] = function (...a) { const t = performance.now(), r = own.apply(this, a); note(label, t, performance.now() - t, info ? info(this, a) : ''); return r; };
            };
            const lateAsync = (obj, key, label, info) => {
                const own = obj[key];
                obj[key] = function (...a) { const t = performance.now(), p = own.apply(this, a); const done = () => note(label, t, performance.now() - t, info ? info(this, a) : ''); p.then(done, done); return p; };
            };
            // Counts the pictures waiting in the browser's decode queue at any moment, and keeps
            // every decode as an event: when it started, when it ended, and whose call it was.
            // openSome/openAll are background warming; anything else was asked for by the frame.
            const queue = window.decodeQueue = {waiting: 0, most: 0, started: 0, finished: 0};
            const events = window.decodeEvents = [];
            const why = () => {
                const stack = new Error().stack || '';
                if (/openSome/.test(stack)) return 'openSome';
                if (/openAll/.test(stack)) return 'openAll';
                if (/openScript/.test(stack)) return 'openScript';
                return 'demand';
            };
            const countAsync = (obj, key, kind) => {
                const own = obj[key];
                obj[key] = function (...a) {
                    queue.started++; queue.waiting++; queue.most = Math.max(queue.most, queue.waiting);
                    const t = Math.round(performance.now() - origin), w = events.length < 4000 ? why() : '?';
                    const event = events.length < 4000 ? [kind, t, 0, w] : null;
                    if (event) events.push(event);
                    const p = own.apply(this, a);
                    const done = () => {
                        queue.waiting--; queue.finished++;
                        if (event) event[2] = Math.round(performance.now() - origin);
                    };
                    p.then(done, done);
                    return p;
                };
            };
            countAsync(window, 'createImageBitmap', 'cib');
            countAsync(HTMLImageElement.prototype, 'decode', 'img');
            lateAsync(window, 'createImageBitmap', 'decode createImageBitmap', (_, a) => size(a[0]));
            lateAsync(HTMLImageElement.prototype, 'decode', 'decode img.decode', t => size(t));
            sync(CanvasRenderingContext2D.prototype, 'drawImage', 'draw to canvas', (c, a) => `src ${size(a[0])} -> ${c.canvas.width}x${c.canvas.height}`);
            sync(CanvasRenderingContext2D.prototype, 'getImageData', 'readback getImageData', (c, a) => `${a[2]}x${a[3]}`);
            sync(CanvasRenderingContext2D.prototype, 'putImageData', 'putImageData', () => '');
            const acc = window.acc = {ops: null, upN: 0, upMB: 0, big: [], phase: 'load'};
            const opsKey = (gl, key, a) => {
                if (/^draw/.test(key)) return key + ' ' + (gl.getParameter(gl.CURRENT_PROGRAM)?.__n ?? '?');
                return key;
            };
            for (const proto of [WebGL2RenderingContext.prototype, WebGLRenderingContext.prototype]) {
                for (const key of ['texImage2D', 'texSubImage2D']) {
                    const own = proto[key];
                    proto[key] = function (...a) {
                        const t = performance.now(), r = own.apply(this, a);
                        const src = a.find(x => x && typeof x === 'object' && (x.width || x.data || x.byteLength));
                        let w = 0, h = 0;
                        if (src && src.width) { w = src.width; h = src.height; }
                        else if (key === 'texSubImage2D') { w = a[4]; h = a[5]; }
                        else if (typeof a[3] === 'number') { w = a[3]; h = a[4]; }
                        if (typeof w === 'number' && w > 0) {
                            acc.upN++; acc.upMB += w * h * 4 / 1048576;
                            if (w * h >= 250000 && acc.big.length < 40) acc.big.push(`${acc.phase} ${key} ${w}x${h} ${Math.round(performance.now() - origin)}ms`);
                        }
                        note('upload ' + key, t, performance.now() - t, size(src) + (key === 'texSubImage2D' ? ` at ${a[2]},${a[3]} ${a[4]}x${a[5]}` : ''));
                        return r;
                    };
                }
                for (const key of ['texImage2D', 'texSubImage2D', 'texStorage2D', 'generateMipmap', 'drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced', 'clear', 'blitFramebuffer', 'copyTexSubImage2D', 'copyTexImage2D']) {
                    const own = proto[key]; if (!own) continue;
                    proto[key] = function (...a) {
                        if (!acc.ops) return own.apply(this, a);
                        const t = performance.now(), r = own.apply(this, a); this.finish(); const ms = performance.now() - t;
                        let k = key;
                        if (/tex(Sub)?Image2D/.test(key)) { const src = a.find(x => x && typeof x === 'object' && x.width); k += ' ' + (src ? src.width + 'x' + src.height : key === 'texSubImage2D' ? a[4] + 'x' + a[5] : a[3] + 'x' + a[4]); }
                        const o = acc.ops[k] ??= [0, 0, 0]; o[0]++; o[1] += ms; o[2] = Math.max(o[2], ms);
                        return r;
                    };
                }
                sync(proto, 'readPixels', 'readback readPixels', (g, a) => `${a[2]}x${a[3]}`);
                sync(proto, 'generateMipmap', 'mipmap', () => '');
            }
            new PerformanceObserver(list => { for (const e of list.getEntries()) if (e.duration > 20) spans.push(['longtask', Math.round(e.startTime - origin), +e.duration.toFixed(1), '']); }).observe({type: 'longtask', buffered: true});
        });
        const began = performance.now();
        await page.goto(`http://localhost:${PORT[name.replace('split', '')]}/${id}?fps=60`, {waitUntil: 'load', timeout: 90000});
        await page.waitForFunction(() => document.body.innerText.includes('Project loaded'), null, {timeout: 90000, polling: 100});
        const load = Math.round(performance.now() - began);
        await page.waitForTimeout(3000);
        const loadSpans = await page.evaluate(() => { const s = window.spans.slice(); window.spans.length = 0; return s; });
        const loadUp = await page.evaluate(() => [acc.upN, Math.round(acc.upMB), acc.big.slice()]);
        const marks = await page.evaluate(() => performance.getEntriesByType('measure').filter(m => m.duration > 20).map(m => [m.name, Math.round(m.startTime), +m.duration.toFixed(1)]));
        if (TRACE) await browser.startTracing(page, {categories: ['toplevel', 'gpu', 'viz', 'cc', 'blink', 'blink.user_timing', 'disabled-by-default-gpu.service', 'v8', 'ui', 'media']});
        const r = await page.evaluate(async SPLIT => {
            acc.phase = 'flag';
            const queueAtFlag = {...window.decodeQueue};
            const flagAt = performance.now() - (window.origin0 || 0);
            const px = new Uint8Array(4), frames = []; let t0 = 0;
            const step = vm.runtime._step;
            vm.runtime._step = function () {
                const s = vm.blood.session(), n = s?.frame;
                if (s && !frames.length && SPLIT && !acc.ops) { const g = s.twin.renderer.gl, t = performance.now(); g.finish(); acc.backlog = performance.now() - t; acc.ops = {}; }
                const r = step.apply(this, arguments);
                if (s && s.frame > n && acc.ops) { acc.opsDone = acc.ops; acc.ops = null; }
                if (s && s.frame > n) { const g = s.twin.renderer.gl; g.readPixels(0, 0, 1, 1, g.RGBA, g.UNSIGNED_BYTE, px); frames.push(performance.now() - t0); }
                return r;
            };
            t0 = performance.now();
            performance.mark('FLAG');
            vm.greenFlag();
            await new Promise(r => setTimeout(r, 10000));
            const mem = performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : -1;
            const costumeStats = {total: 0, svg: 0, bitmap: 0, opened: 0, closed: -1, unready: -1, worn: 0};
            const c = vm.blood?.session?.()?.twin?.renderer?.costumes;
            if (c) {
                costumeStats.closed = c.closed?.size ?? -1;
                costumeStats.unready = c.unready?.size ?? -1;
                for (const one of Object.values(c.costumes)) {
                    costumeStats.total++;
                    costumeStats[one.type === 'svg' ? 'svg' : 'bitmap']++;
                    if (one.opening || one.imageLoaded) costumeStats.opened++;
                    if (one.worn) costumeStats.worn++;
                }
            }
            const retention = {svgTextKB: 0, silhouetteKB: 0, sources: 0, sourcesGone: 0, variants: 0, photoVariants: 0};
            if (c) {
                for (const one of Object.values(c.costumes)) {
                    if (!one) continue;
                    if (one.source && one.sourceSize) retention.svgTextKB += (one.sourceSize / 1024);
                    if (one.silhouette && one.silhouette._colorData) retention.silhouetteKB += (one.silhouette._colorData.byteLength / 1024);
                    if (one.early && one.early.silhouette && one.early.silhouette._colorData) retention.silhouetteKB += (one.early.silhouette._colorData.byteLength / 1024);
                    if (one.source && (one.source.naturalWidth || one.source.width)) retention.sources++;
                    else retention.sourcesGone++;
                    retention.variants += one.variants ? one.variants.size : 0;
                }
                retention.svgTextKB = Math.round(retention.svgTextKB);
                retention.silhouetteKB = Math.round(retention.silhouetteKB);
            }
            return {frames, mem, spans: window.spans, ops: acc.opsDone, backlog: acc.backlog, up: [acc.upN, Math.round(acc.upMB)], big: acc.big, costumeStats, queueAtFlag, flagAt, decodeEvents: window.decodeEvents, queueEnd: {...window.decodeQueue}, retention};
        }, name.endsWith('split'));
        const mb = rss();
        const retention = r.retention ? `svgText ${r.retention.svgTextKB}KB silhouettes ${r.retention.silhouetteKB}KB sources ${r.retention.sources}/${r.retention.sources + r.retention.sourcesGone} variants ${r.retention.variants}` : '';
        if (TRACE) {
            const events = JSON.parse((await browser.stopTracing()).toString()).traceEvents ?? JSON.parse((await browser.stopTracing()).toString());
            const pname = new Map(), tname = new Map();
            for (const e of events) if (e.ph === 'M') { if (e.name === 'process_name') pname.set(e.pid, e.args.name); if (e.name === 'thread_name') tname.set(e.pid + ':' + e.tid, e.args.name); }
            const flag = events.find(e => e.name === 'FLAG')?.ts ?? 0;
            const win = events.filter(e => e.ph === 'X' && e.ts >= flag && e.ts < flag + 3e6 && e.dur > 5000);
            const group = new Map();
            for (const e of win) { const k = `${pname.get(e.pid)}/${tname.get(e.pid + ':' + e.tid)}`; const g = group.get(k) ?? {n: 0, sum: 0}; g.n++; g.sum += e.dur; group.set(k, g); }
            for (const [k, g] of [...group].sort((a, b) => b[1].sum - a[1].sum).slice(0, 12)) console.log('ROW', id, 'TRACETHREAD', k, 'n', g.n, 'ms', (g.sum / 1000).toFixed(0));
            for (const e of win.sort((a, b) => b.dur - a.dur).slice(0, 40)) console.log('ROW', id, 'TRACE', `+${((e.ts - flag) / 1000).toFixed(0)}ms`, (e.dur / 1000).toFixed(0) + 'ms', pname.get(e.pid), '/', tname.get(e.pid + ':' + e.tid), '|', e.cat, '|', e.name, JSON.stringify(e.args ?? {}).slice(0, 120));
        }
        let gap = r.frames.length ? r.frames[0] : null, worst = 0, after = 0;
        for (let i = 1; i < r.frames.length; i++) { const d = r.frames[i] - r.frames[i - 1]; worst = Math.max(worst, d); if (i > 1 || true) after = Math.max(after, d); }
        console.log('ROW', id, name, 'round', round, 'load', load, 'first', r.frames.length ? r.frames[0].toFixed(0) : 'NONE', 'frames', r.frames.length,
            'maxgap-after-first', worst.toFixed(0), 'maxgap-incl-first', Math.max(worst, r.frames[0] ?? 10000).toFixed(0), 'rssMB', mb, `(${rss.by})`, 'jsheapMB', r.mem, retention);
        console.log('ROW', id, name, 'round', round, 'UPLOADS before flag', loadUp[0], loadUp[1] + 'MB', 'total', r.up[0], r.up[1] + 'MB');
        if (r.costumeStats) {
            console.log('ROW', id, name, 'round', round, 'COSTUMES', JSON.stringify(r.costumeStats), 'QUEUE-AT-FLAG', JSON.stringify(r.queueAtFlag), 'FLAGAT', Math.round(r.flagAt), 'QUEUE-END', JSON.stringify(r.queueEnd));
            // Decodes grouped by why and by before/after the flag, with how long each took.
            const groups = {};
            for (const [kind, start, end, w] of r.decodeEvents || []) {
                const when = start < r.flagAt ? 'before' : 'after';
                const key = w + '-' + when;
                const g = groups[key] ??= {n: 0, ms: 0, open: 0};
                g.n++;
                if (end) g.ms += end - start; else g.open++;
            }
            console.log('ROW', id, name, 'round', round, 'DECODES', JSON.stringify(groups));
        }
        for (const b of r.big) console.log('ROW', id, name, 'round', round, 'BIG', b);
        if (r.ops) { console.log('ROW', id, name, 'round', round, 'BACKLOG', r.backlog?.toFixed(1)); for (const [k, [n, sum, most]] of Object.entries(r.ops).sort((a, b) => b[1][1] - a[1][1]).slice(0, 10)) console.log('ROW', id, name, 'round', round, 'OP', sum.toFixed(1), 'n', n, 'most', most.toFixed(1), k); }
        for (const s of loadSpans.sort((a, b) => b[2] - a[2]).slice(0, 12)) console.log('ROW', id, name, 'round', round, 'LOADSPAN', s.join(' | '));
        for (const m of marks.slice(0, 12)) console.log('ROW', id, name, 'round', round, 'MARK', m.join(' | '));
        for (const s of r.spans.filter(s => s[1] < 12000).sort((a, b) => a[1] - b[1]).slice(0, 25)) console.log('ROW', id, name, 'round', round, 'SPAN', s.join(' | '));
    } catch (e) { console.log('ROW', id, name, 'round', round, String(e).slice(0, 200)); }
    await browser.close();
}
process.exit(0);
