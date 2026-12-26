// Runs embedded-image decode timing variants in separate cold Chromium processes.
import { mkdirSync, writeFileSync } from 'node:fs';
import { serve } from '../ref/server.mjs';
import { launch } from '../conform/common.mjs';

const ids = (process.argv.find((x, i) => process.argv[i - 1] === '--ids') || process.env.IDS || '')
    .split(/[,\s]+/).filter(Boolean);
if (!ids.length) throw new Error('--ids is required');
const variants = [
    'first-immediate',
    'timeout-before',
    'decode-before',
    'bitmap-before',
    'timeout-after-draw',
    'decode-after-draw',
    'bitmap-after-draw',
    'blob-inner'
];
const server = await serve();
const findCostume = async id => {
    const project = await (await fetch(`http://127.0.0.1:${server.address().port}/corpus/replay/${id}/project.json`)).json();
    let best = null;
    for (const target of project.targets || []) {
        for (const costume of target.costumes || []) {
            const name = costume.md5ext || `${costume.assetId}.${costume.dataFormat}`;
            if (costume.dataFormat !== 'svg') continue;
            const bytes = new Uint8Array(await (await fetch(`http://127.0.0.1:${server.address().port}/corpus/replay/${id}/assets/${encodeURIComponent(name)}`)).arrayBuffer());
            const text = new TextDecoder().decode(bytes);
            if (!/<\s*image[\s>]/.test(text) || !/<\s*text[\s>]/.test(text)) continue;
            if (!best || bytes.length > best.bytes.length) best = {id, name, bytes};
        }
    }
    return best;
};
const chosen = [];
for (const id of ids) {
    const found = await findCostume(id);
    if (found) chosen.push(found);
}
if (!chosen.length) throw new Error('no SVG with an embedded image and text');
const results = [];
try {
    for (const found of chosen) {
        for (const variant of variants) {
            const browser = await launch();
            try {
                const page = await browser.newPage();
                page.on('console', message => console.log(`${variant} page:`, message.text().slice(0, 200)));
                page.on('pageerror', error => console.log(`${variant} page error:`, String(error).slice(0, 300)));
                await page.goto(`http://127.0.0.1:${server.address().port}/tests/decodeprobe.html`);
                const result = await page.evaluate(([bytes, variant]) => window.decodeProbe(new Uint8Array(bytes), variant), [[...found.bytes], variant]);
                results.push({id: found.id, md5ext: found.name, ...result});
                console.log(found.id, variant, JSON.stringify(result));
            } finally {
                await browser.close();
            }
        }
    }
    mkdirSync('out', { recursive: true });
    writeFileSync('out/decode-probe.json', JSON.stringify(results, null, 2));
} finally {
    server.close();
}
