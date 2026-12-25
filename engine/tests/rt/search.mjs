// Searching the same lists over and over (list_seek in rt.blood) against an array searched the way Scratch does.
// Lists get a table only when they are searched often, so each round searches many times between two edits.
// usage: node tests/rt/search.mjs [seed] [rounds]
import fs from 'node:fs';
import assert from 'node:assert/strict';

let seed = +(process.argv[2] ?? 1);
const rounds = +(process.argv[3] ?? 6000);
const rnd = () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
const ri = n => Math.floor(rnd() * n), pick = a => a[ri(a.length)];
const e = new WebAssembly.Instance(new WebAssembly.Module(fs.readFileSync(new URL('../../dist/rt.wasm', import.meta.url))), {}).exports;
e.rt_init();
const TAG_BOOL = 0xfff9000000000000n, TAG_STR = 0xfffa000000000000n, INDEXED = 0x80000000;
const u32 = at => new DataView(e.memory.buffer).getUint32(at, true), f = new Float64Array(1), b = new BigUint64Array(f.buffer);
const enc = v => {
  if (typeof v === 'number') { f[0] = v; return b[0]; }
  if (typeof v === 'boolean') return TAG_BOOL | BigInt(v);
  const s = BigInt.asUintN(64, e.rt_str(v.length)), units = new Uint16Array(e.memory.buffer, Number(s & 0xffffffffn) + 16, v.length);
  for (let i = 0; i < v.length; i++) units[i] = v.charCodeAt(i);
  return s;
};
// Cast.compare(a, b) === 0 of scratch-vm
const blank = v => v === null || (typeof v === 'string' && v.trim().length === 0);
const equal = (x, y) => {
  let p = Number(x), q = Number(y);
  if (p === 0 && blank(x)) p = NaN; else if (q === 0 && blank(y)) q = NaN;
  if (Number.isNaN(p) || Number.isNaN(q)) return String(x).toLowerCase() === String(y).toLowerCase();
  return p === q || p - q === 0;
};
const plain = [() => ri(60), () => ri(60), () => ri(400) / 4 - 20, () => String(ri(60)), () => 'w' + ri(60), () => 'W' + ri(60), () => 'word number ' + ri(60), () => '敵' + ri(30), () => 'ブロックA' + ri(30), () => pick(['', ' ', '  ', '0', '-0', '007', '1e1', '0x1F', ' 5', '5 ', '.5'])];
const strange = [() => pick([true, false, NaN, Infinity, -Infinity, 'Infinity', 'INFINITY', 'NaN', 'nan', 'true', 'É', 'é', 'İ', 'i̇', 'ß', 'Ω', 'x'.repeat(300), 'X'.repeat(300)])];
const value = odd => pick(rnd() < odd ? strange : plain)();

let searches = 0, tables = 0, bad = 0;
const lists = Array.from({ length: 90 }, () => { const l = e.rt_alloc(16) >>> 0; new DataView(e.memory.buffer).setUint32(l + 12, 1, true); return { l, a: [], odd: pick([0, 0, 0, 0, .02, .3]), numbers: rnd() < .4 }; });
for (let round = 0; round < rounds && !bad; round++) {
  const t = round % 7 ? lists[ri(6)] : pick(lists), { l, a } = t, item = () => t.numbers ? ri(100) - 5 : value(t.odd);
  const edits = pick([0, 1, 1, 1, 2, 30]);
  for (let k = 0; k < edits; k++) {
    const kind = ri(12), at = 1 + ri(a.length + 1), v = item();
    if (kind < 5 || a.length < 15) { a.push(v); e.rt_list_push(l, enc(v)); }
    else if (kind === 5) { a.splice(at - 1, 0, v); e.rt_list_insert(l, enc(at), enc(v)); }
    else if (kind === 6) { if (at <= a.length) a[at - 1] = v; e.rt_list_replace(l, enc(at), enc(v)); }
    else if (kind === 7) { a.splice(at - 1, 1); e.rt_list_delete(l, enc(at)); }
    else if (kind === 8) { a.pop(); e.rt_list_delete(l, enc('last')); }
    else if (kind === 9) { const n = ri(4); a.splice(at - 1, n); e.rt_list_delete_run(l, enc(at), BigInt(n)); }
    else if (kind === 10) { const to = 1 + ri(a.length); if (rnd() < .5) { a.splice(at - 1, 0, v); a.splice(to - 1, 1); e.rt_list_insert_delete(l, enc(at), enc(v), enc(to)); } else { a.splice(to - 1, 1); if (at - 1 <= a.length) a.splice(at - 1, 0, v); e.rt_list_delete_insert(l, enc(to), enc(at), enc(v)); } }
    else if (rnd() < .1) { a.length = 0; rnd() < .5 ? e.rt_list_clear(l) : e.rt_list_delete(l, enc('all')); }
    else { const from = pick(lists.slice(0, 6)); if (from !== t) { t.a = from.a.slice(); a.length = 0; a.push(...t.a); t.a = a; e.rt_list_copy(l, from.l); } }
  }
  for (let k = pick([5, 80, 80]); k > 0; k--) {
    const v = rnd() < .5 && a.length ? pick(a) : value(.05), want = a.findIndex(x => equal(x, v)) + 1, x = enc(v);
    const got = e.rt_list_find(l, x), has = e.rt_list_has(l, x);
    searches++; tables += +((u32(l + 12) & INDEXED) !== 0);
    // "contains" also finds what is the very same value
    if (got !== want || (has !== 0) !== (want !== 0 || a.includes(v))) { bad++; console.log('DIFF', { round, v, got, want, has, length: a.length }); break; }
  }
  assert.equal(u32(l + 4), a.length);
}
console.log(`list search: ${searches} searches, ${tables} with a table, ${bad} bad`);
// Lists whose addresses share a slot take the table from each other, so how often one is used is partly luck
process.exit(bad || tables < searches / 25 ? 1 : 0);
