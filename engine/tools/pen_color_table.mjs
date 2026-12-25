// Build the half-byte table of TurboWarp's RGB->HSV->RGB channel losses into rt.wasm.
// usage: node tools/pen_color_table.mjs path/to/rt.wasm [table-cache]
import fs from 'node:fs';
import crypto from 'node:crypto';

const [wasmPath, cachePath] = process.argv.slice(2);
if (!wasmPath) throw new Error('usage: node tools/pen_color_table.mjs rt.wasm [table-cache]');
const TABLE_BYTES = 8388608, TABLE_SHA256 = 'f74743f37a45c2511d1f107410042bcf086331bbfe27a23174a398101de2a191';

function makeTable() {
  const tone = [], bright = [];
  for (let i = 0; i < 256; i++) {
    const x = i / 255;
    tone[i] = x;
    bright[i] = Math.min(Math.max(x * 100 / 100, 0), 1);
  }
  const roundTrip = packed => {
    const ri = packed >> 16 & 255, gi = packed >> 8 & 255, bi = packed & 255;
    const lower = gi < bi ? gi : bi, low = ri < lower ? ri : lower;
    const higher = gi < bi ? bi : gi, high = ri < higher ? higher : ri;
    const v = bright[high], m = (v * 255) >>> 0;
    const rf = tone[ri], gf = tone[gi], bf = tone[bi], top = tone[high], span = top - tone[low];
    const f = ri === low ? gf - bf : gi === low ? bf - rf : rf - gf;
    const i0 = ri === low ? 3 : gi === low ? 5 : 1, grey = low === high;
    let h = (i0 - f / (grey ? 1 : span)) * 60;
    if (h === 360) h = 0;
    h = h / 360 * 100 * 360 / 100;
    if (h >= 360) h -= 360;
    const sixth = h / 60, ii = sixth >>> 0, part = sixth - ii;
    const s = Math.min(span / (high === 0 ? 1 : top) * 100 / 100, 1);
    const p = (v * (1 - s) * 255) >>> 0;
    const q = (v * (1 - s * ((ii & 1) ? part : 1 - part)) * 255) >>> 0;
    const at = ii * 5;
    return (m << ((536879376 >>> at) & 31)) | (q << ((17039880 >>> at) & 31)) | (p << ((277364736 >>> at) & 31));
  };
  const out = Buffer.alloc(TABLE_BYTES);
  for (let packed = 0; packed < 16777216; packed++) {
    const lost = packed - roundTrip(packed);
    // Bits 0, 1 and 2 are the losses of blue, green and red. Bit 3 is shifted()'s known mark.
    const bits = 8 | (lost & 1) | ((lost >>> 7) & 2) | ((lost >>> 14) & 4);
    out[packed >>> 1] |= bits << ((packed & 1) * 4);
  }
  return out;
}

function sha256(x) { return crypto.createHash('sha256').update(x).digest('hex'); }
function table() {
  if (cachePath && fs.existsSync(cachePath)) {
    const cached = fs.readFileSync(cachePath);
    if (cached.length === TABLE_BYTES && sha256(cached) === TABLE_SHA256) return cached;
  }
  const made = makeTable();
  if (sha256(made) !== TABLE_SHA256) throw new Error('pen colour table hash mismatch');
  if (cachePath) {
    fs.mkdirSync(cachePath.slice(0, cachePath.lastIndexOf('/')), { recursive: true });
    fs.writeFileSync(cachePath, made);
  }
  return made;
}

function uleb(n) {
  const out = [];
  while (n > 127) { out.push((n & 127) | 128); n >>>= 7; }
  out.push(n);
  return Buffer.from(out);
}
function sleb(n) {
  const out = [];
  for (;;) {
    let b = n & 127;
    n >>= 7;
    if ((n === 0 && (b & 64) === 0) || (n === -1 && (b & 64) !== 0)) { out.push(b); return Buffer.from(out); }
    out.push(b | 128);
  }
}
function readUleb(buf, at) {
  let value = 0, shift = 0;
  for (;;) {
    const b = buf[at++];
    value |= (b & 127) << shift;
    shift += 7;
    if (!(b & 128)) return [value, at];
  }
}
function section(id, payload) { return Buffer.concat([Buffer.from([id]), uleb(payload.length), payload]); }

function sections(wasm) {
  if (wasm.readUInt32LE(0) !== 0x6d736100 || wasm.readUInt32LE(4) !== 1) throw new Error('not a wasm module');
  const out = [];
  let at = 8;
  while (at < wasm.length) {
    const id = wasm[at++];
    const [size, start] = readUleb(wasm, at);
    const end = start + size;
    if (end > wasm.length) throw new Error('truncated wasm section');
    out.push({ id, payload: wasm.subarray(start, end) });
    at = end;
  }
  return out;
}

function patch(wasm, bytes, base) {
  const parts = [wasm.subarray(0, 8)];
  let sawMemory = false, sawData = false;
  for (const s of sections(wasm)) {
    if (s.id === 5) {
      let at = 0;
      const [count, afterCount] = readUleb(s.payload, at);
      at = afterCount;
      if (count !== 1) throw new Error('expected one memory');
      const flags = s.payload[at++];
      const [minimum, afterMinimum] = readUleb(s.payload, at);
      at = afterMinimum;
      let maximum;
      if (flags & 1) [maximum, at] = readUleb(s.payload, at);
      const needed = Math.ceil((base + bytes.length) / 65536);
      const payload = Buffer.concat([
        uleb(1), Buffer.from([flags]), uleb(Math.max(minimum, needed)),
        ...(flags & 1 ? [uleb(maximum)] : [])
      ]);
      parts.push(section(5, payload));
      sawMemory = true;
      continue;
    }
    if (s.id === 11) {
      let at = 0;
      const [count, afterCount] = readUleb(s.payload, at);
      at = afterCount;
      const pieces = [];
      for (let i = 0; i < count; i++) {
        const flag = s.payload[at++];
        if (flag !== 0) throw new Error(`unsupported data segment kind ${flag}`);
        const expressionStart = at;
        while (s.payload[at++] !== 0x0b) if (at > s.payload.length) throw new Error('unterminated data offset');
        const [length, dataStart] = readUleb(s.payload, at);
        at = dataStart + length;
        pieces.push(Buffer.from([flag]), s.payload.subarray(expressionStart, dataStart), s.payload.subarray(dataStart, at));
      }
      if (at !== s.payload.length) throw new Error('trailing bytes in data section');
      const offset = Buffer.concat([Buffer.from([0x41]), sleb(base), Buffer.from([0x0b])]);
      parts.push(section(11, Buffer.concat([uleb(count + 1), ...pieces, Buffer.from([0]), offset, uleb(bytes.length), bytes])));
      sawData = true;
      continue;
    }
    parts.push(section(s.id, s.payload));
  }
  if (!sawMemory || !sawData) throw new Error('wasm module has no memory or data section');
  return Buffer.concat(parts);
}

const wasm = fs.readFileSync(wasmPath), bytes = table();
// The runtime's first allocation is the table. Ask a throwaway instance where that is; the
// allocator is deterministic, and the rt_init check below proves that it still is.
const probe = new WebAssembly.Instance(new WebAssembly.Module(wasm), {}).exports;
const base = probe.blood_alloc(bytes.length, 16) >>> 0;
if (!base) throw new Error('blood_alloc could not reserve the colour table');
const patched = patch(wasm, bytes, base);
const probe2 = new WebAssembly.Instance(new WebAssembly.Module(patched), {}).exports;
probe2.rt_init();
const view = new DataView(probe2.memory.buffer);
const colors = view.getUint32(1024 + 92, true), shifts = view.getUint32(colors + 262144 + 5120, true);
if (shifts !== base) throw new Error(`rt_init put the colour table at ${shifts}, not ${base}`);
for (const at of [0, bytes.length - 8]) {
  if (Buffer.compare(Buffer.from(probe2.memory.buffer, base + at, 8), bytes.subarray(at, at + 8)) !== 0) throw new Error('colour table was overwritten during rt_init');
}
fs.writeFileSync(wasmPath, patched);
console.log(`pen colour table: ${bytes.length} bytes at ${base}, wasm ${wasm.length} -> ${patched.length}`);
