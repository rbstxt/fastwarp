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

// Small whole numbers have a direct position table once a long list is indexed.
// Exercise that path at its edges, then change the list and index it again so stale positions show up.
{
  const newList = () => { const l = e.rt_alloc(16) >>> 0; new DataView(e.memory.buffer).setUint32(l + 12, 1, true); return l; };
  const indexList = (l, absent) => {
    for (let k = 0; k < 150; k++) e.rt_list_find(l, enc(absent));
    assert.notEqual(u32(l + 12) & INDEXED, 0, 'list did not get its search table');
  };
  const l = newList(), a = Array.from({length: 200}, (_, i) => 2000 + i);
  a[0] = -0;
  a[1] = 7;
  a[10] = '7';
  a[49] = '042';
  a[69] = 42;
  a[79] = 1023;
  a[89] = 1024;
  a[99] = 1.5;
  a[109] = 'word';
  for (const v of a) e.rt_list_push(l, enc(v));
  indexList(l, 9999);
  const check = (item, want, label) => {
    assert.equal(e.rt_list_find(l, enc(item)), want, `direct find ${label}`);
    assert.equal(e.rt_list_has(l, enc(item)), want !== 0 ? 1 : 0, `direct has ${label}`);
  };
  check(0, 1, 'zero matches negative zero first');
  check(-0, 1, 'negative zero uses the zero slot');
  check(7, 2, 'first duplicate small integer');
  check(42, 50, 'numeric text before a later number');
  check('42', 50, 'numeric text item as the query');
  check(1023, 80, 'last direct slot');
  check(1024, 90, 'first value past the direct slots');
  check(1.5, 100, 'fraction falls back to hashing');
  check('word', 110, 'plain text falls back to hashing');
  check(1001, 0, 'absent small integer');
  check(-1, 0, 'negative integer is not direct');
  e.rt_list_replace(l, enc(2), enc(500));
  a[1] = 500;
  indexList(l, 9998);
  check(7, 11, 'moved first duplicate is not stale');
  check(500, 2, 'replacement is indexed');
  e.rt_list_insert(l, enc(1), enc(600));
  a.unshift(600);
  indexList(l, 9997);
  check(500, 3, 'positions shift after insert');
  check(42, 51, 'numeric text position shifts after insert');
  e.rt_list_delete(l, enc(1));
  a.shift();
  indexList(l, 9996);
  check(500, 2, 'positions shift after delete');
  check(42, 50, 'numeric text position shifts after delete');
  e.rt_list_drop(l);
}

// A list indexed below the direct-table threshold can grow across it by appends.
// Filling the new direct table must include the items already in the hash table.
{
  const l = e.rt_alloc(16) >>> 0;
  new DataView(e.memory.buffer).setUint32(l + 12, 1, true);
  e.rt_list_push(l, enc(7));
  for (let i = 1; i < 100; i++) e.rt_list_push(l, enc(2000 + i));
  for (let k = 0; k < 150; k++) e.rt_list_find(l, enc(9999));
  assert.notEqual(u32(l + 12) & INDEXED, 0, 'small list did not get its search table');
  for (let i = 100; i < 130; i++) e.rt_list_push(l, enc(2000 + i));
  assert.equal(e.rt_list_find(l, enc(7)), 1, 'grown list fills its table');
  assert.equal(e.rt_list_find(l, enc(7)), 1, 'grown direct table keeps old positions');
  assert.equal(e.rt_list_has(l, enc(7)), 1, 'grown direct table answers contains');
  e.rt_list_drop(l);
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
