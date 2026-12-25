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
    for (const t of vm.runtime.targets) for (const v of Object.values(t.variables)) if (v.type === 'list' && v.value?.length > 1e6) lists.push(v.name + ':' + v.value.length);
    return JSON.stringify({read, lists: lists.slice(0, 4), engine: vm.blood?.status ?? vm.blood?.running ?? null, heap: Math.round((performance.memory?.usedJSHeapSize ?? 0) / 1e6), threads: vm.runtime.threads.length});
});
say('before', await within(look(), 5000));
await within(page.evaluate(() => { setTimeout(() => vm.greenFlag(), 0); }), 5000);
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
    if (/"gen.stage":"start/.test(r ?? '')) break;
    await new Promise(r => setTimeout(r, 4000));
}
say('longest silence', (worst / 1000).toFixed(1) + 's', 'all silences', (silent / 1000).toFixed(1) + 's');
// Is there a picture? Numbers only.
const shot = await within(page.locator('canvas').first().screenshot(), 60000);
if (shot && typeof shot !== 'string') say('canvas picture', shot.length, 'bytes');
await within(browser.close(), 5000); process.exit(0);
