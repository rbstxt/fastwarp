// How fast can each player go: steps and draws one frame after the other, waiting for the GPU only once per 30 frames.
// Beside it the time with a wait after every frame, and what such a wait costs when nothing but a clear was drawn.
import {chromium} from 'playwright';
const pages = {fast: id => `http://localhost:8124/${id}?fps=60`, look: id => `http://localhost:8126/${id}?fps=60`, rival: id => `http://localhost:8137/web/?fps=60#${id}`};
const ORDER = ['fast', 'rival', 'look', 'look', 'rival', 'fast'];
let floor = false;
for (const id of process.argv.slice(2)) for (const name of ORDER) {
    const browser = await chromium.launch({channel: 'chrome', args: ['--ignore-gpu-blocklist', '--use-angle=metal']});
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
            const wait = () => { const b = gl.getParameter(gl.FRAMEBUFFER_BINDING); if (b) gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); if (b) gl.bindFramebuffer(gl.FRAMEBUFFER, b); };
            const free = [], tied = [];
            hold.on = true; await sleep(50);
            const from = count?.();
            for (let k = 0; k < 8; k++) {
                wait(); let t = performance.now(); for (let i = 0; i < 30; i++) frame(); const js = performance.now() - t; wait(); free.push([(performance.now() - t) / 30, js / 30]);
                await sleep(16);
                wait(); t = performance.now(); for (let i = 0; i < 8; i++) { frame(); wait(); } tied.push((performance.now() - t) / 8);
                await sleep(16);
                if (free.reduce((a, b) => a + b[0] * 30, 0) > 9000) break;
            }
            const mid = l => l.sort((a, b) => a - b)[l.length >> 1];
            if (count && count() - from < free.length * 38 * 0.9) throw Error(`ran only ${count() - from} of ${free.length * 38}`);
            return {free: mid(free.map(f => f[0])), js: mid(free.map(f => f[1])), tied: mid(tied), ran: count ? count() - from : free.length * 38, asked: free.length * 38, size: gl.drawingBufferWidth + 'x' + gl.drawingBufferHeight};
        }, fast);
        console.log('ROW', id, name, 'free', r.free.toFixed(3), 'js', r.js.toFixed(3), 'tied', r.tied.toFixed(3), 'ran', r.ran + '/' + r.asked, r.size);
    } catch (e) { console.log('ROW', id, name, String(e).slice(0, 160)); }
    await browser.close();
}
process.exit(0);
