// while (list[i] < p) i++ と、until (i > n) { s += list[i]; i++ } の、今の形と整数カウンターの形
import fs from 'fs';
import {execFileSync} from 'child_process';
const item = n => `(if (result f64) (i32.lt_u ${n} (local.get $len)) (then (f64.load (i32.add (local.get $data) (i32.shl ${n} (i32.const 3))))) (else (f64.const nan:0x8000000000000)))`;
const idx = '(i32.sub (i32.trunc_sat_f64_s (local.get $i)) (i32.const 1))';
const wat = `(module (memory (export "m") 4)
(func (export "whileNow") (param $data i32) (param $len i32) (param $i f64) (param $p f64) (result f64) (local $k i32) (local $c i32) (local $a f64) (local $b f64)
  (block $o (loop $l
    (local.set $k ${idx})
    (local.set $c (f64.lt (local.tee $a ${item('(local.get $k)')}) (local.tee $b (local.get $p))))
    (if (i32.or (f64.ne (local.get $a) (local.get $a)) (f64.ne (local.get $b) (local.get $b))) (then (unreachable)))
    (br_if $o (i32.eqz (local.get $c)))
    (local.set $i (f64.add (local.get $i) (f64.const 1))) (br $l)))
  (local.get $i))
(func (export "whileInt") (param $data i32) (param $len i32) (param $x f64) (param $p f64) (result f64) (local $i i32) (local $k i32) (local $c i32) (local $a f64) (local $b f64)
  (local.set $i (i32.trunc_sat_f64_s (local.get $x)))
  (block $o (loop $l
    (br_if $o (i32.gt_u (i32.add (local.get $i) (i32.const 536870912)) (i32.const 1073741824)))
    (local.set $k (i32.sub (local.get $i) (i32.const 1)))
    (local.set $c (f64.lt (local.tee $a ${item('(local.get $k)')}) (local.tee $b (local.get $p))))
    (if (i32.or (f64.ne (local.get $a) (local.get $a)) (f64.ne (local.get $b) (local.get $b))) (then (unreachable)))
    (br_if $o (i32.eqz (local.get $c)))
    (local.set $i (i32.add (local.get $i) (i32.const 1))) (br $l)))
  (f64.convert_i32_s (local.get $i)))
(func (export "untilNow") (param $data i32) (param $len i32) (param $i f64) (param $n f64) (result f64) (local $k i32) (local $s f64)
  (block $o (loop $l
    (br_if $o (f64.gt (local.get $i) (local.get $n)))
    (local.set $k ${idx})
    (local.set $s (f64.add (local.get $s) ${item('(local.get $k)')}))
    (local.set $i (f64.add (local.get $i) (f64.const 1))) (br $l)))
  (local.get $s))
(func (export "untilInt") (param $data i32) (param $len i32) (param $x f64) (param $n f64) (result f64) (local $i i32) (local $k i32) (local $s f64)
  (local.set $i (i32.trunc_sat_f64_s (local.get $x)))
  (block $o (loop $l
    (br_if $o (i32.gt_u (i32.add (local.get $i) (i32.const 536870912)) (i32.const 1073741824)))
    (br_if $o (f64.gt (f64.convert_i32_s (local.get $i)) (local.get $n)))
    (local.set $k (i32.sub (local.get $i) (i32.const 1)))
    (local.set $s (f64.add (local.get $s) ${item('(local.get $k)')}))
    (local.set $i (i32.add (local.get $i) (i32.const 1))) (br $l)))
  (local.get $s)))`;
if (process.argv[2] === 'make') {
  fs.writeFileSync('scan.wat', wat);
  execFileSync('wasm-as', ['-all', 'scan.wat', '-o', 'scan.wasm']);
  process.exit(0);
}
const e = new WebAssembly.Instance(new WebAssembly.Module(fs.readFileSync('scan.wasm'))).exports;
const N = 1000, L = new Float64Array(e.m.buffer, 1024, N);
for (let i = 0; i < N; i++) L[i] = i;
const best = {};
for (let r = 0; r < 6; r++) for (const [name, last] of [['whileNow', N - 5], ['whileInt', N - 5], ['untilNow', N], ['untilInt', N]]) {
  const f = e[name], t = performance.now();
  let n = 0, x = 0;
  while (performance.now() - t < 60) { for (let k = 0; k < 50; k++) x += f(1024, N, 1, last); n += 50; }
  const ns = (performance.now() - t) * 1e6 / n / N;
  best[name] = Math.min(best[name] ?? 1e9, ns);
}
console.log(process.arch, Object.entries(best).map(([k, v]) => `${k} ${v.toFixed(3)}`).join('  '), 'ns/周');
