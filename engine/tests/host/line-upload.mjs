// Pen lines are uploaded once into a small ring of buffer slots, straight out of wasm memory.
import assert from 'node:assert/strict';
import {createRenderer} from '../../web/render/index.js';

const calls = {bufferData: [], bufferSubData: [], vertexAttribPointer: [], drawArraysInstanced: []};
let created = 0;
const gl = new Proxy({}, {
    get (o, k) {
        if (k in o) return o[k];
        if (typeof k === 'string' && /^[A-Z0-9_]+$/.test(k)) return (o[k] = ++created + 1000);
        return (o[k] = (...args) => {
            if (calls[k]) calls[k].push(args);
            if (k === 'getShaderParameter' || k === 'getProgramParameter') return true;
            if (/^(create|getUniformLocation)/.test(String(k))) return {};
            if (k === 'getAttachedShaders') return [];
            if (k === 'getShaderInfoLog' || k === 'getProgramInfoLog') return '';
        });
    }
});
globalThis.window ??= {devicePixelRatio: 1};
globalThis.document ??= {createElement: () => ({getContext: () => gl, style: {}, width: 0, height: 0}), fonts: new Set()};

const renderer = createRenderer({getContext: () => gl, width: 480, height: 360}, {width: 480, height: 360});
const memory = new ArrayBuffer(1 << 20);
const f32 = new Float32Array(memory);
for (let i = 0; i < f32.length; i++) f32[i] = i + 0.5;
const views = {buffer: memory};
const slotBytes = 32768 * 10 * 4;
const before = calls.bufferData.length;
const offsets = [];
for (let i = 0; i < 5; i++) {
    offsets.push(renderer._uploadLines(views, 0, 100));
    renderer._drawLines(100, offsets[i]);
}
assert.deepEqual(offsets, [0, slotBytes, slotBytes * 2, slotBytes * 3, 0]);
assert.equal(calls.bufferData.length - before, 1, 'the ring is sized once, not for every upload');
assert.equal(calls.bufferSubData.length, 5);
for (const [, at, view] of calls.bufferSubData) {
    assert.equal(at % slotBytes, 0);
    assert.equal(view.buffer, memory, 'the view is straight over wasm memory');
    assert.equal(view.byteOffset, 0);
    assert.equal(view.length, 1000);
}
assert.deepEqual(calls.bufferSubData.map(call => call[1]), offsets);
const pointerStarts = calls.vertexAttribPointer.filter(call => call[0] === 2).map(call => call[5]);
assert.deepEqual(pointerStarts.slice(-5), offsets);
assert.equal(calls.drawArraysInstanced.length, 5);
assert.ok(calls.drawArraysInstanced.every(call => call[3] === 100));
console.log('line upload ring: 5 uploads, 4 slots, one sizing PASS');
