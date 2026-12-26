// What a long run leaves in the runtime's memory: chunks of strings that come and go in changing
// sizes are shared again. Wasm memory never shrinks, so only a bounded high-water mark shows that
// the memory is reused.
// usage: node tests/host/memory-growth.mjs [rt.wasm]
import assert from 'node:assert/strict';
import fs from 'node:fs';

const file = process.argv[2] || new URL('../../dist/rt.wasm', import.meta.url);
const module = new WebAssembly.Module(fs.readFileSync(file));
const MB = 1048576;

const grown = (what, most, frames) => {
    const e = new WebAssembly.Instance(module, {}).exports;
    e.rt_init();
    const before = e.memory.buffer.byteLength;
    frames(e);
    const mb = (e.memory.buffer.byteLength - before) / MB;
    assert.ok(mb < most, `${what}: ${mb.toFixed(1)} MB, at most ${most}`);
    console.log(`${what}: ${mb.toFixed(1)} MB`);
};

// 1.06 to 1.24 MB each: just over a quarter of the 4 MB chunk, and never the same twice.
grown('large texts of changing sizes', 40, e => {
    for (let frame = 0; frame < 200; frame++) {
        for (let i = 0; i < 16; i++) e.rt_str(530000 + ((frame * 7919 + i * 104729) % 90000));
        e.rt_gc_maybe();
    }
});

// A text that gets longer every frame never fits where the one before it was, only where several were.
grown('a text growing from 1 to 4 MB', 40, e => {
    for (let units = 530000; units < 2000000; units += 8000) { e.rt_str(units); e.rt_gc_maybe(); }
});
grown('a text growing from 4 to 12 MB', 80, e => {
    for (let units = 2100000; units < 6000000; units += 40000) { e.rt_str(units); e.rt_gc_maybe(); }
});
grown('a growing text among small ones', 40, e => {
    for (let units = 530000; units < 2000000; units += 8000) {
        e.rt_str(units);
        for (let i = 0; i < 300; i++) e.rt_str(20000);
        e.rt_gc_maybe();
    }
});
