// usage: node tests/render/lines-run.mjs [--out DIR]
import {launch} from '../../tools/conform/common.mjs';
import {serve} from '../../tools/ref/server.mjs';
import {mkdirSync, writeFileSync} from 'node:fs';

const args = process.argv.slice(2);
const opt = key => {
    const i = args.indexOf(key);
    return i < 0 ? null : args.splice(i, 2)[1];
};
const out = opt('--out') ?? 'out/lines';
const server = await serve();
const browser = await launch();
const page = await browser.newPage();
const logs = [];
page.on('console', message => logs.push(`${message.type()}: ${message.text()}`.slice(0, 500)));
page.on('pageerror', error => logs.push(`pageerror: ${error}`.slice(0, 500)));
try {
    await page.goto(`http://127.0.0.1:${server.address().port}/tests/render/lines.html`);
    await page.waitForFunction(() => window.lineBench, null, {timeout: 10000});
    const result = await page.evaluate(() => lineBench.run());
    mkdirSync(out, {recursive: true});
    writeFileSync(`${out}/lines.json`, JSON.stringify({result, logs}, null, 2));
    for (const row of result.results) {
        console.log(JSON.stringify({
            lines: row.count,
            change: row.change,
            colours: row.colours,
            beforeOwn: row.before.ownMedian,
            afterOwn: row.after.ownMedian,
            beforeUploadOwn: row.before.uploadOwnMedian,
            afterUploadOwn: row.after.uploadOwnMedian,
            beforeUploadGL: row.before.uploadGlMedian,
            afterUploadGL: row.after.uploadGlMedian,
            afterDiff: row.after.diffMedian,
            beforeTotal: row.before.totalMedian,
            afterTotal: row.after.totalMedian
        }));
    }
    console.log('pixels', JSON.stringify(result.pixels));
    if (logs.length) console.log('browser logs', logs.slice(0, 5));
    if (result.pixels.some(row => row.different)) process.exitCode = 1;
} catch (error) {
    console.error('FAILED', error, logs.slice(0, 10));
    process.exitCode = 1;
} finally {
    await browser.close();
    server.close();
}
