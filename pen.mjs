// Widths of the pen lines of 991378571 with high quality pen: TurboWarp itself, our page on scratch-vm, our engine.
import {chromium} from 'playwright';
const MS = 40000;
for (const [name, url] of [['turbowarp', 'https://turbowarp.org/991378571?hqpen'], ['ours vm', 'http://localhost:8124/991378571?engine=vm'], ['ours', 'http://localhost:8124/991378571'], ['old', 'http://localhost:8123/991378571']].filter(x => !process.argv[2] || x[0] === process.argv[2])) {
    const browser = await chromium.launch({channel: 'chrome', args: ['--ignore-gpu-blocklist']});
    try {
        const page = await browser.newPage({viewport: {width: 1280, height: 800}, deviceScaleFactor: 2});
        await page.goto(url, {waitUntil: 'load'});
        await page.waitForFunction(() => window.vm?.runtime?.targets?.length > 2, null, {timeout: 60000, polling: 200});
        await page.waitForTimeout(4000);
        const r = await page.evaluate(async MS => {
            const widths = {}, times = {}, t0 = performance.now(); let frames = 0;
            const see = w => { const key = String(+(+w).toFixed(2)); widths[key] = (widths[key] || 0) + 1; const s = `${Math.floor((performance.now() - t0) / 2000) * 2}`; (times[s] ||= {})[key] = ((times[s] || {})[key] || 0) + 1; };
            vm.renderer.setUseHighQualityRender(true);
            const line = vm.renderer.penLine, point = vm.renderer.penPoint;
            vm.renderer.penLine = function (id, a) { see(a.diameter); return line.apply(this, arguments); };
            vm.renderer.penPoint = function (id, a) { see(a.diameter); return point.apply(this, arguments); };
            vm.greenFlag(); let x = null, session = false;
            while (performance.now() - t0 < MS) {
                const s = vm.blood?.session?.();
                if (s && x !== s.twin.renderer) {
                    session = true; x = s.twin.renderer; const draw = x.drawFrame.bind(x);
                    x.drawFrame = (memory, cmdPtr, targets) => { frames++;
                        const u = new Uint32Array(memory.buffer), f32 = new Float32Array(memory.buffer), at = cmdPtr >>> 2, n = u[at + 1], base = u[at] >>> 2;
                        for (let i = 0; i < n; i++) see(f32[base + i * 10 + 4]);
                        return draw(memory, cmdPtr, targets); };
                }
                await new Promise(r => setTimeout(r, 50));
            }
            const top = o => Object.fromEntries(Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, 5));
            return JSON.stringify({session, frames, hq: vm.renderer.useHighQualityRender, options: vm.runtime.runtimeOptions, fps: vm.runtime.frameLoop?.framerate, widths: top(widths), times: Object.fromEntries(Object.entries(times).map(([k, v]) => [k, top(v)]))});
        }, MS);
        console.log('ROW', name, r);
    } catch (e) { console.log('ROW', name, String(e).slice(0, 200)); }
    await browser.close();
}
process.exit(0);
