// Preparing the first variants, and keeping long drawings from being measured for cover inside a frame.
// usage: node tests/host/variant-prepare.mjs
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

// 1. A long drawing of one to four megapixels is kept whole instead of measured; a short one is cropped,
// and a huge or memory-pressed one is still measured.
{
    const store = new CostumeStore(gl, 2048);
    let measured = 0;
    store._cover = () => { measured++; return {box: [0, 0, 1, 1]}; };
    const costume = (w, h, sourceSize) => ({width: w, height: h, sourceSize, source: {naturalWidth: 1, naturalHeight: 1}});
    assert.equal(store._visibleRegion(costume(2000, 1000, 100000), 1), null, 'a long drawing of two megapixels is kept whole');
    assert.equal(measured, 0, 'nothing was measured');
    assert.ok(store._visibleRegion(costume(2000, 1000, 1000), 1), 'a short drawing of two megapixels is measured and cropped');
    assert.equal(measured, 1);
    assert.ok(store._visibleRegion(costume(2500, 2000, 100000), 1), 'a drawing of five megapixels is still measured');
    assert.equal(measured, 2);
    store.bytes = 1e12;
    assert.ok(store._visibleRegion(costume(2000, 1000, 100000), 1), 'a long drawing is measured when memory is tight');
    assert.equal(measured, 3);
}

// 2. prepare makes the worn drawings and the small bitmaps, within its pixel and memory limits.
{
    const store = new CostumeStore(gl, 2048);
    const calls = [];
    store.variantFor = (costume, sx, sy) => { calls.push(costume.id); return {costume}; };
    const costume = (id, type, w, h, extra = {}) => ({
        id, type, width: w, height: h, sourceSize: 1000, imageLoaded: true, worn: false,
        pixelWidth: w, pixelHeight: h, variants: new Map(), bitmapVariant: null, ...extra
    });
    store.costumes = [
        costume(0, 'svg', 100, 100, {worn: true}),
        costume(1, 'svg', 100, 100),
        costume(2, 'svg', 2000, 2000, {worn: true}),
        costume(3, 'svg', 100, 100, {worn: true, sourceSize: 100000}),
        costume(4, 'svg', 100, 100, {worn: true, imageLoaded: false}),
        costume(5, 'bitmap', 1000, 1000, {worn: true, pixelWidth: 2000, pixelHeight: 2000}),
        costume(6, 'bitmap', 50, 50, {pixelWidth: 100, pixelHeight: 100}),
        costume(7, 'bitmap', 1000, 1000, {pixelWidth: 2000, pixelHeight: 2000}),
        costume(8, 'bitmap', 50, 50, {pixelWidth: 100, pixelHeight: 100, bitmapVariant: {}}),
        costume(9, 'svg', 600, 600, {worn: true}),
        costume(10, 'svg', 600, 600, {worn: true}),
        costume(11, 'svg', 600, 600, {worn: true}),
        costume(12, 'svg', 600, 600, {worn: true}),
        costume(13, 'svg', 600, 600, {worn: true}),
        costume(14, 'svg', 600, 600, {worn: true}),
        costume(15, 'svg', 600, 600, {worn: true}),
        costume(16, 'svg', 600, 600, {worn: true}),
        costume(17, 'svg', 600, 600, {worn: true}),
        costume(18, 'svg', 600, 600, {worn: true}),
        costume(19, 'svg', 600, 600, {worn: true}),
        costume(20, 'svg', 600, 600, {worn: true})
    ];
    assert.equal(store.prepare(), 14, 'worn short drawings and small bitmaps are made, the rest wait');
    assert.deepEqual(calls, [0, 5, 6, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19], 'the worn drawing, worn bitmap, small bitmap and eleven drawings');
    assert.ok(store.atlasCanvas, 'the shared rasterizing canvas is made ahead of time');
    store.lost = true;
    calls.length = 0;
    assert.equal(store.prepare(), 0, 'nothing is made while the context is lost');
    assert.deepEqual(calls, []);
}

console.log('variant-prepare: worn drawings and small bitmaps are prepared, long drawings are kept whole');
