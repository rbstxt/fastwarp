// How see-through the pen layer of 991378571 is with high quality pen, in an old and a new build.
import {chromium} from 'playwright';
for (const [name, port] of [['old', 8123], ['new', 8124]]) for (const hq of [false, true]) {
    const browser = await chromium.launch({channel: 'chrome', args: ['--ignore-gpu-blocklist']});
    try {
        const page = await browser.newPage({viewport: {width: 1280, height: 800}});
        await page.goto(`http://localhost:${port}/991378571`, {waitUntil: 'load'});
        await page.waitForFunction(() => document.body.innerText.includes('Project loaded'), null, {timeout: 60000, polling: 200});
        const r = await page.evaluate(async hq => {
            vm.renderer.setUseHighQualityRender(hq); vm.greenFlag();
            const out = [];
            for (let i = 0; i < 24; i++) {
                await new Promise(r => setTimeout(r, 500));
                const s = vm.blood.session(), x = s?.twin.renderer; if (!x) { out.push('no session'); break; }
                x.draw?.(); const gl = x.gl, w = x.penWidth, h = x.penHeight, px = new Uint8Array(w * h * 4), was = gl.getParameter(gl.FRAMEBUFFER_BINDING);
                gl.bindFramebuffer(gl.FRAMEBUFFER, x.penFramebuffer); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px); gl.bindFramebuffer(gl.FRAMEBUFFER, was);
                let some = 0, thin = 0; for (let k = 3; k < px.length; k += 4) if (px[k]) { some++; if (px[k] < 200) thin++; }
                out.push(`${(some / w / h * 100).toFixed(1)}/${some ? (thin / some * 100).toFixed(0) : '-'}`);
            }
            return [vm.blood.session()?.twin.renderer.penWidth, ...out].join(' ');
        }, hq);
        console.log('ROW', name, hq ? 'hq' : 'plain', r);
    } catch (e) { console.log('ROW', name, hq, String(e).slice(0, 200)); }
    await browser.close();
}
process.exit(0);
