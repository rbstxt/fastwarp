// How fast can each player go: steps and draws one frame after the other, waiting for the GPU only once per 30 frames.
// Beside it the time with a wait after every frame, and what such a wait costs when nothing but a clear was drawn.
import {chromium} from 'playwright';
const pages = {fast: id => `http://localhost:8124/${id}?fps=60`, look: id => `http://localhost:8126/${id}?fps=60`, rival: id => `http://localhost:8137/web/?fps=60#${id}`};
const ORDER = ['look', 'rival'];
let floor = true;
for (const id of process.argv.slice(2)) for (const name of ORDER) {
    const browser = await chromium.launch({channel: 'chrome', args: ['--ignore-gpu-blocklist', '--use-angle=swiftshader', '--enable-unsafe-swiftshader']});
    try {
        const page = await browser.newPage({viewport: {width: 1280, height: 800}}), fast = name !== 'rival';
        if (!floor) {
            floor = true;
            console.log('ROW floor ms per frame: clear + wait', await page.evaluate(async () => {
                const c = document.createElement('canvas'); c.width = 480; c.height = 360; document.body.append(c);
                const gl = c.getContext('webgl2', {alpha: false, antialias: false}), px = new Uint8Array(4), out = [];
                for (let i = 0; i < 90; i++) { await new Promise(requestAnimationFrame); const t = performance.now(); gl.clearColor(i / 90, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); out.push(performance.now() - t); }
                const a = out.slice(20).sort((x, y) => x - y); out.length = 0;
                for (let i = 0; i < 60; i++) { await new Promise(requestAnimationFrame); const t = performance.now(); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); out.push(performance.now() - t); }
                const b = out.slice(20).sort((x, y) => x - y);
                return `median ${a[35].toFixed(2)}, wait alone ${b[20].toFixed(2)}`;
            }));
        }
        await page.goto(pages[name](id), {waitUntil: 'load', timeout: 60000});
        await (fast ? page.waitForFunction(() => document.body.innerText.includes('Project loaded'), null, {timeout: 60000, polling: 100}) : page.waitForFunction(() => !document.getElementById('start').hidden, null, {timeout: 60000, polling: 100}));
        await page.waitForTimeout(1500);
        const r = await page.evaluate(async fast => {
            const px = new Uint8Array(4), sleep = ms => new Promise(r => setTimeout(r, ms)), hold = {on: false};
            let gl, frame, count;
            if (fast) {
                const own = vm.runtime._step; vm.greenFlag();
                await sleep(2500);
                const s = vm.blood.session(); if (!s) throw Error('not on the engine');
                gl = s.twin.renderer.gl; count = () => s.frame; s.twin.renderer.isBehind = () => false; // fences only pass between tasks: the player would skip its turns here
                vm.runtime._step = function () { if (!hold.on) return own.apply(this, arguments); };
                frame = () => own.call(vm.runtime);
            } else {
                const {player, canvas} = __cur(); gl = player.renderer.gl; canvas.width = player.width; canvas.height = player.height; player.renderer.invalidate();
                const step = player.step.bind(player), draw = player.draw.bind(player);
                document.getElementById('start').hidden = true; player.greenFlag();
                await sleep(2500);
                player.step = () => { if (!hold.on) step(); }; player.draw = () => { if (!hold.on) return draw(); };
                frame = () => { step(); draw(); };
            }
            hold.on = true; await sleep(50);
            const tally = {}, seq = [], P = Object.getPrototypeOf(gl); let rec = false, bytes = 0, inst = 0, verts = 0;
            const size = (n, a) => { const d = a.find(x => x && x.byteLength !== undefined); if (!d) return 0; if (n === 'bufferSubData' && a.length > 4) return a[4] * (d.BYTES_PER_ELEMENT || 1); if (n === 'bufferData' && a.length > 4) return a[4] * (d.BYTES_PER_ELEMENT || 1); return d.byteLength; };
            for (const n of Object.getOwnPropertyNames(P)) { const d = Object.getOwnPropertyDescriptor(P, n); if (typeof d.value !== 'function') continue; const f = d.value;
                gl[n] = function (...a) { if (rec) { tally[n] = (tally[n] || 0) + 1; const b = /^buffer|^tex/.test(n) ? size(n, a) : 0; bytes += b;
                    if (n === 'drawArraysInstanced') { inst += a[3]; verts += a[2] * a[3]; } else if (n === 'drawArrays') verts += a[2]; else if (n === 'drawElementsInstanced') { inst += a[4]; verts += a[1] * a[4]; } else if (n === 'drawElements') verts += a[1];
                    if (seq.length < 400 && !/uniform|vertexAttrib|getError/.test(n)) seq.push(n + '(' + a.map(x => typeof x === 'number' ? x : x === null ? 'null' : x && x.byteLength !== undefined ? 'B' + x.byteLength : typeof x === 'object' ? (x.__n ??= (window.__k = (window.__k || 0) + 1), x.constructor.name.slice(5, 9) + x.__n) : String(x)).join(',') + ')'); } return f.apply(gl, a); }; }
            const out = [];
            for (let k = 0; k < 6; k++) { for (let i = 0; i < 20; i++) frame(); for (const q in tally) delete tally[q]; bytes = inst = verts = 0; seq.length = 0; const c0 = count?.(); rec = true; for (let i = 0; i < 4; i++) frame(); rec = false; out.push({ran: count ? count() - c0 : 4, bytes: bytes / 4 | 0, inst: inst / 4, verts: verts / 4, ...Object.fromEntries(Object.entries(tally).sort((a, b) => b[1] - a[1]).slice(0, 22).map(([a, b]) => [a, b / 4]))}); }
            return {out, seq: seq.slice(0, 160), attrs: gl.getContextAttributes(), size: gl.drawingBufferWidth + 'x' + gl.drawingBufferHeight};
        }, fast);
for (const o of r.out) console.log('ROW', id, name, JSON.stringify(o)); console.log('ROW', id, name, 'SEQ', JSON.stringify(r.attrs), r.size, r.seq.join(' '));
    } catch (e) { console.log('ROW', id, name, String(e).slice(0, 160)); }
    await browser.close();
}
process.exit(0);
