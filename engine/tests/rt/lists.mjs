// Self-made list benchmark and regression checks for engine/dist/rt.wasm.
// Measures list operations at sizes 10, 1,000 and 100,000 at the front, middle and end,
// next to a plain JavaScript array doing what TurboWarp's compiled list blocks do
// (splice/shift/pop, listFind and listContents from scratch-vm's jsexecute.js).
// usage: node tests/rt/lists.mjs [--no-bench]
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {performance} from 'node:perf_hooks';

const WASM = new URL('../../dist/rt.wasm', import.meta.url);
const bytes = fs.readFileSync(WASM);
const TAG_BOOL = 0xfff9000000000000n;
const TAG_STR = 0xfffa000000000000n;
const LOW32 = 0xffffffffn;

const ab = new ArrayBuffer(8), dv = new DataView(ab), fa = new Float64Array(ab), ua = new BigUint64Array(ab);
function f64bits(x) { fa[0] = x; return dv.getBigUint64(0, true); }
function bitsf64(x) { dv.setBigUint64(0, BigInt.asUintN(64, x), true); return fa[0]; }
function sameNum(a, b) { return Object.is(a, b) || (Number.isNaN(a) && Number.isNaN(b)); }

const module = new WebAssembly.Module(bytes);
class RT {
  constructor() {
    this.e = new WebAssembly.Instance(module, {}).exports;
    this.e.rt_init();
  }
  views() {
    if (this.mem === this.e.memory.buffer) return this.v;
    const m = this.mem = this.e.memory.buffer;
    return this.v = { u16: new Uint16Array(m), u32: new Uint32Array(m), u64: new BigUint64Array(m) };
  }
  get u16() { return this.views().u16; }
  get u32() { return this.views().u32; }
  get u64() { return this.views().u64; }
  enc(v) {
    if (typeof v === 'number') return f64bits(v);
    if (typeof v === 'boolean') return TAG_BOOL | (v ? 1n : 0n);
    return this.str(v);
  }
  str(s) {
    const v = BigInt.asUintN(64, this.e.rt_str(s.length));
    const p = Number(v & LOW32);
    for (let i = 0; i < s.length; i++) this.u16[(p + 16) / 2 + i] = s.charCodeAt(i);
    return v;
  }
  readstr(v) {
    let p = Number(BigInt.asUintN(64, v) & LOW32);
    const h = this.u32[p / 4 + 1];
    const at = (h & 0x100) ? this.u32[p / 4 + 4] : p + 16;
    const len = this.u32[p / 4];
    let out = '';
    for (let i = 0; i < len; i++) out += String.fromCharCode(this.u16[at / 2 + i]);
    return out;
  }
  dec(v) {
    v = BigInt.asUintN(64, v);
    if (v < TAG_BOOL) return bitsf64(v);
    if (v < TAG_STR) return (v & 1n) !== 0n;
    return this.readstr(v);
  }
}
function newList(rt) {
  const l = rt.e.rt_alloc(16);
  rt.u32[(l + 12) / 4] = 1; // ALLNUM, like the compiler's empty lists
  return l;
}
function readList(rt, l) {
  const len = rt.u32[(l + 4) / 4], data = rt.u32[l / 4], out = [];
  for (let i = 0; i < len; i++) out.push(rt.dec(rt.u64[(data + i * 8) / 8]));
  return out;
}

// The pinned TurboWarp compiled list functions (scratch-vm/src/compiler/jsexecute.js).
function isNotActuallyZero(val) {
  if (typeof val !== 'string') return false;
  for (let i = 0; i < val.length; i++) {
    const code = val.charCodeAt(i);
    if ((code >= 48 && code <= 57) || code === 9) return false;
  }
  return true;
}
function listFind(list, item) {
  const itemNumber = +item;
  const itemString = ('' + item).toLowerCase();
  if (itemNumber !== itemNumber || (itemNumber === 0 && isNotActuallyZero(item))) {
    for (let i = 0; i < list.length; i++) {
      const value = list[i];
      if (value === item || ('' + value).toLowerCase() === itemString) return i;
    }
    return -1;
  }
  for (let i = 0; i < list.length; i++) {
    const value = list[i];
    const n = +value;
    if (n !== n || (n === 0 && isNotActuallyZero(value))) {
      if (('' + value).toLowerCase() === itemString) return i;
    } else if (n === itemNumber) {
      return i;
    }
  }
  return -1;
}
function listContains(list, item) {
  if (list.indexOf(item) !== -1) return true;
  return listFind(list, item) !== -1;
}
function listContents(list) {
  for (let i = 0; i < list.length; i++) {
    if (!(typeof list[i] === 'string' && list[i].length === 1)) return list.join(' ');
  }
  return list.join('');
}

// ---------------------------------------------------------------- correctness
const rt = new RT();

// Deterministic comparison cases that differ from plain equality.
{
  const l = newList(rt), model = [];
  const full = [0, -0, 1, -1, 1e21, Infinity, -Infinity, NaN, true, false, '', ' ', '\t', '0', '-0', '0.0', '00', '1', '1.0', '01', ' 1 ', '1e3', '0x10', 'NaN', 'nan', 'Infinity', 'infinity', 'INFINITY', '-Infinity', '-infinity', 'true', 'TRUE', 'false', 'FALSE', 'abc', 'ABC'];
  for (const v of full) { rt.e.rt_list_push(l, rt.enc(v)); model.push(v); }
  for (const v of full) {
    const want = listFind(model, v) + 1;
    const got = rt.e.rt_list_find(l, rt.enc(v));
    assert.equal(got, want, `find ${JSON.stringify(v)}`);
    assert.equal(rt.e.rt_list_has(l, rt.enc(v)), listContains(model, v) ? 1 : 0, `has ${JSON.stringify(v)}`);
  }
  // Texts of about the same length that differ in few places, some with letters whose lowercase has another length.
  {
    let state = 7;
    const next = n => (state = Math.imul(state, 1103515245) + 12345 >>> 0, (state >>> 16) % n);
    const text = () => {
      const plain = next(3) > 0, letters = plain ? ['a', 'A', 'b', '#', '1'] : ['a', 'A', 'k', 'K', 'i', '\u212a', '\u0130', '\u0307', '\u03a3', '\u03c3', '#'];
      return Array.from({length: 1 + next(9)}, () => letters[next(letters.length)]).join('');
    };
    for (let k = 0; k < 300; k++) {
      const list = Array.from({length: 30}, text), item = next(2) ? list[next(30)].toLowerCase() : text(), rl = newList(rt);
      for (const v of list) rt.e.rt_list_push(rl, rt.enc(v));
      assert.equal(rt.e.rt_list_find(rl, rt.enc(item)), listFind(list, item) + 1, `find ${JSON.stringify(item)} in ${JSON.stringify(list)}`);
      assert.equal(rt.e.rt_list_has(rl, rt.enc(item)), listContains(list, item) ? 1 : 0, `has ${JSON.stringify(item)} in ${JSON.stringify(list)}`);
      rt.e.rt_list_drop(rl);
    }
  }
  // Every pair of a smaller pool, against lists with and without ALLNUM.
  const pool = [0, -0, 1, -1, NaN, Infinity, -Infinity, true, false, '', ' ', '0', '0.0', '01', '1', '1.0', 'NaN', 'nan', 'Infinity', 'infinity', '-infinity', 'true', 'false', 'aB', 'Ab', 'x', 'X', 'a', 'A', '@', '[', '`', '{', 'k', '\u212a', 'i\u0307', '\u0130', '\u00e9', '\u00c9', 'infinity ', '1e21', '1E21'];
  for (const seed of [1, 2, 3]) {
    for (let k = 0; k < 40; k++) {
      const list = [], n = 1 + (k % 9);
      for (let i = 0; i < n; i++) list.push(pool[(k * 7 + i * 5 + seed * 3) % pool.length]);
      const rl = newList(rt);
      for (const v of list) rt.e.rt_list_push(rl, rt.enc(v));
      for (const item of pool) {
        assert.equal(rt.e.rt_list_find(rl, rt.enc(item)), listFind(list, item) + 1, `mixed find ${JSON.stringify(item)} in ${JSON.stringify(list)}`);
        assert.equal(rt.e.rt_list_has(rl, rt.enc(item)), listContains(list, item) ? 1 : 0, `mixed has ${JSON.stringify(item)}`);
      }
      rt.e.rt_list_drop(rl);
    }
  }
  rt.e.rt_list_drop(l);
}

// Long texts joined again and again, next to one that grows in place: every text made earlier stays as it was.
{
  let state = 5;
  const next = n => (state = Math.imul(state, 1103515245) + 12345 >>> 0, (state >>> 16) % n);
  const piece = () => 'abcdefgh '.slice(next(5), 5 + next(5)).repeat(1 + next(3));
  for (let round = 0; round < 60; round++) {
    const fixed = ['x'.repeat(40 + next(200)), 'y'.repeat(1 + next(60)), piece()].map(text => ({text, bits: rt.enc(text)}));
    let own = {text: 'z'.repeat(30 + next(40)), bits: 0n};
    own.bits = rt.enc(own.text);
    const made = [];
    for (let k = 0; k < 120; k++) {
      if (next(3) === 0) {
        const b = next(2) ? {text: piece()} : fixed[next(3)];
        own = {text: own.text + b.text, bits: rt.e.rt_join_own(own.bits, b.bits ?? rt.enc(b.text))};
      } else {
        const a = next(3) ? fixed[next(3)] : own, b = next(3) ? fixed[next(3)] : own;
        for (let again = 0; again < 2; again++) made.push({text: a.text + b.text, bits: rt.e.rt_join(a.bits, b.bits)});
      }
      assert.equal(rt.readstr(own.bits), own.text, `growing text, round ${round} step ${k}`);
    }
    for (const {text, bits} of made) assert.equal(rt.readstr(bits), text, `joined text, round ${round}`);
  }
}

// Insert, delete and replace at every position for several sizes and container kinds.
{
  const kinds = [
    {name: 'numbers', make: i => (i % 7) - 3 + i * 0.25, same: sameNum},
    {name: 'strings', make: i => (i % 5 === 0 ? 'item' + i : i % 3 === 0 ? 'X' : 'word' + i), same: (a, b) => a === b},
    {name: 'mixed', make: i => (i % 4 === 0 ? 's' + i : i % 4 === 1 ? i - 10 : i % 4 === 2 ? true : '0' + (i % 10)), same: (a, b) => a === b},
  ];
  for (const kind of kinds) {
    for (const n of [0, 1, 2, 3, 10, 63, 64, 65, 1000]) {
      for (let step = 0; step < 250; step++) {
        const rl = newList(rt), list = [];
        for (let i = 0; i < n; i++) { const v = kind.make(i); rt.e.rt_list_push(rl, rt.enc(v)); list.push(v); }
        for (let op = 0; op < 30; op++) {
          const pos = (step * 13 + op * 17) % (list.length + 2);
          const idx = pos === 0 ? '1' : pos === list.length + 1 ? 'last' : String(pos);
          switch ((step + op) % 4) {
            case 0: {
              const v = kind.make(step * 31 + op + 1000);
              rt.e.rt_list_insert(rl, rt.enc(idx), rt.enc(v));
              const li = pos === 0 ? 1 : pos === list.length + 1 ? list.length + 1 : pos;
              if (li <= list.length + 1) list.splice(li - 1, 0, v);
              break;
            }
            case 1: {
              rt.e.rt_list_delete(rl, rt.enc(idx));
              if (idx === 'last') { if (list.length) list.pop(); }
              else { const li = +idx; if (li >= 1 && li <= list.length) list.splice(li - 1, 1); }
              break;
            }
            case 2: {
              const v = kind.make(step * 37 + op + 2000);
              rt.e.rt_list_replace(rl, rt.enc(idx), rt.enc(v));
              const li = idx === 'last' ? list.length : +idx;
              if (li >= 1 && li <= list.length) list[li - 1] = v;
              break;
            }
            default: {
              const a = kind.make(step + op + 3000);
              rt.e.rt_list_push(rl, rt.enc(a));
              list.push(a);
            }
          }
          const got = readList(rt, rl);
          assert.equal(got.length, list.length, `${kind.name} n=${n} step=${step} op=${op} length`);
          for (let i = 0; i < list.length; i++) assert.ok(kind.same(got[i], list[i]), `${kind.name} n=${n} step=${step} op=${op} i=${i}: ${JSON.stringify(got[i])} != ${JSON.stringify(list[i])}`);
        }
        rt.e.rt_list_drop(rl);
      }
    }
  }
}

// Insert and delete in one call give the same list as the two calls in turn.
{
  const make = (n, gap) => {
    const l = newList(rt);
    for (let i = 0; i < gap; i++) rt.e.rt_list_push(l, rt.enc(-i));
    for (let i = 0; i < n; i++) rt.e.rt_list_push(l, rt.enc(i + 1));
    for (let i = 0; i < gap; i++) rt.e.rt_list_delete(l, rt.enc(1));
    return l;
  };
  const check = (n, gap, idx, gone, v) => {
    const [i, g, x] = [idx, gone, v].map(value => rt.enc(value));
    for (const first of ['insert', 'delete']) {
      const one = make(n, gap), two = make(n, gap);
      if (first === 'insert') {
        rt.e.rt_list_insert_delete(one, i, x, g);
        rt.e.rt_list_insert(two, i, x); rt.e.rt_list_delete(two, g);
      } else {
        rt.e.rt_list_delete_insert(one, g, i, x);
        rt.e.rt_list_delete(two, g); rt.e.rt_list_insert(two, i, x);
      }
      const label = `${first} first, n=${n} gap=${gap} insert ${idx} delete ${gone} item ${v}`;
      assert.deepEqual(readList(rt, one), readList(rt, two), label);
      // An "all numbers" mark on a list that holds text would make reads wrong.
      if (readList(rt, one).some(item => typeof item !== 'number')) assert.equal(rt.u32[one / 4 + 3] & 1, 0, label);
      rt.e.rt_list_drop(one); rt.e.rt_list_drop(two);
    }
  };
  const odd = [0, -1, 1.9, 3.9, 1.9999999999999998, 4, 2.5, NaN, Infinity, 4294967297, '2', 'last', 'all', '', 'x', true];
  for (const n of [0, 1, 2, 3, 7, 12]) {
    for (const gap of [0, 3]) {
      for (let i = 0; i <= n + 2; i++) for (let g = 0; g <= n + 2; g++) for (const v of [99, 'text']) check(n, gap, i, g, v);
      for (const a of odd) for (const b of [...odd, 1, 2, n, n + 1]) { check(n, gap, a, b, 'text'); check(n, gap, b, a, 99); }
    }
  }
  for (const n of [64, 1000]) for (const i of [1, 2, 63, n >> 1, n - 1, n, n + 1]) for (const g of [1, 2, 63, n >> 1, n - 1, n, n + 1]) check(n, 0, i, g, 99);
}

// Several deletions at one place in one call give the same list as the calls in turn.
{
  const make = (n, gap) => {
    const l = newList(rt);
    for (let i = 0; i < n + gap; i++) rt.e.rt_list_push(l, rt.enc(i % 5 ? i : `t${i}`));
    for (let i = 0; i < gap; i++) rt.e.rt_list_delete(l, rt.enc(1));
    return l;
  };
  for (const n of [0, 1, 2, 5, 9, 64, 1000]) for (const gap of [0, 3]) for (const times of [-1, 0, 1, 2, 3, 7, 300, 5000]) {
    for (const idx of [0, -1, 1, 1.9, 2, 3, n >> 1, (n >> 1) + 1, n - 1, n, n + 1, NaN, Infinity, 4294967297, '2', 'last', 'all', '', 'x', true]) {
      const one = make(n, gap), two = make(n, gap), i = rt.enc(idx), label = `delete ${idx} ${times} times, n=${n} gap=${gap}`;
      rt.e.rt_list_delete_run(one, i, BigInt(times));
      for (let k = 0; k < Math.min(times, n + 1); k++) rt.e.rt_list_delete(two, i);
      assert.deepEqual(readList(rt, one), readList(rt, two), label);
      // The place that was won in front is used again.
      for (const l of [one, two]) { rt.e.rt_list_insert(l, rt.enc(1), rt.enc('first')); rt.e.rt_list_push(l, rt.enc('last')); }
      assert.deepEqual(readList(rt, one), readList(rt, two), `${label}, then more`);
      rt.e.rt_list_drop(one); rt.e.rt_list_drop(two);
    }
  }
  const l = make(9, 0);
  rt.e.rt_list_delete_run(l, rt.enc('random'), 4n);
  assert.equal(readList(rt, l).length, 5);
  rt.e.rt_list_drop(l);
}

// Queue and stack patterns on long lists, including clear and refill.
{
  const rl = newList(rt), list = [];
  let next = 0;
  for (let step = 0; step < 30000; step++) {
    const op = (step * 7) % 10;
    if (op < 5) { const v = next++; rt.e.rt_list_push(rl, rt.enc(v)); list.push(v); }
    else if (op < 8) { rt.e.rt_list_delete(rl, rt.enc(1)); list.shift(); }
    else if (op < 9) { rt.e.rt_list_insert(rl, rt.enc(1), rt.enc(next)); list.unshift(next++); }
    else { rt.e.rt_list_delete(rl, rt.enc('last')); list.pop(); }
    if (step % 499 === 0) {
      const got = readList(rt, rl);
      assert.deepEqual(got, list, `queue/stack step ${step}`);
    }
  }
  rt.e.rt_list_delete(rl, rt.enc('all'));
  assert.equal(rt.u32[(rl + 4) / 4], 0, 'delete all length');
  for (let i = 0; i < 50; i++) { rt.e.rt_list_push(rl, rt.enc(i)); list.push(i); }
  assert.deepEqual(readList(rt, rl), list.slice(-50).map((_, i) => i), 'refill after delete all');
  rt.e.rt_list_clear(rl);
  assert.equal(rt.u32[(rl + 4) / 4], 0, 'clear length');
  for (let i = 0; i < 20; i++) rt.e.rt_list_push(rl, rt.enc(i));
  assert.deepEqual(readList(rt, rl), Array.from({length: 20}, (_, i) => i), 'refill after clear');
  rt.e.rt_list_drop(rl);
}

// List contents text: single units, numbers, mixed values, UTF-16 and long lists.
{
  const cases = [
    [1, 2, 3], [0, -0, 9], [-1, 10, 100, 1.5], [true, false, '', ' ', 'a', 'b'],
    ['a', 'b', 1, 2], ['ab', '', 'x'], [Infinity, -Infinity, NaN], ['İ', 'i\u0307', 'ß', 'SS'],
    Array.from({length: 100}, (_, i) => i - 50), Array.from({length: 200}, (_, i) => i % 5 === 0 ? 'long text ' + i : i * 1e-7),
    Array.from({length: 2000}, (_, i) => i), Array.from({length: 5000}, (_, i) => i % 2 ? 'x' : i - 2500),
    Array.from({length: 500}, (_, i) => (i % 3 === 0 ? true : i % 3 === 1 ? 'w' + i : i / 7)),
  ];
  for (const list of cases) {
    const rl = newList(rt);
    for (const v of list) rt.e.rt_list_push(rl, rt.enc(v));
    assert.equal(rt.readstr(rt.e.rt_list_string(rl)), listContents(list), `contents ${JSON.stringify(list.slice(0, 12))} len=${list.length}`);
    rt.e.rt_list_drop(rl);
  }
}

// Growth, copy, ALLNUM flag and SIMD find boundaries at many lengths.
{
  for (const n of [1, 2, 3, 4, 7, 8, 9, 15, 16, 17, 31, 32, 33, 63, 64, 65, 127, 128, 129, 1000, 4097]) {
    const rl = newList(rt);
    for (let i = 0; i < n; i++) rt.e.rt_list_push(rl, f64bits(n - i + 0.5));
    assert.equal(rt.u32[(rl + 12) / 4] & 1, 1, 'ALLNUM after numeric pushes');
    for (const k of [0, 1, 2, 3, n >> 1, n - 2, n - 1, n]) {
      if (k < 0 || k >= n) continue;
      const item = f64bits(n - k + 0.5);
      assert.equal(rt.e.rt_list_find(rl, item), k + 1, `simd find n=${n} k=${k}`);
      assert.equal(rt.e.rt_list_has(rl, item), 1, `simd has n=${n} k=${k}`);
    }
    assert.equal(rt.e.rt_list_find(rl, f64bits(-123456.25)), 0, `simd absent n=${n}`);
    const copy = newList(rt);
    rt.e.rt_list_copy(copy, rl);
    assert.deepEqual(readList(rt, copy), readList(rt, rl), `copy n=${n}`);
    assert.equal(rt.u32[(copy + 12) / 4] & 1, 1, 'copy keeps ALLNUM');
    rt.e.rt_list_push(copy, rt.enc('x'));
    assert.equal(rt.u32[(copy + 12) / 4] & 1, 0, 'string clears ALLNUM');
    assert.equal(rt.u32[(rl + 12) / 4] & 1, 1, 'copy does not share flags');
    rt.e.rt_list_drop(copy);
    rt.e.rt_list_drop(rl);
  }
}

assert.equal(rt.e.rt_alloc(16) % 16, 0, 'allocation alignment');
// Alternating front insert and append: exercises splitting the spare capacity on both sides.
{
  for (const n of [0, 1, 2, 9, 10, 99, 100, 999, 1000, 4097]) {
    const rl = newList(rt), list = [];
    for (let i = 0; i < n; i++) { rt.e.rt_list_push(rl, rt.enc(i)); list.push(i); }
    const rounds = n < 100 ? 3 * n + 50 : n + 50;
    for (let k = 0; k < rounds; k++) {
      rt.e.rt_list_insert(rl, rt.enc(1), rt.enc('f' + k));
      list.unshift('f' + k);
      rt.e.rt_list_push(rl, rt.enc('b' + k));
      list.push('b' + k);
      if (k % 37 === 0) {
        const got = readList(rt, rl);
        assert.equal(got.length, list.length, `alternate length n=${n} k=${k}`);
        assert.equal(got[0], list[0], `alternate front n=${n} k=${k}`);
        assert.equal(got[got.length - 1], list[list.length - 1], `alternate end n=${n} k=${k}`);
      }
    }
    assert.deepEqual(readList(rt, rl), list, `alternate n=${n}`);
    rt.e.rt_list_drop(rl);
  }
}

// The calls that do several operations at once give the same list as the operations in turn, wherever the place comes from.
{
  const rt = new RT();
  const places = [1, 2, 3.7, 7, 8, 9, 0, -1, NaN, Infinity, '1', '3', ' 4 ', '5.9', '0x2', '1e0', '8', '9', '10', '0', '-2', '', 'Infinity', 'last', 'all', 'x', true, false].map(v => [v, rt.enc(v)]);
  const make = n => { const l = newList(rt); for (let i = 0; i < n; i++) rt.e.rt_list_push(l, f64bits(100 + i)); return l; };
  let n = 0;
  const same = (len, what, once, turns) => {
    const a = make(len), b = make(len);
    once(a); turns(b);
    assert.deepEqual(readList(rt, a), readList(rt, b), `${what}, ${len} items`);
    n++;
  };
  const v = f64bits(7.5), {rt_list_delete: del, rt_list_insert: ins} = rt.e;
  for (const len of [0, 1, 2, 8, 40]) for (const [p, i] of places) {
    for (const k of [0, 1, 2, 7, 50]) same(len, `delete ${k} times at ${JSON.stringify(p)}`, l => rt.e.rt_list_delete_run(l, i, BigInt(k)), l => { for (let j = 0; j < k; j++) del(l, i); });
    for (const [q, o] of places) {
      same(len, `insert at ${JSON.stringify(p)}, delete ${JSON.stringify(q)}`, l => rt.e.rt_list_insert_delete(l, i, v, o), l => { ins(l, i, v); del(l, o); });
      same(len, `delete ${JSON.stringify(q)}, insert at ${JSON.stringify(p)}`, l => rt.e.rt_list_delete_insert(l, o, i, v), l => { del(l, o); ins(l, i, v); });
    }
  }
  console.log(`several operations at once: ${n} checks`);
}

console.log('list checks: PASS');

if (process.argv.includes('--no-bench')) process.exit(0);

// ------------------------------------------------------------------ benchmark
function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return s[s.length >> 1];
}
function benchRow(size, pos, op, reps, scale, buildRt, rtOp, buildJs, jsOp) {
  const rtTimes = [], jsTimes = [];
  for (let trial = 0; trial < 3; trial++) {
    {
      const w = buildRt();
      rtOp(w.rt, w.obj, w.arg, Math.min(2, reps), true);
      const {rt, obj, arg} = buildRt();
      const t = performance.now();
      rtOp(rt, obj, arg, reps, false);
      rtTimes.push((performance.now() - t) * 1e6 / (reps * scale));
    }
    {
      const w = buildJs();
      jsOp(w.obj, w.arg, Math.min(2, reps), true);
      const {obj, arg} = buildJs();
      const t = performance.now();
      jsOp(obj, arg, reps, false);
      jsTimes.push((performance.now() - t) * 1e6 / (reps * scale));
    }
  }
  const a = median(rtTimes), b = median(jsTimes);
  console.log(`| ${size} | ${pos} | ${op} | ${a.toFixed(1)} | ${b.toFixed(1)} | ${(a / b).toFixed(2)} |`);
}
function rtMakeList(rt, arr) {
  const l = newList(rt);
  for (const v of arr) rt.e.rt_list_push(l, rt.enc(v));
  return l;
}
function range(n, f) { return Array.from({length: n}, (_, i) => f(i)); }
function rtFresh(arr) { const r = new RT(); return {rt: r, obj: rtMakeList(r, arr)}; }

console.log('\nns per operation; ratio = FastWarp / JavaScript array oracle (below 1 means FastWarp is faster)');
console.log('| size | position | operation | FastWarp ns | JS oracle ns | ratio |');
console.log('| ---: | --- | --- | ---: | ---: | ---: |');

for (const n of [10, 1000, 100000]) {
  const reps = n === 10 ? 200 : n === 1000 ? 100 : 20;
  const repsFind = n === 100000 ? 10 : reps;
  const repsCopy = n === 100000 ? 10 : reps;
  const positions = [
    {name: 'front', ins: 1, del: 1, rep: 1, jsIns: 0, jsDel: 0},
    {name: 'middle', ins: (n >> 1) + 1, del: (n >> 1) + 1, rep: (n >> 1) + 1, jsIns: n >> 1, jsDel: n >> 1},
    {name: 'end', ins: n + 1, del: n, rep: n, jsIns: n, jsDel: n - 1},
  ];
  const base = range(n, i => i * 1.25 - 7);
  const mixed = range(n, i => i % 2 === 0 ? 'item' + i : i * 0.5);

  for (const p of positions) {
    const ev = Array.from({length: reps}, (_, r) => f64bits(1e9 + r * 0.5));
    const newVals = Array.from({length: reps}, (_, r) => 1e9 + r * 0.5);
    const insIdx = Array.from({length: reps}, (_, r) => f64bits(p.name === 'end' ? n + r + 1 : p.ins));
    const delIdx = Array.from({length: reps}, (_, r) => f64bits(p.name === 'end' ? n - r : p.del));
    const repIdx = f64bits(p.rep);
    const target = base[p.rep - 1], targetEnc = f64bits(target);

    benchRow(n, p.name, 'insert number', reps, 1,
      () => rtFresh(base),
      (r, l, _a, count) => { for (let k = 0; k < count; k++) r.e.rt_list_insert(l, insIdx[k], ev[k]); },
      () => ({obj: base.slice()}),
      (arr, _a, count) => { for (let k = 0; k < count; k++) arr.splice(p.name === 'end' ? arr.length : p.jsIns, 0, newVals[k]); });

    benchRow(n, p.name, 'delete number', reps, 1,
      () => rtFresh(base),
      (r, l, _a, count) => { for (let k = 0; k < count; k++) r.e.rt_list_delete(l, delIdx[k]); },
      () => ({obj: base.slice()}),
      (arr, _a, count) => {
        const pdel = p.jsDel;
        for (let k = 0; k < count; k++) {
          if (p.name === 'front') arr.shift();
          else if (p.name === 'end') arr.pop();
          else arr.splice(pdel, 1);
        }
      });

    benchRow(n, p.name, 'replace number', reps, 1,
      () => rtFresh(base),
      (r, l, _a, count) => { for (let k = 0; k < count; k++) r.e.rt_list_replace(l, repIdx, ev[k]); },
      () => ({obj: base.slice()}),
      (arr, _a, count) => { for (let k = 0; k < count; k++) arr[p.jsDel] = newVals[k]; });

    benchRow(n, p.name, 'find number', repsFind, 1,
      () => { const c = rtFresh(base); c.arg = targetEnc; return c; },
      (r, l, a, count) => { let acc = 0; for (let k = 0; k < count; k++) acc += r.e.rt_list_find(l, a); return acc; },
      () => ({obj: base.slice(), arg: target}),
      (arr, a, count) => { let acc = 0; for (let k = 0; k < count; k++) acc += listFind(arr, a); return acc; });

    benchRow(n, p.name, 'has number', repsFind, 1,
      () => { const c = rtFresh(base); c.arg = targetEnc; return c; },
      (r, l, a, count) => { let acc = 0; for (let k = 0; k < count; k++) acc += r.e.rt_list_has(l, a); return acc; },
      () => ({obj: base.slice(), arg: target}),
      (arr, a, count) => { let acc = 0; for (let k = 0; k < count; k++) acc += listContains(arr, a) ? 1 : 0; return acc; });

    const mixedTarget = mixed[p.rep - 1];
    const repsMixed = n === 100000 ? 5 : repsFind;
    benchRow(n, p.name, 'find mixed', repsMixed, 1,
      () => {
        const r = new RT();
        const l = rtMakeList(r, mixed);
        return {rt: r, obj: l, arg: r.enc(mixedTarget)};
      },
      (r, l, a, count) => { let acc = 0; for (let k = 0; k < count; k++) acc += r.e.rt_list_find(l, a); return acc; },
      () => ({obj: mixed.slice(), arg: mixedTarget}),
      (arr, a, count) => { let acc = 0; for (let k = 0; k < count; k++) acc += listFind(arr, a); return acc; });

    benchRow(n, p.name, 'has mixed', repsMixed, 1,
      () => {
        const r = new RT();
        const l = rtMakeList(r, mixed);
        return {rt: r, obj: l, arg: r.enc(mixedTarget)};
      },
      (r, l, a, count) => { let acc = 0; for (let k = 0; k < count; k++) acc += r.e.rt_list_has(l, a); return acc; },
      () => ({obj: mixed.slice(), arg: mixedTarget}),
      (arr, a, count) => { let acc = 0; for (let k = 0; k < count; k++) acc += listContains(arr, a) ? 1 : 0; return acc; });
  }

  // Copy, contents, growth and the usual container shapes do not depend on a position.
  {
    const repsCopyN = n === 100000 ? 5 : repsCopy;
    benchRow(n, '-', 'copy', repsCopyN, 1,
      () => { const r = new RT(); return {rt: r, obj: {src: rtMakeList(r, base), dst: newList(r)}}; },
      (r, o, _a, count) => { for (let k = 0; k < count; k++) r.e.rt_list_copy(o.dst, o.src); },
      () => ({obj: base.slice()}),
      (arr, _a, count) => { let last; for (let k = 0; k < count; k++) last = arr.slice(); return last; });

    const repsStr = n === 100000 ? 3 : n === 1000 ? 20 : 100;
    benchRow(n, '-', 'contents numbers', repsStr, 1,
      () => { const r = new RT(); return {rt: r, obj: rtMakeList(r, base)}; },
      (r, l, _a, count) => { for (let k = 0; k < count; k++) r.e.rt_list_string(l); },
      () => ({obj: base.slice()}),
      (arr, _a, count) => { for (let k = 0; k < count; k++) listContents(arr); });
    const words = range(n, i => 'word' + i);
    benchRow(n, '-', 'contents strings', repsStr, 1,
      () => { const r = new RT(); return {rt: r, obj: rtMakeList(r, words)}; },
      (r, l, _a, count) => { for (let k = 0; k < count; k++) r.e.rt_list_string(l); },
      () => ({obj: words.slice()}),
      (arr, _a, count) => { for (let k = 0; k < count; k++) listContents(arr); });
    benchRow(n, '-', 'contents mixed', repsStr, 1,
      () => { const r = new RT(); const l = rtMakeList(r, mixed); return {rt: r, obj: l}; },
      (r, l, _a, count) => { for (let k = 0; k < count; k++) r.e.rt_list_string(l); },
      () => ({obj: mixed.slice()}),
      (arr, _a, count) => { for (let k = 0; k < count; k++) listContents(arr); });

    const buildReps = n === 100000 ? 3 : n === 1000 ? 20 : 100;
    const pushVals = range(n, i => i + 0.5), pushEnc = pushVals.map(v => f64bits(v));
    benchRow(n, '-', 'push build (grow)', buildReps, n,
      () => ({rt: new RT(), obj: 0}),
      (r, _l, _a, count) => {
        for (let b = 0; b < count; b++) {
          const q = newList(r);
          for (let i = 0; i < n; i++) r.e.rt_list_push(q, pushEnc[i]);
          r.e.rt_list_drop(q);
        }
      },
      () => ({obj: 0}),
      (_l, _a, count) => {
        for (let b = 0; b < count; b++) {
          const a = [];
          for (let i = 0; i < n; i++) a.push(pushVals[i]);
        }
      });

    const repsQ = n === 100000 ? 100 : 200;
    const qVals = Array.from({length: repsQ + 2}, (_, r) => 5e6 + r), qEnc = qVals.map(f64bits);
    const oneEnc = f64bits(1);
    benchRow(n, '-', 'queue push+pop front', repsQ, 1,
      () => { const r = new RT(); return {rt: r, obj: rtMakeList(r, base)}; },
      (r, l, _a, count) => { for (let k = 0; k < count; k++) { r.e.rt_list_push(l, qEnc[k]); r.e.rt_list_delete(l, oneEnc); } },
      () => ({obj: base.slice()}),
      (arr, _a, count) => { for (let k = 0; k < count; k++) { arr.push(qVals[k]); arr.shift(); } });

    const stIdx = Array.from({length: repsQ}, (_, r) => f64bits(n + r + 1));
    benchRow(n, '-', 'stack push+pop end', repsQ, 1,
      () => { const r = new RT(); return {rt: r, obj: rtMakeList(r, base)}; },
      (r, l, _a, count) => { for (let k = 0; k < count; k++) { r.e.rt_list_push(l, qEnc[k]); r.e.rt_list_delete(l, stIdx[k]); } },
      () => ({obj: base.slice()}),
      (arr, _a, count) => { for (let k = 0; k < count; k++) { arr.push(qVals[k]); arr.pop(); } });

    // Sorted-list priority queue: insert near the middle, remove the first (highest priority) item.
    const midEnc = f64bits((n >> 1) + 1);
    const pqVals = Array.from({length: reps}, (_, r) => 7e6 + r * 0.5);
    const pqEnc = pqVals.map(v => f64bits(v));
    benchRow(n, 'middle/front', 'pqueue mid insert+front pop', reps, 1,
      () => { const r = new RT(); return {rt: r, obj: rtMakeList(r, base)}; },
      (r, l, _a, count) => { for (let k = 0; k < count; k++) { r.e.rt_list_insert(l, midEnc, pqEnc[k]); r.e.rt_list_delete(l, oneEnc); } },
      () => ({obj: base.slice()}),
      (arr, _a, count) => { for (let k = 0; k < count; k++) { arr.splice(n >> 1, 0, pqVals[k]); arr.shift(); } });
  }
}
