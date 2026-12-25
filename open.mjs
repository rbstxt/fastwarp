// Opens a project in a real browser, starts it, and tells every few seconds whether the page answers and how far it is.
import {chromium} from 'playwright';
const [name, url, minutes] = process.argv.slice(2);
const browser = await chromium.launch({channel: 'chrome', args: ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-features=Vulkan', '--use-vulkan=swiftshader', '--enable-unsafe-webgpu', '--use-webgpu-adapter=swiftshader']});
const page = await browser.newPage({viewport: {width: 1280, height: 800}});
const T0 = Date.now(), say = (...a) => console.log(name, ((Date.now() - T0) / 1000).toFixed(0) + 's', ...a);
page.on('crash', () => { say('THE PAGE CRASHED'); process.exit(0); });
page.on('pageerror', e => say('page error', String(e).slice(0, 300)));
page.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') say(m.type(), m.text().slice(0, 200)); });
const within = (p, ms) => Promise.race([p.catch(e => 'failed: ' + String(e).slice(0, 150)), new Promise(r => setTimeout(r, ms, null))]);
await page.goto(url, {waitUntil: 'load', timeout: 60000});
await page.waitForFunction(() => window.vm?.runtime?.targets?.length > 3, null, {timeout: 120000, polling: 200});
await page.waitForTimeout(3000);
say('loaded');
const look = () => page.evaluate(() => {
    const read = {};
    for (const t of vm.runtime.targets) for (const v of Object.values(t.variables)) if (/^gen\.|^frame$/.test(v.name)) read[v.name] = v.value;
    const lists = [];
    vm.runtime._monitorState?.forEach?.(m => { const n = m.get('params')?.VARIABLE; if (n && !Array.isArray(m.get('value')) && lists.length < 9) lists.push(n + '=' + m.get('value')); });
    return JSON.stringify({read, lists: lists, engine: vm.blood?.status ?? vm.blood?.running ?? null, heap: Math.round((performance.memory?.usedJSHeapSize ?? 0) / 1e6), threads: vm.runtime.threads.length});
});
say('before', await within(look(), 5000));
await within(page.evaluate(() => { setTimeout(() => { if (location.host.includes('turbowarp')) vm.start(); vm.greenFlag(); }, 0); }), 5000);
say('flag');
let silent = 0, worst = 0;
const end = Date.now() + minutes * 60000;
while (Date.now() < end) {
    const s = Date.now();
    let r = null;
    const asked = look().catch(e => 'failed: ' + String(e).slice(0, 150));
    while (r === null && Date.now() < end) { r = await within(asked, 30000); if (r === null) say('no answer for', ((Date.now() - s) / 1000).toFixed(0) + 's'); }
    const d = Date.now() - s;
    worst = Math.max(worst, d); if (d > 1000) silent += d;
    say('answered after', d, 'ms', r);
    if (/start!!/.test(r ?? '')) break;
    if (Date.now() - T0 > 100000 && /bloodwarp/.test(r ?? '')) break;
    await new Promise(r => setTimeout(r, 4000));
}
say('longest silence', (worst / 1000).toFixed(1) + 's', 'all silences', (silent / 1000).toFixed(1) + 's');
// Is there a picture? Every canvas, in 40 x 16 squares of brightness.
import {PNG} from 'pngjs';
const pictures = async when => {
    const boxes = await within(page.evaluate(() => JSON.stringify([...document.querySelectorAll('canvas')].map(c => { const r = c.getBoundingClientRect(); return [c.id || c.className, r.x, r.y, r.width, r.height, c.hidden, c.width, c.height]; }))), 30000);
    say(when, 'canvases', boxes);
    const shot = await within(page.screenshot(), 90000);
    if (!shot || typeof shot === 'string') return say('no screenshot', shot);
    const png = PNG.sync.read(shot), W = 64, H = 26, seen = new Set();
    for (let y = 0; y < H; y++) {
        let row = '';
        for (let x = 0; x < W; x++) {
            let sum = 0, n = 0;
            for (let py = Math.floor(y * png.height / H); py < (y + 1) * png.height / H - 1; py += 3) for (let px = Math.floor(x * png.width / W); px < (x + 1) * png.width / W - 1; px += 3) {
                const i = (py * png.width + px) * 4;
                sum += (png.data[i] * 3 + png.data[i + 1] * 6 + png.data[i + 2]) / 10; n++;
                seen.add(png.data[i] >> 3 << 10 | png.data[i + 1] >> 3 << 5 | png.data[i + 2] >> 3);
            }
            row += ' .:-=+*#%@'[Math.min(9, Math.floor(sum / n / 25.6))];
        }
        say('|' + row + '|');
    }
    say(when, 'colours', seen.size);
};
await pictures('at once');
await page.waitForTimeout(10000);
say('later', await within(look(), 30000));
await pictures('10 s later');
await within(browser.close(), 5000); process.exit(0);
