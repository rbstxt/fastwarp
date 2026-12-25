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

// Direct positions follow the hash-table capacity. Compare every edge case with a plain linear search.
const newList = () => { const l = e.rt_alloc(16) >>> 0; new DataView(e.memory.buffer).setUint32(l + 12, 1, true); return l; };
const capFor = n => { let slots = 64; while (slots < n * 3) slots *= 2; return slots; };
const fillList = (l, a) => { for (const v of a) e.rt_list_push(l, enc(v)); };
const indexList = (l, absent) => {
  for (let k = 0; k < 150; k++) e.rt_list_find(l, enc(absent));
  assert.notEqual(u32(l + 12) & INDEXED, 0, 'list did not get its search table');
};
const linear = (a, v) => a.findIndex(x => equal(x, v)) + 1;
const checkSearches = (l, a, queries, label) => {
  for (const v of queries) {
    const want = linear(a, v), x = enc(v);
    const got = e.rt_list_find(l, x), has = e.rt_list_has(l, x);
    assert.equal(got, want, `${label}: find ${String(v)}`);
    assert.equal(has !== 0, want !== 0 || a.includes(v), `${label}: contains ${String(v)}`);
  }
};
const absentFor = n => 9e9 + n;

// Just below, at, and just above the direct range at several lengths. Values past
// the range are present, so this also proves that such a query is not a miss.
for (const n of [20, 100, 1000]) {
  const cap = capFor(n), a = [cap - 1, cap, cap + 1];
  while (a.length < n) a.push((a.length * 37 + 11) % cap);
  const l = newList();
  fillList(l, a);
  indexList(l, absentFor(n));
  checkSearches(l, a, [0, 1, cap - 2, cap - 1, cap, cap + 1, cap + 2, -1, 1.5, 'word', absentFor(n)], `range length ${n}`);
  e.rt_list_drop(l);
}

// Numeric spellings, blank text, case-sensitive nonnumeric text, and queries with no plain equality.
{
  const cap = capFor(200);
  const a = [16, 1000, 7, 0, -0, '0x10', '1e3', '-0', '007', '', ' ', 'NaN', 'plain', 1.5, -2];
  while (a.length < 200) a.push((a.length * 13 + 5) % Math.min(cap, 128));
  const l = newList();
  fillList(l, a);
  indexList(l, absentFor(200));
  checkSearches(l, a, [
    0, -0, '0', '-0', 7, '007', 16, '0x10', 1000, '1e3', '', ' ', 'NaN', 'nan', 'Infinity',
    true, false, NaN, Infinity, -Infinity, 'plain', 'PLAIN', 'É', 'é', cap - 1, cap, cap + 1, absentFor(200)
  ], 'numeric and text edge');
  e.rt_list_drop(l);
}

// Booleans and Infinity text keep the whole list out of the table; it must still answer like linear search.
{
  const a = [true, false, 'Infinity', Infinity, -Infinity, 1, 0, '0', 'word'];
  const l = newList();
  fillList(l, a);
  for (let k = 0; k < 150; k++) e.rt_list_find(l, enc(absentFor(201)));
  checkSearches(l, a, [true, false, 1, 0, '0', 'Infinity', Infinity, -Infinity, NaN, 'word', absentFor(201)], 'unindexed edge');
  e.rt_list_drop(l);
}

// Grow over the 64-, 128- and 256-slot hash-table resizes. The direct table is
// reallocated with the same capacity and refilled from the first item each time.
{
  const l = newList(), a = [];
  const checkpoints = new Set([20, 22, 23, 33, 43, 44, 65, 86, 87, 129]);
  for (let i = 0; i < 129; i++) {
    a.push(i);
    e.rt_list_push(l, enc(i));
    if (checkpoints.has(a.length)) {
      indexList(l, absentFor(1000 + a.length));
      const cap = capFor(a.length);
      checkSearches(l, a, [0, 1, 5, 31, 32, 33, 63, 64, 65, 127, 128, a.length - 1, a.length, cap - 2, cap - 1, cap, cap + 1, absentFor(1000 + a.length)], `growth ${a.length}`);
    }
  }
  e.rt_list_drop(l);
}

// Shrinking reuses the existing larger table; indexing it again must not leave old positions.
{
  const l = newList(), a = Array.from({length: 129}, (_, i) => i);
  fillList(l, a);
  indexList(l, absentFor(1300));
  while (a.length > 20) {
    a.pop();
    e.rt_list_delete(l, enc('last'));
  }
  indexList(l, absentFor(1301));
  checkSearches(l, a, [0, 1, 18, 19, 20, 63, 64, 127, 128, 511, absentFor(1301)], 'shrunk list');
  e.rt_list_drop(l);
}

// Replacements update both sides of the direct range: a direct item, one past it, and numeric text.
{
  const n = 200, cap = capFor(n), a = Array.from({length: n}, (_, i) => (i * 11 + 3) % 97);
  const l = newList();
  fillList(l, a);
  indexList(l, absentFor(1400));
  a[4] = cap - 1;
  e.rt_list_replace(l, enc(5), enc(cap - 1));
  indexList(l, absentFor(1401));
  checkSearches(l, a, [cap - 1, cap, cap + 1, (4 * 11 + 3) % 97], 'direct replacement');
  a[5] = cap;
  e.rt_list_replace(l, enc(6), enc(cap));
  indexList(l, absentFor(1402));
  checkSearches(l, a, [cap - 1, cap, cap + 1], 'fallback replacement');
  a[6] = '007';
  e.rt_list_replace(l, enc(7), enc('007'));
  indexList(l, absentFor(1403));
  checkSearches(l, a, [7, '007', '7', cap - 1, cap], 'numeric text replacement');
  e.rt_list_drop(l);
}

// Two lists whose addresses share one search record reuse that record. Neither may inherit the other's positions.
{
  const slot = l => (((l >>> 4) ^ (l >>> 10)) >>> 0) % 64;
  const pool = Array.from({length: 70}, () => newList()), bySlot = new Map();
  let pair = null;
  for (const l of pool) {
    const s = slot(l);
    if (bySlot.has(s)) { pair = [bySlot.get(s), l]; break; }
    bySlot.set(s, l);
  }
  assert.ok(pair, 'no pair of lists shared a search-record slot');
  const [la, lb] = pair;
  const aa = Array.from({length: 45}, (_, i) => i * 2 + 1);
  const ab = Array.from({length: 45}, (_, i) => i * 2 + 2);
  fillList(la, aa);
  fillList(lb, ab);
  for (let round = 0; round < 2; round++) {
    indexList(la, absentFor(1500 + round));
    checkSearches(la, aa, [1, 7, 89, 2, absentFor(1500 + round)], `record reuse A${round}`);
    indexList(lb, absentFor(1510 + round));
    checkSearches(lb, ab, [2, 14, 90, 1, absentFor(1510 + round)], `record reuse B${round}`);
  }
  for (const l of pool) e.rt_list_drop(l);
}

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
