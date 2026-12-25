// Runs the two renderer copies in Chromium against real projects. The report is aggregate counts,
// timings and hashes only; project pictures never leave the job.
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
    await page.goto(`http://127.0.0.1:${server.address().port}/tests/assetcompare.html`);
    const result = await page.evaluate(ids => window.assetCompare(ids), ids);
    mkdirSync('out', { recursive: true });
    writeFileSync('out/asset-compare.json', JSON.stringify(result, null, 2));
    const { totals } = result;
    console.log(JSON.stringify({ ...totals, base: { ...totals.base, timed: undefined }, opt: { ...totals.opt, timed: undefined } }));
    console.log('base timed', JSON.stringify(totals.base.timed));
    console.log('opt timed', JSON.stringify(totals.opt.timed));
    for (const project of result.projects) {
        console.log(`project ${project.id}\t costumes ${project.costumes}\tequal ${project.equal}\tmain ${project.base.mainMs}/${project.opt.mainMs}\telapsed ${project.base.elapsed}/${project.opt.elapsed}`);
    }
    if (totals.mismatchedCostumes) process.exitCode = 1;
} finally {
    await browser.close();
    server.close();
}
