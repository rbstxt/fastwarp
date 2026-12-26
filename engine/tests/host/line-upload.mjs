import {readFileSync} from 'node:fs';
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

const renderer = createRenderer({getContext: () => gl, width: 480, height: 360, addEventListener () {}}, {width: 480, height: 360});
const e = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(new URL('../../dist/rt.wasm', import.meta.url))), {}).exports;
e.rt_init();
renderer.bindRuntime(e);
renderer.setNeeds({pen: true});
// Lines, a stamp too faint to see, lines: one upload straight from wasm memory, however many runs there are.
const t = e.rt_alloc(272) >>> 0, d = () => new Float64Array(e.memory.buffer);
new Uint8Array(e.memory.buffer).fill(0, t, t + 272);
for (const [at, x] of [[16, 90], [24, 100], [128, 1], [136, 66.66], [144, 100], [152, 100]]) d()[(t + at) >>> 3] = x;
new Uint32Array(e.memory.buffer)[(t + 168) >>> 2] = 0x00ff0000;
for (const at of [172, 268]) new Float32Array(e.memory.buffer)[(t + at) >>> 2] = 1;
e.rt_metrics(1);
const frame = runs => {
    for (const list of Object.values(calls)) list.length = 0;
    e.rt_pen_clear();
    d()[(t >>> 3) + 1] = runs; // nothing of the frame before can stay
    for (let r = 0; r < runs; r++) {
        for (let i = 0; i < 300; i++) { d()[t >>> 3] = (i % 400) - 200; e.rt_pen_down(t); }
        if (r + 1 < runs) e.rt_pen_stamp(t);
    }
    assert.equal(renderer.drawFrame(e.memory, e.rt_cmd() >>> 0, []), true);
    e.rt_cmd_reset();
};
for (const runs of [1, 3, 2]) {
    frame(runs);
    const sent = calls.bufferData.filter(call => call[1] && call[1].buffer === e.memory.buffer && call[4] === runs * 2400);
    assert.equal(sent.length, 1, `${runs} runs sent at once`);
    assert.equal(calls.bufferSubData.length, 0, 'nothing is written into a buffer in use');
    const lines = calls.drawArraysInstanced.filter(call => call[3] === 300);
    assert.equal(lines.length, runs);
    const starts = calls.vertexAttribPointer.filter(call => call[0] === 3 && call[4] === 32).map(call => call[5]);
    // The first one may be left out: the attribute can already point at the start from the frame before.
    if (runs > 1) assert.deepEqual(starts.slice(1 - runs), Array.from({length: runs - 1}, (_, r) => (r + 1) * 300 * 32));
}
console.log('line-upload: one upload a frame, straight from wasm memory');
