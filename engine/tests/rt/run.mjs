// Plain-Node oracle tests for dist/rt.wasm. The oracles here are direct
// transcriptions of the pinned TurboWarp cast/list/math/pen/motion code.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {performance} from 'node:perf_hooks';

const WASM = new URL('../../dist/rt.wasm', import.meta.url);
const bytes = fs.readFileSync(WASM);
const TAG_BOOL = 0xfff9000000000000n;
const TAG_STR = 0xfffa000000000000n;
const LOW32 = 0xffffffffn;
const CTRL = 1024, IO = 2048, CMD = 2560;
const C_STR_SPACE = 12, C_ALLOCATED = 96;

let seed = 0x12345678;
function rnd() {
  seed ^= seed >>> 12; seed ^= seed << 25; seed ^= seed >>> 27;
  seed >>>= 0;
  return seed / 4294967296;
}
function ri(n) { return Math.floor(rnd() * n); }
function choice(a) { return a[ri(a.length)]; }

function f64bits(x) {
  const b = new ArrayBuffer(8);
  new Float64Array(b)[0] = x;
  return new DataView(b).getBigUint64(0, true);
}
function bitsf64(x) {
  const b = new ArrayBuffer(8);
  new DataView(b).setBigUint64(0, BigInt.asUintN(64, x), true);
  return new Float64Array(b)[0];
}
function f32(x) { return Math.fround(x); }
function sameNum(a, b) {
  return Object.is(a, b) || (Number.isNaN(a) && Number.isNaN(b));
}
function closeish(a, b, eps = 2e-9) {
  return sameNum(a, b) || Math.abs(a - b) <= eps * Math.max(1, Math.abs(a), Math.abs(b));
}

class RT {
  constructor() {
    const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
    this.e = instance.exports;
    this.e.rt_init();
    this.views();
  }
  // Memory grows whenever the runtime needs it, so views are looked up each time.
  views() {
    if (this.mem === this.e.memory.buffer) return this.v;
    const m = this.mem = this.e.memory.buffer;
    return this.v = { u8: new Uint8Array(m), u16: new Uint16Array(m), u32: new Uint32Array(m), i32: new Int32Array(m), f32v: new Float32Array(m), f64v: new Float64Array(m), u64: new BigUint64Array(m) };
  }
  get u8() { return this.views().u8; }
  get u16() { return this.views().u16; }
  get u32() { return this.views().u32; }
  get i32() { return this.views().i32; }
  get f32v() { return this.views().f32v; }
  get f64v() { return this.views().f64v; }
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
  dec(v) {
    v = BigInt.asUintN(64, v);
    if (v < TAG_BOOL) return bitsf64(v);
    if (v < TAG_STR) return (v & 1n) !== 0n;
    return this.readstr(v);
  }
  readstr(v) {
    const p = Number(BigInt.asUintN(64, v) & LOW32);
    const len = this.u32[p / 4];
    const at = (this.u32[p / 4 + 1] & 0x100) ? this.u32[p / 4 + 4] : p + 16;
    let out = '';
    for (let i = 0; i < len; i++) out += String.fromCharCode(this.u16[at / 2 + i]);
    return out;
  }
  ptr(v) { return Number(BigInt.asUintN(64, v) & LOW32); }
  target() {
    const t = this.e.rt_alloc(272);
    this.f64v[(t + 24) / 8] = 100;
    this.u32[(t + 100) / 4] = 1;
    this.f64v[(t + 128) / 8] = 1;
    this.f64v[(t + 136) / 8] = 66.66;
    this.f64v[(t + 144) / 8] = 100;
    this.f64v[(t + 152) / 8] = 100;
    this.f64v[(t + 160) / 8] = 0;
    this.e.rt_pen_param(t, 0, 66.66);
    return t;
  }
  metrics(costumes) {
    const p = this.e.rt_metrics(costumes.length);
    for (let i = 0; i < costumes.length; i++) {
      const c = costumes[i];
      this.f64v[p / 8 + i * 4 + 0] = c[0];
      this.f64v[p / 8 + i * 4 + 1] = c[1];
      this.f64v[p / 8 + i * 4 + 2] = c[2];
      this.f64v[p / 8 + i * 4 + 3] = c[3];
    }
    return p;
  }
  cmdViews() {
    return {
      lines: this.u32[CMD / 4], lineCount: this.u32[(CMD + 4) / 4], lineCap: this.u32[(CMD + 8) / 4],
      stamps: this.u32[(CMD + 12) / 4], stampCount: this.u32[(CMD + 16) / 4], stampCap: this.u32[(CMD + 20) / 4],
      runs: this.u32[(CMD + 24) / 4], runCount: this.u32[(CMD + 28) / 4], runCap: this.u32[(CMD + 32) / 4],
      cleared: this.u32[(CMD + 36) / 4]
    };
  }
}

// TurboWarp cast/jsexecute oracles.
function isNotActuallyZero(val) {
  if (typeof val !== 'string') return false;
  for (let i = 0; i < val.length; i++) {
    const code = val.charCodeAt(i);
    if ((code >= 48 && code <= 57) || code === 9) return false;
  }
  return true;
}
function plusForCompare(v) {
  let n = +v;
  if (n === 0 && isNotActuallyZero(v)) n = NaN;
  return n;
}
function oracleEq(a, b) {
  if ((typeof a === 'number' && typeof b === 'number' && a === a && b === b) || a === b) return a === b;
  const n1 = +a;
  if (n1 !== n1 || (n1 === 0 && isNotActuallyZero(a))) return ('' + a).toLowerCase() === ('' + b).toLowerCase();
  const n2 = +b;
  if (n2 !== n2 || (n2 === 0 && isNotActuallyZero(b))) return ('' + a).toLowerCase() === ('' + b).toLowerCase();
  return n1 === n2;
}
function oracleLt(a, b) {
  let n1 = +a, n2 = +b;
  if (n1 === 0 && isNotActuallyZero(a)) n1 = NaN;
  else if (n2 === 0 && isNotActuallyZero(b)) n2 = NaN;
  if (n1 !== n1 || n2 !== n2) return ('' + a).toLowerCase() < ('' + b).toLowerCase();
  return n1 < n2;
}
function oracleGt(a, b) {
  let n1 = +a, n2 = +b;
  if (n1 === 0 && isNotActuallyZero(a)) n1 = NaN;
  else if (n2 === 0 && isNotActuallyZero(b)) n2 = NaN;
  if (n1 !== n1 || n2 !== n2) return ('' + a).toLowerCase() > ('' + b).toLowerCase();
  return n1 > n2;
}
function oracleToNumber(v) {
  if (typeof v === 'number') return Number.isNaN(v) ? 0 : v;
  const n = Number(v);
  return Number.isNaN(n) ? 0 : n;
}
function oracleToBoolean(v) {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') return !(v === '' || v === '0' || v.toLowerCase() === 'false');
  return Boolean(v);
}
function oracleListFind(list, item) {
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
    } else if (n === itemNumber) return i;
  }
  return -1;
}
function oracleListContents(list) {
  for (const x of list) if (!(typeof x === 'string' && x.length === 1)) return list.join(' ');
  return list.join('');
}
function oracleListIndex(index, length) {
  if (index === 'last') return length > 0 ? length - 1 : -1;
  let n = +index;
  if (n !== n) n = 0; // Scratch Cast.toNumber treats NaN as 0
  n = Math.floor(n);
  return n < 1 || n > length ? -1 : n - 1;
}
function oracleMod(n, modulus) {
  let result = n % modulus;
  if (result / modulus < 0) result += modulus;
  return result;
}
function oracleTan(angle) {
  angle %= 360;
  if (angle === -270 || angle === 90) return Infinity;
  if (angle === -90 || angle === 270) return -Infinity;
  return parseFloat(Math.tan((Math.PI * angle) / 180).toFixed(10));
}
function oracleFix10(x) {
  return parseFloat(x.toFixed(10));
}
function wrapClamp(x, lo, hi) {
  const range = hi - lo + 1;
  return x - Math.floor((x - lo) / range) * range;
}
function oracleIsInt(v) {
  if (typeof v === 'number') return Number.isNaN(v) || v === Math.floor(v);
  if (typeof v === 'boolean') return true;
  if (typeof v === 'string') return !v.includes('.');
  return false;
}
function oracleRandom(r, a, b) {
  const na = oracleToNumber(a), nb = oracleToNumber(b);
  const low = na <= nb ? na : nb, high = na <= nb ? nb : na;
  if (low === high) return low;
  if (oracleIsInt(a) && oracleIsInt(b)) return low + Math.floor(r * ((high + 1) - low));
  return r * (high - low) + low;
}

// Color oracles.
function hexToRgb(hex) {
  if (hex.startsWith('#')) hex = hex.substring(1);
  const parsed = parseInt(hex, 16);
  if (Number.isNaN(parsed)) return null;
  if (hex.length === 6) return {r: (parsed >> 16) & 255, g: (parsed >> 8) & 255, b: parsed & 255};
  if (hex.length === 3) {
    const r = (parsed >> 8) & 15, g = (parsed >> 4) & 15, b = parsed & 15;
    return {r: (r << 4) | r, g: (g << 4) | g, b: (b << 4) | b};
  }
  return null;
}
function hsvToRgb(hsv) {
  let h = hsv.h;
  if (h < 0 || h >= 360) {
    h %= 360;
    if (h < 0) h += 360;
  }
  const s = Math.max(0, Math.min(hsv.s, 1));
  const v = Math.max(0, Math.min(hsv.v, 1));
  const i = Math.floor(h / 60), f = h / 60 - i;
  const p = v * (1 - s), q = v * (1 - s * f), t = v * (1 - s * (1 - f));
  let r, g, b;
  if (i === 1) [r, g, b] = [q, v, p];
  else if (i === 2) [r, g, b] = [p, v, t];
  else if (i === 3) [r, g, b] = [p, q, v];
  else if (i === 4) [r, g, b] = [t, p, v];
  else if (i === 5) [r, g, b] = [v, p, q];
  else [r, g, b] = [v, t, p];
  return {r: Math.floor(r * 255), g: Math.floor(g * 255), b: Math.floor(b * 255)};
}
function rgbToHsv(rgb) {
  const r = rgb.r / 255, g = rgb.g / 255, b = rgb.b / 255;
  const x = Math.min(Math.min(r, g), b), v = Math.max(Math.max(r, g), b);
  let h = 0, s = 0;
  if (x !== v) {
    const f = r === x ? g - b : g === x ? b - r : r - g;
    const i = r === x ? 3 : g === x ? 5 : 1;
    h = (i - f / (v - x)) * 60;
    if (h === 360) h = 0;
    s = (v - x) / v;
  }
  return {h, s, v};
}
function penColorModel(color) {
  let r, g, b, transparency;
  if (typeof color === 'string' && color.charCodeAt(0) === 35) {
    const rgb = hexToRgb(color) || {r: 0, g: 0, b: 0};
    ({r, g, b} = rgb);
    transparency = 0;
  } else {
    const decimal = oracleToNumber(color);
    const a = (decimal >> 24) & 255;
    r = (decimal >> 16) & 255; g = (decimal >> 8) & 255; b = decimal & 255;
    transparency = 100 * (1 - ((a > 0 ? a : 255) / 255));
  }
  const hsv = rgbToHsv({r, g, b});
  const state = {
    color: hsv.h / 360 * 100,
    saturation: hsv.s * 100,
    brightness: hsv.v * 100,
    transparency
  };
  return penRgbaModel(state);
}
function penRgbaModel(st) {
  const rgb = hsvToRgb({h: st.color * 360 / 100, s: st.saturation / 100, v: st.brightness / 100});
  const a = 1 - st.transparency / 100;
  return {st, rgba: [rgb.r / 255 * a, rgb.g / 255 * a, rgb.b / 255 * a, a]};
}

// AABB and fencing oracle transcribed from Drawable._calculateTransform,
// Rectangle.initFromModelMatrix, and RenderWebGL.getFencedPositionOfDrawable.
function aabbFor(t) {
  const style = t.rotationStyle;
  let dir = t.direction;
  let sx = t.size, sy = t.size;
  if (style === 2 || style === 1) dir = 90;
  if (style === 1) sx = (t.direction < 0 ? -1 : 1) * t.size;
  const rotation = (270 - dir) * Math.PI / 180;
  const c = Math.cos(rotation), s = Math.sin(rotation);
  const scale0 = t.width * sx / 100, scale1 = t.height * sy / 100;
  const adj0 = (t.cx - t.width / 2) * sx / 100;
  const adj1 = ((t.cy - t.height / 2) * sy / 100) * -1;
  const m0 = scale0 * c, m1 = scale0 * s, m4 = scale1 * -s, m5 = scale1 * c;
  const tx = c * adj0 + -s * adj1 + t.x;
  const ty = s * adj0 + c * adj1 + t.y;
  const hx = Math.abs(0.5 * m0) + Math.abs(0.5 * m4);
  const hy = Math.abs(0.5 * m1) + Math.abs(0.5 * m5);
  return {left: tx - hx, right: tx + hx, top: ty + hy, bottom: ty - hy, width: hx * 2, height: hy * 2};
}
function fenceOracle(t, xin, yin, stageW = 480, stageH = 360) {
  let x = xin, y = yin;
  const dx = x - t.x, dy = y - t.y;
  const aabb = aabbFor(t);
  const inset = Math.floor(Math.min(aabb.width, aabb.height) / 2);
  const sx = stageW / 2 - Math.min(15, inset);
  if (aabb.right + dx < -sx) x = Math.ceil(t.x - (sx + aabb.right));
  else if (aabb.left + dx > sx) x = Math.floor(t.x + (sx - aabb.left));
  const sy = stageH / 2 - Math.min(15, inset);
  if (aabb.top + dy < -sy) y = Math.ceil(t.y - (sy + aabb.top));
  else if (aabb.bottom + dy > sy) y = Math.floor(t.y + (sy - aabb.bottom));
  return [x, y];
}
function bounceOracle(t) {
  const bounds = aabbFor(t), stageWidth = 480, stageHeight = 360;
  const distLeft = Math.max(0, stageWidth / 2 + bounds.left);
  const distTop = Math.max(0, stageHeight / 2 - bounds.top);
  const distRight = Math.max(0, stageWidth / 2 - bounds.right);
  const distBottom = Math.max(0, stageHeight / 2 + bounds.bottom);
  let edge = '', minDist = Infinity;
  if (distLeft < minDist) [minDist, edge] = [distLeft, 'left'];
  if (distTop < minDist) [minDist, edge] = [distTop, 'top'];
  if (distRight < minDist) [minDist, edge] = [distRight, 'right'];
  if (distBottom < minDist) [minDist, edge] = [distBottom, 'bottom'];
  if (minDist > 0) return {direction: t.direction, x: t.x, y: t.y};
  const radians = (90 - t.direction) * Math.PI / 180;
  let dx = Math.cos(radians), dy = -Math.sin(radians);
  if (edge === 'left') dx = Math.max(0.2, Math.abs(dx));
  else if (edge === 'top') dy = Math.max(0.2, Math.abs(dy));
  else if (edge === 'right') dx = 0 - Math.max(0.2, Math.abs(dx));
  else if (edge === 'bottom') dy = 0 - Math.max(0.2, Math.abs(dy));
  const direction = wrapClamp(Math.atan2(dy, dx) * 180 / Math.PI + 90, -179, 180);
  const nt = {...t, direction};
  const [x, y] = fenceOracle(nt, nt.x, nt.y);
  return {direction, x, y};
}

function randString() {
  const alphabet = [
    '', '0', ' ', '\t', 'abc', 'APPLE', 'false', 'FALSE', 'Infinity', 'NaN',
    '1', '-1', '+1', '.5', '1.', '1e2', '1e-7', '0x10', '0b11', '0o17',
    'é', 'Ä', 'ä', 'Ω', 'ω', 'Я', 'я', 'Ａ', 'ａ', '中', '🙂', 'SS', 'ß'
  ];
  if (rnd() < 0.45) return choice(alphabet);
  const n = ri(12);
  const chars = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ \t\n.eE+-xobInfinityNaNéÄΩЯＡ';
  let s = '';
  for (let i = 0; i < n; i++) s += chars[ri(chars.length)];
  return s;
}
function randNumber() {
  const fixed = [0, -0, 1, -1, 0.5, -0.5, 1.5, -1.5, 42, 1e-7, 1e-6, 1e20, 1e21, 5e-324, 9007199254740991, NaN, Infinity, -Infinity];
  if (rnd() < 0.4) return choice(fixed);
  switch (ri(5)) {
    case 0: return (rnd() - 0.5) * 200;
    case 1: return Math.round((rnd() - 0.5) * 100000);
    case 2: return (rnd() - 0.5) * Math.pow(10, ri(40) - 20);
    case 3: return rnd() < 0.5 ? 1 / Math.pow(10, ri(320)) : -1 / Math.pow(10, ri(320));
    default: return Number(randString());
  }
}
function randValue() {
  const r = rnd();
  if (r < 0.48) return randNumber();
  if (r < 0.58) return rnd() < 0.5;
  return randString();
}

const failures = [];
const failureKinds = new Map();
let failureCount = 0;
let checks = 0;
function check(ok, label, detail) {
  checks++;
  if (!ok) {
    failureCount++;
    failureKinds.set(label, (failureKinds.get(label) || 0) + 1);
    if (failures.length < 100) failures.push(`${label}: ${detail}`);
  }
}
function section(name, fn) {
  const start = performance.now();
  fn();
  console.log(`${name}: ok (${((performance.now() - start) / 1000).toFixed(2)}s)`);
}

const sharedRT = new RT();

section('casts and comparisons', () => {
  const rt = sharedRT;
  const targetedStrings = [
    '', ' ', '\t', '\n', '0', '-0', '+0', '00', '01', '1', '-1', '+1', '.5', '0.5', '1.', '.', '+', '-',
    '1e2', '1e+2', '1e-2', '1e', '1e+', '1e-', 'e1', '0x10', '0Xff', '0b101', '0B10', '0o17', '0O17',
    '+0x10', '-0x10', '0x', '0b', '0o', 'Infinity', '+Infinity', '-Infinity', 'infinity', 'NaN',
    ' 1 ', '\u20031\u2003', '1e309', '-1e309', '1e-400', '-1e-400', '9007199254740993.5',
    'false', 'FALSE', 'False', 'true', 'apple', 'APPLE', 'Ä', 'ä', 'Α', 'α', 'Я', 'я', 'Ａ', 'ａ', 'ß', 'SS', '🙂'
  ];
  const targetedNumbers = [0, -0, 1, -1, 0.5, -0.5, 1.5, -1.5, 2.5, -2.5, 42, 1e15, 1e16, 1e20, 1e21, 1e-5, 1e-6, 1e-7, 1.5e-7, 5e-324, 1.7976931348623157e308, NaN, Infinity, -Infinity];
  const vals = [];
  for (const x of targetedNumbers) vals.push(x);
  for (const s of targetedStrings) vals.push(s);
  vals.push(true, false);

  for (const v of vals) {
    const ev = rt.enc(v);
    const gotN = rt.e.rt_num(ev);
    check(sameNum(gotN, oracleToNumber(v)), 'rt_num targeted', `${String(v)} got ${gotN} want ${oracleToNumber(v)}`);
    const gotNN = rt.e.rt_num_nan(ev);
    check(sameNum(gotNN, Number(v)), 'rt_num_nan targeted', `${JSON.stringify(v)} got ${gotNN} want ${Number(v)}`);
    check(rt.e.rt_bool(ev) === (oracleToBoolean(v) ? 1 : 0), 'rt_bool targeted', JSON.stringify(v));
    check(rt.readstr(rt.e.rt_string(ev)) === String(v), 'rt_string targeted', `${JSON.stringify(v)} got ${rt.readstr(rt.e.rt_string(ev))} want ${String(v)}`);
  }

  const cases = 62000;
  for (let i = 0; i < cases; i++) {
    const v = randValue();
    const ev = rt.enc(v);
    const kind = i % 4;
    if (kind === 0) {
      const got = rt.e.rt_num_nan(ev), want = Number(v);
      check(sameNum(got, want), 'rt_num_nan random', `${JSON.stringify(v)} got ${got} want ${want}`);
    } else if (kind === 1) {
      const got = rt.e.rt_num(ev), want = oracleToNumber(v);
      check(sameNum(got, want), 'rt_num random', `${JSON.stringify(v)} got ${got} want ${want}`);
    } else if (kind === 2) {
      check(rt.e.rt_bool(ev) === (oracleToBoolean(v) ? 1 : 0), 'rt_bool random', JSON.stringify(v));
    } else {
      const got = rt.readstr(rt.e.rt_string(ev)), want = String(v);
      check(got === want, 'rt_string random', `${JSON.stringify(v)} got ${got} want ${want}`);
    }
  }

  const pairs = 50000;
  for (let i = 0; i < pairs; i++) {
    const a = randValue(), b = randValue();
    const ea = rt.enc(a), eb = rt.enc(b);
    const eq = rt.e.rt_eq(ea, eb), lt = rt.e.rt_lt(ea, eb), gt = rt.e.rt_gt(ea, eb);
    check(eq === (oracleEq(a, b) ? 1 : 0), 'rt_eq random', `${JSON.stringify(a)} / ${JSON.stringify(b)} got ${eq} want ${oracleEq(a, b)}`);
    check(lt === (oracleLt(a, b) ? 1 : 0), 'rt_lt random', `${JSON.stringify(a)} / ${JSON.stringify(b)} got ${lt} want ${oracleLt(a, b)}`);
    check(gt === (oracleGt(a, b) ? 1 : 0), 'rt_gt random', `${JSON.stringify(a)} / ${JSON.stringify(b)} got ${gt} want ${oracleGt(a, b)}`);
  }
  console.log(`  ${cases + pairs} randomized cast/compare cases`);
});

section('texts in base 2, 8 and 16', () => {
  const rt = sharedRT;
  // A generator of its own, so that later sections keep their sequence.
  let state = 7654321;
  const next = n => { state = state * 16807 % 2147483647; return state % n; };
  const texts = ['0x2c25d28cbeff7180', '0x20000000000001', '0x20000000000003', '0x200000000000011', '0x20000000000002fffffffffff', '0x2000000000000100000000000', '0x2000000000000100000000001',
    '0X' + 'f'.repeat(256), '0x' + 'f'.repeat(255), '0x' + '0'.repeat(300) + '7', '0b1' + '0'.repeat(1023), '0b1' + '0'.repeat(1024), '0o' + '7'.repeat(400), '0x' + 'f'.repeat(70000), '\u00a00x1f\u3000', '0B1\f', '0x1g', '0b' + '1'.repeat(70) + '2'];
  for (let i = 0; i < 6000; i++) {
    const [prefix, digits] = [['0x', '0123456789abcdefABCDEF'], ['0b', '01'], ['0o', '01234567']][i % 3];
    let s = prefix;
    for (let k = 1 + next(prefix === '0b' ? 120 : 40); k > 0; k--) s += next(3) ? digits[next(digits.length)] : '0';
    texts.push(s);
  }
  for (const s of texts) {
    const got = rt.e.rt_num(rt.enc(s)), want = oracleToNumber(s);
    check(sameNum(got, want), 'rt_num radix', `${s.slice(0, 60)} got ${got} want ${want}`);
    if (!Number.isFinite(want)) continue;
    // The value itself and its neighbours, as numbers and as texts.
    for (const x of [want, bitsf64(f64bits(want) + 1n)]) for (const y of [x, String(x)]) {
      const of = `${s} / ${JSON.stringify(y)}`, l = newList(rt);
      check(rt.e.rt_eq(rt.enc(s), rt.enc(y)) === (oracleEq(s, y) ? 1 : 0), 'rt_eq radix', of);
      check(rt.e.rt_lt(rt.enc(s), rt.enc(y)) === (oracleLt(s, y) ? 1 : 0), 'rt_lt radix', of);
      rt.e.rt_list_push(l, rt.enc(s));
      check(rt.e.rt_list_find(l, rt.enc(y)) === oracleListFind([s], y) + 1, 'rt_list_find radix', of);
    }
  }
  console.log(`  ${texts.length} texts`);
});

section('numbers as texts and back', () => {
  const rt = new RT();
  const fixed = [0, -0, 5e-324, 1e-323, 2 ** -1022, 2 ** -1022 - 5e-324, 1.7976931348623157e308, 9007199254740991, 9007199254740992, 9007199254740994, 1e15, 1e15 - 1, 999999999999999.9, 1e21, 1e21 - 131072, 123456789012345680000,
    1e-6, 9.999999999999999e-7, 1e-7, 0.000001234, 0.1 + 0.2, 1 / 3, 2 / 3, 1e23, 9.5e22, 4.35, 0.005, 1.005, 123456.789, 0.001, 0.0005, 1e12 - 0.001, 1e12 + 0.125, 2 ** 63, 2 ** 64, NaN, Infinity, -Infinity];
  for (let e = -324; e <= 308; e++) fixed.push(Number(`1e${e}`), Number(`9.87654321e${e}`), Number(`1.7976931348623157e${e}`));
  for (let e = -1074; e <= 1023; e++) fixed.push(2 ** e, 2 ** e * (1 + 2 ** -52), 2 ** e * (2 - 2 ** -52));
  const text = (v, call) => rt.readstr(rt.e[call](f64bits(v)));
  const read = s => rt.e.rt_num_nan(rt.str(s)), same = (s, want = Number(s)) => check(sameNum(read(s), want), 'text to number', `${s}: got ${read(s)} want ${want}`);
  const both = x => {
    const want = String(x), v = rt.e.rt_string(f64bits(x));
    check(rt.readstr(v) === want, 'number to text', `got ${rt.readstr(v)} want ${want}`);
    // Its own number, known from the start, and the same text without that knowledge.
    check(sameNum(rt.e.rt_num_nan(v), Number(want)), 'number of its text', want);
    same(want);
    check(rt.readstr(rt.e.rt_join(f64bits(x), rt.str('px'))) === want + 'px' && rt.readstr(rt.e.rt_join(rt.str('n: '), f64bits(x))) === 'n: ' + want, 'number joined to text', want);
  };
  for (const x of fixed) { both(x); both(-x); }
  for (let i = 0; i < 60000; i++) {
    const k = i % 6, a = rnd(), b = rnd();
    both(k === 0 ? bitsf64(BigInt(Math.floor(a * 2 ** 32)) << 32n | BigInt(Math.floor(b * 2 ** 32))) : k === 1 ? Math.floor(a * 1e9) / 1000 : k === 2 ? Math.floor(a * 1e6) / (1 + ri(1000)) : k === 3 ? Math.floor(a * 2 ** (1 + ri(70))) : k === 4 ? (a - 0.5) * 480 : Math.floor(a * 1e15) / 10 ** ri(24));
  }
  // Texts that no number prints as.
  const digits = n => Array.from({ length: n }, () => ri(10)).join('');
  for (const s of ['.5', '5.', '.', '-', '+', '-.', '+5', '-0', '-0.0', '+-5', '00012', '0000000000000000000000012.50', '1e5', '1E+5', '1e-5', '1e', '1e+', 'e5', '.e5', '1.2.3', '1e5.5', '12abc', '1 2', ' 12 ', '\t-1.5\n', '0x', '-0x10', '0x1p3',
    '1e400', '-1e400', '1e-400', '0e999999', '1e00000000001', '2.2250738585072011e-308', '9007199254740993', '9007199254740992.5', '9007199254740993.0000000000000000000001', '100000000000000000000000000', '0.' + '0'.repeat(400) + '1', '1' + '0'.repeat(400), 'Infinity', '-Infinity', 'infinity', '1_000', '１']) same(s);
  for (let i = 0; i < 40000; i++) same((ri(4) ? '' : '-') + digits(ri(22)) + (ri(3) ? '.' + digits(ri(22)) : '') + (ri(3) ? '' : `e${ri(80) - 40}`) || '0');
  // Exactly half way between two numbers, and just beside it.
  for (let i = 0; i < 2000; i++) { const x = BigInt(Math.floor(rnd() * 2 ** 52)) * 2n + 2n ** 53n + 1n; for (const s of [`${x}`, `${x}.0`, `${x}0e-1`, `${x}00001e-5`, `${x - 1n}.99999`]) same(s); }
  // Digits behind a growing text.
  let grown = rt.str('#'.repeat(60)), want = '#'.repeat(60);
  for (let i = 0; i < 3000; i++) { const x = i % 3 ? i / 8 : 1 / (i + 1); grown = rt.e[i % 2 ? 'rt_join_own' : 'rt_join'](grown, f64bits(x)); want += x; if (i % 100 === 0) check(rt.readstr(grown) === want, 'numbers behind a growing text', String(i)); }
  check(rt.readstr(grown) === want && text(0.25, 'rt_string') === '0.25', 'numbers behind a growing text', 'end');
  // Four numbers of one line of the table keep their texts next to each other; a fifth takes a place from one.
  // The first line holds a number from the start.
  const near = new RT();
  const line = x => Number((BigInt.asUintN(64, f64bits(x) * 0x9e3779b97f4a7c15n) >> 53n) & 2047n), lines = new Map();
  for (let i = 1; i < 9000; i++) { const l = line(i / 4); if (!lines.has(l)) lines.set(l, []); lines.get(l).push(i / 4); }
  for (const [l, xs] of lines) {
    const some = xs.slice(0, l ? 4 : 3), first = some.map(x => near.e.rt_string(f64bits(x)));
    for (let round = 0; round < 2; round++) check(some.every((x, i) => near.e.rt_string(f64bits(x)) === first[i]), 'texts of four numbers stay', String(xs));
    for (const x of [...xs, ...xs]) check(near.readstr(near.e.rt_string(f64bits(x))) === String(x), 'texts of many numbers', String(x));
  }
});

section('text operators', () => {
  const rt = sharedRT;
  // Medium-length keys use the same small-join cache as shorter ones. Inputs of 33
  // units or a one-character append must miss that cache.
  {
    const a = rt.enc('engine.camera'), b = rt.enc('.start');
    const one = BigInt.asUintN(64, rt.e.rt_join(a, b)), two = BigInt.asUintN(64, rt.e.rt_join(a, b));
    check(one === two && rt.readstr(one) === 'engine.camera.start', 'medium join cache hit', rt.readstr(one));
    const longA = rt.enc('engine.camera.with.a.longer.prefix'), longB = rt.enc('.start');
    const long1 = BigInt.asUintN(64, rt.e.rt_join(longA, longB)), long2 = BigInt.asUintN(64, rt.e.rt_join(longA, longB));
    check(long1 !== long2 && rt.readstr(long1) === 'engine.camera.with.a.longer.prefix.start', 'overlong join misses cache', rt.readstr(long1));
    const app1 = BigInt.asUintN(64, rt.e.rt_join(a, rt.enc('x'))), app2 = BigInt.asUintN(64, rt.e.rt_join(a, rt.enc('x')));
    check(app1 !== app2 && rt.readstr(app1) === 'engine.camerax', 'one-character append misses small join cache', rt.readstr(app1));
  }
  for (let i = 0; i < 2000; i++) {
    const v = [randValue(), randValue(), randValue(), randValue(), randValue()];
    const got = rt.readstr(rt.e.rt_join5(...v.map(x => rt.enc(x))));
    check(got === v.map(String).join(''), 'join5', JSON.stringify(v));
  }
  for (let i = 0; i < 8000; i++) {
    const a = randValue(), b = randValue();
    const ea = rt.enc(a), eb = rt.enc(b);
    check(rt.readstr(rt.e.rt_join(ea, eb)) === String(a) + String(b), 'join', `${JSON.stringify(a)} ${JSON.stringify(b)}`);
    check(rt.e.rt_length(ea) === String(a).length, 'length', JSON.stringify(a));
    check(rt.e.rt_contains(ea, eb) === (String(a).toLowerCase().includes(String(b).toLowerCase()) ? 1 : 0), 'contains', `${JSON.stringify(a)} ${JSON.stringify(b)}`);
    const idxs = [NaN, -1, 0, 0.5, 1, 1.5, 2, String(a).length, Infinity];
    const idx = choice(idxs);
    const expect = (() => {
      const x = idx - 1, s = String(a);
      if (x < 0 || x >= s.length) return '';
      return s.charAt(x);
    })();
    check(rt.readstr(rt.e.rt_letter(idx, ea)) === expect, 'letter', `${JSON.stringify(a)} idx ${idx} got ${rt.readstr(rt.e.rt_letter(idx, ea))} want ${expect}`);
    check(rt.readstr(rt.e.rt_letter_32(idx, ea)) === expect, 'letter_32', `${JSON.stringify(a)} idx ${idx} got ${rt.readstr(rt.e.rt_letter_32(idx, ea))} want ${expect}`);
  }
});

// Long, varied texts for the word-at-a-time search and comparison paths, with the
// same per-unit simple lowercase set TurboWarp uses for these characters. (İ and
// multi-letter context mappings are covered by the protected cases below.)
function randText(maxLen, chunks) {
  const n = ri(maxLen + 1);
  let s = '';
  for (let i = 0; i < n; i++) s += choice(chunks);
  return s;
}
const textChunks = ['a', 'B', 'c', 'D', 'e', 'F', ' ', '0', '9', '_', '-', '+', '.', '\t', 'é', 'É', 'ä', 'Ä', 'ω', 'Ω', 'я', 'Я', 'Ａ', 'ａ', '中', '🙂', 'Σ', 'σ', 'ς', 'İ', 'i', '\u0307', '\u00a0', '\u3000', '\ufeff'];

section('string compare, contains and letter edges', () => {
  const rt = sharedRT;
  const enc = v => rt.enc(v);
  const compareOnce = (a, b, label) => {
    const ea = enc(a), eb = enc(b);
    // Twice: the second call takes the remembered numeric/text and folded paths.
    for (let repeat = 0; repeat < 2; repeat++) {
      const eq = rt.e.rt_eq(ea, eb), lt = rt.e.rt_lt(ea, eb), gt = rt.e.rt_gt(ea, eb);
      check(eq === (oracleEq(a, b) ? 1 : 0), `${label} eq`, `${JSON.stringify(a)} / ${JSON.stringify(b)} got ${eq} want ${oracleEq(a, b)}`);
      check(lt === (oracleLt(a, b) ? 1 : 0), `${label} lt`, `${JSON.stringify(a)} / ${JSON.stringify(b)} got ${lt} want ${oracleLt(a, b)}`);
      check(gt === (oracleGt(a, b) ? 1 : 0), `${label} gt`, `${JSON.stringify(a)} / ${JSON.stringify(b)} got ${gt} want ${oracleGt(a, b)}`);
    }
  };
  const fixedStrings = ['', '0', '\t', ' ', 'false', 'FALSE', 'abc', 'ABC', 'AbC', 'ä', 'Ä', 'é', 'É', 'Ω', 'ω', 'Σ', 'σ', 'ς', 'ΟΔΟΣ', 'οδος', 'οδοσ', 'ΣΑΣ', 'σας', 'σασ', 'ΑΣ\'', 'ας\'', 'İstanbul', 'İ', 'i', 'i\u0307', 'Я', 'я', 'Ａ', 'ａ', 'Ё', 'ё', 'Р', 'р', 'Ϋ', 'ϋ', 'Ｂ', 'ｂ', '中', '🙂', '\uD83D', '\uDE00', '\uD801\uDC00', '\uD801\uDC28', 'ß', 'SS', '12', ' 12 ', '1e3', '1000', '0x10', '16', 'NaN', 'nan', 'Infinity', 'infinity', '-0', '1', '01', '1.0', '1.', '.5', '+1', '-1', 'a'.repeat(19) + 'B', 'A'.repeat(19) + 'b', '\u00a05', '\u30005', '\ufeff5', '\u00a0', '\u3000', '\ufeff', '\u00a0-1.5', '\u3000 5 \u00a0'];
  for (const a of fixedStrings) for (const b of fixedStrings) compareOnce(a, b, 'string fixed');
  for (let i = 0; i < 3000; i++) compareOnce(randText(48, textChunks), randText(48, textChunks), 'string varied');
  console.log(`  ${fixedStrings.length * fixedStrings.length + 3000} string compare pairs`);

  // Word boundaries, ends and starts of haystacks, long needles (scratch buffer overflow),
  // ASCII and non-ASCII letters.
  const searchOnce = (a, b, label) => {
    const got = rt.e.rt_contains(enc(a), enc(b));
    const want = String(a).toLowerCase().includes(String(b).toLowerCase()) ? 1 : 0;
    check(got === want, label, `${JSON.stringify(a)} contains ${JSON.stringify(b)} got ${got} want ${want}`);
    if (b.length === 1 && b < '\x80') check(rt.e.rt_has_letter(enc(a), b.charCodeAt(0)) === want, `${label}, one letter`, `${JSON.stringify(a)} has ${JSON.stringify(b)} want ${want}`);
  };
  const base = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';
  for (const len of [0, 1, 2, 3, 4, 5, 7, 8, 9, 15, 16, 17, 31, 32, 33, 63, 64, 65, 127, 128, 129, 200]) {
    let h = '';
    while (h.length < len) h += base;
    h = h.slice(0, len);
    searchOnce(h, '', 'contains empty needle');
    searchOnce(h, h.toUpperCase(), 'contains whole upper');
    for (const plen of [1, 2, 3, 4, 5, 8, 16]) {
      if (plen > len) continue;
      for (const pos of new Set([0, 1, 3, 4, len - plen, Math.floor((len - plen) / 2)])) {
        if (pos < 0) continue;
        const needle = h.slice(pos, pos + plen);
        searchOnce(h, needle, 'contains hit');
        searchOnce(h, needle.toUpperCase(), 'contains hit upper');
        searchOnce(h, needle.slice(0, -1) + (needle.endsWith('Z') ? 'Y' : 'Z'), 'contains miss tail');
      }
    }
  }
  const longNeedle = 'AbCdEfGh'.repeat(20) + 'Z';
  searchOnce('x'.repeat(10) + longNeedle.toLowerCase() + 'y'.repeat(10), longNeedle, 'contains long needle hit');
  searchOnce('x'.repeat(10) + longNeedle.slice(0, -1).toLowerCase() + 'y'.repeat(10), longNeedle, 'contains long needle miss');
  for (const nlen of [127, 128, 129, 130, 257]) {
    const nt = ('AbCdEfGhIjKlMnOpQrStUvWxYz012345'.repeat(9)).slice(0, nlen);
    searchOnce('q'.repeat(5) + nt.toLowerCase() + 'q'.repeat(5), nt, `contains needle ${nlen} hit`);
    searchOnce('q'.repeat(5) + nt.slice(0, -1).toLowerCase() + 'q'.repeat(5), nt, `contains needle ${nlen} miss`);
  }
  const nonAsciiHay = 'αβγδεζηθικλμνξοπρστυφχψωÄÖÜäöüЯЯяя日本語😀😀'.repeat(3);
  for (const needle of ['Ω', 'ω', 'Ψ', 'Ä', 'ä', 'Ö', 'Ü', 'Я', 'я', '日本', '😀', '\uD83D', 'εζη', 'Üäö', 'not-there']) {
    searchOnce(nonAsciiHay, needle, 'contains nonASCII');
  }
  for (let i = 0; i < 2500; i++) {
    const hay = randText(80, textChunks), needle = randText(8, textChunks);
    searchOnce(hay, needle, 'contains varied');
    if (hay.length >= 8) {
      const at = ri(hay.length - 3);
      const sub = hay.slice(at, at + 1 + ri(Math.min(5, hay.length - at)));
      searchOnce(hay, sub, 'contains substring');
    }
  }
  // JS toLowerCase expansion and context rules in contains/compare/list search.
  check(rt.e.rt_contains(enc('İstanbul'), enc('i')) === 1, 'contains İstanbul / i', '');
  check(rt.e.rt_contains(enc('İstanbul'), enc('i\u0307')) === 1, 'contains İstanbul / i+dot', '');
  check(rt.e.rt_contains(enc('İ'), enc('i')) === 1, 'contains İ / i', '');
  check(rt.e.rt_contains(enc('İ'), enc('İ')) === 1, 'contains İ / İ', '');
  check(rt.e.rt_contains(enc('i'), enc('İ')) === 0, 'contains i / İ', '');
  check(rt.e.rt_contains(enc('İ'), enc('i\u0307')) === 1, 'contains İ / i+dot', '');
  check(rt.e.rt_contains(enc('i\u0307'), enc('İ')) === 1, 'contains i+dot / İ', '');
  check(rt.e.rt_contains(enc('ΟΔΟΣ'), enc('ς')) === 1, 'contains ΟΔΟΣ / ς', '');
  check(rt.e.rt_contains(enc('ΟΔΟΣ'), enc('σ')) === 0, 'contains ΟΔΟΣ / σ', '');
  check(rt.e.rt_contains(enc('ΟΔΟΣ'), enc('οδος')) === 1, 'contains ΟΔΟΣ / οδος', '');
  check(rt.e.rt_eq(enc('ΟΔΟΣ'), enc('οδος')) === 1 && rt.e.rt_eq(enc('ΟΔΟΣ'), enc('οδοσ')) === 0, 'eq final sigma', '');
  check(rt.e.rt_eq(enc('ΣΑΣ'), enc('σας')) === 1 && rt.e.rt_eq(enc('ΣΑΣ'), enc('σασ')) === 0, 'eq ΣΑΣ', '');
  check(rt.e.rt_lt(enc('ΣΑΣ'), enc('σασ')) === 1 && rt.e.rt_gt(enc('ΣΑΣ'), enc('σας')) === 0, 'order ΣΑΣ', '');
  check(rt.e.rt_eq(enc('İ'), enc('i')) === 0 && rt.e.rt_eq(enc('İ'), enc('i\u0307')) === 1, 'eq İ', '');
  check(rt.e.rt_lt(enc('İ'), enc('i')) === 0 && rt.e.rt_gt(enc('İ'), enc('i')) === 1, 'order İ / i', '');
  check(rt.e.rt_lt(enc('İ'), enc('j')) === 1 && rt.e.rt_gt(enc('İ'), enc('h')) === 1, 'order İ / j,h', '');
  check(rt.e.rt_eq(enc('\uD801\uDC00'), enc('\uD801\uDC28')) === 1, 'eq astral case', '');
  check(rt.e.rt_contains(enc('\uD801\uDC00'), enc('\uD801\uDC28')) === 1, 'contains astral case', '');
  check(rt.e.rt_contains(enc('😀x'), enc('😀')) === 1, 'contains surrogate pair', '');
  check(rt.e.rt_contains(enc('😀x'), enc('\uD83D')) === 1, 'contains high surrogate unit', '');
  check(rt.e.rt_contains(enc('😀x'), enc('\uDE00')) === 1, 'contains low surrogate unit', '');
  // High header flags (including the 0x4000 undefined marker used by parity fixes)
  // stay set through numeric parsing, comparisons, contains and canonicalization.
  const marked = enc(' 5 ');
  let mp = rt.ptr(marked);
  rt.u32[(mp + 4) / 4] = (rt.u32[(mp + 4) / 4] | 0x4000) >>> 0;
  rt.e.rt_num(marked); rt.e.rt_eq(marked, f64bits(5)); rt.e.rt_contains(marked, enc('5')); rt.e.rt_canon(marked);
  check((rt.u32[(rt.ptr(marked) + 4) / 4] & 0x4000) !== 0, 'header high flag kept', '');
  // join5 keeps nested join append behaviour when a leaf is long or a shared buffer.
  const longLeaf = rt.enc('L'.repeat(100));
  for (const args of [
    [longLeaf, 'a', ' ', '', ''],
    ['a', ' ', longLeaf, '', ''],
    ['a', '', '', longLeaf, 'b'],
    ['', '', '', '', longLeaf],
    ['', longLeaf, '', '', '']
  ]) {
    const vals = args.map(x => x === longLeaf ? x : enc(x));
    const got = rt.readstr(rt.e.rt_join5(...vals));
    const want = args.map(x => x === longLeaf ? 'L'.repeat(100) : x).join('');
    check(got === want, 'join5 long leaf order', `${args.map(x => x === longLeaf ? 'LONG' : x).join('|')}`);
  }
  // JS trim whitespace around numbers in every comparison direction.
  for (const s of ['\u00a05', '\u30005', '\ufeff5', '\u3000 5 \u00a0', '\u00a0+5', '\u16805', '\u20005', '\u200a5', '\u20285', '\u20295', '\u202f5', '\u205f5']) {
    check(rt.e.rt_eq(enc(s), f64bits(5)) === 1 && rt.e.rt_gt(enc(s), f64bits(4)) === 1 && rt.e.rt_lt(enc(s), f64bits(6)) === 1, 'trim space compare', JSON.stringify(s));
    check(rt.e.rt_num(enc(s)) === 5 && rt.e.rt_num_nan(enc(s)) === 5, 'trim space number', JSON.stringify(s));
  }
  for (const s of ['\u00a0', '\u3000', '\ufeff', '\u2003']) {
    check(rt.e.rt_eq(enc(s), f64bits(0)) === 0 && rt.e.rt_gt(enc(s), f64bits(0)) === 1 && rt.e.rt_lt(enc(s), f64bits(0)) === 0, 'whitespace only compare', JSON.stringify(s));
  }
  // List search uses the same JS lower-casing.
  const searchList = rt.e.rt_alloc(16);
  rt.u32[(searchList + 12) / 4] = 1;
  const listVals = ['É', 'ΣΑΣ', 'İ', 'x', 'é', 'σας', 'i\u0307', 'ΟΔΟΣ'];
  for (const v of listVals) rt.e.rt_list_push(searchList, enc(v));
  for (const item of ['é', 'É', 'σας', 'σασ', 'i\u0307', 'i', 'İ', 'οδος', 'οδοσ', 'not']) {
    const at = oracleListFind(listVals, item) + 1;
    const got = rt.e.rt_list_find(searchList, enc(item));
    check(got === at, 'list find lower', `${JSON.stringify(item)} got ${got} want ${at}`);
    check(rt.e.rt_list_has(searchList, enc(item)) === (at ? 1 : 0), 'list has lower', JSON.stringify(item));
  }

  const letterOf = (idx, v) => {
    const x = idx - 1, s = String(v);
    if (x < 0 || x >= s.length) return '';
    return s.charAt(x);
  };
  // Compiled TurboWarp casts a non-constant letter index with `| 0` (NUMBER_INDEX).
  const toIndex32 = x => Number.isFinite(x) ? (Math.trunc(x) | 0) : 0;
  const letterVals = ['', 'abc', 'ABC', 'AbC', '0', '09', '\t', ' \t', 'a\tb', 'ÄÖÜ', 'äöü', 'Ωσς', 'ΟΣ', 'İ', 'İstanbul', 'Привет', '日本語', '😀x', 'a'.repeat(64) + 'Z', 'A'.repeat(65), 0, -0, 5, -1, 1.5, 1e21, NaN, Infinity, true, false];
  const letterIdxs = [NaN, -Infinity, -1, -0, 0, 0.5, 1, 1.5, 2, 2.5, 3, 4, 10, 64, 65, 66, Infinity];
  const letterUnits = [32, 33, 48, 49, 57, 65, 97, 104, 105, 106, 122, 233, 228, 0x3c9, 0x44f, 0x65e5, 0xd83d, 0xde00, 0xffff];
  for (const v of letterVals) {
    const ev = enc(v);
    for (const idx of letterIdxs) {
      const letter = letterOf(idx, v);
      const comparedLetter = letterOf(toIndex32(idx), v);
      for (const unit0 of letterUnits) {
        // one_char gives the runtime the lower-case ASCII code of the constant.
        const unit = unit0 >= 65 && unit0 <= 90 ? unit0 + 32 : unit0;
        const ch = String.fromCharCode(unit);
        for (const op of [0, 1, 2]) {
          const want = op === 0 ? oracleEq(comparedLetter, ch) : op === 1 ? oracleLt(comparedLetter, ch) : oracleGt(comparedLetter, ch);
          const got = rt.e.rt_letter_cmp(idx, ev, unit, op);
          check(got === (want ? 1 : 0), 'letter_cmp', `${JSON.stringify(v)} idx ${idx} unit ${unit} op ${op} got ${got} want ${want}`);
        }
        check(rt.e.rt_letter_is(idx, ev, unit) === (oracleEq(comparedLetter, ch) ? 1 : 0), 'letter_is', `${JSON.stringify(v)} idx ${idx} unit ${unit}`);
      }
      check(rt.readstr(rt.e.rt_letter(idx, ev)) === letter, 'letter edge', `${JSON.stringify(v)} idx ${idx}`);
    }
  }
  // A tab is Scratch's numeric zero, so it equals the character "0" and is not ordered.
  const tab = enc('\t');
  check(rt.e.rt_letter_cmp(1, tab, 48, 0) === 1 && rt.e.rt_letter_is(1, tab, 48) === 1, 'letter tab = 0', '');
  check(rt.e.rt_letter_cmp(1, tab, 48, 1) === 0 && rt.e.rt_letter_cmp(1, tab, 48, 2) === 0, 'letter tab order 0', '');
  check(rt.e.rt_letter_cmp(1, tab, 49, 1) === 1, 'letter tab < 1', '');
  check(rt.e.rt_letter_cmp(9, enc('abc'), 97, 1) === 1, 'letter absent < a', '');
  check(rt.e.rt_letter_cmp(9, enc('abc'), 97, 0) === 0, 'letter absent = a', '');
  // The cached comparison state must survive interleaved operations on the same texts.
  const ws = enc('   '), empty = enc(''), zero = enc('0'), n32 = enc(' 32 ');
  for (let repeat = 0; repeat < 3; repeat++) {
    check(rt.e.rt_eq(ws, empty) === 0 && rt.e.rt_lt(ws, zero) === 1 && rt.e.rt_gt(zero, ws) === 1, 'compare whitespace zero cache', '');
    check(rt.e.rt_eq(n32, f64bits(32)) === 1 && rt.e.rt_lt(n32, f64bits(33)) === 1, 'compare numeric cache', '');
    check(rt.e.rt_eq(ws, ws) === 1 && rt.e.rt_lt(ws, ws) === 0 && rt.e.rt_gt(ws, ws) === 0, 'compare same address', '');
  }
  const canon = enc('42');
  check(rt.e.rt_eq(canon, f64bits(42)) === 1 && rt.e.rt_lt(canon, f64bits(43)) === 1, 'numeric string against number', '');
  check(rt.e.rt_canon(canon) === f64bits(42), 'canon numeric string', '');
  check(rt.e.rt_eq(canon, enc('42')) === 1 && rt.e.rt_lt(enc('41'), canon) === 1, 'compare after canon', '');
});

section('math operators', () => {
  const rt = sharedRT;
  const vals = [0, -0, 1, -1, 30, 45, 90, 180, 270, 360, -90, -270, 0.5, -0.5, 1e10, NaN, Infinity, -Infinity];
  for (let i = 0; i < 15000; i++) vals.push((rnd() - 0.5) * Math.pow(10, ri(10) - 3));
  // Whole numbers of every size, as emulators have them, and some with fractions.
  for (let i = 0; i < 40000; i++) {
    const size = () => { const v = Math.floor(rnd() * 2 ** ri(70)) * choice([1, 1, -1]); return ri(8) ? v : v + choice([0.5, 0.1, 2 ** -30]); };
    const x = ri(4) ? size() : choice([1, -1]) * 2 ** ri(80), m = ri(2) ? size() : choice([1, -1]) * 2 ** ri(66);
    check(sameNum(rt.e.rt_mod(x, m), oracleMod(x, m)), 'mod of whole numbers', `${x},${m} got ${rt.e.rt_mod(x, m)} want ${oracleMod(x, m)}`);
  }
  for (const x of vals) {
    const m = choice([0, -0, 1, -1, 3, -3, 10, NaN, Infinity]);
    check(sameNum(rt.e.rt_mod(x, m), oracleMod(x, m)), 'mod', `${x},${m} got ${rt.e.rt_mod(x, m)} want ${oracleMod(x, m)}`);
    check(sameNum(rt.e.rt_round(x), Math.round(x)), 'round', `${x} got ${rt.e.rt_round(x)} want ${Math.round(x)}`);
    check(sameNum(rt.e.rt_sin(x), parseFloat(Math.sin(Math.PI * x / 180).toFixed(10))), 'sin', `${x} got ${rt.e.rt_sin(x)}`);
    check(sameNum(rt.e.rt_cos(x), parseFloat(Math.cos(Math.PI * x / 180).toFixed(10))), 'cos', `${x} got ${rt.e.rt_cos(x)}`);
    check(sameNum(rt.e.rt_tan(x), oracleTan(x)), 'tan', `${x} got ${rt.e.rt_tan(x)} want ${oracleTan(x)}`);
  }
  // parseFloat(x.toFixed(10)) directly: random doubles of every magnitude plus values
  // sitting on and immediately beside a ten-decimal rounding boundary.
  const fixVals = [0, -0, 1e-11, -1e-11, 0.5e-10, -0.5e-10, 1.5e-10, -1.5e-10, 0.89785858505, -0.89785858505, 1e21, -1e21, 1e-300, 5e-324, Number.MAX_VALUE, NaN, Infinity, -Infinity];
  // Use a private generator so later sections keep the shared deterministic sequence.
  let fs = 1234567;
  const frnd = () => (fs = fs * 16807 % 2147483647) / 2147483647;
  const fri = n => Math.floor(frnd() * n);
  for (let i = 0; i < 60000; i++) {
    const kind = i % 4;
    if (kind === 0) {
      const n = ((frnd() * 2 + 1) * 1e16) | 0;
      const base = (n + 0.5) / 1e10;
      fixVals.push(base, -base, base + 1e-16, base - 1e-16, -base + 1e-16, -base - 1e-16);
    } else if (kind === 1) {
      const x = (frnd() - 0.5) * Math.pow(10, fri(25) - 12);
      fixVals.push(x);
    } else if (kind === 2) {
      fixVals.push((frnd() - 0.5) * 2);
    } else {
      fixVals.push((frnd() - 0.5) * Math.pow(10, fri(600) - 300));
    }
  }
  for (const x of fixVals) {
    const got = rt.e.rt_fix10(x), want = oracleFix10(x);
    check(sameNum(got, want), 'rt_fix10', `${x} got ${got} want ${want}`);
  }
  for (let i = 0; i < 5000; i++) {
    const a = randValue(), b = randValue(), r = rnd();
    const got = rt.e.rt_random(r, rt.enc(a), rt.enc(b));
    const want = oracleRandom(r, a, b);
    check(sameNum(got, want), 'random', `${r},${JSON.stringify(a)},${JSON.stringify(b)} got ${got} want ${want}`);
  }
});

function newList(rt) {
  const l = rt.e.rt_alloc(16);
  rt.u32[(l + 12) / 4] = 1;
  return l;
}
function listValues(rt, l) {
  const len = rt.u32[(l + 4) / 4], data = rt.u32[l / 4], out = [];
  for (let i = 0; i < len; i++) out.push(rt.dec(rt.u64[(data / 8) + i]));
  return out;
}

// Long lists used as queues: deletes and inserts near both ends, growth, copies, and freed memory.
section('list ends', () => {
  const rt = sharedRT, l = newList(rt), model = [];
  let next = 0;
  for (let step = 0; step < 60000; step++) {
    const grow = (step >> 12) % 3 !== 2, op = ri(10);
    const near = () => { const k = 1 + ri(4); return ri(2) ? k : model.length + 1 - k; };
    if (op < (grow ? 6 : 3)) { rt.e.rt_list_push(l, rt.enc(next)); model.push(next++); }
    else if (op < 9) { const i = near(); rt.e.rt_list_delete(l, rt.enc(i)); if (i >= 1 && i <= model.length) model.splice(i - 1, 1); }
    else { const i = near(); rt.e.rt_list_insert(l, rt.enc(i), rt.enc('s' + next)); if (i >= 1 && i <= model.length + 1) model.splice(i - 1, 0, 's' + next); next++; }
    if (step % 251 === 0) {
      if (step % 5 === 0) rt.e.rt_gc_maybe();
      const dst = newList(rt); rt.e.rt_list_copy(dst, l);
      check(JSON.stringify(listValues(rt, l)) === JSON.stringify(model), 'list ends', `step ${step}`);
      check(JSON.stringify(listValues(rt, dst)) === JSON.stringify(model), 'list ends copy', `step ${step}`);
      rt.e.rt_list_drop(dst);
    }
  }
  const pages = rt.e.memory.buffer.byteLength;
  for (let k = 0; k < 300; k++) { const d = newList(rt); for (let i = 0; i < 40000; i++) rt.e.rt_list_push(d, rt.enc(i)); rt.e.rt_list_delete(d, rt.enc(1)); rt.e.rt_list_drop(d); }
  check(rt.e.memory.buffer.byteLength - pages < 8e6, 'dropped lists give memory back', `${pages} to ${rt.e.memory.buffer.byteLength}`);
});

section('lists', () => {
  const rt = sharedRT;
  const l = newList(rt);
  const model = [];
  const idxPool = [-2147483649, -2, -1, 0, 0.5, 1, 1.5, 2, 3, 10, 4294967297, NaN, Infinity, '0', '1', '2', 'last', 'all', 'zzz', '', true, false];
  for (let step = 0; step < 5000; step++) {
    const op = ri(8);
    const idx = choice(idxPool);
    const val = randValue();
    if (op === 0 || model.length === 0) {
      rt.e.rt_list_push(l, rt.enc(val));
      model.push(val);
    } else if (op === 1) {
      rt.e.rt_list_insert(l, rt.enc(idx), rt.enc(val));
      const ii = oracleListIndex(idx, model.length + 1);
      if (ii !== -1) model.splice(ii, 0, val);
    } else if (op === 2) {
      rt.e.rt_list_replace(l, rt.enc(idx), rt.enc(val));
      const ii = oracleListIndex(idx, model.length);
      if (ii !== -1) model[ii] = val;
    } else if (op === 3) {
      rt.e.rt_list_delete(l, rt.enc(idx));
      if (idx === 'all') model.length = 0;
      else {
        const ii = oracleListIndex(idx, model.length);
        if (ii !== -1) model.splice(ii, 1);
      }
    } else if (op === 4) {
      const got = rt.dec(rt.e.rt_list_get(l, rt.enc(idx)));
      const ii = oracleListIndex(idx, model.length) === -1 ? undefined : model[oracleListIndex(idx, model.length)];
      const want = ii === undefined ? '' : ii;
      check(Object.is(got, want) || got === want, 'list get', `${step} idx ${JSON.stringify(idx)} got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
    } else if (op === 5) {
      const got = rt.e.rt_list_find(l, rt.enc(val));
      const want = oracleListFind(model, val) + 1;
      check(got === want, 'list find', `${step} ${JSON.stringify(val)} got ${got} want ${want}; model ${JSON.stringify(model)}`);
      check(rt.e.rt_list_has(l, rt.enc(val)) === (want !== 0 ? 1 : 0), 'list has', `${step}`);
    } else if (op === 6) {
      const got = rt.readstr(rt.e.rt_list_string(l));
      const want = oracleListContents(model);
      check(got === want, 'list string', `${step} got ${JSON.stringify(got)} want ${JSON.stringify(want)} model ${JSON.stringify(model)}`);
    } else {
      const dst = newList(rt);
      rt.e.rt_list_copy(dst, l);
      check(JSON.stringify(listValues(rt, dst)) === JSON.stringify(model), 'list copy', `step ${step}`);
    }
    if (step % 17 === 0) {
      const got = listValues(rt, l);
      check(JSON.stringify(got) === JSON.stringify(model), 'list model', `step ${step} got ${JSON.stringify(got)} want ${JSON.stringify(model)}`);
    }
  }

  // Deterministic ALLNUM edge cases, especially +/-0 numeric equality.
  const zl = newList(rt);
  rt.e.rt_list_push(zl, rt.enc(-0));
  rt.e.rt_list_push(zl, rt.enc(1));
  check(rt.e.rt_list_find(zl, rt.enc(0)) === 1, 'ALLNUM +/-0 find', `got ${rt.e.rt_list_find(zl, rt.enc(0))}`);
  rt.e.rt_list_clear(zl);
  rt.e.rt_list_push(zl, rt.enc(2.5));
  rt.e.rt_list_push(zl, rt.enc(-0));
  check(rt.e.rt_list_find(zl, rt.enc(0)) === 2, 'ALLNUM +/-0 find second', `got ${rt.e.rt_list_find(zl, rt.enc(0))}`);
});

section('list comparison details', () => {
  const rt = sharedRT;
  // Values where TurboWarp's compiled listFind differs from plain equality.
  const pool = [0, -0, 1, -1, 1e21, Infinity, -Infinity, NaN, true, false, '', ' ', '\t', '0', '-0', '0.0', '00', '1', '1.0', '01', ' 1 ', '1e3', '0x10', 'NaN', 'nan', 'Infinity', 'infinity', 'INFINITY', '-Infinity', '-infinity', 'true', 'TRUE', 'false', 'FALSE', 'abc', 'ABC'];
  const l = newList(rt), model = [];
  for (const v of pool) { rt.e.rt_list_push(l, rt.enc(v)); model.push(v); }
  for (const item of pool) {
    const want = oracleListFind(model, item) + 1;
    check(rt.e.rt_list_find(l, rt.enc(item)) === want, 'list find comparison', `${JSON.stringify(item)} want ${want} got ${rt.e.rt_list_find(l, rt.enc(item))}`);
    check(rt.e.rt_list_has(l, rt.enc(item)) === (want !== 0 ? 1 : 0), 'list has comparison', `${JSON.stringify(item)} want ${want}`);
  }
  // ALLNUM SIMD widths and the lanes around them.
  for (const n of [1, 2, 3, 7, 8, 9, 15, 16, 17, 63, 64, 65, 130]) {
    const q = newList(rt);
    for (let i = 0; i < n; i++) rt.e.rt_list_push(q, f64bits(n - i + 0.5));
    check((rt.u32[(q + 12) / 4] & 1) === 1, 'ALLNUM stays set', `n ${n}`);
    for (const k of [0, 1, 2, 3, 7, 8, 9, n >> 1, n - 1]) {
      if (k < 0 || k >= n) continue;
      check(rt.e.rt_list_find(q, f64bits(n - k + 0.5)) === k + 1, 'ALLNUM find lanes', `n ${n} k ${k}`);
      check(rt.e.rt_list_has(q, f64bits(n - k + 0.5)) === 1, 'ALLNUM has lanes', `n ${n} k ${k}`);
    }
    check(rt.e.rt_list_find(q, f64bits(-0.25)) === 0, 'ALLNUM find absent', `n ${n}`);
    // A NaN or a string drops ALLNUM and still uses the exact rules.
    rt.e.rt_list_push(q, rt.enc('x'));
    check((rt.u32[(q + 12) / 4] & 1) === 0, 'ALLNUM cleared by string', `n ${n}`);
    rt.e.rt_list_replace(q, rt.enc(n + 1), rt.enc(NaN));
    check(rt.e.rt_list_find(q, rt.enc(NaN)) === n + 1, 'find NaN added after ALLNUM', `n ${n}`);
    rt.e.rt_list_clear(q);
    check(rt.u32[(q + 4) / 4] === 0 && (rt.u32[(q + 12) / 4] & 1) === 1, 'clear resets length and ALLNUM', `n ${n}`);
    rt.e.rt_list_push(q, f64bits(n + 0.25));
    check(rt.e.rt_list_find(q, f64bits(n + 0.25)) === 1, 'find after clear', `n ${n}`);
  }
  // List contents: numbers count as one-unit text when they print one unit, like compiled TurboWarp.
  const strCases = [
    [1, 2, 3], [0, -0, 9], [-1, 10, 100, 1.5], [true, false, '', ' ', 'a', 'b'],
    ['a', 'b', 1, 2], ['ab', '', 'x'], [Infinity, -Infinity, NaN],
    Array.from({length: 300}, (_, i) => i % 5 === 0 ? 'long text ' + i : i * 1e-7),
    Array.from({length: 5000}, (_, i) => i % 2 ? 'x' : i - 2500),
  ];
  for (const list of strCases) {
    const q = newList(rt);
    for (const v of list) rt.e.rt_list_push(q, rt.enc(v));
    const got = rt.readstr(rt.e.rt_list_string(q));
    const want = oracleListContents(list);
    check(got === want, 'list contents cases', `len ${list.length} got ${got.slice(0, 40)} want ${want.slice(0, 40)}`);
    rt.e.rt_list_drop(q);
  }
});

section('list limits and wide indexes', () => {
  const rt = sharedRT;
  const IO_LIST_LIMIT = (IO + 104) >> 2;
  const setLimit = n => { rt.u32[IO_LIST_LIMIT] = n; };
  const values = l => listValues(rt, l);

  // Scratch cast.toListIndex: Math.floor(Number(index)), never wrapped to 32 bits.
  for (const limitWord of [0xffffffff]) {
    setLimit(limitWord);
    const l = newList(rt);
    for (const v of ['a', 'b', 'c']) rt.e.rt_list_push(l, rt.enc(v));
    const gets = [[0.9, ''], [1, 'a'], [1.9, 'a'], [3.9, 'c'], [4, ''], [4294967297, ''], [4294967298, ''], [-1, ''], [NaN, ''], [Infinity, ''], [' 2 ', 'b'], ['1.9', 'a'], ['last', 'c'], ['all', '']];
    for (const [idx, want] of gets) {
      const got = rt.dec(rt.e.rt_list_get(l, rt.enc(idx)));
      check(got === want, 'list wide get', `${JSON.stringify(idx)} got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
    }
    for (const idx of [4294967297, 4294967298, -1, 0, 0.9, NaN, Infinity, 4, 4.5, 'zz']) {
      rt.e.rt_list_replace(l, rt.enc(idx), rt.enc('z'));
      rt.e.rt_list_insert(l, rt.enc(idx), rt.enc('z'));
      rt.e.rt_list_delete(l, rt.enc(idx));
    }
    check(JSON.stringify(values(l)) === JSON.stringify(['a', 'b', 'c']), 'list wide writes ignore invalid indexes', JSON.stringify(values(l)));
    rt.e.rt_list_insert(l, rt.enc(4), rt.enc('d'));
    check(JSON.stringify(values(l)) === JSON.stringify(['a', 'b', 'c', 'd']), 'insert at length + 1 appends', JSON.stringify(values(l)));
    rt.e.rt_list_drop(l);
  }

  // The 200000-item limit matches scratch-vm addToList / insertAtList.
  setLimit(200000);
  const q = newList(rt);
  const a = rt.enc('a');
  for (let i = 0; i < 200000; i++) rt.e.rt_list_push(q, a);
  check(rt.u32[(q + 4) / 4] === 200000, 'list limit fills to 200000', String(rt.u32[(q + 4) / 4]));
  rt.e.rt_list_push(q, rt.enc('z'));
  check(rt.u32[(q + 4) / 4] === 200000, 'add to a full list does nothing (length)', String(rt.u32[(q + 4) / 4]));
  check(rt.dec(rt.e.rt_list_get(q, rt.enc('last'))) === 'a', 'add to a full list does nothing (last)', rt.dec(rt.e.rt_list_get(q, rt.enc('last'))));
  check(rt.e.rt_list_has(q, rt.enc('z')) === 0, 'add to a full list does nothing (has z)', '');
  rt.e.rt_list_insert(q, rt.enc(1), rt.enc('b'));
  check(rt.u32[(q + 4) / 4] === 200000, 'insert at 1 into a full list keeps length', String(rt.u32[(q + 4) / 4]));
  check(rt.dec(rt.e.rt_list_get(q, rt.enc(1))) === 'b', 'insert at 1 into a full list puts b first', rt.dec(rt.e.rt_list_get(q, rt.enc(1))));
  rt.e.rt_list_insert(q, rt.enc('last'), rt.enc('z'));
  check(rt.dec(rt.e.rt_list_get(q, rt.enc('last'))) === 'a', 'insert at last (200001) into a full list does nothing', rt.dec(rt.e.rt_list_get(q, rt.enc('last'))));
  rt.e.rt_list_insert(q, rt.enc(200000), rt.enc('c'));
  check(rt.dec(rt.e.rt_list_get(q, rt.enc(200000))) === 'c', 'insert at 200000 into a full list replaces the last item', rt.dec(rt.e.rt_list_get(q, rt.enc('last'))));
  check(rt.u32[(q + 4) / 4] === 200000, 'insert at 200000 into a full list keeps length', String(rt.u32[(q + 4) / 4]));
  rt.e.rt_list_replace(q, rt.enc(200000), rt.enc('y'));
  check(rt.dec(rt.e.rt_list_get(q, rt.enc(200000))) === 'y' && rt.e.rt_list_find(q, rt.enc('y')) === 200000, 'replace and find still work on a full list', '');
  rt.e.rt_list_delete(q, rt.enc(1));
  check(rt.u32[(q + 4) / 4] === 199999, 'delete frees a slot below the limit', String(rt.u32[(q + 4) / 4]));
  rt.e.rt_list_push(q, rt.enc('z'));
  check(rt.u32[(q + 4) / 4] === 200000 && rt.dec(rt.e.rt_list_get(q, rt.enc(200000))) === 'z', 'add works again after deleting one item', '');

  // miscLimits: false removes the limit live and keeps the current contents.
  setLimit(0xffffffff);
  rt.e.rt_list_push(q, rt.enc('w'));
  check(rt.u32[(q + 4) / 4] === 200001, 'removing the list limit lets add grow past 200000', String(rt.u32[(q + 4) / 4]));
  setLimit(200000);
  rt.e.rt_list_push(q, rt.enc('v'));
  check(rt.u32[(q + 4) / 4] === 200001, 'an over-full loaded list is not truncated and add stops', String(rt.u32[(q + 4) / 4]));
  rt.e.rt_list_insert(q, rt.enc(200001), rt.enc('n'));
  check(rt.u32[(q + 4) / 4] === 200001 && rt.dec(rt.e.rt_list_get(q, rt.enc(200001))) === 'w', 'insert above the limit index does nothing even on an over-full list', rt.dec(rt.e.rt_list_get(q, rt.enc(200001))));
  rt.e.rt_list_insert(q, rt.enc(200000), rt.enc('n'));
  check(rt.u32[(q + 4) / 4] === 200001 && rt.dec(rt.e.rt_list_get(q, rt.enc(200000))) === 'n' && rt.dec(rt.e.rt_list_get(q, rt.enc('last'))) === 'z', 'insert at 200000 on an over-full list inserts and drops the old last item', rt.dec(rt.e.rt_list_get(q, rt.enc('last'))));
  rt.e.rt_list_clear(q);
  rt.e.rt_list_push(q, rt.enc('ok'));
  check(JSON.stringify(values(q)) === JSON.stringify(['ok']), 'clear then add works under the limit', JSON.stringify(values(q)));
  rt.e.rt_list_drop(q);
  setLimit(0xffffffff);
});

section('targets motion costumes', () => {
  const rt = sharedRT;
  rt.metrics([[100, 80, 50, 40], [30, 20, 15, 10], [10, 200, 5, 100]]);
  rt.f64v[(IO + 32) / 8] = 480;
  rt.f64v[(IO + 40) / 8] = 360;
  rt.u32[(IO + 48) / 4] = 1;
  const T = rt.target();
  rt.u32[(T + 188) / 4] = 0;
  rt.u32[(T + 192) / 4] = 3;

  function readTarget() {
    return {
      x: rt.f64v[T / 8], y: rt.f64v[(T + 8) / 8], direction: rt.f64v[(T + 16) / 8], size: rt.f64v[(T + 24) / 8],
      rotationStyle: rt.u32[(T + 108) / 4], width: 100, height: 80, cx: 50, cy: 40
    };
  }
  function setRaw(x, y, dir = 90, size = 100, style = 0) {
    rt.f64v[T / 8] = x; rt.f64v[(T + 8) / 8] = y; rt.f64v[(T + 16) / 8] = dir; rt.f64v[(T + 24) / 8] = size; rt.u32[(T + 108) / 4] = style;
    rt.u32[(T + 200) / 4] = 0;
  }

  // A visible sprite that changed asks for a redraw even if it hides before the host looks.
  for (const [visible, moves, wanted] of [[1, true, 1], [1, false, 0], [0, true, 0]]) {
    setRaw(0, 0);
    rt.u32[(T + 100) / 4] = visible;
    rt.u32[(T + 196) / 4] = 0;
    rt.u32[(IO + 20) / 4] = 0;
    if (moves) rt.e.rt_goto(T, 5, 5);
    rt.e.rt_show(T, 0);
    check(rt.u32[(IO + 20) / 4] === wanted, 'hide after a change asks for a redraw', `visible ${visible} moves ${moves}`);
  }
  rt.e.rt_show(T, 1);
  rt.u32[(IO + 20) / 4] = 0;

  for (const d of [-720, -541, -540, -539, -181, -180, -179, -90, 0, 90, 179, 180, 181, 359, 360, 540, 541, 720, NaN, Infinity]) {
    setRaw(0, 0, 90);
    const before = 90;
    rt.e.rt_dir(T, d);
    const want = Number.isFinite(d) ? wrapClamp(d, -179, 180) : before;
    check(closeish(rt.f64v[(T + 16) / 8], want, 1e-12), 'direction wrap', `${d} got ${rt.f64v[(T + 16) / 8]} want ${want}`);
  }

  for (let i = 0; i < 1000; i++) {
    const x0 = (rnd() - 0.5) * 700, y0 = (rnd() - 0.5) * 500;
    const dir = (rnd() - 0.5) * 500, size = 20 + rnd() * 200, style = ri(3);
    setRaw(x0, y0, dir, size, style);
    const tx = (rnd() - 0.5) * 800, ty = (rnd() - 0.5) * 600;
    const model = readTarget();
    const [wx, wy] = fenceOracle(model, tx, ty);
    rt.e.rt_goto(T, tx, ty);
    check(closeish(rt.f64v[T / 8], wx) && closeish(rt.f64v[(T + 8) / 8], wy), 'fenced goto', `case ${i} ${x0},${y0}->${tx},${ty} dir ${dir} size ${size} style ${style} got ${rt.f64v[T / 8]},${rt.f64v[(T + 8) / 8]} want ${wx},${wy}`);

    setRaw(x0, y0, dir, size, style);
    const steps = (rnd() - 0.5) * 500;
    const radians = (90 - dir) * Math.PI / 180;
    const mx = x0 + steps * Math.cos(radians), my = y0 + steps * Math.sin(radians);
    const [fx, fy] = fenceOracle(model, mx, my);
    rt.e.rt_move(T, steps, Math.cos(radians), Math.sin(radians));
    check(closeish(rt.f64v[T / 8], fx) && closeish(rt.f64v[(T + 8) / 8], fy), 'move', `case ${i} got ${rt.f64v[T / 8]},${rt.f64v[(T + 8) / 8]} want ${fx},${fy}`);
  }

  for (let i = 0; i < 250; i++) {
    const x0 = (rnd() - 0.5) * 700, y0 = (rnd() - 0.5) * 500;
    const dir = (rnd() - 0.5) * 500, size = 20 + rnd() * 200, style = ri(3);
    setRaw(x0, y0, dir, size, style);
    // Prime the cache exactly as the runtime does before rt_bounce.
    rt.e.rt_goto(T, x0, y0);
    const model = readTarget();
    const want = bounceOracle(model);
    rt.e.rt_bounce(T);
    check(closeish(rt.f64v[(T + 16) / 8], want.direction) && closeish(rt.f64v[T / 8], want.x) && closeish(rt.f64v[(T + 8) / 8], want.y), 'bounce', `case ${i} got dxy ${rt.f64v[(T + 16) / 8]},${rt.f64v[T / 8]},${rt.f64v[(T + 8) / 8]} want ${want.direction},${want.x},${want.y}`);
  }

  // While a sprite is dragged, script motion is refused and forced drag writes go through,
  // like scratch-vm setXY's `if (this.dragging && !force) return`. Bit 1 of the draggable word
  // is the drag state shared with the host.
  {
    setRaw(3, 4, 90, 100, 0);
    rt.e.rt_goto(T, 3, 4);
    rt.u32[(T + 104) / 4] = 1 | 2;
    rt.e.rt_goto(T, 50, 60);
    check(rt.f64v[T / 8] === 3 && rt.f64v[(T + 8) / 8] === 4, 'drag blocks goto', `got ${rt.f64v[T / 8]},${rt.f64v[(T + 8) / 8]}`);
    rt.e.rt_move(T, 10, 1, 0);
    check(rt.f64v[T / 8] === 3 && rt.f64v[(T + 8) / 8] === 4, 'drag blocks move', `got ${rt.f64v[T / 8]},${rt.f64v[(T + 8) / 8]}`);
    rt.e.rt_set_x(T, 90);
    rt.e.rt_set_y(T, 80);
    check(rt.f64v[T / 8] === 3 && rt.f64v[(T + 8) / 8] === 4, 'drag blocks set xy', `got ${rt.f64v[T / 8]},${rt.f64v[(T + 8) / 8]}`);
    rt.e.rt_goto_forced(T, 50, 60);
    check(rt.f64v[T / 8] === 50 && rt.f64v[(T + 8) / 8] === 60, 'forced drag write', `got ${rt.f64v[T / 8]},${rt.f64v[(T + 8) / 8]}`);
    rt.u32[(T + 104) / 4] = 1;
    rt.e.rt_goto(T, 7, 8);
    check(rt.f64v[T / 8] === 7 && rt.f64v[(T + 8) / 8] === 8, 'motion resumes after drag', `got ${rt.f64v[T / 8]},${rt.f64v[(T + 8) / 8]}`);
    setRaw(0, 0, 90);
    rt.e.rt_goto(T, 0, 0);
  }

  // Costume lookup: exact names first, then special strings, then numeric conversion.
  const names = [rt.enc('shirt'), rt.enc('2'), rt.enc('costume3')];
  const namebuf = rt.e.rt_alloc(24);
  for (let i = 0; i < 3; i++) rt.u64[namebuf / 8 + i] = BigInt.asUintN(64, names[i]);
  rt.e.rt_costume_names(0, 3, namebuf);
  const costumeCases = [[1, 0], [2.9, 0], [0, 2], [-1, 1], ['shirt', 0], ['2', 1], ['costume3', 2], ['next costume', 1], ['previous costume', 2], ['3', 2], [' ', 2], ['zzz', 2]];
  for (const [input, unused] of costumeCases) {
    rt.u32[(T + 96) / 4] = 0;
    rt.e.rt_costume(T, rt.enc(input));
    const got = rt.u32[(T + 96) / 4];
    let want;
    if (typeof input === 'number') want = ((Math.round(input - 1) % 3) + 3) % 3;
    else if (input === 'shirt') want = 0;
    else if (input === '2') want = 1;
    else if (input === 'costume3') want = 2;
    else if (input === 'next costume') want = 1;
    else if (input === 'previous costume') want = 2;
    else if (Number.isFinite(Number(input)) && input.trim().length !== 0) want = ((Math.round(Number(input) - 1) % 3) + 3) % 3;
    else want = 0;
    check(got === want, 'costume', `${JSON.stringify(input)} got ${got} want ${want}`);
  }
  // A numeric NaN/Infinity is still an index: setCostume turns !index into 0 (costume #1).
  for (const input of [NaN, Infinity, -Infinity]) {
    rt.u32[(T + 96) / 4] = 1;
    rt.e.rt_costume(T, rt.enc(input));
    check(rt.u32[(T + 96) / 4] === 0, 'costume non-finite number index', `${input} got ${rt.u32[(T + 96) / 4]} want 0`);
  }
});

section('undefined', () => {
  const rt = sharedRT;
  const STR_UNDEF = 0x4000;
  const u = rt.e.rt_undefined();
  check(rt.dec(u) === 'undefined', 'undefined text', rt.dec(u));
  check(rt.e.rt_bool(u) === 0, 'undefined is false in a boolean slot', String(rt.e.rt_bool(u)));
  check(rt.e.rt_bool(rt.enc('undefined')) === 1, 'string "undefined" is true in a boolean slot', '');
  check(rt.e.rt_num(u) === 0, 'undefined casts to 0 in numbers', String(rt.e.rt_num(u)));
  check(rt.e.rt_eq(u, rt.enc('UNDEFINED')) === 1, 'undefined compares as its text', '');
  check(rt.readstr(rt.e.rt_join(rt.enc('a'), u)) === 'aundefined', 'undefined joins as its text', '');
  // A marked string keeps its marker when the number cache or canonicalisation rewrites flags.
  const numMarked = rt.enc('undefined');
  const numMarkedPtr = rt.ptr(numMarked);
  rt.u32[(numMarkedPtr + 4) / 4] |= STR_UNDEF;
  check(rt.e.rt_num(numMarked) === 0, 'marked string numeric read', '');
  check((rt.u32[(numMarkedPtr + 4) / 4] & STR_UNDEF) !== 0 && rt.e.rt_bool(numMarked) === 0, 'string_num keeps the undefined mark', '');
  const canonMarked = rt.enc(' 5');
  const canonMarkedPtr = rt.ptr(canonMarked);
  rt.u32[(canonMarkedPtr + 4) / 4] |= STR_UNDEF;
  rt.e.rt_canon(canonMarked);
  check((rt.u32[(canonMarkedPtr + 4) / 4] & STR_UNDEF) !== 0 && rt.e.rt_bool(canonMarked) === 0 && rt.readstr(canonMarked) === ' 5', 'rt_canon keeps the undefined mark', '');
  // GC moves a marked string, so the copy in the new space must keep the marker too.
  const gcMarked = rt.enc('undefined-gc');
  const gcMarkedPtr = rt.ptr(gcMarked);
  rt.u32[(gcMarkedPtr + 4) / 4] |= STR_UNDEF;
  const root = rt.e.rt_alloc(8);
  rt.u64[root / 8] = BigInt.asUintN(64, gcMarked);
  rt.e.rt_root_add(root, 8);
  rt.enc('pressure');
  rt.u64[(CTRL + 104) / 8] = 0n;
  rt.e.rt_gc_maybe();
  const moved = rt.u64[root / 8];
  const movedPtr = rt.ptr(moved);
  check(movedPtr !== gcMarkedPtr, 'marked string moved by collection', `${gcMarkedPtr} -> ${movedPtr}`);
  check((rt.u32[(movedPtr + 4) / 4] & STR_UNDEF) !== 0 && rt.e.rt_bool(moved) === 0 && rt.readstr(moved) === 'undefined-gc', 'GC copy keeps the undefined mark', '');
  rt.e.rt_root_remove(root);
  rt.e.rt_gc_maybe();
  const again = rt.e.rt_undefined();
  check(rt.dec(again) === 'undefined' && rt.e.rt_bool(again) === 0, 'undefined survives collection', '');
});

// The collector passes over eight numbers at a time, and marks a list that holds no text any more.
section('collection of long lists', () => {
  const rt = new RT();
  const l = rt.e.rt_alloc(16), push = v => rt.e.rt_list_push(l, v), num = x => { const f = new DataView(new ArrayBuffer(8)); f.setFloat64(0, x); return f.getBigUint64(0); };
  for (const [k, v] of [[0, 0], [1, 0], [2, 0], [3, 1]]) rt.u32[l / 4 + k] = v;
  rt.e.rt_list_root(l);
  const collect = () => { rt.enc('pressure'); rt.u64[(CTRL + 104) / 8] = 0n; rt.e.rt_gc_maybe(); };
  const at = i => rt.u64[rt.u32[l / 4] / 8 + i], numbers = () => rt.u32[l / 4 + 3] & 1;
  for (let lane = 0; lane < 29; lane++) {
    rt.e.rt_list_clear(l);
    for (let i = 0; i < 29; i++) push(i === lane ? rt.enc('text ' + lane) : num([1.5, Infinity, -Infinity, -0][i % 4]));
    const before = at(lane);
    collect();
    check(at(lane) !== before && rt.dec(at(lane)) === 'text ' + lane, 'text among numbers is moved', lane);
    check(numbers() === 0, 'a list with text is not marked', lane);
    rt.u64[rt.u32[l / 4] / 8 + lane] = num(7);
    collect();
    check(numbers() === 1, 'a list left with numbers is marked', lane);
    check(Array.from({length: 29}, (_, i) => at(i) === num(i === lane ? 7 : [1.5, Infinity, -Infinity, -0][i % 4])).every(Boolean), 'numbers stay', lane);
  }
  rt.e.rt_list_clear(l);
  for (let i = 0; i < 16; i++) push(num(1));
  rt.u32[l / 4 + 3] &= ~1;
  rt.u64[rt.u32[l / 4] / 8 + 3] = num(NaN);
  collect();
  check(numbers() === 0, 'a list with NaN is not marked', '');
  rt.e.rt_list_unroot(l);
});

// A costume is chosen, then the sprite goes to two places: only for the second does the runtime work out its box.
section('fence after a new costume', () => {
  // Its own numbers: later sections depend on where the shared ones stand.
  let own = 20261225;
  const rnd = () => (own = own * 48271 % 2147483647) / 2147483647, ri = n => Math.floor(rnd() * n), pick = list => list[ri(list.length)];
  const rt = sharedRT;
  const costumes = Array.from({length: 60}, () => {
    const w = 1 + ri(400), h = 1 + ri(400);
    // Centers far outside the picture too.
    return [w, h, w * (0.5 + (rnd() - 0.5) * pick([0, 0.2, 1, 6])), h * (0.5 + (rnd() - 0.5) * pick([0, 0.2, 1, 6]))];
  });
  rt.metrics(costumes);
  rt.f64v[(IO + 32) / 8] = 480; rt.f64v[(IO + 40) / 8] = 360; rt.u32[(IO + 48) / 4] = 1;
  const T = rt.target();
  rt.u32[(T + 188) / 4] = 0; rt.u32[(T + 192) / 4] = costumes.length;
  let fenced = 0;
  for (let i = 0; i < 40000; i++) {
    const t = {x: ri(400) - 200, y: ri(300) - 150, direction: pick([90, 90, 0, 180, -90, rnd() * 360 - 180]), size: pick([100, 100, 5, 37, 250, 400]), rotationStyle: ri(3)};
    rt.f64v[T / 8] = t.x; rt.f64v[(T + 8) / 8] = t.y; rt.f64v[(T + 16) / 8] = t.direction; rt.f64v[(T + 24) / 8] = t.size; rt.u32[(T + 108) / 4] = t.rotationStyle;
    const k = ri(costumes.length), [width, height, cx, cy] = costumes[k];
    rt.u32[(T + 200) / 4] = 0;
    rt.e.rt_costume_index(T, k);
    for (let step = 0; step < 2; step++) {
      // Half of the time near where the fence begins for this costume, which is far inside when its center is far outside.
      const near = (half, off) => Math.max(-half, Math.min(half, pick([-1, 1]) * (half - Math.hypot(...off) * pick([1, 1, rnd()]) + (rnd() - 0.6) * 40)));
      const off = [(cx - width / 2) * t.size / 100, (cy - height / 2) * t.size / 100], away = half => (rnd() - 0.5) * half * 1.9, along = ri(4);
      const tx = along & 1 ? near(240, off) : away(240), ty = along & 2 ? near(180, off) : away(180);
      const [wx, wy] = fenceOracle({...t, x: rt.f64v[T / 8], y: rt.f64v[(T + 8) / 8], width, height, cx, cy}, tx, ty);
      rt.e.rt_goto(T, tx, ty);
      const gx = rt.f64v[T / 8], gy = rt.f64v[(T + 8) / 8];
      fenced += wx !== tx || wy !== ty;
      // Rounding in single precision may move the fence by one where the box ends on a whole pixel.
      check((wx === tx) === (gx === tx) && (wy === ty) === (gy === ty) && Math.abs(gx - wx) <= 1 && Math.abs(gy - wy) <= 1, 'goto after a costume', `case ${i}.${step} costume ${costumes[k]} ${JSON.stringify(t)} -> ${tx},${ty} got ${gx},${gy} want ${wx},${wy}`);
      if (gx % 1 || gy % 1) { rt.f64v[T / 8] = Math.round(gx); rt.f64v[(T + 8) / 8] = Math.round(gy); }
    }
  }
  check(fenced > 5000, 'the fence was met', String(fenced));
});

section('pen', () => {
  const rt = sharedRT;
  rt.metrics([[100, 80, 50, 40]]);
  const T = rt.target();
  const colors = ['#ff0000', '#00ff80', '#123456', '#abc', '#ABCDEF', '#', '#zzz', '#fffffg', '#12x', '# ff00ff', 0, 1, 0xff0000, 0x123456, -1, 0x7fffffff, 0x80000000, 4294967295, NaN, Infinity, '123456', true];
  for (const c of colors) {
    rt.e.rt_pen_color(T, rt.enc(c));
    const want = penColorModel(c);
    // The HSV fields are brought up to date only when a parameter block needs them.
    const drawn = () => { rt.e.rt_pen_down(T); rt.e.rt_pen_up(T); rt.e.rt_cmd_reset(); };
    drawn();
    const rgba = [0, 1, 2, 3].map(i => rt.f32v[(T + 168) / 4 + i]);
    rt.e.rt_pen_param_change(T, 2, 0);
    drawn();
    check(rgba.every((x, i) => x === rt.f32v[(T + 168) / 4 + i]), 'pen colour same from RGB and HSV', JSON.stringify(c));
    const gotState = {
      color: rt.f64v[(T + 136) / 8], saturation: rt.f64v[(T + 144) / 8], brightness: rt.f64v[(T + 152) / 8], transparency: rt.f64v[(T + 160) / 8]
    };
    check(closeish(gotState.color, want.st.color, 1e-11) && closeish(gotState.saturation, want.st.saturation, 1e-11) && closeish(gotState.brightness, want.st.brightness, 1e-11) && closeish(gotState.transparency, want.st.transparency, 1e-11), 'pen color state', `${JSON.stringify(c)} got ${JSON.stringify(gotState)} want ${JSON.stringify(want.st)}`);
    const gotRgba = [0, 1, 2, 3].map(i => rt.f32v[(T + 168) / 4 + i]);
    for (let i = 0; i < 4; i++) check(Math.abs(gotRgba[i] - f32(want.rgba[i])) < 1e-7, 'pen color rgba', `${JSON.stringify(c)} channel ${i} got ${gotRgba[i]} want ${f32(want.rgba[i])}`);
  }

  for (let i = 0; i < 1000; i++) {
    // Start from a deterministic color state.
    rt.e.rt_pen_param(T, 0, 66.66); rt.e.rt_pen_param(T, 1, 100); rt.e.rt_pen_param(T, 2, 100); rt.e.rt_pen_param(T, 3, 0);
    const st = {color: 66.66, saturation: 100, brightness: 100, transparency: 0};
    for (let step = 0; step < 4; step++) {
      const p = ri(4), v = (rnd() - 0.5) * 300, change = rnd() < 0.5;
      if (change) rt.e.rt_pen_param_change(T, p, v); else rt.e.rt_pen_param(T, p, v);
      const old = p === 0 ? st.color : p === 1 ? st.saturation : p === 2 ? st.brightness : st.transparency;
      const nv = v + (change ? old : 0);
      const val = p === 0 ? wrapClamp(nv, 0, 100) : Math.max(0, Math.min(100, nv));
      if (p === 0) st.color = val; else if (p === 1) st.saturation = val; else if (p === 2) st.brightness = val; else st.transparency = val;
    }
    const want = penRgbaModel(st);
    // The drawing colour is worked out by the next line drawn.
    rt.e.rt_pen_down(T); rt.e.rt_pen_up(T); rt.e.rt_cmd_reset();
    const gotState = [rt.f64v[(T + 136) / 8], rt.f64v[(T + 144) / 8], rt.f64v[(T + 152) / 8], rt.f64v[(T + 160) / 8]];
    const wantState = [st.color, st.saturation, st.brightness, st.transparency];
    for (let j = 0; j < 4; j++) check(closeish(gotState[j], wantState[j], 1e-11), 'pen param state', `case ${i}.${j} got ${gotState[j]} want ${wantState[j]}`);
    const gotRgba = [0, 1, 2, 3].map(j => rt.f32v[(T + 168) / 4 + j]);
    for (let j = 0; j < 4; j++) check(Math.abs(gotRgba[j] - f32(want.rgba[j])) < 1e-7, 'pen param rgba', `case ${i}.${j} got ${gotRgba[j]} want ${f32(want.rgba[j])}`);
  }

  // Lines emitted by pen down/motion have PenSkin's width 1/3 half-pixel offset,
  // premultiplied colors, negated y components, length, and coalesced runs.
  rt.e.rt_cmd_reset();
  rt.f64v[T / 8] = 10; rt.f64v[(T + 8) / 8] = 20;
  rt.e.rt_pen_param(T, 0, 0); rt.e.rt_pen_param(T, 3, 0); rt.e.rt_pen_size(T, 1);
  rt.e.rt_pen_down(T);
  rt.e.rt_goto(T, 20, 30);
  rt.e.rt_pen_up(T);
  const cv = rt.cmdViews();
  check(cv.lineCount === 2 && cv.runCount === 1 && cv.cleared === 0, 'pen command counts', JSON.stringify(cv));
  if (cv.lineCount >= 2) {
    const q = cv.lines;
    const vals = Array.from({length: 10}, (_, i) => rt.f32v[q / 4 + i]);
    // red, diameter 1, zero-length point at (10.5,20.5)
    check(Math.abs(vals[0] - 1) < 1e-6 && Math.abs(vals[4] - 1) < 1e-6 && Math.abs(vals[5]) < 1e-6 && Math.abs(vals[6] - 10.5) < 1e-6 && Math.abs(vals[7] + 20.5) < 1e-6, 'pen point fields', vals.join(','));
    const q2 = cv.lines + 40;
    const v2 = Array.from({length: 10}, (_, i) => rt.f32v[q2 / 4 + i]);
    check(Math.abs(v2[5] - Math.sqrt(200)) < 1e-5 && Math.abs(v2[6] - 10.5) < 1e-6 && Math.abs(v2[7] + 20.5) < 1e-6 && Math.abs(v2[8] - 10) < 1e-6 && Math.abs(v2[9] + 10) < 1e-6, 'pen line fields', v2.join(','));
  }
  rt.e.rt_pen_clear();
  check(rt.cmdViews().cleared === 1 && rt.cmdViews().lineCount === 0 && rt.cmdViews().runCount === 0, 'pen clear', JSON.stringify(rt.cmdViews()));

  // With high quality pen or without limits a pen may be thinner than 1, even 0. The renderer draws
  // `diameter || 1`, so 0 and NaN come out as a line of 1 (half-pixel offset and all), while the
  // sprite keeps the 0 that "change pen size" adds to.
  const io = rt.e.rt_io();
  for (const [at, value] of [[56, 1], [52, 0]]) {
    const before = rt.u32[(io + at) / 4];
    rt.u32[(io + at) / 4] = value;
    for (const [set, change, drawn] of [[0, 0, 1], [-3, 0, 1], [NaN, 0, 1], [0, 0.5, 0.5], [0.5, 0, 0.5], [3, 0, 3], [2000, 0, 2000]]) {
      rt.e.rt_cmd_reset();
      rt.e.rt_pen_size(T, set);
      if (change) rt.e.rt_pen_size_change(T, change);
      rt.f64v[T / 8] = 10;
      rt.e.rt_pen_down(T); // one line,
      rt.e.rt_goto2(T, 20, 30, 40, 30); // and two that are written together
      rt.e.rt_pen_up(T);
      const lines = rt.cmdViews(), offset = drawn === 1 || drawn === 3 ? 0.5 : 0;
      for (const [i, x] of [10, 10, 20].entries()) {
        const l = lines.lines / 4 + i * 10;
        check(rt.f32v[l + 4] === drawn && rt.f32v[l + 6] === x + offset, 'thin pen', `size ${set} + ${change}: line ${i} is ${rt.f32v[l + 4]} wide at ${rt.f32v[l + 6]}`);
      }
    }
    rt.u32[(io + at) / 4] = before;
  }
  rt.e.rt_cmd_reset(); rt.e.rt_pen_size(T, 1); rt.e.rt_pen_clear();
});

section('allocator and GC', () => {
  const rt = sharedRT;
  // rt_alloc alignment/zeroing and rt_free reuse.
  const a = rt.e.rt_alloc(33);
  check((a & 15) === 0, 'alloc alignment', String(a));
  let zero = true;
  for (let i = 0; i < 33; i++) if (rt.u8[a + i] !== 0) zero = false;
  check(zero, 'alloc zeroed', '');
  rt.u8[a] = 99;
  rt.e.rt_free(a);
  const b = rt.e.rt_alloc(33);
  check(b === a, 'free reuse', `${a}/${b}`);

  const root = rt.e.rt_alloc(8);
  const keep = rt.enc('survivor-Ā🙂-0123456789');
  rt.u64[root / 8] = BigInt.asUintN(64, keep);
  rt.e.rt_root_add(root, 8);

  const lr = rt.e.rt_alloc(16);
  rt.u32[(lr + 12) / 4] = 1;
  const lstr = rt.enc('list-survivor');
  rt.e.rt_list_push(lr, lstr);
  rt.e.rt_list_root(lr);

  // Number text against JavaScript's own.
  for (let i = 0; i < 200000; i++) {
    const k = i % 6, x = (k === 0 ? ri(1e6) / 1000 : k === 1 ? ri(1e9) / 1e6 : k === 2 ? ri(4e9) * 1000 + ri(1000) : k === 3 ? rnd() * 10 ** (ri(30) - 12) : k === 4 ? ri(1000) / 10 ** ri(9) : ri(1e6)) * (ri(2) ? 1 : -1);
    const got = rt.readstr(rt.e.rt_string(f64bits(x)));
    if (got !== String(x)) check(false, 'number text', `${got} ${x}`);
    if (rt.readstr(rt.e.rt_letter(1, f64bits(x))) !== String(x)[0]) check(false, 'first letter of number', String(x));
    if (rt.e.rt_num(rt.enc(String(x))) !== x) check(false, 'number from text', String(x));
  }
  // Strings grown by appending share a buffer; every older version keeps its own text.
  const steps = [];
  let grown = rt.enc('begin:');
  let want = 'begin:';
  for (let i = 0; i < 400; i++) {
    const piece = i % 7 === 0 ? 'Ā' + i : String.fromCharCode(97 + i % 26);
    grown = rt.e.rt_join(grown, rt.enc(piece));
    want += piece;
    steps.push([grown, want]);
  }
  check(steps.every(([v, w]) => rt.readstr(v) === w), 'append keeps older versions', '');
  const [mid, midText] = steps[200];
  const fork1 = rt.e.rt_join(mid, rt.enc('one')), fork2 = rt.e.rt_join(mid, rt.enc('two')), twice = rt.e.rt_join(grown, grown);
  check(rt.readstr(fork1) === midText + 'one' && rt.readstr(fork2) === midText + 'two', 'append forks', '');
  check(rt.readstr(twice) === want + want && rt.readstr(grown) === want, 'append to itself', '');
  check(rt.readstr(rt.e.rt_join5(grown, rt.enc(''), mid, rt.enc('!'), rt.enc('Ā'))) === want + midText + '!Ā', 'join5 of grown texts', '');
  check(rt.readstr(rt.e.rt_letter(207, grown)) === want[206] && rt.e.rt_length(grown) === want.length, 'letter/length of grown text', '');
  // Appending to a text that only one variable holds: the same text, and no other text changes.
  {
    const OWN = 1164 / 4, clear = () => { new Uint32Array(rt.e.memory.buffer)[OWN] = 0; };
    clear();
    let text = 'start', value = rt.enc(text), reused = 0;
    for (let i = 0; i < 3000; i++) {
      const piece = i % 97 === 0 ? 'p'.repeat(i % 60) : i % 5 === 0 ? i / 4 : i % 7 === 0 ? '' : i % 11 === 0 ? 'é' : 'abcdefg'.slice(0, 1 + i % 7);
      // Now and then the text is kept somewhere else, as at the start of another loop.
      const kept = i % 250 === 249 ? [value, text] : null;
      if (kept) clear();
      const next = rt.e.rt_join_own(value, rt.enc(piece));
      if (next === value && piece !== '') reused++;
      value = next; text += piece;
      if (kept) check(rt.readstr(kept[0]) === kept[1], 'kept text is unchanged', String(i));
      if (i % 40 === 0 || kept) {
        check(rt.readstr(value) === text, 'text grown in place', String(i));
        check(rt.e.rt_length(value) === text.length && rt.e.rt_eq(value, rt.enc(text)) === 1, 'length and comparison of text grown in place', String(i));
      }
    }
    check(reused > 2000, 'headers are reused', String(reused));
    // A number read from the text is read again after it grows.
    clear();
    let n = rt.enc('0.' + '1'.repeat(50));
    for (const d of '23') { n = rt.e.rt_join_own(n, rt.enc(d)); check(rt.e.rt_num(n) === Number(rt.readstr(n)), 'number of text grown in place', d); }
    n = rt.e.rt_join_own(n, rt.enc('x'));
    check(rt.e.rt_num(n) === 0, 'grown text stops being a number', '');
    // Results that are one of the inputs, or shared, are never taken over.
    clear();
    const long = rt.enc('y'.repeat(30)), grown2 = rt.e.rt_join(rt.e.rt_join(long, long), rt.enc('z')), before = rt.readstr(grown2);
    const same = rt.e.rt_join_own(rt.enc(''), grown2);
    rt.e.rt_join_own(rt.e.rt_join_own(same, rt.enc('')), rt.enc('more'));
    check(rt.readstr(grown2) === before, 'an input is not taken over', '');
    // A row made again is the one from before, unless that one has grown since or a different one is asked for.
    const [dash, dashes] = [rt.enc('-'), n => rt.e.rt_join_run(rt.enc(''), dash, BigInt(n))];
    for (const start of ['>', '', 5, -0.5]) for (const piece of ['-', 'ab', 7]) {
      const [from, more] = [rt.enc(start), rt.enc(piece)], row = n => rt.e.rt_join_run(from, more, BigInt(n)), want = n => start + String(piece).repeat(n);
      check([0, -1].every(n => BigInt.asUintN(64, row(n)) === BigInt.asUintN(64, from)), 'text joined not at all', start);
      for (const n of [3, 3, 100, 3, 100, 100, 1]) check(rt.readstr(row(n)) === want(n), 'text joined n times', `${start} ${piece} ${n}`);
      let grown = row(100);
      for (let i = 0; i < 3; i++) {
        grown = rt.e.rt_join_own(grown, rt.enc('x'));
        const again = row(100);
        check(rt.readstr(again) === want(100), 'a row made again after the first one has grown', i);
        check(rt.readstr(grown) === want(100) + 'x'.repeat(i + 1), 'the row that has grown', i);
      }
    }
    check(rt.readstr(dashes(4)) === '----', 'a row of dashes');
    clear();
  }
  // Text growing at its front, at both ends, and from older versions, against plain JS strings.
  {
    new Uint32Array(rt.e.memory.buffer)[1164 / 4] = 0;
    const versions = [];
    let text = 'm'.repeat(200), value = rt.enc(text), ok = true;
    for (let i = 0; i < 4000; i++) {
      const piece = i % 41 === 0 ? 'é'.repeat(1 + ri(90)) : String.fromCharCode(97 + ri(26)).repeat(1 + ri(6));
      const mode = i % 1000 < 400 ? 0 : i % 1000 < 700 ? i & 1 : i % 1000 < 900 ? ri(2) : 2;
      const own = ri(4) === 0;
      if (mode === 0) { value = rt.e.rt_join(rt.enc(piece), value); text = piece + text; }
      else if (mode === 1) { value = rt.e[own ? 'rt_join_own' : 'rt_join'](value, rt.enc(piece)); text += piece; }
      else {
        const [v, t] = versions[ri(versions.length)];
        if (ri(2)) { value = rt.e.rt_join(rt.enc(piece), v); text = piece + t; } else { value = rt.e.rt_join(v, rt.enc(piece)); text = t + piece; }
      }
      // Whatever is kept elsewhere is not the only holder any more.
      new Uint32Array(rt.e.memory.buffer)[1164 / 4] = 0;
      if (i % 9 === 0) versions.push([value, text]);
      if (i % 50 === 0 && rt.readstr(value) !== text) ok = false;
    }
    check(ok && versions.every(([v, t]) => rt.readstr(v) === t && rt.e.rt_length(v) === t.length), 'text grown at both ends keeps older versions', '');
    // 4000 rows put before a text: 8 MB of text, not 16 GB of copies.
    const before = rt.e.memory.buffer.byteLength, row = rt.enc('0'.repeat(1000));
    let tall = rt.enc('');
    for (let i = 0; i < 4000; i++) tall = rt.e.rt_join(row, tall);
    check(rt.e.rt_length(tall) === 4e6 && rt.e.memory.buffer.byteLength - before < 64 << 20, 'text growing at its front copies little', String(rt.e.memory.buffer.byteLength - before));
  }
  const digits = [...'12345678901234567890123456789012345678901234567890'].reduce((v, d) => rt.e.rt_join(v, rt.enc(d)), rt.enc('0.'));
  check(rt.e.rt_num(digits) === 0.12345678901234567890 && rt.readstr(rt.e.rt_join(digits, rt.enc('x'))).endsWith('0x'), 'number of grown text', '');
  rt.e.rt_list_push(lr, grown);
  rt.e.rt_list_push(lr, mid);

  // Collections with real pressure, several times, including a string larger than a chunk.
  const big = 'y'.repeat(3000000);
  rt.e.rt_list_push(lr, rt.enc(big));
  const markedKeep = rt.ptr(rt.u64[root / 8]);
  rt.u32[(markedKeep + 4) / 4] = (rt.u32[(markedKeep + 4) / 4] | 0x4000) >>> 0;
  let flips = 0, space = rt.u32[(CTRL + C_STR_SPACE) / 4], peak = 0;
  for (let round = 0; round < 24; round++) {
    for (let i = 0; i < 60000; i++) rt.e.rt_str(80);
    rt.e.rt_gc_maybe();
    const now = rt.u32[(CTRL + C_STR_SPACE) / 4];
    if (now !== space) flips++;
    space = now;
    if (round === 14) peak = rt.mem.byteLength;
    const items = [1, 2, 3, 4].map(i => rt.readstr(rt.e.rt_list_get(lr, f64bits(i))));
    check(items[0] === 'list-survivor' && items[1] === want && items[2] === midText && items[3] === big, 'GC list content survives', `round ${round}`);
    check(rt.readstr(rt.u64[root / 8]) === 'survivor-Ā🙂-0123456789', 'GC root content survives', `round ${round}`);
    const movedKeep = rt.ptr(rt.u64[root / 8]);
    check((rt.u32[(movedKeep + 4) / 4] & 0x4000) !== 0, 'GC keeps high header flag', `round ${round}`);
  }
  check(flips >= 4, 'GC ran', String(flips));
  check(rt.mem.byteLength === peak, 'GC reuses memory', `${peak}/${rt.mem.byteLength}`);
  // Far more garbage than any fixed-size heap within one frame.
  const first = rt.enc('first of the frame');
  for (let i = 0; i < 1500000; i++) rt.e.rt_str(100);
  check(rt.readstr(first) === 'first of the frame' && rt.readstr(rt.enc('last')) === 'last', '300 MB of strings in one frame', '');
  rt.e.rt_gc_maybe();
  rt.e.rt_root_remove(root);
  rt.e.rt_list_unroot(lr);
});

section('chunks for a host that collects', () => {
  const rt = new RT();
  const keep = rt.str('before');
  rt.e.rt_chunks(1 << 20);
  const size = () => rt.e.memory.buffer.byteLength, start = size();
  const texts = [];
  for (let i = 0; i < 40; i++) texts.push([i, rt.str(String.fromCharCode(65 + i).repeat(60000))]);
  check(texts.every(([i, v]) => rt.readstr(v) === String.fromCharCode(65 + i).repeat(60000)), 'texts over several chunks');
  check(rt.readstr(keep) === 'before', 'a text from before');
  const grown = size() - start;
  check(grown > 4 << 20 && grown <= 8 << 20, 'memory grows by small chunks', grown);
  const long = rt.str('x'.repeat(3 << 20));
  check(rt.readstr(long).length === 3 << 20, 'a text longer than a chunk');
  // What a collecting host does: chunks on the free list are used before memory grows.
  const free = rt.e.rt_alloc((1 << 20) + (1 << 17)), chunk = Math.ceil(free / 65536) * 65536;
  rt.u32[chunk / 4] = 0;
  rt.u32[chunk / 4 + 1] = 1 << 20;
  rt.u32[(CTRL + 76) / 4] = chunk;
  const before = size();
  let inside = false;
  for (let i = 0; i < 20; i++) { const p = rt.ptr(rt.str('y'.repeat(60000))); inside ||= p > chunk && p < chunk + (1 << 20); }
  check(inside && size() - before < 5 << 19, 'a free chunk is used first', `${chunk} ${size() - before}`);
});

section('allocation scale', () => {
  const rt = sharedRT;
  const l = newList(rt);
  const n = 250000;
  for (let i = 0; i < n; i++) rt.e.rt_list_push(l, f64bits(i));
  check(rt.u32[(l + 4) / 4] === n, 'large list length', String(rt.u32[(l + 4) / 4]));
  check(rt.e.rt_list_find(l, f64bits(n - 1)) === n, 'large list find', '');
  // Exercise a 4.5m capacity allocation without filling every element.
  rt.e.rt_list_grow(l, 4500000);
  check(rt.u32[(l + 8) / 4] >= 4500000, '4.5m list capacity', String(rt.u32[(l + 8) / 4]));
});

section('hot-path timings', () => {
  const rt = sharedRT;
  const n = 100000;
  function bench(name, fn, count = n) {
    fn(Math.min(count, 1000));
    const start = performance.now();
    fn(count);
    const ns = (performance.now() - start) * 1e6 / count;
    console.log(`  ${name}: ${ns.toFixed(1)} ns/call`);
  }
  const one = f64bits(1), two = f64bits(2);
  const sNum = rt.enc('123');
  const sTxt = rt.enc('abcdef');
  const l = newList(rt);
  for (let i = 0; i < 10000; i++) rt.e.rt_list_push(l, f64bits(i));
  bench('rt_num(number)', count => { let x = 0; for (let i = 0; i < count; i++) x += rt.e.rt_num(one); return x; });
  bench('rt_num(numeric string)', count => { let x = 0; for (let i = 0; i < count; i++) x += rt.e.rt_num(sNum); return x; });
  bench('rt_eq(num,num)', count => { let x = 0; for (let i = 0; i < count; i++) x += rt.e.rt_eq(one, two); return x; });
  bench('rt_lt(num,num)', count => { let x = 0; for (let i = 0; i < count; i++) x += rt.e.rt_lt(one, two); return x; });
  bench('rt_list_push', count => { const q = newList(rt); for (let i = 0; i < count; i++) rt.e.rt_list_push(q, one); return 0; });
  bench('rt_list_get', count => { let x = 0n; for (let i = 0; i < count; i++) x ^= rt.e.rt_list_get(l, one); return x; });
  bench('rt_list_find hit end (10k)', count => { let x = 0; for (let i = 0; i < count; i++) x += rt.e.rt_list_find(l, f64bits(9999)); return x; });
  bench('rt_string(number)', count => { let x = 0; for (let i = 0; i < count; i++) x += rt.e.rt_length(rt.e.rt_string(one)); return x; });
  const T = rt.target();
  bench('rt_goto unfenced-ish', count => { for (let i = 0; i < count; i++) rt.e.rt_goto(T, i % 100, i % 50); return 0; });
  bench('rt_pen_param', count => { for (let i = 0; i < count; i++) rt.e.rt_pen_param(T, 0, i % 100); return 0; });

  // Text: needle length, match position (start/middle/end/absent), ASCII and non-ASCII.
  const hay64 = 'the quick brown fox jumps over the lazy dog and keeps on running!!';
  const eHay64 = rt.enc(hay64);
  const hay4k = ('the quick brown fox jumps over the lazy dog 0123456789 '.repeat(100)).slice(0, 4096) + 'zebra';
  const eHay4k = rt.enc(hay4k);
  const hayNon = ('αβγδεζηθικλμνξοπρστυφχψωÄÖÜäöüßéÉ').repeat(8);
  const eHayNon = rt.enc(hayNon);
  const longNeedle = ('abcdefghijklmnopqrstuvwxyz0123456789'.repeat(4)) + 'END';
  const eLongNeedle = rt.enc(longNeedle.toUpperCase());
  const eLongHay = rt.enc('x'.repeat(16) + longNeedle.toLowerCase() + 'y'.repeat(16));
  const containsCases = [
    ['ascii 64 begin', eHay64, rt.enc('the'), 100000],
    ['ascii 64 middle', eHay64, rt.enc('jumps'), 100000],
    ['ascii 64 end', eHay64, rt.enc('running'), 100000],
    ['ascii 64 absent', eHay64, rt.enc('zebra'), 100000],
    ['ascii 64 upper needle', eHay64, rt.enc('JuMpS'), 100000],
    ['ascii 4k begin', eHay4k, rt.enc('The quick'), 2000],
    ['ascii 4k middle', eHay4k, rt.enc('lazy dog'), 2000],
    ['ascii 4k end', eHay4k, rt.enc('zebra'), 2000],
    ['ascii 4k absent', eHay4k, rt.enc('quack'), 2000],
    ['nonASCII 600 middle', eHayNon, rt.enc('äöü'), 20000],
    ['nonASCII 600 upper', eHayNon, rt.enc('ÄÖÜ'), 20000],
    ['nonASCII 600 absent', eHayNon, rt.enc('Ā'), 20000],
    ['needle 147 upper in 147+32', eLongHay, eLongNeedle, 10000],
  ];
  for (const [name, hay, needle, count] of containsCases) bench(`rt_contains ${name}`, c => { let x = 0; for (let i = 0; i < c; i++) x += rt.e.rt_contains(hay, needle); return x; }, count);
  const eqA = rt.enc('abcdefghijklmnopqrstuvwxyz012345');
  const eqB = rt.enc('ABCDEFGHIJKLMNOPQRSTUVWXYZ012345');
  const eqC = rt.enc('abcdefghijklmnopqrstuvwxyz012346');
  const eqN1 = rt.enc('1234567890123'), eqN2 = rt.enc('1234567890124');
  const eqU1 = rt.enc('ÄÖÜäöüΩωЯя'), eqU2 = rt.enc('äöüÄÖÜωΩяЯ');
  bench('rt_eq same address (32)', c => { let x = 0; for (let i = 0; i < c; i++) x += rt.e.rt_eq(eqA, eqA); return x; });
  bench('rt_eq ascii case fold (32)', c => { let x = 0; for (let i = 0; i < c; i++) x += rt.e.rt_eq(eqA, eqB); return x; });
  bench('rt_eq ascii differ last (32)', c => { let x = 0; for (let i = 0; i < c; i++) x += rt.e.rt_eq(eqA, eqC); return x; });
  bench('rt_eq numeric strings (13)', c => { let x = 0; for (let i = 0; i < c; i++) x += rt.e.rt_eq(eqN1, eqN2); return x; });
  bench('rt_eq nonASCII mixed (12)', c => { let x = 0; for (let i = 0; i < c; i++) x += rt.e.rt_eq(eqU1, eqU2); return x; });
  bench('rt_lt ascii common prefix (32)', c => { let x = 0; for (let i = 0; i < c; i++) x += rt.e.rt_lt(eqA, eqC); return x; });
  bench('rt_lt nonASCII mixed (12)', c => { let x = 0; for (let i = 0; i < c; i++) x += rt.e.rt_lt(eqU1, eqU2); return x; });
  bench('rt_lt numeric strings (13)', c => { let x = 0; for (let i = 0; i < c; i++) x += rt.e.rt_lt(eqN1, eqN2); return x; });
  const eLetterText = rt.enc('IF (count > 0) THEN { next } ELSE { stop }');
  bench('rt_letter_is ascii hit', c => { let x = 0; for (let i = 0; i < c; i++) x += rt.e.rt_letter_is(1, eLetterText, 105); return x; });
  bench('rt_letter_is nonASCII hit', c => { let x = 0; for (let i = 0; i < c; i++) x += rt.e.rt_letter_is(1, eqU1, 228); return x; });
  bench('rt_letter_cmp ascii order', c => { let x = 0; for (let i = 0; i < c; i++) x += rt.e.rt_letter_cmp(2, eLetterText, 97, 1); return x; });
  bench('rt_letter_cmp absent', c => { let x = 0; for (let i = 0; i < c; i++) x += rt.e.rt_letter_cmp(99, eLetterText, 97, 0); return x; });

  // Building text one character and a space at a time through the flattened
  // join5 path, compared with the nested rt_join form the old compiler emitted.
  const chA = rt.enc('a'), sp = rt.enc(' '), emp = rt.enc('');
  function appendRun(count, nested) {
    let acc = rt.enc('');
    const before = rt.u64[(CTRL + C_ALLOCATED) / 8];
    const start = performance.now();
    for (let i = 0; i < count; i++) {
      acc = nested ? rt.e.rt_join(acc, rt.e.rt_join(chA, sp)) : rt.e.rt_join5(acc, chA, sp, emp, emp);
    }
    const ms = performance.now() - start;
    const bytes = Number(rt.u64[(CTRL + C_ALLOCATED) / 8] - before);
    const len = rt.e.rt_length(acc);
    check(len === count * 2 && rt.readstr(rt.e.rt_letter(1, acc)) === 'a' && rt.readstr(rt.e.rt_letter(len, acc)) === ' ', 'join5 append result', `${count} len ${len}`);
    return [ms, bytes];
  }
  for (let w = 0; w < 2; w++) { appendRun(30000, false); appendRun(30000, true); }
  const a100a = appendRun(100000, false), legacy = appendRun(100000, true);
  const a200a = appendRun(200000, false), a100b = appendRun(100000, false), a200b = appendRun(200000, false);
  const a100 = Math.min(a100a[0], a100b[0]), legacy100 = legacy[0], a200ms = Math.min(a200a[0], a200b[0]);
  const b100 = Math.min(a100a[1], a100b[1]), b200 = Math.min(a200a[1], a200b[1]);
  console.log(`  join5 append 100k chars+spaces: ${a100.toFixed(2)} ms (nested rt_join ${legacy100.toFixed(2)} ms), ${(b100 / 100000).toFixed(1)} B/iter`);
  console.log(`  join5 append 200k chars+spaces: ${a200ms.toFixed(2)} ms (ratio ${(a200ms / Math.max(a100, 0.01)).toFixed(2)}), ${(b200 / 200000).toFixed(1)} B/iter`);
  check(a100 <= legacy100 * 2.5 + 5, 'join5 append close to nested rt_join', `join5 ${a100.toFixed(2)} ms, nested ${legacy100.toFixed(2)} ms`);
  check(b200 < 200000 * 128 && b100 < 100000 * 128, 'join5 append allocates linearly', `${b100} / ${b200} bytes`);
  check(a200ms <= a100 * 3.0 + 10, 'join5 append scales roughly linearly', `100k ${a100.toFixed(2)} ms, 200k ${a200ms.toFixed(2)} ms`);
});


// Edge-hat startup in rt, compared with a direct transcription of the old scheduler._start(place, false)
// over random table shapes. The comparison is logical: allocator addresses and the reusable scratch block are host-independent.
{
  const rt = new RT();
  const SB = {
    table: 0, count: 4, cap: 8, current: 28, gen: 36, layout: 44, detached: 52, left: 64
  };
  const TB = { status: 12, watch: 24, place: 40, generation: 44 };
  const NOWHERE_RT = 0xffffffff, LEFT_BEHIND_RT = 0xfffffffe;
  const w32 = (a, x) => { rt.u32[a / 4] = x >>> 0; };
  const r32 = a => rt.u32[a / 4] >>> 0;
  const shuffled = n => {
    const a = Array.from({length: n}, (_, i) => i);
    for (let i = a.length - 1; i > 0; i--) {
      const j = ri(i + 1), t = a[i]; a[i] = a[j]; a[j] = t;
    }
    return a;
  };
  function oracleEdgeStart(model, id) {
    const p = model.places[id];
    const push = () => {
      if (model.count + 1 > model.cap) model.cap *= 2;
      model.table[model.count] = id;
      p.place = model.count;
      p.status = 0;
      model.count++;
      if (model.budget) {
        model.given = (model.given - model.budget) | 0;
        model.left = (model.left + model.budget) | 0;
        model.budget = 0;
      }
      model.started.push(id);
    };
    let at = p.place >>> 0;
    if (at === LEFT_BEHIND_RT) {
      if (model.detached) return;
      at = NOWHERE_RT;
    }
    if (at === NOWHERE_RT) {
      push();
      return;
    }
    if (p.status !== 4 || model.current === id) return;
    model.table[at] = -1;
    p.generation = (p.generation + 1) >>> 0;
    if (p.watch) {
      p.watch = 0;
      model.gen = (model.gen + 1) >>> 0;
    }
    push();
  }
  let edgeCases = 0, edgeStarts = 0;
  for (let round = 0; round < 240; round++) {
    const n = 2 + ri(9), cap = Math.max(4, n - ri(3)), count = ri(cap + 1);
    const state = rt.e.rt_alloc(128) >>> 0;
    const tablePtr = rt.e.rt_alloc(cap * 4) >>> 0;
    rt.e.rt_sched(state);
    w32(state + SB.table, tablePtr);
    w32(state + SB.count, count);
    w32(state + SB.cap, cap);
    w32(state + SB.layout, 1 + round);
    w32(state + SB.gen, 1 + ri(20));
    w32(state + SB.detached, 0);
    const budget = ri(2) ? ri(6) : 0;
    rt.u32[(IO + 416) / 4] = budget;
    rt.u32[(IO + 420) / 4] = 20 + ri(20);
    w32(state + SB.left, ri(12));
    const model = {
      table: Array(count).fill(-1), count, cap,
      gen: r32(state + SB.gen), layout: 1 + round, detached: 0,
      current: -1, budget, given: rt.u32[(IO + 420) / 4] >>> 0, left: r32(state + SB.left),
      places: [], started: []
    };
    const ptrs = [], ids = new Map();
    for (let i = 0; i < n; i++) {
      const ptr = rt.e.rt_alloc(64) >>> 0;
      ptrs.push(ptr);
      ids.set(ptr, i);
      model.places.push({status: 4, watch: 0, place: NOWHERE_RT, generation: 1 + ri(20)});
    }
    const slots = shuffled(count);
    for (let i = 0; i < n; i++) {
      const p = model.places[i];
      if (slots.length && rnd() < 0.7) {
        const at = slots.pop();
        p.place = at;
        p.status = choice([0, 1, 2, 3, 4]);
        model.table[at] = i;
      }
      p.watch = ri(3) === 0 ? (1 << ri(31)) >>> 0 : 0;
      const word = ptrs[i];
      w32(word + TB.status, p.status);
      w32(word + TB.watch, p.watch);
      w32(word + TB.place, p.place);
      w32(word + TB.generation, p.generation);
    }
    for (let i = 0; i < count; i++) {
      const id = model.table[i];
      w32(tablePtr + i * 4, id >= 0 ? ptrs[id] : 0);
    }
    const order = shuffled(n), receivers = [[], []];
    for (const id of order) {
      const which = ri(3);
      if (which < 2) receivers[which].push(id);
    }
    const listPtrs = receivers.map((list, which) => {
      const ptr = rt.e.rt_alloc(8 + Math.max(4, list.length) * 4) >>> 0;
      w32(ptr, model.layout);
      w32(ptr + 4, list.length);
      for (let i = 0; i < list.length; i++) w32(ptr + 8 + i * 4, ptrs[list[i]]);
      return ptr;
    });
    for (const id of receivers[0]) oracleEdgeStart(model, id);
    for (const id of receivers[1]) oracleEdgeStart(model, id);

    const scratch = rt.e.rt_edges_begin(state, listPtrs[0], listPtrs[1]) >>> 0;
    const gotStarts = [];
    if (scratch) for (let i = 0, nout = r32(scratch); i < nout; i++) gotStarts.push(ids.get(r32(scratch + 4 + i * 4)));
    edgeStarts += gotStarts.length;
    edgeCases++;
    const fail = (what, detail) => check(false, `edge oracle round ${round} ${what}`, detail);
    if (gotStarts.join(',') !== model.started.join(',')) {
      fail('started order', `got ${gotStarts.join(',')} expected ${model.started.join(',')}`);
      continue;
    }
    const gotCount = r32(state + SB.count), gotCap = r32(state + SB.cap);
    if (gotCount !== model.count || gotCap !== model.cap) {
      fail('table shape', `count ${gotCount}/${model.count} cap ${gotCap}/${model.cap}`);
      continue;
    }
    const gotTablePtr = r32(state + SB.table);
    let bad = '';
    for (let i = 0; i < model.count; i++) {
      const gotRaw = r32(gotTablePtr + i * 4), got = gotRaw ? ids.get(gotRaw) : -1;
      if (got !== model.table[i]) bad += ` table[${i}] ${got}/${model.table[i]}`;
    }
    for (let i = 0; i < n; i++) {
      const word = ptrs[i], p = model.places[i];
      if (r32(word + TB.status) !== p.status) bad += ` status[${i}] ${r32(word + TB.status)}/${p.status}`;
      if (r32(word + TB.place) !== p.place >>> 0) bad += ` place[${i}] ${r32(word + TB.place)}/${p.place >>> 0}`;
      if (r32(word + TB.generation) !== p.generation) bad += ` generation[${i}]`;
      if (r32(word + TB.watch) !== p.watch) bad += ` watch[${i}]`;
    }
    if (r32(state + SB.gen) !== model.gen) bad += ` gen ${r32(state + SB.gen)}/${model.gen}`;
    if ((rt.u32[(IO + 416) / 4] >>> 0) !== model.budget) bad += ' budget';
    if ((rt.u32[(IO + 420) / 4] >>> 0) !== model.given >>> 0) bad += ` given ${rt.u32[(IO + 420) / 4] >>> 0}/${model.given >>> 0}`;
    if (r32(state + SB.left) !== model.left >>> 0) bad += ` left ${r32(state + SB.left)}/${model.left >>> 0}`;
    check(!bad, `edge oracle round ${round}`, bad || `${gotStarts.length} starts`);
    if (bad) break;
  }
  console.log(`  edge-hat startup oracle: ${edgeCases} random tables, ${edgeStarts} starts`);
}

console.log(`\n${checks} checks`);
if (failureCount) {
  console.error(`FAILURES (${failureCount} total, ${failures.length} shown):`);
  console.error([...failureKinds.entries()].map(([k,v])=>`${k}:${v}`).join(" "));
  for (const f of failures) console.error('  ' + f);
  process.exit(1);
}
console.log('PASS');
