// Atlas page sizes: a project whose pictures fit in a few 1024 pages does not get a mostly empty
// 2048 page (16 MB), while a picture larger than 1024 still gets the 2048 page it needs.
// usage: node tests/host/atlas.mjs
import assert from 'node:assert/strict';
import {CostumeStore} from '../../web/render/costumes.js';

globalThis.window ??= {devicePixelRatio: 1};
globalThis.document ??= {createElement: () => ({width: 0, height: 0, style: {}, getContext: () => ({})})};

const gl = new Proxy({}, {
    get (target, key) {
        if (typeof key !== 'string') return undefined;
        if (key in target) return target[key];
        if (/^[A-Z0-9_]+$/.test(key)) return 0x1000 + key.length;
        return () => ({});
    }
});

const store = new CostumeStore(gl, 2048);
const place = (w, h) => store.atlas.insert({width: w, height: h}, w, h);
const cells = [];
for (let i = 0; i < 20; i++) {
    const at = place(300, 300);
    assert.ok(at, `picture ${i} placed`);
    cells.push(at);
}
const pages = store.atlas.pages;
assert.deepEqual(pages.map(page => page.size), [512, 1024, 1024, 1024], 'pages stay at 1024 until they are full');
const bytes = pages.reduce((sum, page) => sum + page.bytes, 0);
assert.equal(bytes, (1 + 3 * 4) * 1048576, '20 small pictures take 13 MB of atlas pages, not 21 MB');
for (const cell of cells) {
    assert.ok(cell.x >= 0 && cell.y >= 0 && cell.x + 300 <= cell.page.size && cell.y + 300 <= cell.page.size, 'a picture lies inside its page');
}
// Two pictures on the same page never overlap.
for (let i = 0; i < cells.length; i++) for (let j = i + 1; j < cells.length; j++) {
    const a = cells[i], b = cells[j];
    if (a.page !== b.page) continue;
    assert.ok(a.x + 300 <= b.x || b.x + 300 <= a.x || a.y + 300 <= b.y || b.y + 300 <= a.y, 'pictures do not overlap');
}
// A picture that needs a bigger page still gets one.
{
    const big = new CostumeStore(gl, 2048);
    const a = big.atlas.insert({width: 700, height: 300}, 700, 300);
    assert.equal(a.page.size, 1024, 'a 700 texel picture goes into a 1024 page');
    const b = big.atlas.insert({width: 1300, height: 200}, 1300, 200);
    assert.equal(b.page.size, 2048, 'a 1300 texel picture goes into a 2048 page');
    const c = big.atlas.insert({width: 3000, height: 50}, 3000, 50);
    assert.equal(c, null, 'a picture wider than a page is a texture of its own');
}
console.log('atlas: pages grow 512 -> 1024 until full, then 2048');
