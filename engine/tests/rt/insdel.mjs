// Breakdown of list insert/delete cost in dist/rt.wasm: fixed per-call cost, movement of
// element bytes, sizes from 10 to 100000, positions from front to end, and repeated patterns.
// Run in CI (GitHub Actions) against the built runtime; no dependencies.
import fs from 'node:fs';
import os from 'node:os';
import {performance} from 'node:perf_hooks';

const WASM = process.env.INSDEL_WASM || new URL('../../dist/rt.wasm', import.meta.url);
const bytes = fs.readFileSync(WASM);
const IO = 2048;
const ab = new ArrayBuffer(8), dv = new DataView(ab), fa = new Float64Array(ab);
function f64bits(x) { fa[0] = x; return dv.getBigUint64(0, true); }
class RT {
  constructor() {
    this.e = new WebAssembly.Instance(new WebAssembly.Module(bytes), {}).exports;
    this.e.rt_init();
  }
  view() {
    if (this.mem === this.e.memory.buffer) return this.v;
    const m = this.mem = this.e.memory.buffer;
    return this.v = {u32: new Uint32Array(m), u64: new BigUint64Array(m)};
  }
  newList() { const l = this.e.rt_alloc(16); this.view().u32[(l + 12) / 4] = 1; return l; }
  fill(n) { const l = this.newList(); for (let i = 0; i < n; i++) this.e.rt_list_push(l, f64bits(i + 0.5)); return l; }
}
const module = new WebAssembly.Module(bytes);
function freshRT() { const r = Object.create(RT.prototype); r.e = new WebAssembly.Instance(module, {}).exports; r.e.rt_init(); return r; }
function median(a) { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; }
function ns(fn, reps) { const t = performance.now(); fn(reps); return (performance.now() - t) * 1e6 / reps; }

// ------------------------------------------------------------ fixed per-call probes
console.log(`cpu: ${os.cpus()[0]?.model ?? 'unknown'}`);
console.log('\n== fixed probes (ns/call, JS->wasm boundary included) ==');
{
  const rt = freshRT(), val = f64bits(9.5), one = f64bits(1);
  // Each probe rebuilds its own state, so fn(1) runs one timed batch of the probe's own size.
  const probe = (name, setup, batch, reps) => {
    const times = [];
    for (let k = 0; k < 3; k++) {
      const warm = setup();
      batch(warm, 100);
      const state = setup();
      const t = performance.now();
      batch(state, reps);
      times.push((performance.now() - t) * 1e6 / reps);
    }
    console.log(`  ${name}: ${median(times).toFixed(1)}`);
  };
  probe('wasm call only (rt_list_grow(0,0))', () => null, (_s, count) => { for (let i = 0; i < count; i++) rt.e.rt_list_grow(0, 0); }, 20000);
  probe('push at end with spare cap (no grow)', () => rt.fill(5000), (s, count) => { for (let i = 0; i < count; i++) rt.e.rt_list_push(s, val); }, 2000);
  probe('insert at end with spare cap (no shift)', () => ({l: rt.fill(5000), idx: Array.from({length: 2100}, (_, i) => f64bits(5001 + i))}), (s, count) => { for (let i = 0; i < count; i++) rt.e.rt_list_insert(s.l, s.idx[i], val); }, 2000);
  probe('delete last (0 moved)', () => ({l: rt.fill(8000), idx: Array.from({length: 3100}, (_, i) => f64bits(8000 - i))}), (s, count) => { for (let i = 0; i < count; i++) rt.e.rt_list_delete(s.l, s.idx[i]); }, 3000);
  probe('delete first (0 moved, gap grows)', () => rt.fill(8000), (s, count) => { for (let i = 0; i < count; i++) rt.e.rt_list_delete(s, one); }, 3000);
  probe('insert front with existing gap (0 moved)', () => { const l = rt.fill(8000); for (let i = 0; i < 5000; i++) rt.e.rt_list_delete(l, one); return l; }, (l, count) => { for (let i = 0; i < count; i++) rt.e.rt_list_insert(l, one, val); }, 3000);
  const midIdx = f64bits(2500);
  probe('replace middle (0 moved)', () => rt.fill(5000), (l, count) => { for (let i = 0; i < count; i++) rt.e.rt_list_replace(l, midIdx, val); }, 20000);
}

// ------------------------------------------------------------ single operation on a fresh list
// Pre-build all sample lists (and JS arrays) outside the timer, then time one operation per sample.
function singleBench(n, p, kind) {
  const samples = n <= 100 ? 150 : n <= 1000 ? 80 : n <= 10000 ? 20 : 6;
  const idx = f64bits(p + 1), val = f64bits(123456.5);
  const rtS = [], jsS = [];
  const rt = freshRT();
  for (let trials = 0; trials < 3; trials++) {
    const lists = [], arrays = [];
    for (let s = 0; s < samples; s++) {
      lists.push(rt.fill(n));
      arrays.push(Array.from({length: n}, (_, i) => i + 0.5));
    }
    let t = performance.now();
    if (kind === 'insert') for (const l of lists) rt.e.rt_list_insert(l, idx, val);
    else for (const l of lists) rt.e.rt_list_delete(l, idx);
    rtS.push((performance.now() - t) * 1e6 / samples);
    t = performance.now();
    if (kind === 'insert') for (const a of arrays) a.splice(p, 0, 123456.5);
    else for (const a of arrays) a.splice(p, 1);
    jsS.push((performance.now() - t) * 1e6 / samples);
    for (const l of lists) rt.e.rt_list_drop(l);
  }
  return [median(rtS), median(jsS)];
}

console.log('\n== single operation on a fresh list (ns/op): FastWarp rt / V8 Array.splice ==');
console.log('| size | op | pos (zero-based) | moved-side elems | FastWarp ns | V8 splice ns | FW/JS |');
console.log('| ---: | --- | --- | ---: | ---: | ---: | ---: |');
for (const n of [10, 100, 1000, 10000, 100000]) {
  const ps = [['front', 0], ['quarter', n >> 2], ['middle', n >> 1], ['3/4', (3 * n) >> 2], ['end', n]];
  for (const [label, p] of ps) {
    const [a, b] = singleBench(n, p, 'insert');
    console.log(`| ${n} | insert | ${label} (${p}) | ${Math.min(p, n - p)} | ${a.toFixed(1)} | ${b.toFixed(1)} | ${(a / b).toFixed(2)} |`);
    const q = Math.min(p, n - 1);
    const [c, d] = singleBench(n, q, 'delete');
    console.log(`| ${n} | delete | ${label} (${q}) | ${Math.min(q, n - 1 - q)} | ${c.toFixed(1)} | ${d.toFixed(1)} | ${(c / d).toFixed(2)} |`);
  }
}

// ------------------------------------------------------------ ScratchBench-shaped repeated pair
// insert at p, then delete p+1: the inserted item stays and the old item at p leaves.
console.log('\n== repeated insert(p) + delete(p+1), list length unchanged (ScratchBench insdel shape) ==');
console.log('| size | reps | FastWarp ns/pair | V8 splice ns/pair | FW/JS | FW ns/op | FW GB/s (n*8 bytes/pair) |');
console.log('| ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
{
  const pFor = n => Math.max(0, Math.floor((n - 1) / 2));
  const repsFor = n => n <= 100 ? 10000 : n <= 1000 ? 5000 : n <= 10000 ? 500 : n <= 100000 ? 40 : 10;
  for (const n of [10, 100, 1000, 3000, 10000, 30000, 100000]) {
    const reps = repsFor(n), p = pFor(n), ins = f64bits(p + 1), del = f64bits(p + 2), val = f64bits(777.5);
    const aTimes = [], bTimes = [];
    for (let t = 0; t < 3; t++) {
      const rt = freshRT(), l = rt.fill(n);
      for (let k = 0; k < 50; k++) { rt.e.rt_list_insert(l, ins, val); rt.e.rt_list_delete(l, del); }
      let st = performance.now();
      for (let k = 0; k < reps; k++) { rt.e.rt_list_insert(l, ins, val); rt.e.rt_list_delete(l, del); }
      aTimes.push((performance.now() - st) * 1e6 / reps);
      rt.e.rt_list_drop(l);
      const arr = Array.from({length: n}, (_, i) => i + 0.5);
      for (let k = 0; k < 50; k++) { arr.splice(p, 0, 777.5); arr.splice(p + 1, 1); }
      st = performance.now();
      for (let k = 0; k < reps; k++) { arr.splice(p, 0, 777.5); arr.splice(p + 1, 1); }
      bTimes.push((performance.now() - st) * 1e6 / reps);
    }
    const a = median(aTimes), b = median(bTimes);
    console.log(`| ${n} | ${reps} | ${a.toFixed(1)} | ${b.toFixed(1)} | ${(a / b).toFixed(2)} | ${(a / 2).toFixed(1)} | ${(n * 8 / a).toFixed(2)} |`);
  }
}

// ------------------------------------------------------------ alternating front insert + append
console.log('\n== alternating insert at front + append at end (ns/pair, list grows by 2 per pair) ==');
console.log('| size | pairs | FastWarp ns/pair | V8 splice+push ns/pair | FW/JS |');
console.log('| ---: | ---: | ---: | ---: | ---: |');
{
  const one = f64bits(1), val = f64bits(42.5);
  for (const n of [100, 1000, 10000, 100000]) {
    const reps = n <= 1000 ? 1000 : n <= 10000 ? 100 : 20;
    const aTimes = [], bTimes = [];
    for (let t = 0; t < 3; t++) {
      const rt = freshRT();
      const warm = rt.fill(n);
      for (let k = 0; k < 10; k++) { rt.e.rt_list_insert(warm, one, val); rt.e.rt_list_push(warm, val); }
      rt.e.rt_list_drop(warm);
      const l = rt.fill(n);
      let st = performance.now();
      for (let k = 0; k < reps; k++) { rt.e.rt_list_insert(l, one, val); rt.e.rt_list_push(l, val); }
      aTimes.push((performance.now() - st) * 1e6 / reps);
      rt.e.rt_list_drop(l);
      const w = Array.from({length: n}, (_, i) => i + 0.5);
      for (let k = 0; k < 10; k++) { w.splice(0, 0, 42.5); w.push(42.5); }
      const arr = Array.from({length: n}, (_, i) => i + 0.5);
      st = performance.now();
      for (let k = 0; k < reps; k++) { arr.splice(0, 0, 42.5); arr.push(42.5); }
      bTimes.push((performance.now() - st) * 1e6 / reps);
    }
    const a = median(aTimes), b = median(bTimes);
    console.log(`| ${n} | ${reps} | ${a.toFixed(1)} | ${b.toFixed(1)} | ${(a / b).toFixed(2)} |`);
  }
}
