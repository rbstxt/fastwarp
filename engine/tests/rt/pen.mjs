// The pen colour of every line and the costume a name picks, against a plain re-telling of Scratch's
// own arithmetic. rt.wasm remembers colours and only works out what the next line needs, so the
// orders in which colour, hue, brightness and transparency are set matter: they are drawn at random.
// usage: node tests/rt/pen.mjs [seed] [steps]
import fs from 'node:fs';
import {performance} from 'node:perf_hooks';
const bytes = fs.readFileSync(process.env.RT_WASM || new URL('../../dist/rt.wasm', import.meta.url));
const e = new WebAssembly.Instance(new WebAssembly.Module(bytes), {}).exports;
e.rt_init();
let seed = +(process.argv[2] ?? 1);
const rnd = () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
const ri = n => Math.floor(rnd() * n), pick = a => a[ri(a.length)];
const f = new Float64Array(1), u = new BigUint64Array(f.buffer), bits = x => (f[0] = x, u[0]);
const view = () => new DataView(e.memory.buffer);

const clamp = (x, lo, hi) => x < lo ? lo : x > hi ? hi : x;
class Pen {
  constructor() { this.hue = 66.66; this.saturation = this.brightness = 100; this.transparency = 0; }
  color(n) {
    const c = n | 0, a = c >>> 24 || 255, r = (c >> 16 & 255) / 255, g = (c >> 8 & 255) / 255, b = (c & 255) / 255;
    const low = Math.min(r, g, b), high = Math.max(r, g, b); let h = 0, s = 0;
    if (low !== high) { h = ((r === low ? 3 : g === low ? 5 : 1) - (r === low ? g - b : g === low ? b - r : r - g) / (high - low)) * 60 % 360; s = (high - low) / high; }
    this.hue = h / 360 * 100; this.saturation = s * 100; this.brightness = high * 100; this.transparency = 100 * (1 - a / 255);
  }
  set(k, x) { this[['hue', 'saturation', 'brightness', 'transparency'][k]] = k ? clamp(x, 0, 100) : x - Math.floor(x / 101) * 101; }
  change(k, x) { this.set(k, this[['hue', 'saturation', 'brightness', 'transparency'][k]] + x); }
  rgba() {
    let h = this.hue * 360 / 100 % 360; if (h < 0) h += 360;
    const s = clamp(this.saturation / 100, 0, 1), v = clamp(this.brightness / 100, 0, 1), a = 1 - this.transparency / 100;
    const i = Math.floor(h / 60), t = h / 60 - i, p = v * (1 - s), q = v * (1 - s * t), k = v * (1 - s * (1 - t));
    return [...[[v, k, p], [q, v, p], [p, v, k], [p, q, v], [k, p, v], [v, p, q]][i].map(x => Math.floor(x * 255) / 255 * a), a].map(Math.fround);
  }
}
// A sprite as the compiler lays it out
const sprite = () => { const t = e.rt_alloc(272), d = view(); for (let i = 0; i < 272; i += 4) d.setUint32(t + i, 0, true);
  for (const [at, x] of [[16, 90], [24, 100], [128, 1], [136, 66.66], [144, 100], [152, 100]]) d.setFloat64(t + at, x, true);
  for (const at of [176, 180, 268]) d.setFloat32(t + at, 1, true); return t; };

const steps = +(process.argv[3] ?? 300000), cmd = e.rt_cmd(), palette = Array.from({length: 40}, () => ri(16777216));
let bad = 0, lines = 0, sprites = [];
for (let n = 0; n < steps && bad < 5; n++) {
  if (n % 5000 === 0) sprites = Array.from({length: 3}, () => ({t: sprite(), pen: new Pen(), log: []}));
  const s = pick(sprites), k = rnd(); let did;
  if (k < .3) { const c = rnd() < .5 ? pick(palette) : rnd() < .5 ? ri(16777216) : rnd() < .5 ? ri(2 ** 32) : pick([0, 16777215, 0xff0000, 0x808080]) + (rnd() < .5 ? pick([1, 128, 254, 255]) * 16777216 : 0); e.rt_pen_color(s.t, bits(c)); s.pen.color(c); did = `color ${c}`; }
  else if (k < .5) { const p = rnd() < .5 ? 3 : ri(4), x = pick([0, 100, 50, ri(130) - 15, rnd() * 100]); e.rt_pen_param(s.t, p, x); s.pen.set(p, x); did = `param ${p} ${x}`; }
  else if (k < .65) { const p = rnd() < .5 ? 3 : ri(4), x = pick([1, -1, 10, rnd() * 40 - 20]); e.rt_pen_param_change(s.t, p, x); s.pen.change(p, x); did = `change ${p} ${x}`; }
  else {
    e.rt_pen_down(s.t); lines++; did = 'line';
    const d = view(), at = d.getUint32(cmd, true) + (d.getUint32(cmd + 4, true) - 1) * 40;
    const got = [0, 4, 8, 12].map(o => d.getFloat32(at + o, true)), want = s.pen.rgba();
    if (got.some((x, i) => x !== want[i])) { bad++; console.log(`line ${lines}: ${got} instead of ${want} after`, s.log.slice(-6).join(', ')); }
    if (rnd() < .001) e.rt_cmd_reset();
  }
  s.log.push(did);
}
console.log(`pen colours: ${lines} lines, ${bad} bad`);

// A picture of very many colours: past some number of them every colour there is has its own place. Each is set
// twice, to be worked out and then remembered, with its neighbour (they share a byte) in between.
{
  const t = sprite(), pen = new Pen(), step = +(process.env.COLOR_STEP ?? 37);
  let seen = 0, wrong = 0;
  for (let c = ri(step); c < 16777216 && wrong < 5; c += step) {
    for (const x of [c, c ^ 1, c]) {
      e.rt_pen_color(t, bits(x)); e.rt_pen_down(t); pen.color(x);
      const d = view(), at = d.getUint32(cmd, true) + (d.getUint32(cmd + 4, true) - 1) * 40, want = pen.rgba();
      if ([0, 1, 2, 3].some(i => d.getFloat32(at + i * 4, true) !== want[i])) { wrong++; console.log(`colour ${x} is wrong`); }
    }
    if (++seen % 1000 === 0) e.rt_cmd_reset();
  }
  console.log(`all colours, one in ${step}: ${seen} seen, ${wrong} bad`);
  bad += wrong;
}

// Costumes by name: the first of those with the same name, however many there are, or none
const text = s => { const p = e.rt_alloc(16 + s.length * 2 + 8), d = view(); d.setUint32(p, s.length, true); d.setUint32(p + 4, 0, true); d.setFloat64(p + 8, 0, true); for (let i = 0; i < s.length; i++) d.setUint16(p + 16 + i * 2, s.charCodeAt(i), true); return 0xfffa000000000000n | BigInt(p); };
let searches = 0, lost = 0, base = 0;
for (let round = 0; round < 60; round++) {
  const count = pick([1, 2, 7, 8, 9, 30, 200]), word = () => pick(['tile', 'Tile', 'x', '', 'ねこ', 'costume']) + (rnd() < .8 ? ri(count * 2) : '');
  const names = Array.from({length: count}, word), at = e.rt_alloc(count * 8), values = names.map(text);
  values.forEach((v, i) => view().setBigUint64(at + i * 8, v, true));
  e.rt_costume_names(base, count, at);
  const t = sprite(); view().setUint32(t + 188, base, true); view().setUint32(t + 192, count, true); base += count;
  for (let k = 0; k < 100; k++) {
    const name = 'n' + word(); // a name that is no number and no "next costume"
    const wanted = rnd() < .6 ? pick(names) : name, i = names.indexOf(wanted);
    if (i < 0 ? wanted !== name : wanted.trim() === '' || !Number.isNaN(+wanted)) continue;
    view().setUint32(t + 96, 0, true); e.rt_costume(t, text(wanted)); searches++;
    const got = view().getUint32(t + 96, true);
    if (got !== Math.max(i, 0) && ++lost < 5) console.log(`costume "${wanted}": ${got} instead of ${i} of ${count}`);
  }
}
console.log(`costumes by name: ${searches} searches, ${lost} bad`);

if (process.argv[4]) {
  const t = sprite(), time = (name, fn, n = 2e6) => { let best = 1e9; for (let r = 0; r < 5; r++) { const t0 = performance.now(); for (let i = 0; i < n; i++) { fn(i); if (i % 4096 === 0) e.rt_cmd_reset(); } best = Math.min(best, performance.now() - t0); } console.log(name.padEnd(34), (best * 1e6 / n).toFixed(1), 'ns'); };
  const opaque = palette.map(bits), clear = palette.map(c => bits(c + 128 * 16777216));
  time('line', () => e.rt_pen_down(t));
  time('colour, line', i => { e.rt_pen_color(t, opaque[i % 40]); e.rt_pen_down(t); });
  const many = Array.from({length: 65536}, (_, i) => bits((i * 7919 * 257) % 16777216));
  time('a new colour each time, line', i => { e.rt_pen_color(t, many[i & 65535]); e.rt_pen_down(t); });
  time('translucent colour, line', i => { e.rt_pen_color(t, clear[i % 40]); e.rt_pen_down(t); });
  time('colour, transparency, line', i => { e.rt_pen_color(t, opaque[i % 40]); e.rt_pen_param(t, 3, i % 100); e.rt_pen_down(t); });
  time('brightness, line', i => { e.rt_pen_param(t, 2, i % 100); e.rt_pen_down(t); });
  const names = Array.from({length: 200}, (_, i) => text('tile ' + i)), at = e.rt_alloc(1600); names.forEach((v, i) => view().setBigUint64(at + i * 8, v, true));
  e.rt_costume_names(base, 200, at); view().setUint32(t + 188, base, true); view().setUint32(t + 192, 200, true);
  const fresh = Array.from({length: 40000}, (_, i) => text('tile ' + i % 200));
  time('costume by a freshly joined name', i => e.rt_costume(t, fresh[i % 40000]), 2e5);
}
process.exit(bad || lost ? 1 : 0);
