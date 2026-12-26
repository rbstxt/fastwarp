// The same picture from memory above 2 GB, where an address is negative as a signed number, as from below it.
// usage: node tests/render/high.mjs
import assert from 'node:assert/strict';
import { launch } from '../../tools/conform/common.mjs';
import { serve } from '../../tools/ref/server.mjs';

const server = await serve(), browser = await launch();
try {
    const page = await browser.newPage(), errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    // That reading pixels waits for the GPU is advice about speed: the renderer reads a few once, when it starts.
    page.on('console', message => { if (/^(error|warning)$/.test(message.type()) && !/GPU stall due to ReadPixels/.test(message.text())) errors.push(message.text()); });
    await page.goto(`http://127.0.0.1:${server.address().port}/tests/render/index.html`);
    await page.waitForFunction(() => window.renderTestInternals, null, {timeout: 10000});
    const result = await page.evaluate(async () => {
        const {createRenderer} = await import('/web/render/index.js');
        const {fillCommandBuffer, writeTarget, inRuntime, TARGETS} = window.renderTestInternals;
        const color = i => [i % 3 / 2, i % 5 / 4, i % 7 / 6, 1];
        const at = i => ({x: i * 97 % 400 - 200, y: i * 61 % 300 - 150});
        const ops = Array.from({length: 120}, (_, i) => (i % 4 === 3 ?
            {type: 'stamp', costume: i % 2, ...at(i), direction: i * 31 % 360 - 180, size: 60 + i, rotationStyle: 0, effects: [i, 0, 0, 0, 0, 0, i % 50]} :
            {type: 'line', color: color(i), diameter: 1 + i % 9, x0: at(i).x, y0: at(i).y, x1: at(i + 5).x, y1: at(i + 5).y}));
        const picture = async high => {
            const canvas = document.createElement('canvas');
            const renderer = createRenderer(canvas, {width: 480, height: 360, hq: false});
            for (let id = 0; id < 2; id++) {
                const text = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"><rect width="40" height="30" fill="${id ? '#c33' : '#38c'}"/><circle cx="12" cy="12" r="8" fill="#fd3"/></svg>`;
                await renderer.addCostume(id, {bytes: new TextEncoder().encode(text), dataFormat: 'svg', cx: 20, cy: 15});
                for (let i = 0; i < 200 && !renderer.costumes.costumes[id].imageLoaded; i++) await new Promise(done => setTimeout(done, 10));
            }
            const memory = new WebAssembly.Memory({initial: 40});
            fillCommandBuffer(memory, ops);
            const targets = Array.from({length: 6}, (_, i) => {
                const ptr = TARGETS + i * 256;
                writeTarget(new Float64Array(memory.buffer), new Int32Array(memory.buffer), ptr, {costume: i % 2, ...at(i * 3), direction: 90 + i * 20, size: 150, effects: [i * 20], isStage: i === 0});
                return ptr;
            });
            const moved = await inRuntime(renderer, memory, targets, high);
            if (high !== moved.ptrs[0] > 0x7fffffff) throw new Error('the targets are not where they should be');
            renderer.drawFrame(moved.memory, moved.cmd, moved.ptrs);
            const copy = document.createElement('canvas');
            copy.width = canvas.width; copy.height = canvas.height;
            const context = copy.getContext('2d');
            context.drawImage(canvas, 0, 0);
            return new Uint32Array(context.getImageData(0, 0, copy.width, copy.height).data.buffer);
        };
        const low = await picture(false), high = await picture(true);
        return {pixels: low.length, colours: new Set(low).size, different: low.reduce((n, x, i) => n + (x !== high[i]), 0)};
    });
    console.log('picture from above 2 GB', JSON.stringify(result));
    assert.deepEqual(errors, []);
    assert(result.colours > 50, 'there is a picture');
    assert.equal(result.different, 0);
} finally {
    await browser.close();
    server.close();
}
