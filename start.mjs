// Where the first frames after the flag spend their time, by frame number: scripts, our own JavaScript, waiting for
// the GPU, and within those the calls that hand over pictures (up) and prepare shaders (prog).
import {chromium} from 'playwright';
const FROM = [0, 1, 10, 60, 120];
const ORDER = ['skip', 'fast', 'sized', 'cpu', 'look', 'warm', 'warmsized', 'rival', 'rival', 'warmsized', 'warm', 'look', 'cpu', 'sized', 'fast'];
const PORT = {skip: 8124, sized: 8124, cpu: 8124, warmsized: 8125, look: 8126, fast: 8124, split: 8124, warm: 8125, warmsplit: 8125};
for (const id of process.argv.slice(2)) for (const name of ORDER) {
    const browser = await chromium.launch({channel: 'chrome', args: ['--ignore-gpu-blocklist', '--use-angle=metal']});
    try {
        const page = await browser.newPage({viewport: {width: 1280, height: 800}}), fast = !name.startsWith('rival');
        await page.addInitScript(name => {
            // Tries for the canvas drawings are rasterized on: made as large as the picture, or kept off the GPU.
            if (name.endsWith('sized')) { const clear = CanvasRenderingContext2D.prototype.clearRect; CanvasRenderingContext2D.prototype.clearRect = function (x, y, w, h) { const c = this.canvas; if (c.big || (c.width === 512 && c.height === 512)) { c.big = true; c.width = w; c.height = h; } else clear.call(this, x, y, w, h); }; }
            if (name === 'cpu') { const get = HTMLCanvasElement.prototype.getContext; HTMLCanvasElement.prototype.getContext = function (kind, o) { return get.call(this, kind, kind === '2d' ? {...o, willReadFrequently: true} : o); }; }

            const own = HTMLCanvasElement.prototype.getContext, acc = window.acc = {up: 0, ups: 0, prog: 0, draws: 0, px: 0};
            HTMLCanvasElement.prototype.getContext = function (kind, opts) {
                const gl = own.call(this, kind, opts);
                if (gl && kind === 'webgl2' && this.id !== 'rustwarp-canvas' && !gl.seen) {
                    // With acc.ops set, every call that gives the GPU work is waited for and booked by name.
                    const own2 = WebGL2RenderingContext.prototype, use = gl.useProgram.bind(gl), names = new Map(); let now = null, drawn = new Set(), fb = null;
                    gl.useProgram = p => { now = p; if (p && !names.has(p)) names.set(p, names.size); return use(p); };
                    const bind = gl.bindFramebuffer.bind(gl); gl.bindFramebuffer = (a, b) => { fb = b; return bind(a, b); };
                    const attach = gl.shaderSource.bind(gl); gl.shaderSource = (h, src) => { h.text = src; return attach(h, src); };
                    const at = gl.attachShader.bind(gl); gl.attachShader = (p, h) => { p.text = (p.text ?? '') + h.text; return at(p, h); };
                    for (const k in gl) {
                        if (typeof gl[k] !== 'function' || !/^(tex(Sub)?Image|texStorage|generateMipmap|buffer(Sub)?Data|clear$|clearBuffer|draw|blit|copyTex|renderbufferStorage|linkProgram|checkFramebufferStatus)/.test(k)) continue;
                        const f = gl[k].bind(gl);
                        // Chrome's finish() does not wait; reading a pixel back does.
                        const wait = () => {
                            const read = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING), pack = gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING);
                            if (!gl.probe) { const t = gl.getParameter(gl.TEXTURE_BINDING_2D); gl.probe = gl.createFramebuffer(); gl.probed = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, gl.probed); own2.texImage2D.call(gl, gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null); gl.bindTexture(gl.TEXTURE_2D, t); bind(gl.READ_FRAMEBUFFER, gl.probe); gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, gl.probed, 0); }
                            bind(gl.READ_FRAMEBUFFER, gl.probe); if (pack) gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
                            own2.readPixels.call(gl, 0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
                            bind(gl.READ_FRAMEBUFFER, read); if (pack) gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pack);
                        };
                        gl.waitGpu = wait;
                        gl[k] = (...a) => {
                            if (!acc.ops) { if (/^draw/.test(k)) drawn.add(now); return f(...a); }
                            wait(); const t = performance.now(), r = f(...a); wait(); const ms = performance.now() - t;
                            let key = k;
                            if (/^(tex|copyTex|bufferData|renderbuffer)/.test(k)) { const l = a.at(-1), n = v => typeof v === 'number'; key += ` ${a.filter(n).join(',')} ${l === null ? 'null' : typeof l === 'object' ? `${l.constructor.name} ${l.width ?? l.byteLength}x${l.height ?? ''}` : ''}`; }
                            if (/^draw/.test(k)) { key += ` p${names.get(now)}${drawn.has(now) ? '' : ' FIRST'} ${fb ? 'fb' : 'canvas'} [${(now?.text ?? '').match(/#define \w+|u_\w+/g)?.filter((x, i, l) => l.indexOf(x) === i).slice(-4).join(',')}]`; drawn.add(now); }
                            const o = acc.ops[key] ??= [0, 0, 0]; o[0]++; o[1] += ms; o[2] = Math.max(o[2], ms);
                            return r;
                        };
                    }
                }
                if (gl && kind === 'webgl2' && this.id !== 'rustwarp-canvas' && !gl.seen) {
                    gl.seen = true;
                    const timed = (keys, to, n) => { for (const k of keys) { const f = gl[k].bind(gl); gl[k] = (...a) => { const t = performance.now(), r = f(...a); acc[to] += performance.now() - t; if (n) acc[n]++; return r; }; } };
                    timed(['texImage2D', 'texSubImage2D', 'texImage3D', 'texSubImage3D', 'texStorage2D', 'texStorage3D', 'generateMipmap'], 'up', 'ups');
                    timed(['compileShader', 'linkProgram', 'getProgramParameter', 'getUniformLocation', 'getShaderParameter'], 'prog');
                    for (const k of ['drawArrays', 'drawArraysInstanced', 'drawElements', 'drawElementsInstanced']) { const f = gl[k].bind(gl); gl[k] = (...a) => { acc.draws++; return f(...a); }; }
                }
                return gl;
            };
        }, name);
        const began = performance.now();
        await page.goto(fast ? `http://localhost:${PORT[name]}/${id}?fps=60` : `http://localhost:8137/web/?fps=60#${id}`, {waitUntil: 'load', timeout: 60000});
        await (fast ? page.waitForFunction(() => document.body.innerText.includes('Project loaded'), null, {timeout: 60000, polling: 100}) : page.waitForFunction(() => !document.getElementById('start').hidden, null, {timeout: 60000, polling: 100}));
        const load = Math.round(performance.now() - began);
        await page.waitForTimeout(3000);
        const {out: r, ops, backlog} = await page.evaluate(async ([fast, split]) => {
            const px = new Uint8Array(4), out = []; let script = 0, t0 = 0, before, ops = null, backlog = 0;
            const start = () => { before = {...acc}; };
            const done = (gl, a) => { const b = performance.now(); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); const c = performance.now(); out.push([script, b - a - script, c - b, acc.up - before.up, acc.ups - before.ups, acc.prog - before.prog, acc.draws - before.draws, a - t0]); };
            // The first read of a canvas makes a pipeline of its own, which no player ever needs: have it made now.
            for (const c of document.querySelectorAll('canvas')) { if (c.id === 'rustwarp-canvas') continue; const g = c.getContext('webgl2'); if (g) { g.bindFramebuffer(g.FRAMEBUFFER, null); g.readPixels(0, 0, 1, 1, g.RGBA, g.UNSIGNED_BYTE, px); } }
            await new Promise(r => setTimeout(r, 200));
            t0 = performance.now();
            if (fast) {
                const step = vm.runtime._step;
                vm.runtime._step = function () {
                    const s = vm.blood.session(), n = s?.frame;
                    if (s && !s.timed) { s.timed = true; const w = s.twin.scheduler, run = w.stepThreads.bind(w); w.stepThreads = (...a) => { const t = performance.now(), r = run(...a); script = performance.now() - t; return r; }; }
                    script = 0; start();
                    if (s && !out.length) { const g = s.twin.renderer.gl, t = performance.now(); g.waitGpu(); backlog = performance.now() - t; if (split) acc.ops = {}; }
                    const t = performance.now(), r = step.apply(this, arguments);
                    if (acc.ops && s && s.frame > n) { ops = acc.ops; acc.ops = null; }
                    if (s && s.frame > n) done(s.twin.renderer.gl, t);
                    return r;
                };
                vm.greenFlag();
            } else {
                const {player, canvas} = __cur(), step = player.step.bind(player), draw = player.draw.bind(player), gl = player.renderer.gl; let a = 0;
                canvas.width = player.width; canvas.height = player.height; player.renderer.invalidate();
                player.step = () => { start(); if (split && !out.length) { gl.waitGpu(); acc.ops = {}; } a = performance.now(); step(); script = performance.now() - a; };
                player.draw = () => { const r = draw(); if (acc.ops) { ops = acc.ops; acc.ops = null; } done(gl, a); return r; };
                document.getElementById('start').hidden = true; player.greenFlag();
            }
            await new Promise(r => setTimeout(r, 1500));
            return {out, ops, backlog};
        }, [fast, name.endsWith('split')]);
        const mean = (l, k) => (l.reduce((a, f) => a + f[k], 0) / l.length).toFixed(2);
        if (name === 'skip') { await browser.close(); continue; }
        console.log('ROW', id, name, 'load', load, 'frames', r.length, 'first frame begins', r[0][7].toFixed(0));
        if (ops) { console.log('ROW', id, name, 'backlog', backlog.toFixed(1)); for (const [k, [n, sum, most]] of Object.entries(ops).sort((a, b) => b[1][1] - a[1][1]).slice(0, 7)) console.log('ROW', id, name, 'OP', sum.toFixed(1).padStart(7), 'n', String(n).padStart(5), 'most', most.toFixed(1).padStart(6), k); }
        FROM.forEach((a, i) => { const l = r.slice(a, FROM[i + 1] ?? r.length); if (l.length) console.log('ROW', id.padEnd(11), name.padEnd(6), String(a + 1).padStart(4), ['script', 'js', 'gpu', 'up', 'ups', 'prog', 'draws'].map((n, k) => `${n} ${mean(l, k).padStart(7)}`).join('  '), ' worst', Math.max(...l.map(f => f[0] + f[1] + f[2])).toFixed(1)); });
    } catch (e) { console.log('ROW', id, name, String(e).slice(0, 160)); }
    await browser.close();
}
process.exit(0);
