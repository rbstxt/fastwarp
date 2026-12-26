// The first seconds of a movie in two builds in turn: frames shown, and how long each takes to draw until the GPU is done.
// Then, in the new build, every 10th frame is drawn with and without cropping and compared pixel by pixel.
import {chromium} from 'playwright';
const id = process.argv[2], browser = await chromium.launch({channel: 'chrome', args: ['--ignore-gpu-blocklist', '--use-angle=metal']});
const med = l => l.length ? [...l].sort((a, b) => a - b)[l.length >> 1] : NaN;
const visit = async (port, mode) => {
    const page = await browser.newPage({viewport: {width: 1280, height: 800}});
    page.on('pageerror', e => console.log('page error', String(e).slice(0, 200)));
    await page.goto(`http://localhost:${port}/${id}?fps=60`, {waitUntil: 'load', timeout: 60000});
    await page.waitForFunction(() => document.body.innerText.includes('Project loaded'), null, {timeout: 60000, polling: 200});
    await page.waitForTimeout(2500);
    await page.evaluate(mode => {
        const step = vm.runtime._step;
        const hook = () => {
            const s = vm.blood.session(); if (!s) return;
            const R = s.twin.renderer; if (R.hooked) return; R.hooked = true;
            const gl = R.gl, px = new Uint8Array(4), behind = R.isBehind.bind(R), draw = R.drawFrame.bind(R), pen = R._consumePen.bind(R);
            window.R = R;
            const info = gl.getExtension('WEBGL_debug_renderer_info'); window.gpu = info && gl.getParameter(info.UNMASKED_RENDERER_WEBGL);
            R.isBehind = () => { const b = behind(); if (b) skips.push(performance.now() - t0); return b; };
            R.drawFrame = (...a) => {
                const t = performance.now(), r = draw(...a), c = performance.now();
                if (mode === 'cost') gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
                frames.push([t - t0, c - t, performance.now() - t]); return r;
            };
            if (mode === 'pixels') {
                let n = 0;
                const read = () => { gl.bindFramebuffer(gl.FRAMEBUFFER, R.penFramebuffer); const p = new Uint8Array(R.penWidth * R.penHeight * 4); gl.readPixels(0, 0, R.penWidth, R.penHeight, gl.RGBA, gl.UNSIGNED_BYTE, p); gl.bindFramebuffer(gl.FRAMEBUFFER, null); R._glFramebuffer = null; return p; };
                R._consumePen = (v, cmd) => {
                    const r = pen(v, cmd), i = (cmd >>> 2);
                    v = R._memoryViews(R.rt.memory);
                    if (r === false || !v.i32[i + 9] || !v.u32[i + 7] || n++ % 10) return r;
                    R.penLost = true; pen(v, cmd); const a = read(); R.penLost = true; pen(v, cmd); const same = read(), all = R.costumes.costumes, kept = all.map(c => c && [c.cover, c.noCover]);
                    const again = change => { for (const c of all) if (c && c.cover) { c.cover = {...c.cover, fisheye: undefined, grid: null, gridSolid: null}; change(c.cover); } R.penLost = true; pen(v, cmd); const p = read(); all.forEach((c, k) => { if (c) [c.cover, c.noCover] = kept[k]; }); return p; };
                    const onlyParts = again(c => { c.solid = []; c.unproven = false; });
                    const onlySolid = again(c => { c.box = [0, 0, 1, 1]; c.cells = c.box; c.filled = c.filled.map(() => 1); });
                    const onlyBox = again(c => { c.solid = []; c.unproven = false; c.cells = c.box; c.filled = c.filled.map(() => 1); });
                    const nothing = again(c => { c.solid = []; c.unproven = false; c.box = [0, 0, 1, 1]; c.cells = c.box; c.filled = c.filled.map(() => 1); });
                    for (const c of all) if (c) { c.cover = null; c.noCover = true; }
                    R.penLost = true; pen(v, cmd);
                    const b = read();
                    all.forEach((c, k) => { if (c) [c.cover, c.noCover] = kept[k]; });
                    R.penLost = true;
                    const W = R.penWidth, diff = (p, q) => {
                        let any = 0, over8 = 0, over32 = 0, most = 0; const at = [];
                        for (let k = 0; k < p.length; k += 4) {
                            const d = Math.max(Math.abs(p[k] - q[k]), Math.abs(p[k + 1] - q[k + 1]), Math.abs(p[k + 2] - q[k + 2]), Math.abs(p[k + 3] - q[k + 3]));
                            if (!d) continue; any++; if (d > 8) { over8++; if (at.length < 2) at.push([k / 4 % W, k / 4 / W | 0, [...p.slice(k, k + 4)].join('.'), [...q.slice(k, k + 4)].join('.')].join(',')); } if (d > 32) over32++; if (d > most) most = d;
                        }
                        return {any, over8, over32, most, at};
                    };
                    compared.push({t: Math.round(performance.now() - t0), covers: kept.filter(k => k && k[0]).length, control: diff(a, same).any, crop: diff(a, b), onlyParts: diff(onlyParts, b), onlySolid: diff(onlySolid, b), onlyBox: diff(onlyBox, b), nothing: diff(nothing, b)});
                    return r;
                };
            }
        };
        vm.runtime._step = function () { hook(); return step.apply(this, arguments); };
        window.go = () => { window.frames = []; window.skips = []; window.compared = []; window.t0 = performance.now(); vm.greenFlag(); }; go();
    }, mode);
    const out = [];
    for (let run = 1; run <= 2; run++) {
        await page.waitForTimeout(6000);
        out.push(await page.evaluate(() => { const r = {frames, skips, compared, gpu: window.gpu, covers: R.costumes.costumes.filter(c => c?.cover).length}; go(); return r; }));
    }
    await page.close();
    return out;
};
const report = (name, runs) => runs.forEach((r, k) => console.log(id, name, 'run', k + 1, 'covers', r.covers, [0, 1, 2, 3, 4, 5].map(s => {
    const f = r.frames.filter(x => x[0] >= s * 1000 && x[0] < s * 1000 + 1000);
    return `${f.length}f ${r.skips.filter(x => x >= s * 1000 && x < s * 1000 + 1000).length}skip cpu${med(f.map(x => x[1])).toFixed(1)} all${med(f.map(x => x[2])).toFixed(1)}`;
}).join(' | ')));
const px = (await visit(8124, 'pixels')).flatMap(r => r.compared);
for (const x of px) console.log(id, 'pixels', JSON.stringify(x));
console.log(id, 'pixels: frames compared', px.length, 'control differs', px.filter(x => x.control).length, 'crop over 8 in', px.filter(x => x.crop.over8).length);
await browser.close(); process.exit(0);
