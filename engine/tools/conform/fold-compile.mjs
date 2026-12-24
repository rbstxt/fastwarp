// Compile a project JSON with its original bytes and with the loop-folding pass,
// alternating the two in the same process. Reports compiler time and emitted wasm size.
// usage: node tools/conform/fold-compile.mjs [--reps 3] path/to/project.json [...]
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { foldProjectBytes } from '../../web/host/fold.js';

function parseArgs(argv) {
  const opt = {}, files = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--reps') opt.reps = +argv[++i];
    else files.push(argv[i]);
  }
  return { reps: opt.reps || 3, files };
}

const bwcBytes = readFileSync('dist/bwc.wasm');
const text = new TextDecoder();
async function compileOnce(input, fold) {
  const instantiated = await WebAssembly.instantiate(bwcBytes, {});
  const bwc = instantiated.instance.exports;
  bwc.__wasm_call_ctors?.();
  const memory = bwc.memory;
  const t0 = performance.now();
  const bytes = fold ? foldProjectBytes(input).bytes : input;
  const ptr = bwc.bwc_alloc(bytes.length) >>> 0;
  new Uint8Array(memory.buffer).set(bytes, ptr);
  const ctx = bwc.bwc_parse(ptr, bytes.length) >>> 0;
  if (!ctx) throw new Error('bwc_parse failed');
  bwc.bwc_size(ctx);
  const res = bwc.bwc_emit(ctx, 1024) >>> 0;
  const compileMs = performance.now() - t0;
  const dv = new DataView(memory.buffer);
  const wasmBytes = dv.getUint32(res + 4, true);
  const errorPtr = dv.getUint32(res + 24, true);
  const errorLen = dv.getUint32(res + 28, true);
  if (errorLen) {
    const error = text.decode(new Uint8Array(memory.buffer, errorPtr, errorLen));
    throw new Error(error);
  }
  return { compileMs, wasmBytes, inputBytes: bytes.length };
}
const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const round = (value, digits = 3) => +value.toFixed(digits);

const { reps, files } = parseArgs(process.argv.slice(2));
if (!files.length) throw new Error('no project.json files given');
console.log('project | original compile ms | folded compile ms | compile ratio | original wasm bytes | folded wasm bytes | wasm ratio | input bytes | folded input bytes | fold stats');
for (const file of files) {
  const path = resolve(file);
  const input = readFileSync(path);
  const folded = foldProjectBytes(input);
  const originalRuns = [], foldedRuns = [];
  let originalWasm = 0, foldedWasm = 0;
  for (let rep = 0; rep < reps; rep++) {
    for (const fold of rep % 2 ? [false, true] : [true, false]) {
      const r = await compileOnce(input, fold);
      if (fold) {
        foldedRuns.push(r.compileMs);
        foldedWasm = r.wasmBytes;
      } else {
        originalRuns.push(r.compileMs);
        originalWasm = r.wasmBytes;
      }
    }
  }
  const originalMs = median(originalRuns), foldedMs = median(foldedRuns);
  console.log([
    file,
    round(originalMs),
    round(foldedMs),
    round(foldedMs / originalMs),
    originalWasm,
    foldedWasm,
    round(foldedWasm / originalWasm, 5),
    input.length,
    folded.bytes.length,
    JSON.stringify(folded.stats),
  ].join(' | '));
}
