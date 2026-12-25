// Compares raw, normalized and worker-rasterized SVG costume pixels inside Chromium.
// The report is aggregate counts and hashes only; project pictures never leave the job.
import { mkdirSync, writeFileSync } from 'node:fs';
import { serve } from '../ref/server.mjs';
import { launch } from '../conform/common.mjs';

const ids = (process.argv.find((x, i) => process.argv[i - 1] === '--ids') || process.env.IDS || '')
    .split(/[,\s]+/).filter(Boolean);
if (!ids.length) throw new Error('--ids is required');
const server = await serve();
const browser = await launch();
try {
    const page = await browser.newPage();
    page.on('console', message => console.log('page:', message.text().slice(0, 300)));
    page.on('pageerror', error => console.log('page error:', String(error).slice(0, 500)));
    await page.goto(`http://127.0.0.1:${server.address().port}/tests/assetbench.html`);
    const result = await page.evaluate(ids => window.assetProbe(ids), ids);
    mkdirSync('out', { recursive: true });
    writeFileSync('out/asset-probe.json', JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result.totals));
    for (const [key, row] of Object.entries(result.table).sort((a, b) => b[1].count - a[1].count)) {
        console.log(`${key}\tcount ${row.count}\traw ${row.rawSame}\tworker ${row.workerSame}\tboth ${row.bothSame}\tbytes ${row.bytes}`);
    }
} finally {
    await browser.close();
    server.close();
}
