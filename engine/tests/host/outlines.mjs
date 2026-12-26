// Prepared outlines: which scales are prepared for which sprites, the keyhole cache, and touching a
// point answered by the keyhole while no outline exists.
// usage: node tests/host/outlines.mjs
import assert from 'node:assert/strict';
import {createRenderer} from '../../web/render/index.js';
import {Affine} from '../../web/render/math.js';

globalThis.window ??= {devicePixelRatio: 1};
globalThis.document ??= {createElement: () => ({getContext: () => gl, style: {}, width: 0, height: 0}), fonts: new Set()};
const gl = new Proxy({}, {get: (o, k) => o[k] ??= typeof k === 'string' && /^[A-Z0-9_]+$/.test(k) ? 1 : () => (/^(create|get)/.test(String(k)) ? {} : undefined)});
const renderer = createRenderer({getContext: () => gl, width: 480, height: 360}, {width: 480, height: 360});
const store = renderer.costumes;

// The keyhole answer is cached per texel; after 32 different texels the outline is asked for instead.
{
    const side = 48, data = new Uint8ClampedArray(side * side * 4);
    for (let row = 16; row < 24; row++) for (let column = 16; column < 24; column++) data[(((row * side) + column) * 4) + 3] = 255;
    let reads = 0, answer = data;
    store.keyhole = {setTransform () {}, clearRect () {}, drawImage () {}, getImageData () { reads++; return {data: answer}; }};
    const costume = {type: 'svg', imageLoaded: true, width: 100, height: 100, largestMIPScale: 1, silhouetteScale: 0, prepared: null, source: {}};
    assert.equal(store.glimpse(costume, 10, 10), true);
    assert.equal(store.glimpse(costume, 10, 10), true);
    assert.equal(reads, 1, 'the same texel is answered from the cache');
    assert.equal(store.glimpse(costume, 11, 10), true);
    assert.equal(reads, 2, 'another texel is drawn again');
    answer = new Uint8ClampedArray(side * side * 4);
    assert.equal(store.glimpse(costume, 12, 10), false);
    assert.equal(store.glimpse(costume, 12, 10), false);
    assert.equal(reads, 3);
    for (let x = 20; x < 52; x++) store.glimpse(costume, x, 10);
    assert.equal(store.glimpse(costume, 60, 10), null, 'many texels make the outline the cheaper answer');
    costume.largestMIPScale = 2;
    answer = data;
    const before = reads;
    assert.equal(store.glimpse(costume, 10, 10), true, 'a new scale starts a new cache');
    assert.equal(reads, before + 1);
}

// A point outside the picture is answered without the keyhole or an outline; a covered texel is 2.
{
    let glimpses = 0, outlines = 0;
    store.glimpse = () => { glimpses++; return true; };
    store._readyOutline = state => { outlines++; state.settled = true; state.silhouetteScale = state.costume.largestMIPScale; };
    const affine = new Affine();
    affine.i0 = 1; affine.i4 = 0; affine.i12 = 0; affine.i1 = 0; affine.i5 = 1; affine.i13 = 0; affine.invDirty = false;
    const state = {costume: {type: 'svg', width: 100, height: 100, imageLoaded: true, largestMIPScale: 1}, affine, settled: false, silhouetteScale: 0, mask: 0, fx: new Float32Array(7), size: 100, rotationStyle: 'all around'};
    assert.equal(renderer._pointInPicture(state, 1000, 1000, true), false);
    assert.equal(glimpses + outlines, 0);
    assert.equal(renderer._pointInPicture(state, 0, 0, true), 2);
    assert.equal(glimpses, 1);
    assert.equal(outlines, 0);
}

// Outlines are prepared for sprites that ask picture questions first, at the scale their size needs,
// with the full-size outline kept for sprites over 100 % and the next scale of small drawings.
{
    const fresh = createRenderer({getContext: () => gl, width: 480, height: 360}, {width: 480, height: 360});
    const costumes = fresh.costumes, made = [], order = [];
    const mk = (id, width, height, {worn = false, photo = false, maxTextureScale = 4} = {}) => ({
        id, type: 'svg', width, height, centerX: width / 2, centerY: height / 2, imageLoaded: true, maxTextureScale, maxLevel: 8 + Math.log2(maxTextureScale),
        worn, photo, source: {naturalWidth: width, naturalHeight: height}, silhouetteScale: 0, largestMIPScale: 0, prepared: null
    });
    // 0: reader, worn, 150 % -> scale 2 and 1; 1: reader small -> 1 and 2; 2: other -> 1; 3: reader photo -> last.
    costumes.costumes = [
        mk(0, 100, 80, {worn: true}),
        mk(1, 20, 20),
        mk(2, 30, 30, {worn: true}),
        mk(3, 40, 40, {photo: true})
    ];
    costumes._outlineWorkerAvailable = () => false;
    costumes._outline = (costume, scale) => { order.push([costume.id, scale]); return {_colorData: new Uint8ClampedArray(4), costume, scale}; };
    costumes.planOutlines({targets: [
        {isStage: false, isOriginal: true, costumeBase: 0, costumeIndex: 0, size: 150, info: {readsPictures: true, costumes: [{}, {}]}},
        {isStage: false, isOriginal: true, costumeBase: 2, costumeIndex: 0, size: 100, info: {readsPictures: false, costumes: [{}]}}
    ]});
    while (costumes.prepareOutline());
    assert.deepEqual(order, [[0, 1], [0, 2], [1, 1], [0, 4], [1, 2], [2, 1], [2, 2], [3, 1], [3, 2]], 'readers, their next scales, then the rest; photographs last');
    assert.deepEqual([...costumes.costumes[0].prepared.keys()].sort(), [1, 2, 4]);
    assert.deepEqual([...costumes.costumes[1].prepared.keys()].sort(), [1, 2]);
    // Without planned outlines no worker is asked from a size change.
    const quiet = createRenderer({getContext: () => gl, width: 480, height: 360}, {width: 480, height: 360});
    let asked = 0;
    quiet.costumes._outlineWorkerAvailable = () => true;
    quiet.costumes._prepareOutlineInWorker = () => { asked++; };
    const costume = mk(0, 50, 50);
    quiet.costumes.costumes[0] = costume;
    quiet.costumes.outlineScale(costume, 200, 200);
    assert.equal(asked, 0, 'no outline is requested before the project plans any');
    quiet.costumes.planOutlines({targets: []});
    const c2 = mk(1, 50, 50); quiet.costumes.costumes[1] = c2;
    quiet.costumes.outlineScale(c2, 200, 200);
    assert.equal(asked, 1, 'a grown sprite asks the worker for the new scale');
}

// Touching a point asks the keyhole first: 2 is yes without the outline, false is no, true checks the outline.
{
    const r = createRenderer({getContext: () => gl, width: 480, height: 360}, {width: 480, height: 360});
    let touched = 0, asked = null;
    r._memoryViews = () => ({});
    r._prepareQueryTarget = () => ({costume: {}});
    r._touchingCostume = () => { touched++; return false; };
    r._pointInPicture = (...a) => { asked = a; return 2; };
    assert.equal(r.touchingPoint({}, 0, 0, 0), true);
    assert.equal(asked[3], true, 'the keyhole is asked');
    assert.equal(touched, 0, 'a keyhole yes needs no outline');
    r._pointInPicture = () => false;
    assert.equal(r.touchingPoint({}, 0, 0, 0), false);
    assert.equal(touched, 0);
    r._pointInPicture = () => true;
    assert.equal(r.touchingPoint({}, 0, 0, 0), false);
    assert.equal(touched, 1, 'an unknown answer checks the outline');
}

console.log('outlines PASS');
