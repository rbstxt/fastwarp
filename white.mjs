// Does the way we measure change what the rival shows? The untouched page, the page with our canvas size, and FastWarp.
import {chromium} from 'playwright';
const id = process.argv[2], errors = [];
const look = async (page, el) => { const shot = await el.screenshot({timeout: 20000}); return page.evaluate(async url => { const i = new Image(); i.src = url; await i.decode(); const c = new OffscreenCanvas(12, 9).getContext('2d'); c.imageSmoothingQuality = 'high'; c.drawImage(i, 0, 0, 12, 9); const d = c.getImageData(0, 0, 12, 9).data, m = [0, 0, 0]; let rows = ''; for (let k = 0; k < 108; k++) { const g = (d[k * 4] + d[k * 4 + 1] + d[k * 4 + 2]) / 3; for (let j = 0; j < 3; j++) m[j] += d[k * 4 + j] / 108; rows += '0123456789'[Math.min(9, g / 25.6 | 0)] + (k % 12 === 11 ? '/' : ''); } return m.map(Math.round).join(',') + ' ' + rows; }, 'data:image/png;base64,' + shot.toString('base64')); };
await Promise.all(['fast', 'untouched', 'click', 'sized'].map(async how => {
    const browser = await chromium.launch({channel: 'chrome', args: ['--ignore-gpu-blocklist', '--use-angle=swiftshader', '--enable-unsafe-swiftshader']});
    try {
        const page = await browser.newPage({viewport: {width: 1280, height: 800}});
        page.on('pageerror', e => console.log('ROW', id, how, 'page error', String(e).slice(0, 200))); page.on('console', m => { if (m.type() === 'error') console.log('ROW', id, how, 'console', m.text().slice(0, 200)); });
        await page.goto(how === 'fast' ? `http://localhost:8124/${id}` : `http://localhost:8137/web/#${id}`, {waitUntil: 'load', timeout: 60000});
        if (how === 'fast') { await page.waitForFunction(() => document.body.innerText.includes('Project loaded'), null, {timeout: 60000, polling: 200}); await page.waitForTimeout(2000); await page.evaluate(() => vm.greenFlag()); }
        else {
            await page.waitForFunction(() => !document.getElementById('start').hidden, null, {timeout: 60000, polling: 200}); await page.waitForTimeout(2000);
            if (how === 'click') await page.click('#start'); 
            else await page.evaluate(sized => { const {player, canvas} = __cur(); if (sized) { canvas.width = player.width; canvas.height = player.height; player.renderer.invalidate(); player.draw(); } document.getElementById('start').hidden = true; player.greenFlag(); }, how === 'sized');
        }
        for (const s of [2, 8]) {
            await page.waitForTimeout(s === 2 ? 2000 : 6000);
            const el = how === 'fast' ? (await page.evaluateHandle(() => vm.blood.session().twin.renderer.gl.canvas)).asElement() : (await page.evaluateHandle(() => __cur().canvas)).asElement();
            console.log('ROW', id, how.padEnd(9), s, 's', await look(page, el), how === 'fast' ? '' : await page.evaluate(() => { const c = __cur(); return `${c.canvas.width}x${c.canvas.height} n ${c.n} busy ${Math.round(c.busy)}`; }));
        }
    } catch (e) { console.log('ROW', id, how, 'error', String(e).slice(0, 160)); }
    await browser.close();
}));
process.exit(0);
