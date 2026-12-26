// Before the flag nothing of the project may change; after it the project must run.
import {chromium} from 'playwright';
const [url, id] = process.argv.slice(2);
setTimeout(() => { console.log('ROW', JSON.stringify({id, error: 'hung'})); process.exit(0); }, 100000);
const browser = await chromium.launch({channel: 'chrome', args: ['--ignore-gpu-blocklist', '--use-angle=swiftshader', '--enable-unsafe-swiftshader']});
const page = await browser.newPage({viewport: {width: 1280, height: 800}});
page.on('console', m => { if (/FastWarp|rror/.test(m.text())) console.log('ROW', m.text().slice(0, 300)); }); page.on('pageerror', e => console.log('ROW', String(e).slice(0, 300)));
await page.goto(`${url}/${id}?fps=60`, {waitUntil: 'load', timeout: 60000});
await page.waitForFunction(() => document.body.innerText.includes('Project loaded'), null, {timeout: 60000, polling: 200});
const sum = () => page.evaluate(() => { vm.blood.pull(true); const s = JSON.stringify(vm.runtime.targets.filter(t => t.isOriginal).map(t => [t.x, t.y, t.visible, t.currentCostume, Object.values(t.variables).map(v => v.value)])); let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return h; });
const a = await sum(); await page.waitForTimeout(3000); const b = await sum();
const first = await page.evaluate(async () => {
    const own = vm.runtime._step, t0 = performance.now(); let first = null, frames = 0;
    vm.runtime._step = function () { const r = own.apply(this, arguments); if (vm.blood.session()) { first ??= Math.round(performance.now() - t0); frames++; } return r; };
    vm.greenFlag(); await new Promise(r => setTimeout(r, 4000)); return {first, frames, status: vm.blood.status};
});
const c = await sum();
console.log('ROW', JSON.stringify({id, stillBefore: a === b, changedAfter: b !== c, ...first}));
process.exit(0);
