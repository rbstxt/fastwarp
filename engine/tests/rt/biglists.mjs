// Lists of over a megabyte: their blocks never overlap, nothing in them is lost when they grow, and what they
// leave behind is used again. usage: node tests/rt/biglists.mjs [seed]
import fs from 'node:fs';
import assert from 'node:assert/strict';

const module = new WebAssembly.Module(fs.readFileSync(new URL('../../dist/rt.wasm', import.meta.url)));
const CTRL = 1024, C_LARGE = 68, C_LARGE_END = 116, LARGE = 0xffffffff, MAGIC = 0x5ac30001, MEGA = 1 << 20;
const make = () => {
    const e = new WebAssembly.Instance(module, {}).exports;
    e.rt_init();
    return e;
};
const u32 = e => new Uint32Array(e.memory.buffer), f64 = e => new Float64Array(e.memory.buffer);
const bits = x => new BigInt64Array(new Float64Array([x]).buffer)[0];
const megabytes = e => e.memory.buffer.byteLength / MEGA;

// The free blocks: by address, apart from each other, and within the memory.
const free = e => {
    const m = u32(e), out = [];
    for (let h = m[(CTRL + C_LARGE) / 4], last = 0; h; h = m[h / 4 + 2]) {
        assert(h > last, 'free blocks in order, not joined');
        last = h + m[h / 4 + 3];
        assert(last <= e.memory.buffer.byteLength);
        out.push([h, last, 'free']);
    }
    return out;
};

let seed = Number(process.argv[2] ?? 1);
const random = n => (seed = seed * 48271 % 2147483647) % n;

for (let round = 0; round < 6; round++) {
    const e = make(), base = e.rt_metrics(16 * 12);
    const lists = Array.from({length: 12}, (_, i) => ({at: base + i * 16, items: []}));
    const check = () => {
        const m = u32(e), values = f64(e), blocks = free(e);
        for (const [i, {at, items}] of lists.entries()) {
            const data = m[at / 4], len = m[at / 4 + 1], cap = m[at / 4 + 2], gap = (m[at / 4 + 3] & 0x7fffffff) >>> 2;
            assert.equal(len, items.length);
            assert(cap >= len);
            for (let k = 0; k < len; k += k < 8 || k > len - 9 ? 1 : 997) assert.equal(values[data / 8 + k], items[k], `list ${i} item ${k}`);
            if (len) assert.equal(values[data / 8 + len - 1], items[len - 1]);
            const h = data - gap * 8 - 16;
            if (!data || m[h / 4] !== LARGE) continue;
            assert.equal(m[h / 4 + 1], MAGIC);
            assert(data + cap * 8 <= h + m[h / 4 + 3], 'the capacity is within the block');
            blocks.push([h, h + m[h / 4 + 3], i]);
        }
        blocks.sort((a, b) => a[0] - b[0]);
        for (let k = 1; k < blocks.length; k++) {
            assert(blocks[k][0] >= blocks[k - 1][1], `blocks ${blocks[k - 1][2]} and ${blocks[k][2]} overlap`);
        }
    };
    for (let turn = 0; turn < 130; turn++) {
        const {at, items} = lists[random(lists.length)], what = random(10);
        if (what < 6) {
            // Room first, then the items as compiled code writes them; the last one through the runtime.
            const more = 1 + random(what < 2 ? 400000 : 60000), first = turn * 1e6;
            e.rt_list_grow(at, items.length + more);
            const m = u32(e), to = m[at / 4] / 8 + items.length, values = f64(e);
            for (let k = 0; k < more; k++) values[to + k] = items[items.length] = first + k;
            m[at / 4 + 1] = items.length;
            e.rt_list_push(at, bits(turn));
            items.push(turn);
        } else if (what === 6) {
            e.rt_list_clear(at);
            items.length = 0;
        } else if (what === 7 && items.length) {
            for (let k = 0; k < 50 && items.length; k++) { e.rt_list_delete(at, bits(1)); items.shift(); }
        } else if (what === 8) {
            const spot = 1 + random(items.length + 1);
            e.rt_list_insert(at, bits(spot), bits(-turn));
            items.splice(spot - 1, 0, -turn);
        } else {
            const from = lists[random(lists.length)];
            e.rt_list_copy(at, from.at);
            if (from.at !== at) { items.length = 0; for (const x of from.items) items.push(x); }
        }
        check();
    }
}

// Lists that grow side by side, an item at a time: one after the other takes the place that another one left.
const grown = (count, size) => {
    const e = make(), at = e.rt_metrics(16 * count);
    for (let k = 0; k < size; k++) for (let i = 0; i < count; i++) e.rt_list_push(at + i * 16, bits(k * count + i));
    const m = u32(e), values = f64(e);
    for (let i = 0; i < count; i++) for (let k = 0; k < size; k += 1013) assert.equal(values[m[(at + i * 16) / 4] / 8 + k], k * count + i);
    return megabytes(e) / (count * size * 8 / MEGA);
};
const one = grown(1, 6e6), two = grown(2, 4e6), five = grown(5, 1e6);
console.log(`big lists ok; memory for one ${one.toFixed(2)}, two ${two.toFixed(2)}, five ${five.toFixed(2)} times the items`);
assert(one < 2 && two < 2.6 && five < 2.8, 'too much memory is left unused');
