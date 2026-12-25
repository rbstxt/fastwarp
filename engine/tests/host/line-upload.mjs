// Pen lines are uploaded into one large ring of buffer memory, straight out of wasm memory.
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
const before = calls.bufferData.length;
const offsets = [];
for (let i = 0; i < 11; i++) {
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
assert.equal(calls.bufferData.length - before, 1, 'the ring is sized once, not for every upload');
assert.equal(calls.bufferSubData.length, 11);
for (const [, at, view] of calls.bufferSubData) {
    assert.equal(at % 40, 0);
    assert.equal(view.buffer, memory, 'the view is straight over wasm memory');
    assert.equal(view.byteOffset, 0);
    assert.equal(view.length, lineCount * 10);
}
assert.deepEqual(calls.bufferSubData.map(call => call[1]), offsets);
const pointerStarts = calls.vertexAttribPointer.filter(call => call[0] === 2).map(call => call[5]);
assert.deepEqual(pointerStarts.slice(-11), offsets);
assert.equal(calls.drawArraysInstanced.length, 11);
assert.ok(calls.drawArraysInstanced.every(call => call[3] === lineCount));

// A cleared redraw updates only the differing span of the mirror in later frames.
{
    const mirrorMemory = new ArrayBuffer(1 << 20);
    const u32 = new Uint32Array(mirrorMemory);
    const mv = {buffer: mirrorMemory, u32};
    const nowPtr = 4096;
    const oldPtr = 65536;
    const outPtr = 1024;
    const cmdPtr = 2048;
    const lines = 100;
    const di = (cmdPtr + 64) >>> 2;
    const oi = outPtr >>> 2;
    const rt = {
        memory: {buffer: mirrorMemory},
        rt_pen_diff_lines (now, old, count, out) {
            const w = new Uint32Array(mirrorMemory);
            let first = count;
            let end = count;
            for (let line = 0; line < count; line++) {
                let same = true;
                for (let k = 0; k < 10; k++) if (w[(now >>> 2) + line * 10 + k] !== w[(old >>> 2) + line * 10 + k]) same = false;
                if (!same) {
                    if (first === count) first = line;
                    end = line + 1;
                }
            }
            w[out >>> 2] = first;
            w[(out + 4) >>> 2] = end;
        }
    };
    renderer.rt = rt;
    renderer._penPackPtr = outPtr;
    renderer._penPackCap = 8;
    for (let i = 0; i < lines * 10; i++) {
        u32[(nowPtr >>> 2) + i] = i + 7;
        u32[(oldPtr >>> 2) + i] = i + 7;
    }
    u32[di] = oldPtr;
    u32[di + 1] = lines;
    u32[di + 9] = 1;
    const beforeMirror = calls.bufferSubData.length;
    renderer._lineMirrorValid = false;
    renderer._uploadLineMirror(mv, cmdPtr, nowPtr, lines);
    assert.equal(calls.bufferSubData.length, beforeMirror + 1, 'first mirror frame uploads all lines');
    assert.equal(calls.bufferSubData.at(-1)[1], 0);
    renderer._uploadLineMirror(mv, cmdPtr, nowPtr, lines);
    assert.equal(calls.bufferSubData.length, beforeMirror + 1, 'an identical redraw uploads nothing');
    u32[(nowPtr >>> 2) + 37 * 10 + 3] ^= 1;
    u32[(nowPtr >>> 2) + 42 * 10 + 8] ^= 1;
    renderer._uploadLineMirror(mv, cmdPtr, nowPtr, lines);
    assert.equal(calls.bufferSubData.length, beforeMirror + 2, 'a partial redraw uploads one span');
    assert.equal(calls.bufferSubData.at(-1)[1], 37 * 40);
    assert.equal(calls.bufferSubData.at(-1)[2].length, 6 * 10);
    assert.equal(u32[oi], 37, 'the differing span starts at the first changed line');
    renderer.rt = null;
}

console.log('line upload ring and mirror: continuous offsets, one sizing, wrap, diff spans PASS');
