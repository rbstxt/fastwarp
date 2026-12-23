// Writes test cases for crates/rw-native-engine/src/bin/jsmath-check.rs: inputs and this JS engine's own
// Math results, as raw bits, so FastWarp Native's jsmath.rs can be checked against V8 to the last bit.
// usage: node tools/native-bench/jsmath-check.mjs [out-file] [cases-per-function] [seed]
//        then: crates/rw-native-engine/target/fast/jsmath-check <out-file> <profile>
//        or, to do both:  node tools/native-bench/jsmath-check.mjs --run <jsmath-check binary> [cases-per-function] [seed]
//        profile (see jsmath.rs) follows process.versions.v8: "chrome" for V8 >= 15.2 (Node 27+, current Chrome),
//        "node24" for V8 13.6, "legacy" for V8 12.4 (Node 22). The versions between are not checked by anything.
//        (Math.pow in V8 >= 13.x is the C library's pow, so it matches Node/Chrome on Linux (glibc) only.)
// File format (little-endian): "JSMC1\0\0\0", then per function: u8 name length, name, u8 arity, u64 count,
// then `count` records of `arity` input doubles followed by the output double (each as its u64 bits).
import fs from 'fs'; import os from 'os'; import path from 'path'; import { spawnSync } from 'child_process';

const v8 = parseFloat(process.versions.v8);
const profile = v8 >= 15.2 ? 'chrome' : v8 >= 13 ? 'node24' : 'legacy';
const argv = process.argv.slice(2), check = argv[0] === '--run' ? argv.splice(0, 2)[1] : null;
if (check) argv.unshift(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jsmath-')), 'cases.bin'));
const [out = path.join(os.tmpdir(), 'jsmath-cases.bin'), perFn = '2000000', seedArg = '1'] = argv;
const N = +perFn;

// sfc32: small, fast, and the same in every JS engine.
let a = 0x9e3779b9, b = 0x243f6a88, c = 0xb7e15162, d = +seedArg >>> 0;
const u32 = () => {
  a >>>= 0; b >>>= 0; c >>>= 0; d >>>= 0;
  const t = (a + b | 0) + d | 0;
  d = d + 1 | 0; a = b ^ b >>> 9; b = c + (c << 3) | 0; c = c << 21 | c >>> 11; c = c + t | 0;
  return t >>> 0;
};
for (let i = 0; i < 20; i++) u32();
const f64 = new Float64Array(1), w32 = new Uint32Array(f64.buffer);
const fromWords = (hi, lo) => { w32[1] = hi; w32[0] = lo; return f64[0]; };
const unit = () => (u32() * pow2(21) + (u32() >>> 11)) / pow2(53); // [0, 1)
const int = (lo, hi) => lo + Math.floor(unit() * (hi - lo + 1));
const pick = arr => arr[u32() % arr.length];
const sign = v => (u32() & 1 ? -v : v);
const anyBits = () => fromWords(u32(), u32()); // every exponent, NaNs, infinities, subnormals
// A random mantissa with exponent in [lo, hi] (unbiased), random sign.
const withExp = (lo, hi) => sign(fromWords(((int(lo, hi) + 1023) << 20 | u32() >>> 12) >>> 0, u32()));
// Powers of two and decimal parsing are exact; Math.* and ** are not used for inputs, so every JS engine makes the same ones.
const pow2 = e => fromWords((e + 1023) << 20 >>> 0, 0);
const subnormal = () => sign(fromWords(u32() >>> 12, u32()));
const nextUp = (x, k) => { f64[0] = x; const bits = new BigInt64Array(f64.buffer); bits[0] += BigInt(k); return f64[0]; };
const SPECIAL = [0, -0, Infinity, -Infinity, NaN, 1, -1, 0.5, -0.5, 2, -2, 5e-324, -5e-324, 2.2250738585072014e-308,
  -2.2250738585072014e-308, 2.225073858507201e-308, 1.7976931348623157e308, -1.7976931348623157e308, Math.PI, -Math.PI,
  Math.PI / 2, -Math.PI / 2, Math.PI / 4, Math.E, Math.LN2, Math.LN10, 1e-300, 1e300, 1e22, pow2(52), pow2(53), pow2(1023),
  pow2(-1022), 5e-324, 709.782712893384, 709.7827128933841, -745.1332191019411, -745.1332191019412, 0.1, 1 / 3];
// Scratch angles: the engine converts degrees with Math.PI * deg / 180 (and atan2's result back with * 180 / Math.PI).
const degrees = () => {
  switch (u32() % 6) {
  case 0: return int(-720, 720);
  case 1: return int(-8, 8) * 90;
  case 2: return int(-1e6, 1e6);
  case 3: return Math.round(unit() * 72000 - 36000) / 100;
  case 4: return (unit() - 0.5) * 2 * Number('1e' + int(-3, 12));
  default: return int(-(pow2(31)), pow2(31)) * pick([1, 15, 30, 45, 60, 90, 180, 360]);
  }
};
const rad = deg => Math.PI * deg / 180;

const trigInput = () => {
  switch (u32() % 10) {
  case 0: return anyBits();
  case 1: return rad(degrees());
  case 2: return rad(degrees());
  case 3: return withExp(-30, 4);   // up to pi/4 .. a few periods: the main kernels
  case 4: return withExp(-3, 20);   // medium reduction
  case 5: return withExp(20, 1023); // large reduction (Payne-Hanek)
  case 6: return withExp(-1074, -20);
  case 7: return sign(int(0, 1e6));
  case 8: return nextUp(int(-1e4, 1e4) * Math.PI / 2, int(-3, 3)); // near multiples of pi/2
  default: return sign(unit() * 8);
  }
};
const invTrigInput = () => { // asin/acos: [-1, 1] mostly
  switch (u32() % 8) {
  case 0: return anyBits();
  case 1: return sign(unit());
  case 2: return withExp(-60, -1);
  case 3: return sign(nextUp(1, -int(0, 1e6)));
  case 4: return sign(nextUp(0.5, int(-1e4, 1e4)));
  case 5: return sign(nextUp(pick([0.25881904510252074, 0.5, 0.7071067811865476, 0.8660254037844386, 0.9659258262890683]), int(-50, 50)));
  case 6: return withExp(-1074, -60);
  default: return sign(int(0, 1000) / 1000);
  }
};
const atanInput = () => {
  switch (u32() % 7) {
  case 0: return anyBits();
  case 1: return withExp(-30, 30);
  case 2: return sign(unit() * 4);
  case 3: return withExp(-1074, -30);
  case 4: return withExp(30, 1023);
  case 5: return sign(int(0, 1e6) / int(1, 1000));
  default: return sign(nextUp(pick([1, 7 / 16, 11 / 16, 19 / 16, 39 / 16, 2.4375]), int(-1e3, 1e3)));
  }
};
const logInput = () => { // ln, log10
  switch (u32() % 9) {
  case 0: return anyBits();
  case 1: return Math.abs(withExp(-1022, 1023));
  case 2: return nextUp(1, int(-1e6, 1e6));
  case 3: return 1 + (unit() - 0.5) * pow2(-int(1, 40));
  case 4: return Math.abs(subnormal());
  case 5: return int(1, 1e9);
  case 6: return Number('1e' + int(-323, 308));
  case 7: return Math.abs(withExp(-10, 10));
  default: return unit() * 4;
  }
};
const expInput = () => {
  switch (u32() % 9) {
  case 0: return anyBits();
  case 1: return (unit() * 1460 - 750);
  case 2: return withExp(-60, 3);
  case 3: return withExp(-1074, -60);
  case 4: return sign(int(0, 800));
  case 5: return nextUp(pick([709.782712893384, -745.1332191019411, -708.3964185322641, 0]), int(-1e3, 1e3));
  case 6: return int(-1000, 1000) * Math.LN2 + (unit() - 0.5) * 1e-6;
  case 7: return int(1, 20) * 0.6931471805599453 + int(-1, 1) * 2.302585092994046;
  default: return sign(unit() * 2);
  }
};
const powSpecial = [0, -0, 1, -1, 2, -2, 0.5, -0.5, 3, -3, 1 / 3, -1 / 3, Infinity, -Infinity, NaN, 1e-300, 1e300,
  5e-324, 1.7976931348623157e308, pow2(31), pow2(31) + 1, pow2(53), pow2(53) + 2, pow2(64), pow2(64) + pow2(12), 1024, 1023.5,
  -1074, -1075, -1075.5, 0.1, 10, -8, 8, Math.E, nextUp(1, 1), nextUp(1, -1), -nextUp(1, 1)];
const powPair = () => {
  switch (u32() % 14) {
  case 0: return [anyBits(), anyBits()];
  case 1: return [pick(powSpecial), pick(powSpecial)];
  case 2: return [pick(powSpecial), anyBits()];
  case 3: return [anyBits(), pick(powSpecial)];
  case 4: return [Math.abs(withExp(-20, 20)), withExp(-20, 10)];
  case 5: return [sign(int(0, 1000)), sign(int(0, 60))];                 // integer powers
  case 6: return [sign(int(0, 10)), sign(int(0, 1100))];
  case 7: return [nextUp(1, int(-1e6, 1e6)), withExp(10, 64)];           // near 1, huge exponent
  case 8: return [1 + (unit() - 0.5) * pow2(-int(15, 40)), sign(int(0, pow2(31))) * pow2(int(0, 33))];
  case 9: return [sign(withExp(-1074, 1023)), int(-1100, 1100) + pick([0, 0, 0.5, 0.25])];
  case 10: return [Math.abs(withExp(-1074, 1023)), withExp(-1074, 1023)];
  case 11: return [10, int(-330, 310) + pick([0, 0.5, 0.1])];          // 10 ** n (e.g. rounding helpers)
  case 12: return [sign(unit() * 100), pick([1 / 3, 2 / 3, 0.5, 1.5, 0.25, 1 / 7, -1 / 3, -0.5])];
  default: return [unit() * 2, unit() * 100 - 50];
  }
};
const atan2Pair = () => {
  const s = [0, -0, Infinity, -Infinity, NaN, 1, -1, 5e-324, -5e-324, 1e308, -1e308];
  switch (u32() % 9) {
  case 0: return [anyBits(), anyBits()];
  case 1: return [pick(s), pick(s)];
  case 2: return [pick(s), withExp(-50, 50)];
  case 3: return [withExp(-50, 50), pick(s)];
  case 4: return [sign(int(0, 480)) - int(0, 480), sign(int(0, 360)) - int(0, 360)]; // stage coordinates (dy, dx)
  case 5: return [withExp(-30, 30), withExp(-30, 30)];
  case 6: { const v = withExp(-10, 10); return [v * sign(1), nextUp(v, int(-10, 10)) * sign(1)]; } // |y| ~ |x|
  case 7: return [withExp(-1074, 1023), withExp(-1074, 1023)];
  default: return [(unit() - 0.5) * 960, (unit() - 0.5) * 720];
  }
};
const roundInput = () => {
  switch (u32() % 8) {
  case 0: return anyBits();
  case 1: return int(-1e6, 1e6) + 0.5;
  case 2: return nextUp(int(-1e6, 1e6) + 0.5, int(-3, 3));
  case 3: return withExp(-60, 60);
  case 4: return sign(nextUp(0.5, int(-3, 3)));
  case 5: return withExp(50, 54);
  case 6: return (unit() - 0.5) * 1e4;
  default: return pick(SPECIAL);
  }
};
// scratch-vm's MathUtil.tan (the compiler's tan() is the same function).
const scratchTan = angle => {
  angle = angle % 360;
  switch (angle) {
  case -270: case 90: return Infinity;
  case -90: case 270: return -Infinity;
  }
  return Math.round(Math.tan((Math.PI * angle) / 180) * 1e10) / 1e10;
};
const tanAngle = () => (u32() % 5 ? degrees() : u32() % 2 ? anyBits() : pick(SPECIAL));

const fns = [
  ['sin', 1, Math.sin, trigInput], ['cos', 1, Math.cos, trigInput], ['tan', 1, Math.tan, trigInput],
  ['asin', 1, Math.asin, invTrigInput], ['acos', 1, Math.acos, invTrigInput], ['atan', 1, Math.atan, atanInput],
  ['atan2', 2, Math.atan2, atan2Pair], ['ln', 1, Math.log, logInput], ['log10', 1, Math.log10, logInput],
  ['exp', 1, Math.exp, expInput], ['pow', 2, Math.pow, powPair], ['round', 1, Math.round, roundInput],
  ['scratch_tan', 1, scratchTan, tanAngle],
];

const fd = fs.openSync(out, 'w');
fs.writeSync(fd, Buffer.from('JSMC1\0\0\0', 'latin1'));
for (const [name, arity, fn, gen] of fns) {
  const fixed = arity === 1 ? SPECIAL.flatMap(x => [x, nextUp(x, 1), nextUp(x, -1)]).map(x => [x])
    : (name === 'pow' ? powSpecial : SPECIAL).flatMap(x => (name === 'pow' ? powSpecial : SPECIAL).map(y => [x, y]));
  if (name === 'pow') fixed.push([-8, 1 / 3], [0, -1], [-0, -1], [-0, -3], [-0, 3], [-0, 2], [1, NaN], [NaN, 0], [-1, Infinity],
    [-1, -Infinity], [1, Infinity], [-Infinity, -3], [-Infinity, 3], [-Infinity, 0.5], [-0, 0.5], [-Infinity, -0.5], [2, 1024],
    [2, -1074], [2, -1075], [-2, 1023], [-2, -1075], [10, 308], [10, -323], [-1, pow2(53)], [-1, pow2(53) + 1]);
  const count = Math.max(N, fixed.length);
  const head = Buffer.alloc(1 + name.length + 1 + 8);
  head.writeUInt8(name.length, 0); head.write(name, 1, 'latin1'); head.writeUInt8(arity, 1 + name.length);
  head.writeBigUInt64LE(BigInt(count), 2 + name.length);
  fs.writeSync(fd, head);
  const chunk = 1 << 16, buf = new Float64Array(chunk * (arity + 1));
  for (let i = 0; i < count;) {
    const n = Math.min(chunk, count - i);
    for (let k = 0; k < n; k++, i++) {
      const args = i < fixed.length ? fixed[i] : arity === 1 ? [gen()] : gen();
      for (let j = 0; j < arity; j++) buf[k * (arity + 1) + j] = args[j];
      buf[k * (arity + 1) + arity] = fn(...args);
    }
    fs.writeSync(fd, new Uint8Array(buf.buffer, 0, n * (arity + 1) * 8));
  }
}
fs.closeSync(fd);
console.log(`${out}: ${fns.length} functions, ${N} cases each, ${process.version} (V8 ${process.versions.v8})`);
console.log(`profile for this V8: ${profile}`);
if (check) {
  const { status } = spawnSync(check, [out, profile], { stdio: 'inherit' });
  fs.rmSync(path.dirname(out), { recursive: true, force: true });
  process.exit(status ?? 1);
}
