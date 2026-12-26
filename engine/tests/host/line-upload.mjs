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
const lineCount = 20000;
const uploadBytes = lineCount * 40;
renderer.setNeeds({pen: true});
const warmSubmissions = calls.bufferSubData.length;
const warmDraws = calls.drawArraysInstanced.length;
const offsets = [renderer._uploadLines(views, 0, lineCount)];
renderer._drawLines(lineCount, offsets[0]);
const before = calls.bufferData.length;
for (let i = 1; i < 11; i++) {
    offsets.push(renderer._uploadLines(views, 0, lineCount));
    renderer._drawLines(lineCount, offsets[i]);
}
const capacity = 4 * 1024 * 1024;
const expected = [];
for (let i = 0, at = 0; i < 11; i++) {
    expected.push(at);
    at += uploadBytes;
    if (at + uploadBytes > capacity) at = 0;
}
assert.deepEqual(offsets, expected);
assert.equal(calls.bufferData.length - before, 0, 'the ring is sized once, not for every upload');
assert.equal(calls.bufferSubData.length - warmSubmissions, 11);
for (const [, at, view] of calls.bufferSubData.slice(-11)) {
    assert.equal(at % 40, 0);
    assert.equal(view.buffer, memory, 'the view is straight over wasm memory');
    assert.equal(view.byteOffset, 0);
    assert.equal(view.length, lineCount * 10);
}
assert.deepEqual(calls.bufferSubData.slice(-11).map(call => call[1]), offsets);
const pointerStarts = calls.vertexAttribPointer.filter(call => call[0] === 2).map(call => call[5]);
assert.deepEqual(pointerStarts.slice(-11), offsets);
assert.equal(calls.drawArraysInstanced.length - warmDraws, 11);
assert.ok(calls.drawArraysInstanced.slice(-11).every(call => call[3] === lineCount));

console.log('line-upload: ring offsets, wasm views and instancing ok');
