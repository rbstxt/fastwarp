// Where a page is when it no longer answers after the green flag.
import {chromium} from 'playwright';
const [url, id] = process.argv.slice(2);
const browser = await chromium.launch({channel: 'chrome', args: ['--ignore-gpu-blocklist', '--use-angle=swiftshader', '--enable-unsafe-swiftshader']});
const page = await browser.newPage({viewport: {width: 1280, height: 800}});
page.on('console', m => console.log('PAGE', m.text().slice(0, 200)));
await page.goto(`${url}/${id}?fps=60`, {waitUntil: 'load', timeout: 60000});
await page.waitForFunction(() => document.body.innerText.includes('Project loaded'), null, {timeout: 60000, polling: 200});
await page.waitForTimeout(3000);
const cdp = await page.context().newCDPSession(page);
await cdp.send('Debugger.enable');
await page.evaluate(() => { setTimeout(() => vm.greenFlag(), 100); });
await new Promise(r => setTimeout(r, 8000));
for (let i = 0; i < 6; i++) {
    const paused = new Promise(r => cdp.once('Debugger.paused', r));
    cdp.send('Debugger.pause').catch(() => {});
    const e = await Promise.race([paused, new Promise(r => setTimeout(() => r(null), 5000))]);
    if (!e) { console.log('ROW not paused'); continue; }
    console.log('ROW', e.callFrames.slice(0, 14).map(f => `${f.functionName || '?'}@${f.url.split('/').pop().slice(0, 24)}:${f.location.lineNumber}:${f.location.columnNumber}`).join(' < '));
    if (!i) for (const f of e.callFrames.slice(0, 5)) try {
        const {scriptSource: s} = await cdp.send('Debugger.getScriptSource', {scriptId: f.location.scriptId});
        if (s) { const line = s.split('\n')[f.location.lineNumber]; console.log('ROW src', line.slice(Math.max(0, f.location.columnNumber - 250), f.location.columnNumber + 150)); }
    } catch {}
    await cdp.send('Debugger.resume').catch(() => {});
    await new Promise(r => setTimeout(r, 300));
}
process.exit(0);
