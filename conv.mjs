// 番号(f64)からリストを読む時の変換の比較。s += list[i] を、i が毎周1進む形と、別のリストから番号を読む形で
import fs from 'fs';
import {execFileSync} from 'child_process';
const read = k => `(if (result f64) (i32.lt_u ${k} (local.get $len)) (then (f64.load (i32.add (local.get $data) (i32.shl ${k} (i32.const 3))))) (else (f64.const nan:0x8000000000000)))`;
const less = x => `(i32.sub ${x} (i32.const 1))`;
const forms = {
  sat: x => `(local.set $k ${less(`(i32.trunc_sat_f64_s ${x})`)}) (local.set $v ${read('(local.get $k)')})`,
  simd: x => `(local.set $k ${less(`(i32x4.extract_lane 0 (i32x4.trunc_sat_f64x2_s_zero (f64x2.splat ${x})))`)}) (local.set $v ${read('(local.get $k)')})`,
  relaxed: x => `(local.set $k ${less(`(i32x4.extract_lane 0 (i32x4.relaxed_trunc_f64x2_s_zero (f64x2.splat ${x})))`)}) (local.set $v ${read('(local.get $k)')})`,
  magic: x => `(local.set $t (f64.add ${x} (f64.const 6755399441055744)))
    (local.set $j (i64.sub (i64.reinterpret_f64 (local.get $t)) (i64.const 0x4338000000000001)))
    (if (f64.ne (f64.sub (local.get $t) (f64.const 6755399441055744)) ${x}) (then (local.set $j (i64.extend_i32_u ${less(`(i32.trunc_sat_f64_s ${x})`)}))))
    (local.set $v (if (result f64) (i64.lt_u (local.get $j) (i64.extend_i32_u (local.get $len))) (then (f64.load (i32.add (local.get $data) (i32.shl (i32.wrap_i64 (local.get $j)) (i32.const 3))))) (else (f64.const nan:0x8000000000000))))`
};
const head = '(param $data i32) (param $len i32) (param $n f64) (result f64) (local $i f64) (local $s f64) (local $v f64) (local $k i32) (local $j i64) (local $t f64)';
const loop = body => `(local.set $i (f64.const 1)) (block $o (loop $l (br_if $o (f64.gt (local.get $i) (local.get $n))) ${body} (local.set $i (f64.add (local.get $i) (f64.const 1))) (br $l))) (local.get $s)`;
const add = '(local.set $s (f64.add (local.get $s) (local.get $v)))';
const wat = `(module (memory (export "m") 4) ${Object.entries(forms).map(([n, f]) => `
(func (export "step_${n}") ${head} ${loop(f('(local.get $i)') + add)})
(func (export "chase_${n}") ${head} (local.set $v (f64.const 1)) (block $o (loop $l (br_if $o (f64.gt (local.get $i) (local.get $n))) ${f('(local.get $v)')} (local.set $i (f64.add (local.get $i) (f64.const 1))) (br $l))) (local.get $v))
(func (export "two_${n}") ${head} ${loop(f('(local.get $i)') + '(local.set $v (f64.add (local.get $v) (f64.const 0.25)))' + f('(local.get $v)') + add)})`).join('\n')})`;
if (process.argv[2] === 'make') {
  fs.writeFileSync('conv.wat', wat);
  execFileSync('wasm-as', ['-all', 'conv.wat', '-o', 'conv.wasm']);
  process.exit(0);
}
const e = new WebAssembly.Instance(new WebAssembly.Module(fs.readFileSync('conv.wasm'))).exports;
const N = 1000, L = new Float64Array(e.m.buffer, 1024, N);
for (let i = 0; i < N; i++) L[i] = ((i * 7) % N) + 1;
const best = {}, answers = {};
for (let r = 0; r < 5; r++) for (const kind of ['step', 'chase', 'two']) for (const form of Object.keys(forms)) {
  const name = `${kind}_${form}`, f = e[name], t = performance.now();
  let n = 0;
  while (performance.now() - t < 25) { for (let k = 0; k < 50; k++) answers[name] = f(1024, N, N); n += 50; }
  best[name] = Math.min(best[name] ?? 1e9, (performance.now() - t) * 1e6 / n / N);
}
for (const kind of ['step', 'chase', 'two']) console.log(process.arch, kind.padEnd(6), Object.keys(forms).map(f => `${f} ${best[`${kind}_${f}`].toFixed(3)}`).join('  '), new Set(Object.keys(forms).map(f => answers[`${kind}_${f}`])).size === 1 ? '一致' : '違う');
