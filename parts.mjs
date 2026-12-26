// What a drawn frame is made of, and what single changes to the context or the page do to it.
import {chromium} from 'playwright';
const VARIANTS = {base: '', provoke: 'provoke', nodepth: 'nodepth', noui: 'noui', both: 'provoke nodepth', rival: null};
const med = l => [...l].sort((a, b) => a - b)[l.length >> 1];
for (const id of process.argv.slice(2)) for (const [name, flags] of Object.entries(VARIANTS)) {
    const browser = await chromium.launch({channel: 'chrome', args: ['--ignore-gpu-blocklist', '--use-angle=metal']});
    try {
        const page = await browser.newPage({viewport: {width: 1280, height: 800}});
        await page.addInitScript(flags => {
            const own = HTMLCanvasElement.prototype.getContext;
            HTMLCanvasElement.prototype.getContext = function (kind, opts) {
                const stage = this.id === 'blood-canvas';
                if (stage && kind === 'webgl2' && flags?.includes('nodepth')) opts = {...opts, depth: false};
                const gl = own.call(this, kind, opts);
                if (stage && gl && kind === 'webgl2' && !gl.seen) { gl.seen = true; if (flags?.includes('provoke')) { const x = gl.getExtension('WEBGL_provoking_vertex'); x?.provokingVertexWEBGL(x.FIRST_VERTEX_CONVENTION_WEBGL); window.provoked = !!x; } }
                return gl;
            };
        }, flags);
        const fast = flags !== null;
        await page.goto(fast ? `http://localhost:8124/${id}?fps=60` : `http://localhost:8137/web/?fps=60#${id}`, {waitUntil: 'load', timeout: 60000});
        await (fast ? page.waitForFunction(() => document.body.innerText.includes('Project loaded'), null, {timeout: 60000, polling: 200}) : page.waitForFunction(() => !document.getElementById('start').hidden, null, {timeout: 60000, polling: 200}));
        await page.waitForTimeout(2000);
        const r = await page.evaluate(async ([fast, flags]) => {
            const px = new Uint8Array(4), out = []; let calls = 0, script = 0;
            const count = gl => { for (const k of ['drawArrays', 'drawArraysInstanced', 'drawElements', 'drawElementsInstanced']) { const f = gl[k].bind(gl); gl[k] = (...a) => { calls++; return f(...a); }; } };
            // js: everything but the scripts up to the last call; gpu: until the GPU is done.
            const done = (gl, a) => { const b = performance.now(); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); out.push([script, b - a - script, performance.now() - b, calls]); calls = 0; };
            if (fast) {
                if (flags.includes('noui')) document.getElementById('rustwarp-canvas').style.display = 'none';
                const step = vm.runtime._step;
                vm.runtime._step = function () {
                    const s = vm.blood.session(), n = s?.frame;
                    if (s && !s.timed) { s.timed = true; count(s.twin.renderer.gl); const w = s.twin.scheduler, run = w.stepThreads.bind(w); w.stepThreads = (...a) => { const t = performance.now(), r = run(...a); script = performance.now() - t; return r; }; }
                    script = 0; calls = 0;
                    const t = performance.now(), r = step.apply(this, arguments);
                    if (s && s.frame > n) done(s.twin.renderer.gl, t);
                    return r;
                };
                vm.greenFlag();
            } else {
                const {player, canvas} = __cur(), step = player.step.bind(player), draw = player.draw.bind(player), gl = player.renderer.gl; let a = 0;
                canvas.width = player.width; canvas.height = player.height; player.renderer.invalidate(); count(gl);
                player.step = () => { a = performance.now(); step(); script = performance.now() - a; };
                player.draw = () => { const r = draw(); done(gl, a); return r; };
                document.getElementById('start').hidden = true; player.greenFlag();
            }
            await new Promise(r => setTimeout(r, 6000));
            return out;
        }, [fast, flags ?? '']);
        const late = r.slice(r.length >> 1), col = k => +med(late.map(f => f[k])).toFixed(2);
        console.log('ROW', id.padEnd(11), name.padEnd(8), 'frames', r.length, 'script', col(0), 'js', col(1), 'gpu', col(2), 'draws', col(3), name === 'provoke' ? await page.evaluate(() => window.provoked) : '');
    } catch (e) { console.log('ROW', id, name, String(e).slice(0, 160)); }
    await browser.close();
}
process.exit(0);
