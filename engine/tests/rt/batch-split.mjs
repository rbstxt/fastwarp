// The small/large-scene split in rt_batch_end: mixed textures are drawn in order with the
// one-texture program when there are few pictures, or when their average area is large.
// usage: node tests/rt/batch-split.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {Batch} from '../../web/render/batch.js';

const bytes = fs.readFileSync(process.env.RT_WASM || new URL('../../dist/rt.wasm', import.meta.url));

const scene = (count, size, costumeAt = i => i) => {
    const e = new WebAssembly.Instance(new WebAssembly.Module(bytes), {}).exports;
    e.rt_init();
    const draws = [];
    const renderer = {
        instancePrograms: Array.from({length: 64}, () => ({ready: true})), parallelCompile: null,
        drawStats: {lines: 0}, stageWidth: 480, stageHeight: 360, canvas: {width: 480, height: 360}, penTexture: 'pen',
        _memoryViews: ({buffer}) => ({u8: new Uint8Array(buffer), i32: new Int32Array(buffer), u32: new Uint32Array(buffer), f32: new Float32Array(buffer), f64: new Float64Array(buffer)}),
        _clearUnit () {}, _bindUnit () {}, _drawSolids () {},
        _drawInstances: (features, unit, first, count) => draws.push({features, unit, first, count}),
        gl: {bindBuffer () {}, bufferData () {}, depthMask () {}, disable () {}}
    };
    const store = {
        costumes: [], holders: new Set(), time: 1, batch: null,
        variantFor (costume) {
            if (costume.variant) return costume.variant;
            const holder = {texture: {id: costume.id}, lastUse: 0, variants: []};
            store.holders.add(holder);
            const variant = {holder, costume, level: 0, u: 0, v: 0, uw: 1, vh: 1, u0: 0, v0: 0, u1: 1, v1: 1,
                inAtlas: false, textureWidth: size, textureHeight: size};
            holder.variants.push(variant);
            costume.variant = variant;
            store.batch.variant(variant);
            return variant;
        }
    };
    for (let i = 0; i < count; i++) {
        store.costumes.push({id: i, type: 'bitmap', width: size, height: size, pixelWidth: size, pixelHeight: size,
            imageLoaded: true, sourceSize: 0, noCover: true, variants: new Map()});
    }
    renderer.costumes = store;
    const rt = {memory: e.memory, ...e};
    const metrics = e.rt_metrics(count) >>> 3, words = new Float64Array(e.memory.buffer);
    for (let i = 0; i < count; i++) words.set([size, size, size / 2, size / 2], metrics + (i * 4));
    const batch = new Batch(renderer, rt);
    const out = e.rt_alloc(count * 80) >>> 0, f32 = new Float32Array(e.memory.buffer), u32 = new Uint32Array(e.memory.buffer);
    for (let i = 0; i < count; i++) {
        const o = (out >>> 2) + (i * 20);
        f32[o] = size;
        f32[o + 3] = size;
        f32.set([0, 1, 0, 0, 1, 0, 1], o + 6);
        u32[o + 14] = costumeAt(i);
        u32[o + 15] = 0;
        f32[o + 16] = f32[o + 17] = 100;
        f32[o + 18] = size * size;
        f32[o + 19] = 90;
    }
    batch.frame(1);
    batch.add(out, 0, count, 80);
    batch.draw();
    return draws;
};

// Two small pictures on two textures: few enough to draw apart, in picture order.
{
    const draws = scene(2, 100);
    assert.deepEqual(draws, [
        {features: 32, unit: 0, first: 0, count: 1},
        {features: 32, unit: 1, first: 1, count: 1}
    ]);
}

// Twenty-one small pictures stay batched: their average area is below 20000 pixels.
{
    const draws = scene(21, 100);
    assert.equal(draws.reduce((n, d) => n + d.count, 0), 21);
    assert.ok(draws.every(d => (d.features & 32) === 0), 'small pictures are not separated');
}

// The same number at 200x200 is large enough that the texture switch costs more than the calls.
{
    const draws = scene(21, 200);
    assert.equal(draws.length, 21);
    assert.ok(draws.every((d, i) => d.features === 32 && d.first === i && d.count === 1), 'large pictures are separated in order');
}

// Neighbors that share a texture still draw together; unlike TurboWarp's one-at-a-time loop,
// this keeps cover parts and repeated costumes in one call without changing their order.
{
    const draws = scene(4, 100, i => i < 2 ? 0 : 1);
    assert.deepEqual(draws, [
        {features: 32, unit: 0, first: 0, count: 2},
        {features: 32, unit: 1, first: 2, count: 2}
    ]);
}

console.log('batch-split PASS');
