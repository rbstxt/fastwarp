// The first seconds of a project at 60 fps in FastWarp and in the rival: what a frame costs until the GPU is done.
// The stage has 480 by 360 pixels in both, and after every frame one pixel is read back, which waits for the GPU.
import {chromium} from 'playwright';
import {execFileSync} from 'node:child_process';
const id = process.argv[2], SECONDS = 4, ORDER = +process.argv[3] % 2 ? ['rival', 'fast'] : ['fast', 'rival'];
let browser;
// Processor time and memory of the whole browser (page, workers and the GPU process), so work moved out of the page still counts.
const usage = async () => { const cdp = await browser.newBrowserCDPSession(), {processInfo} = await cdp.send('SystemInfo.getProcessInfo'); await cdp.detach();
    const kb = execFileSync('ps', ['-o', 'rss=', '-p', processInfo.map(p => p.id).join(',')], {encoding: 'utf8'}).trim().split(/\s+/);
    return {cpu: processInfo.reduce((a, p) => a + p.cpuTime, 0) * 1000, mb: Math.round(kb.reduce((a, k) => a + +k, 0) / 1024)}; };
const med = l => l.length ? [...l].sort((a, b) => a - b)[l.length >> 1] : NaN, mean = l => l.reduce((a, b) => a + b, 0) / l.length;
const open = async url => { const page = await browser.newPage({viewport: {width: 1280, height: 800}}); page.on('pageerror', e => console.log('page error', String(e).slice(0, 160))); await page.goto(url, {waitUntil: 'load', timeout: 60000}); return page; };
const engines = {
    fast: async () => {
        const page = await open(`http://localhost:8124/${id}?fps=60`);
        await page.waitForFunction(() => document.body.innerText.includes('Project loaded'), null, {timeout: 60000, polling: 200});
        await page.waitForTimeout(3000);
        await page.evaluate(() => {
            const px = new Uint8Array(4), step = vm.runtime._step; let script = 0;
            window.go = () => { window.frames = []; window.t0 = performance.now(); vm.greenFlag(); };
            vm.runtime._step = function () {
                const s = vm.blood.session(), n = s?.frame;
                if (s && !s.timed) { s.timed = true; const w = s.twin.scheduler, run = w.stepThreads.bind(w); w.stepThreads = (...a) => { const t = performance.now(), r = run(...a); script = performance.now() - t; return r; }; }
                script = 0;
                const t = performance.now(), r = step.apply(this, arguments);
                if (s && s.frame > n) { const gl = s.twin.renderer.gl; gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); frames.push([t - t0, script, performance.now() - t]); window.size = [gl.drawingBufferWidth, gl.drawingBufferHeight]; }
                return r;
            };
        });
        return page;
    },
    rival: async () => {
        const page = await open(`http://localhost:8137/web/?fps=60#${id}`);
        await page.waitForFunction(() => !document.getElementById('start').hidden, null, {timeout: 60000, polling: 200});
        await page.waitForTimeout(3000);
        await page.evaluate(() => {
            const {player, canvas} = __cur(), px = new Uint8Array(4), step = player.step.bind(player), draw = player.draw.bind(player);
            canvas.width = player.width; canvas.height = player.height; window.t0 = performance.now(); player.renderer.invalidate(); player.draw();
            const gl = player.renderer.gl; let a = 0, b = 0;
            player.step = () => { a = performance.now(); step(); b = performance.now(); };
            player.draw = () => { const r = draw(); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); if (window.frames) frames.push([a - t0, b - a, performance.now() - a]); window.size = [gl.drawingBufferWidth, gl.drawingBufferHeight]; return r; };
            window.go = () => { window.frames = []; window.t0 = performance.now(); document.getElementById('start').hidden = true; player.greenFlag(); };
        });
        return page;
    }
};
for (const name of ORDER) {
    try {
        browser = await chromium.launch({channel: 'chrome', args: ['--ignore-gpu-blocklist', '--use-angle=metal']});
        const began = performance.now(), page = await engines[name](), load = Math.round(performance.now() - began - 3000);
        for (let run = 1; run <= 2; run++) {
            const a = await usage();
            await page.evaluate(() => go());
            await page.waitForTimeout(SECONDS * 1000);
            const {frames, size} = await page.evaluate(() => ({frames: window.frames.slice(), size: window.size})), b = await usage();
            const total = frames.map(f => f[2]), script = frames.map(f => f[1]), late = total.filter(t => t > 1000 / 60).length, sorted = [...total].sort((x, y) => x - y);
            console.log('ROW', JSON.stringify({id, name, run, size: size?.join('x'), load, first: +(frames[0][0] + frames[0][2]).toFixed(1), frames: frames.length, script: +mean(script).toFixed(3), total: +mean(total).toFixed(3), median: +med(total).toFixed(3), p95: +sorted[Math.floor(sorted.length * .95)].toFixed(2), worst: +Math.max(...total).toFixed(1), late, cpu: Math.round(b.cpu - a.cpu), mb: b.mb}));
        }
        // What the stage shows at the end, as 12 by 9 mean colours: do both play the same thing?
        const canvas = (await page.evaluateHandle(name => name === 'rival' ? __cur().canvas : vm.blood.session().twin.renderer.gl.canvas, name)).asElement();
        const shot = await canvas.screenshot({timeout: 15000}).catch(() => null);
        if (shot) console.log('ROW', JSON.stringify({id, name, run: 2, look: await page.evaluate(async url => { const i = new Image(); i.src = url; await i.decode(); const c = new OffscreenCanvas(12, 9).getContext('2d'); c.imageSmoothingQuality = 'high'; c.drawImage(i, 0, 0, 12, 9); return [...c.getImageData(0, 0, 12, 9).data].filter((_, k) => k % 4 < 3).join(' '); }, 'data:image/png;base64,' + shot.toString('base64'))}));
    } catch (e) { console.log('ROW', JSON.stringify({id, name, error: String(e).slice(0, 200)})); }
    await browser?.close();
}
process.exit(0);
