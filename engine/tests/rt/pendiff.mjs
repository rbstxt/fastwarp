// Bit-exact first/last difference span for the renderer's pen-line mirror.
// usage: node tests/rt/pendiff.mjs [seed] [rounds]
import fs from 'node:fs';
import assert from 'node:assert/strict';
const bytes = fs.readFileSync(process.env.RT_WASM || new URL('../../dist/rt.wasm', import.meta.url));
const e = new WebAssembly.Instance(new WebAssembly.Module(bytes), {}).exports;
e.rt_init();
let seed = +(process.argv[2] ?? 1);
const rounds = +(process.argv[3] ?? 200);
const rnd = () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
const ri = n => Math.floor(rnd() * n);
const countMax = 300;
const a = e.rt_alloc(countMax * 40), b = e.rt_alloc(countMax * 40), out = e.rt_alloc(8);
const U = () => new Uint32Array(e.memory.buffer);
const specials = [0, 0x80000000, 0x7fc00000, 0xffc00000, 0x7f800000, 0xff800000, 1, 0xffffffff];
for (let round = 0; round < rounds; round++) {
    const count = ri(countMax);
    const u = U(), ai = a >>> 2, bi = b >>> 2;
    for (let i = 0; i < count * 10; i++) {
        const x = rnd() < 0.2 ? specials[ri(specials.length)] : (rnd() * 0xffffffff) >>> 0;
        u[ai + i] = x;
        u[bi + i] = x;
    }
    let first = count, end = count;
    const changes = ri(5);
    for (let c = 0; c < changes; c++) {
        const line = ri(count);
        const word = line * 10 + ri(10);
        u[bi + word] ^= 1 << ri(32);
        first = Math.min(first, line);
        end = Math.max(end, line + 1);
    }
    first = end = count;
    for (let line = 0; line < count; line++) {
        let same = true;
        for (let word = 0; word < 10; word++) if (u[ai + line * 10 + word] !== u[bi + line * 10 + word]) same = false;
        if (!same) {
            first = Math.min(first, line);
            end = line + 1;
        }
    }
    if (first === count) end = count;
    e.rt_pen_diff_lines(a, b, count, out);
    assert.equal(u[out >>> 2], first, `first in round ${round}`);
    assert.equal(u[(out + 4) >>> 2], end, `end in round ${round}`);
}
console.log(`pen diff: ${rounds} random spans ok`);
