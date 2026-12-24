// The tables at the end of engine/rt/numbers.c: `node engine/tools/pow10.mjs` prints them.
// A power of ten is kept as the first 128 bits of its binary digits (rounded down). Only every 27th is written out;
// 10^(27k + r) comes from a product with 5^r, and two bits a power say how much that product is too small.
const LOW = -324, HIGH = 324, STEP = 27, M64 = (1n << 64n) - 1n;
const bits = v => v.toString(2).length;
/** floor(10^q * 2^s) with s such that it has 128 bits. */
function first (q) {
    if (q >= 0) { const v = 10n ** BigInt(q), n = bits(v); return n > 128 ? v >> BigInt(n - 128) : v << BigInt(128 - n); }
    const d = 10n ** BigInt(-q), v = (1n << BigInt(bits(d) + 127)) / d;
    return bits(v) === 128 ? v : (1n << BigInt(bits(d) + 126 + (bits(v) < 128 ? 2 : 0))) / d;
}
const base = [], off = [];
for (let q = LOW; q <= HIGH; q += STEP) base.push(first(q));
for (let q = LOW; q <= HIGH; q++) {
    const at = q - LOW, r = at % STEP, v = base[(at - r) / STEP] * 5n ** BigInt(r), made = v >> BigInt(bits(v) - 128), d = Number(first(q) - made);
    if (d < 0 || d > 3) throw new Error(`10^${q} is off by ${d}`);
    off.push(d);
}
const hex = v => `0x${v.toString(16).padStart(16, '0')}u`, words = [];
for (let i = 0; i < off.length; i += 16) words.push(off.slice(i, i + 16).reduce((w, d, k) => w | BigInt(d) << BigInt(2 * k), 0n));
const lines = (list, n) => Array.from({length: Math.ceil(list.length / n)}, (_, i) => `    ${list.slice(i * n, i * n + n).join(', ')}`).join(',\n');
console.log(`static const uint64_t BASE[${base.length}][2] = {\n${lines(base.map(v => `{${hex(v >> 64n)}, ${hex(v & M64)}}`), 3)}\n};`);
console.log(`static const uint32_t OFF[${words.length}] = {\n${lines(words.map(w => `0x${w.toString(16)}u`), 10)}\n};`);
