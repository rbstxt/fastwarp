// Where the time goes between the first green flag and the first frames.
import {chromium} from 'playwright';
const [url, ...ids] = process.argv.slice(2);
for (const id of ids) {
    const browser = await chromium.launch({channel: 'chrome', args: ['--ignore-gpu-blocklist', ...(process.platform === 'darwin' ? ['--use-angle=metal'] : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'])]});
    const kill = setTimeout(() => { console.log("ROW", JSON.stringify({id, error: "hung at " + where})); process.exit(0); }, 100000); let where = "goto";
    try {
        const page = await browser.newPage({viewport: {width: 1280, height: 800}});
        await page.goto(`${url}/${id}?fps=60`, {waitUntil: 'load', timeout: 60000});
        await page.waitForFunction(() => document.body.innerText.includes('Project loaded'), null, {timeout: 60000, polling: 200});
        where = "loaded";         await page.waitForTimeout(3000); where = "flag";
        const out = await page.evaluate(async () => {
            const steps = [], own = vm.runtime._step; let t0 = 0;
            vm.runtime._step = function () { const s = vm.blood.session(), t = performance.now(), r = own.apply(this, arguments); if (s && steps.length < 12) steps.push([Math.round(t - t0), Math.round((performance.now() - t) * 10) / 10]); return r; };
            const long = []; new PerformanceObserver(l => { for (const e of l.getEntries()) long.push([Math.round(e.startTime - t0), Math.round(e.duration)]); }).observe({entryTypes: ['longtask']});
            const before = performance.getEntriesByType('mark').filter(m => /blood/.test(m.name)).map(m => [m.name.replace('blood-', ''), Math.round(m.startTime)]);
            t0 = performance.now(); vm.greenFlag();
            const sync = Math.round(performance.now() - t0);
            await new Promise(r => setTimeout(r, 4000));
            return {sync, now: Math.round(t0), before: before.map(x => x.join(' ')).join(', '), marks: performance.getEntriesByType('mark').filter(m => m.startTime >= t0).map(m => `${m.name.replace('blood-', '')} ${Math.round(m.startTime - t0)}`).join(', '), steps: steps.map(s => s.join('+')).join(' '), long: long.filter(l => l[0] > -50).map(s => s.join('+')).join(' ')};
        });
        console.log('ROW', JSON.stringify({id, ...out}));
    } catch (e) { console.log('ROW', JSON.stringify({id, error: String(e).slice(0, 200)})); }
    clearTimeout(kill); await browser.close();
}
process.exit(0);
