import fs from 'node:fs';
import assert from 'node:assert/strict';

const bytes = fs.readFileSync(new URL('../../dist/rt.wasm', import.meta.url));
const {exports: rt} = new WebAssembly.Instance(new WebAssembly.Module(bytes));
rt.rt_init();
const t = rt.rt_alloc(272), count = (rt.rt_cmd() + 56) >>> 2;
for (const [x, y, alpha, outside] of [
    [239, 179, 1, 0], [-239, -179, 1, 0], [0, 0, 0, 1], [-240, 0, 1, 1],
    [240, 0, 1, 1], [0, -180, 1, 1], [0, 180, 1, 1], [NaN, 0, 1, 1],
    [0, Infinity, 1, 1], [239.99999999, 0, 1, 1]
]) {
    rt.rt_pen_clear();
    const d = new Float64Array(rt.memory.buffer);
    d[t >>> 3] = x;
    d[(t + 8) >>> 3] = y;
    d[(t + 128) >>> 3] = 2;
    new Float32Array(rt.memory.buffer)[(t + 180) >>> 2] = alpha;
    rt.rt_pen_down(t);
    assert.equal(new Uint32Array(rt.memory.buffer)[count], outside);
}
