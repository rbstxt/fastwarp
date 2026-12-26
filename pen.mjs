// How see-through the pen layer of 991378571 is with high quality pen, in an old and a new build.
import {chromium} from 'playwright';
for (const [name, port] of [['old', 8123], ['new', 8124]]) for (const hq of [false, true]) {
    const browser = await chromium.launch({channel: 'chrome', args: ['--ignore-gpu-blocklist']});
    try {
        const page = await browser.newPage({viewport: {width: 1280, height: 800}, deviceScaleFactor: 2});
        await page.goto(`http://localhost:${port}/991378571`, {waitUntil: 'load'});
        await page.waitForFunction(() => document.body.innerText.includes('Project loaded'), null, {timeout: 60000, polling: 200});
        const r = await page.evaluate(async hq => {
            vm.renderer.setUseHighQualityRender(hq); vm.greenFlag();
            // Widths of the lines handed to the renderer, by second, and how striped the shown stage is: rows that
            // differ from both neighbours where those agree.
            const widths = {}; let x = null, end = performance.now() + 14000, quality = 0, stripes = [];
            while (performance.now() < end) {
                const s = vm.blood.session();
                if (s && x !== s.twin.renderer) {
                    x = s.twin.renderer; const gl = x.gl;
                    for (const k of ['bufferData', 'bufferSubData']) { const f = gl[k].bind(gl); gl[k] = (...a) => {
                        const t = s.twin, u = new Uint32Array(t.memory.buffer), f32 = new Float32Array(t.memory.buffer), at = t.cmdPtr >>> 2, n = u[at + 1], base = u[at] >>> 2;
                        if (n && window.lastSeen !== s.frame) { window.lastSeen = s.frame; for (let i = 0; i < n; i++) { const w = f32[base + i * 10 + 4]; const key = w === 0 ? '0' : w < 1 ? '<1' : w === 1 ? '1' : '>1'; widths[key] = (widths[key] || 0) + 1; } }
                        return f(...a); }; }
                }
                if (x) quality = x.penQuality;
                await new Promise(r => setTimeout(r, 50));
            }
            return JSON.stringify({quality, widths});
        }, hq);
        console.log('ROW', name, hq ? 'hq' : 'plain', r);
    } catch (e) { console.log('ROW', name, hq, String(e).slice(0, 200)); }
    await browser.close();
}
process.exit(0);
