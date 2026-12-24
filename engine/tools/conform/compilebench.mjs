import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';

const args = process.argv.slice(2), opt = {}, pos = [];
for (let i = 0; i < args.length; i++) {
  if (!args[i].startsWith('--')) { pos.push(args[i]); continue; }
  const eq = args[i].indexOf('=');
  if (eq > 0) opt[args[i].slice(2, eq)] = args[i].slice(eq + 1);
  else opt[args[i].slice(2)] = args[++i];
}
const [projectFile] = pos, reps = +(opt.reps ?? 5);
if (!projectFile || !opt.main || !opt.branch) throw new Error('usage: compilebench.mjs project.json --main bwc.wasm --branch bwc.wasm');

const project = readFileSync(projectFile);
const utf8 = new TextDecoder();
const readBytes = (memory, ptr, len) => new Uint8Array(memory.buffer).slice(ptr, ptr + len);
function decode(memory, res) {
  const dv = new DataView(memory.buffer), w = [];
  for (let i = 0; i < 8; i++) w.push(dv.getUint32(res + i * 4, true));
  return {
    wasmLen: w[1],
    error: utf8.decode(readBytes(memory, w[6], w[7])),
  };
}
async function compileOnce(mod) {
  const inst = await WebAssembly.instantiate(mod, {});
  const e = inst.exports;
  e.__wasm_call_ctors?.();
  const t0 = performance.now();
  const q = e.bwc_alloc(project.length) >>> 0;
  new Uint8Array(e.memory.buffer).set(project, q);
  const ctx = e.bwc_parse(q, project.length) >>> 0;
  if (!ctx) throw new Error('bwc_parse failed');
  const staticSize = e.bwc_size(ctx) >>> 0;
  const res = e.bwc_emit(ctx, 1024 + staticSize) >>> 0;
  const out = decode(e.memory, res);
  if (out.error) throw new Error(out.error);
  return { ms: performance.now() - t0, wasmLen: out.wasmLen };
}
async function prepare(file) {
  return { mod: await WebAssembly.compile(readFileSync(file)), times: [], wasmLen: 0 };
}
function median(xs) {
  return [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
}
const round = x => Math.round(x * 100) / 100;

const main = await prepare(opt.main), branch = await prepare(opt.branch);
for (const x of [main, branch]) {
  const first = await compileOnce(x.mod);
  x.wasmLen = first.wasmLen;
}
for (let i = 0; i < reps; i++) {
  for (const x of i % 2 ? [branch, main] : [main, branch]) {
    const r = await compileOnce(x.mod);
    x.times.push(r.ms);
    if (r.wasmLen !== x.wasmLen) throw new Error('wasm size changed between repetitions');
  }
}
const row = x => `${round(median(x.times))} (${round(Math.min(...x.times))}–${round(Math.max(...x.times))})`;
console.log(`project JSON bytes: ${project.length}, repetitions per compiler: ${reps}`);
console.log('| compiler | project compile ms median (min–max) | generated wasm bytes |');
console.log('| --- | ---: | ---: |');
console.log(`| main | ${row(main)} | ${main.wasmLen} |`);
console.log(`| branch | ${row(branch)} | ${branch.wasmLen} |`);
console.log(`| branch / main compile time | median ${round(median(branch.times) / median(main.times))}x, fastest ${round(Math.min(...branch.times) / Math.min(...main.times))}x | wasm delta ${branch.wasmLen - main.wasmLen} bytes |`);
