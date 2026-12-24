// What Costumes.glimpse says about a texel against the whole outline: it may not know, but never be wrong.
// usage: node tests/render/glimpse.mjs [drawings] [seed]
import assert from 'node:assert/strict';
import { launch } from '../../tools/conform/common.mjs';
import { serve } from '../../tools/ref/server.mjs';

const server = await serve(), browser = await launch();
try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}/tests/render/index.html`);
    const result = await page.evaluate(async ([drawings, start]) => {
        const {createRenderer} = await import('/web/render/index.js');
        const renderer = createRenderer(document.createElement('canvas'), {width: 480, height: 360, hq: false});
        const {costumes} = renderer;
        let seed = start;
        const random = n => (seed = (seed * 48271) % 2147483647) / 2147483647 * n;
        const color = () => `hsl(${random(360)},80%,50%)`;
        const shape = (w, h) => [
            () => `<circle cx="${random(w)}" cy="${random(h)}" r="${random(w / 2)}" fill="${color()}"/>`,
            () => `<path d="M${random(w)} ${random(h)}L${random(w)} ${random(h)}L${random(w)} ${random(h)}Z" fill="${color()}" opacity="${0.02 + random(1)}"/>`,
            () => `<path d="M${random(w)} ${random(h)}Q${random(w)} ${random(h)} ${random(w)} ${random(h)}" fill="none" stroke="${color()}" stroke-width="${0.05 + random(4)}"/>`,
            () => `<rect x="${random(w)}" y="${random(h)}" width="${random(w)}" height="${random(h)}" transform="rotate(${random(90)})" fill="none" stroke="${color()}"/>`,
        ][Math.floor(random(4))]();
        const count = {yes: 0, no: 0, unknown: 0, wrong: []};
        for (let i = 0; i < drawings; i++) {
            const w = 5 + random(200), h = 5 + random(200);
            const text = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${
                Array.from({length: 1 + Math.floor(random(5))}, () => shape(w, h)).join('')}</svg>`;
            await costumes.addCostume(i, {bytes: new TextEncoder().encode(text), dataFormat: 'svg', cx: w / 2, cy: h / 2});
            const costume = costumes.costumes[i];
            await costumes.open(costume);
            const size = [25, 100, 100, 170, 400][i % 5], scale = costumes.outlineScale(costume, size, size);
            const width = Math.floor(costume.width * scale), height = Math.floor(costume.height * scale);
            if (!scale || !width || !height) continue;
            const points = Array.from({length: 60}, () => [Math.floor(random(width + 1)) - 1, Math.floor(random(height + 1)) - 1]);
            const said = points.map(([x, y]) => costumes.glimpse(costume, x, y));
            const outline = costumes.silhouetteFor(costume, size, size);
            const at = (x, y) => (x < 0 || y < 0 || x >= width || y >= height ? 0 : outline._colorData[(((y * width) + x) * 4) + 3]);
            points.forEach(([x, y], index) => {
                const nearest = at(x, y) > 0, linear = nearest || at(x + 1, y) > 0 || at(x, y + 1) > 0 || at(x + 1, y + 1) > 0;
                const answer = said[index];
                count[answer === null ? 'unknown' : answer ? 'yes' : 'no']++;
                if (answer !== null && (answer !== nearest || answer !== linear)) count.wrong.push([i, size, x, y, answer, width, height, at(x, y), at(x + 1, y), at(x, y + 1), at(x + 1, y + 1)]);
            });
        }
        return count;
    }, [Number(process.argv[2] ?? 400), Number(process.argv[3] ?? 7)]);
    console.log(JSON.stringify({...result, wrong: result.wrong.length}));
    assert.deepEqual(result.wrong, []);
    assert.ok(result.yes > 100 && result.no > 100);
} finally {
    await browser.close();
    server.close();
}
