// Per project, three rounds each: load, flag to first frame, longest gap between frames in the first 10 s,
// the spans over 20 ms with their names, and the memory of the browser at the end. Only numbers are printed.
import {chromium} from 'playwright';
import {execSync} from 'node:child_process';
const ROUNDS = 3, BUILDS = process.env.NEW_ONLY ? ['new'] : (process.env.HAS_NEW === '0' ? ['base'] : ['base', 'new']);
const PORT = {base: 8124, new: 8125};
const rss = () => {
    let sum = 0;
    for (const line of execSync('ps -axo rss=,comm=').toString().split('\n')) if (/Google Chrome/.test(line)) sum += parseInt(line, 10) || 0;
    return Math.round(sum / 1024);
};
const online = async port => { try { return (await fetch(`http://localhost:${port}/`)).ok; } catch { return false; } };
const builds = [];
for (const b of ['base', 'new']) if (await online(PORT[b])) builds.push(b);
for (const id of process.argv.slice(2)) for (let round = 1; round <= ROUNDS; round++) for (const name of builds) {
    const browser = await chromium.launch({channel: 'chrome', args: ['--ignore-gpu-blocklist', '--use-angle=metal']});
    try {
        const page = await browser.newPage({viewport: {width: 1280, height: 800}});
        await page.addInitScript(() => {
            const spans = window.spans = [], origin = performance.now();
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
            lateAsync(window, 'createImageBitmap', 'decode createImageBitmap', (_, a) => size(a[0]));
            lateAsync(HTMLImageElement.prototype, 'decode', 'decode img.decode', t => size(t));
            sync(CanvasRenderingContext2D.prototype, 'drawImage', 'draw to canvas', (c, a) => `src ${size(a[0])} -> ${c.canvas.width}x${c.canvas.height}`);
            sync(CanvasRenderingContext2D.prototype, 'getImageData', 'readback getImageData', (c, a) => `${a[2]}x${a[3]}`);
            sync(CanvasRenderingContext2D.prototype, 'putImageData', 'putImageData', () => '');
            for (const proto of [WebGL2RenderingContext.prototype, WebGLRenderingContext.prototype]) {
                for (const key of ['texImage2D', 'texSubImage2D']) {
                    const own = proto[key];
                    proto[key] = function (...a) {
                        const t = performance.now(), r = own.apply(this, a);
                        const src = a.find(x => x && typeof x === 'object' && (x.width || x.data || x.byteLength));
                        note('upload ' + key, t, performance.now() - t, size(src) + (key === 'texSubImage2D' ? ` at ${a[2]},${a[3]} ${a[4]}x${a[5]}` : ''));
                        return r;
                    };
                }
                sync(proto, 'readPixels', 'readback readPixels', (g, a) => `${a[2]}x${a[3]}`);
                sync(proto, 'generateMipmap', 'mipmap', () => '');
            }
            new PerformanceObserver(list => { for (const e of list.getEntries()) if (e.duration > 20) spans.push(['longtask', Math.round(e.startTime - origin), +e.duration.toFixed(1), '']); }).observe({type: 'longtask', buffered: true});
        });
        const began = performance.now();
        await page.goto(`http://localhost:${PORT[name]}/${id}?fps=60`, {waitUntil: 'load', timeout: 90000});
        await page.waitForFunction(() => document.body.innerText.includes('Project loaded'), null, {timeout: 90000, polling: 100});
        const load = Math.round(performance.now() - began);
        await page.waitForTimeout(3000);
        const loadSpans = await page.evaluate(() => { const s = window.spans.slice(); window.spans.length = 0; return s; });
        const marks = await page.evaluate(() => performance.getEntriesByType('measure').filter(m => m.duration > 20).map(m => [m.name, Math.round(m.startTime), +m.duration.toFixed(1)]));
        const r = await page.evaluate(async () => {
            const px = new Uint8Array(4), frames = []; let t0 = 0;
            const step = vm.runtime._step;
            vm.runtime._step = function () {
                const s = vm.blood.session(), n = s?.frame;
                const r = step.apply(this, arguments);
                if (s && s.frame > n) { const g = s.twin.renderer.gl; g.readPixels(0, 0, 1, 1, g.RGBA, g.UNSIGNED_BYTE, px); frames.push(performance.now() - t0); }
                return r;
            };
            t0 = performance.now();
            vm.greenFlag();
            await new Promise(r => setTimeout(r, 10000));
            const mem = performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : -1;
            return {frames, mem, spans: window.spans};
        });
        const mb = rss();
        let gap = r.frames.length ? r.frames[0] : null, worst = 0, after = 0;
        for (let i = 1; i < r.frames.length; i++) { const d = r.frames[i] - r.frames[i - 1]; worst = Math.max(worst, d); if (i > 1 || true) after = Math.max(after, d); }
        console.log('ROW', id, name, 'round', round, 'load', load, 'first', r.frames.length ? r.frames[0].toFixed(0) : 'NONE', 'frames', r.frames.length,
            'maxgap-after-first', worst.toFixed(0), 'maxgap-incl-first', Math.max(worst, r.frames[0] ?? 10000).toFixed(0), 'rssMB', mb, 'jsheapMB', r.mem);
        for (const s of loadSpans.sort((a, b) => b[2] - a[2]).slice(0, 12)) console.log('ROW', id, name, 'round', round, 'LOADSPAN', s.join(' | '));
        for (const m of marks.slice(0, 12)) console.log('ROW', id, name, 'round', round, 'MARK', m.join(' | '));
        for (const s of r.spans.filter(s => s[1] < 12000).sort((a, b) => a[1] - b[1]).slice(0, 25)) console.log('ROW', id, name, 'round', round, 'SPAN', s.join(' | '));
    } catch (e) { console.log('ROW', id, name, 'round', round, String(e).slice(0, 200)); }
    await browser.close();
}
process.exit(0);
