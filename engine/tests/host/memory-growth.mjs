// What a long run leaves in the runtime's memory: chunks of strings that come and go in changing
<<<<<<< HEAD
// sizes are shared again, and an emptied list gives its room back. Wasm memory never shrinks, so
// only a bounded high-water mark shows that the memory is reused.
=======
// sizes are shared again. Wasm memory never shrinks, so only a bounded high-water mark shows that
// the memory is reused.
>>>>>>> perf/tab-memory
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
<<<<<<< HEAD

// 2. A list that is emptied gives its block back, so lists made one after another reuse it.
{
    const before = size();
    let high = before;
    const header = () => {
        const l = e.rt_alloc(16) >>> 0;
        e.rt_list_root(l);
        return l;
    };
    for (let round = 0; round < 24; round++) {
        const l = header();
        for (let i = 0; i < 300000; i++) e.rt_list_push(l, BigInt(i));
        // What the blocks hold is not checked here; the size is the subject.
        e.rt_list_clear(l);
        e.rt_list_unroot(l);
        e.rt_free(l);
        gc();
        high = Math.max(high, size());
    }
    const grown = high - before;
    assert.ok(grown < 16, `emptied lists reuse their room: ${grown.toFixed(1)} MB`);
    console.log(`lists: ${grown.toFixed(1)} MB held by one 300000-item list at a time`);
}

// 3. An emptied list still works: it is empty, and items go in again.
{
    const num = x => { const f = new Float64Array([x]); return new BigUint64Array(f.buffer)[0]; };
    const l = e.rt_alloc(16) >>> 0;
    e.rt_list_root(l);
    for (let i = 0; i < 100; i++) e.rt_list_push(l, num(i));
    e.rt_list_clear(l);
    const u32 = new Uint32Array(e.memory.buffer, l, 4);
    assert.equal(u32[1], 0, 'the list is empty');
    assert.equal(e.rt_list_find(l, num(5)), 0, 'nothing is found in it');
    e.rt_list_push(l, num(42));
    assert.equal(e.rt_list_find(l, num(42)), 1, 'an item pushed after the clear is found');
    assert.equal(e.rt_num(e.rt_list_get(l, num(1))), 42);
    e.rt_list_unroot(l);
    console.log('lists: an emptied list takes items again');
}
=======
>>>>>>> perf/tab-memory
