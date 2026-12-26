// What a long run leaves in the runtime's memory: chunks of strings that come and go in changing
// sizes are shared again. Wasm memory never shrinks, so only a bounded high-water mark shows that
// the memory is reused.
// usage: node tests/host/memory-growth.mjs [rt.wasm]
import assert from 'node:assert/strict';
import fs from 'node:fs';

const file = process.argv[2] || new URL('../../dist/rt.wasm', import.meta.url);
const e = new WebAssembly.Instance(new WebAssembly.Module(fs.readFileSync(file)), {}).exports;
e.rt_init();
const MB = 1048576;
const size = () => e.memory.buffer.byteLength / MB;
const gc = () => e.rt_gc_maybe();

// 1. Large texts of changing sizes, all dropped at the end of every frame.
{
    const before = size();
    let high = before;
    for (let frame = 0; frame < 30; frame++) {
        // 1.06 to 1.24 MB each: just over a quarter of the 4 MB chunk, and never the same twice.
        for (let i = 0; i < 16; i++) e.rt_str(530000 + ((frame * 7919 + i * 104729) % 90000));
        gc();
        high = Math.max(high, size());
    }
    const grown = high - before;
    assert.ok(grown < 40, `large texts of changing sizes stay bounded in ${grown.toFixed(1)} MB`);
    console.log(`strings: ${grown.toFixed(1)} MB held for the largest frame of large texts`);
}
