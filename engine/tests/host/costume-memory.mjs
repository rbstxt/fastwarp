// What a costume keeps in memory: the encoded picture is let go once the picture is decoded, the
// enlarged copy does not keep the decoded bitmap beside it, a picture that fails to open keeps its
// bytes for the next try, and the shared rasterizing canvas does not hold the last large drawing.
// usage: node --expose-gc tests/host/costume-memory.mjs
import assert from 'node:assert/strict';
import {CostumeStore} from '../../web/render/costumes.js';

const gc = async () => {
    for (let i = 0; i < 12; i++) {
        global.gc();
        await new Promise(done => setTimeout(done, 0));
    }
};

// A canvas stands in for the browser's: it has a size and a 2D context that draws nothing.
const makeCanvas = () => {
    const canvas = {
        width: 0, height: 0,
        getContext () {
            return {
                imageSmoothingEnabled: true,
                clearRect () {}, setTransform () {}, drawImage () {},
                getImageData: (x, y, w, h) => ({data: new Uint8ClampedArray(w * h * 4)})
            };
        }
    };
    return canvas;
};

const decoded = [];
<<<<<<< HEAD
let failDecode = 0;
globalThis.createImageBitmap = async () => {
=======
let failDecode = 0, decodeCalls = 0;
globalThis.createImageBitmap = async () => {
    decodeCalls++;
>>>>>>> perf/tab-memory
    if (failDecode > 0) { failDecode--; throw new Error('decode failed'); }
    const bitmap = {width: 10, height: 8, closed: 0, close () { bitmap.closed++; }};
    decoded.push(bitmap);
    return bitmap;
};
globalThis.ImageData ??= class ImageData {};
globalThis.document = {createElement: tag => tag === 'canvas' ? makeCanvas() : {}};
globalThis.window ??= {devicePixelRatio: 1};

// A PNG header with a 10 by 8 IHDR and an IDAT marker: imageHeader reads the size without decoding.
const png = () => {
    const bytes = new Uint8Array(64);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, 0x89504e47);
    view.setUint32(8, 13);
    view.setUint32(12, 0x49484452);
    view.setUint32(16, 10);
    view.setUint32(20, 8);
    view.setUint32(37, 0x49444154);
    return bytes;
};

const gl = new Proxy({}, {
    get (target, key) {
        if (typeof key !== 'string') return undefined;
        if (key in target) return target[key];
        if (/^[A-Z0-9_]+$/.test(key)) return 0x1000 + key.length;
        return () => ({});
    }
});

// 1. A bitmap whose size is known waits, still encoded, for its picture to open; then the bytes go.
{
    const store = new CostumeStore(gl, 2048);
    store.lazy = true;
    const make = async () => {
        const bytes = png();
        const ref = new WeakRef(bytes);
        await store.addCostume(0, {bytes, dataFormat: 'png', cx: 5, cy: 4, res: 2});
        return ref;
    };
    const ref = await make();
    const costume = store.costumes[0];
    assert.equal(costume.source, null, 'a lazy player opens the picture later');
    assert.equal(costume.imageLoaded, false);
    await store.open(costume);
    assert.equal(costume.imageLoaded, true);
    assert.equal(costume.source.width, 10);
    assert.equal(costume.source.height, 8);
    assert.equal(costume.source.closed, 0, 'the decoded bitmap is the picture and stays open');
    await gc();
    assert.equal(ref.deref(), undefined, 'the encoded picture is not kept beside the decoded one');
<<<<<<< HEAD
    console.log('bitmap: encoded bytes released once decoded');
=======
    // Opening again has nothing to decode: the picture is already there.
    const calls = decodeCalls, source = costume.source;
    await costume.open();
    assert.equal(decodeCalls, calls, 'a second open does not decode again');
    assert.equal(costume.source, source);
    // A lost context keeps the picture in memory; restore does not open it again either.
    store.lost = false;
    store.restore();
    assert.equal(decodeCalls, calls, 'restore does not decode a picture that is still there');
    assert.equal(costume.source, source);
    assert.equal(costume.imageLoaded, true);
    console.log('bitmap: encoded bytes released once decoded, and open runs once');
>>>>>>> perf/tab-memory
}

// 2. A bitmap at half resolution is enlarged to a canvas; the decoded bitmap beside it is closed
//    and let go.
{
    const store = new CostumeStore(gl, 2048);
    store.lazy = true;
    const make = async () => {
        const bytes = png();
        const ref = new WeakRef(bytes);
        await store.addCostume(0, {bytes, dataFormat: 'png', cx: 5, cy: 4, res: 1});
        return ref;
    };
    const ref = await make();
    const costume = store.costumes[0];
    await store.open(costume);
    assert.equal(costume.source.width, 20, 'enlarged twice');
    assert.equal(costume.source.height, 16);
    assert.equal(decoded.at(-1).closed, 1, 'the decoded bitmap is closed after the copy');
    await gc();
    assert.equal(ref.deref(), undefined);
    console.log('bitmap: enlarged copy closes the decoded bitmap');
}

// 3. A picture whose size cannot be read from its header is decoded at once and its bytes are not
//    kept either.
{
    const store = new CostumeStore(gl, 2048);
    store.lazy = true;
    const make = async () => {
        const bytes = new Uint8Array(32).fill(7);
        const ref = new WeakRef(bytes);
        await store.addCostume(0, {bytes, dataFormat: 'png', cx: 5, cy: 4, res: 1});
        return ref;
    };
    const ref = await make();
    const costume = store.costumes[0];
    assert.equal(costume.imageLoaded, true);
    assert.equal(costume.source.width, 20);
    assert.equal(decoded.at(-1).closed, 1);
    await gc();
    assert.equal(ref.deref(), undefined);
    console.log('bitmap: an early decoded picture keeps no encoded bytes');
}

// 4. A picture that fails to decode keeps its bytes, and opening it again succeeds.
{
    const store = new CostumeStore(gl, 2048);
    store.lazy = true;
    const bytes = png();
    await store.addCostume(0, {bytes, dataFormat: 'png', cx: 5, cy: 4, res: 2});
    const costume = store.costumes[0];
    failDecode = 1;
    await store.open(costume);
    assert.equal(costume.source, null, 'the first open failed');
    assert.equal(costume.imageLoaded, true);
    // As the renderer does after a lost context for a picture that is not in memory.
    store.lost = false;
    store.restore();
    await costume.opening;
    assert.equal(costume.imageLoaded, true);
    assert.equal(costume.source.width, 10, 'the second open decoded the kept bytes');
    console.log('bitmap: a failed decode keeps its bytes for the next open');
}

<<<<<<< HEAD
// 5. The shared canvas used to rasterize a drawing does not keep the last large picture.
{
    const store = new CostumeStore(gl, 2048);
    const costume = {
        type: 'bitmap', width: 100, height: 100, centerX: 50, centerY: 50, pixelWidth: 100, pixelHeight: 100,
        source: makeCanvas(), imageLoaded: true, variants: new Map(), silhouette: {update () {}}, maxTextureScale: 1
    };
    costume.source.width = 100; costume.source.height = 100;
    store.costumes[0] = costume;
    store.canvas.width = 100;
    store.canvas.height = 100;
    store._store(costume, 0, store.canvas, 100, 100);
    assert.equal(store.canvas.width, 0, 'the rasterizing canvas is emptied after its picture was stored');
    assert.equal(store.canvas.height, 0);
    // An outline reads the pixels at once too; the canvas does not stay behind.
    const svg = {
        type: 'svg', width: 64, height: 48, centerX: 32, centerY: 24, pixelWidth: 64, pixelHeight: 48,
        source: {naturalWidth: 64, naturalHeight: 48}, imageLoaded: true, variants: new Map(),
        silhouette: null, silhouetteScale: 0, largestMIPScale: 0, maxTextureScale: 1, maxLevel: 8
    };
    const silhouette = store._outline(svg, 2);
    assert.ok(silhouette._colorData && silhouette._colorData.length === 128 * 96 * 4);
    assert.equal(store.canvas.width, 0, 'the rasterizing canvas is emptied after an outline was read');
    console.log('canvas: the rasterizing canvas keeps no large picture');
}

// 6. Outlines are read ahead only for the costumes worn at the start; the others wait until asked.
=======
// 5. The shared canvas used to rasterize a drawing is emptied after a large picture (over a million
//    pixels) but keeps its room for small ones, which are drawn at that size again and again.
{
    const store = new CostumeStore(gl, 2048);
    const costume = (w, h) => ({
        type: 'bitmap', width: w, height: h, centerX: w / 2, centerY: h / 2, pixelWidth: w, pixelHeight: h,
        source: makeCanvas(), imageLoaded: true, variants: new Map(), silhouette: {update () {}}, maxTextureScale: 1
    });
    const small = costume(100, 100);
    small.source.width = 100; small.source.height = 100;
    store.costumes[0] = small;
    store.canvas.width = 100;
    store.canvas.height = 100;
    store._store(small, 0, store.canvas, 100, 100);
    assert.equal(store.canvas.width, 100, 'a small rasterizing canvas keeps its room');
    assert.equal(store.canvas.height, 100);
    const large = costume(1200, 1000);
    store.canvas.width = 1200;
    store.canvas.height = 1000;
    store._store(large, 0, store.canvas, 1200, 1000);
    assert.equal(store.canvas.width, 0, 'a large rasterizing canvas is emptied after its picture was stored');
    assert.equal(store.canvas.height, 0);
    // The same for an outline: small ones stay, large ones are emptied after the pixels are read.
    const svg = (w, h) => ({
        type: 'svg', width: w, height: h, centerX: w / 2, centerY: h / 2, pixelWidth: w, pixelHeight: h,
        source: {naturalWidth: w, naturalHeight: h}, imageLoaded: true, variants: new Map(),
        silhouette: null, silhouetteScale: 0, largestMIPScale: 0, maxTextureScale: 1, maxLevel: 8
    });
    const smallOutline = store._outline(svg(64, 48), 2);
    assert.ok(smallOutline._colorData && smallOutline._colorData.length === 128 * 96 * 4);
    assert.equal(store.canvas.width, 128, 'a small outline canvas keeps its room');
    const largeOutline = store._outline(svg(1200, 1000), 1);
    assert.ok(largeOutline._colorData && largeOutline._colorData.length === 1200 * 1000 * 4);
    assert.equal(store.canvas.width, 0, 'a large outline canvas is emptied after its outline was read');
    console.log('canvas: only large rasterizing canvases are emptied');
}

// 6. Outlines are read ahead for every costume, so the first touch of any of them does not wait.
>>>>>>> perf/tab-memory
{
    const store = new CostumeStore(gl, 2048);
    const svg = (worn) => ({
        type: 'svg', width: 64, height: 48, centerX: 32, centerY: 24, pixelWidth: 64, pixelHeight: 48,
        source: {naturalWidth: 64, naturalHeight: 48}, imageLoaded: true, variants: new Map(),
        silhouette: null, silhouetteScale: 0, largestMIPScale: 0, maxTextureScale: 1, maxLevel: 8, worn
    });
    const worn = svg(true), spare = svg(false);
    store.costumes[0] = worn;
    store.costumes[1] = spare;
<<<<<<< HEAD
    assert.equal(store.prepareOutline(), true, 'the worn costume is prepared');
    assert.ok(worn.early && worn.early.silhouette, 'the worn costume has its outline');
    assert.equal(spare.early, undefined, 'the costume not worn is left for when it is asked for');
    assert.equal(store.prepareOutline(), false, 'nothing else is prepared ahead');
    assert.equal(store.canvas.width, 0, 'the rasterizing canvas is empty again');
    console.log('outline: only the costumes worn at the start are read ahead');
=======
    assert.equal(store.prepareOutline(), true, 'the worn costume is prepared first');
    assert.ok(worn.early && worn.early.silhouette, 'the worn costume has its outline');
    assert.equal(store.prepareOutline(), true, 'the other costume is prepared next');
    assert.ok(spare.early && spare.early.silhouette, 'a costume not worn is prepared ahead too');
    assert.equal(store.prepareOutline(), false, 'nothing else is prepared ahead');
    console.log('outline: every costume is read ahead');
>>>>>>> perf/tab-memory
}
