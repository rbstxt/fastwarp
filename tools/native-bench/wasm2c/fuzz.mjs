// Random projects (engine/compiler/test/fuzz.mjs) run by TurboWarp, by backend A (fastwarp-run flag-dump) and by
// backend B (wasm2c + clang, build.sh). B must match TurboWarp the way tools/native-bench/fuzz.mjs checks A,
// and must print exactly what A prints (same bits, but for the sign of NaNs).
// usage: FASTWARP_MATH=legacy node tools/native-bench/wasm2c/fuzz.mjs [seed] [count] [size] [num]
//   env: FASTWARP_RUN (fastwarp-run binary), JOBS (parallel builds, 4), KEEP=1 keeps the work directory,
//        and build.sh's OPT / MARCH / LTO / MATH.
import fs from 'fs'; import os from 'os'; import path from 'path'; import { execFile, execFileSync } from 'child_process';
import { promisify } from 'util';
const run = promisify(execFile);
const root = new URL('../../../', import.meta.url).pathname;
process.argv[1] = ''; // fuzz.mjs runs its own loop only when it is the main module
const { gen, tw } = await import(root + 'engine/compiler/test/fuzz.mjs');
const [seed = 1, count = 30, size = 30, mode] = process.argv.slice(2);
const bin = process.env.FASTWARP_RUN ?? root + 'crates/rw-native-engine/target/fast/fastwarp-run';
const math = (process.env.FASTWARP_MATH ?? '').toLowerCase() === 'legacy' ? 'legacy' : 'chrome';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w2c-fuzz-'));
process.argv[2] = String(seed); process.argv[5] = mode ?? '';
const dec = v => v && typeof v === 'object' && 'n' in v ? new Float64Array(new BigUint64Array([BigInt('0x' + v.n)]).buffer)[0] : Array.isArray(v) ? v.map(dec) : v;
const norm = v => Array.isArray(v) ? v.map(norm) : typeof v === 'string' && String(Number(v)) === v && v !== 'NaN' ? Number(v) : v;
const same = (a, b) => Object.is(a, b) || (a === 0 && b === 0);
const projects = [];
for (let k = 0; k < +count; k++) {
  const p = gen(+size); let want;
  try { want = await tw(p); } catch { continue; }
  const file = path.join(dir, `p${k}.json`); fs.writeFileSync(file, JSON.stringify(p)); projects.push({ k, file, want });
}
const a = execFileSync(bin, ['--math', math, '--engine', root + 'engine/dist', 'flag-dump', ...projects.map(p => p.file)], { maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim().split('\n');
// The first build fills build.sh's cache of rt objects; then build in parallel.
const build = async p => {
  const out = path.join(dir, `b${p.k}`);
  await run(bin, ['--engine', root + 'engine/dist', 'compile', p.file, out]);
  await run('sh', [root + 'tools/native-bench/wasm2c/build.sh', out], { maxBuffer: 1 << 26 });
  p.b = (await run(path.join(out, 'fw-b'), [out, '--math', math], { maxBuffer: 1 << 30 })).stdout.trim();
};
const queue = [...projects];
if (queue.length) await build(queue.shift());
await Promise.all(Array.from({ length: +(process.env.JOBS ?? 4) }, async () => { for (let p; (p = queue.shift());) await build(p).catch(e => { p.err = String(e.stderr || e.message).slice(0, 300); }); }));
let bad = 0, badAB = 0, items = 0; const missing = {};
projects.forEach(({ file, want, b, err }, i) => {
  if (err) { bad++; console.log('ERROR', path.basename(file), err); return; }
  const got = JSON.parse(b), ga = JSON.parse(a[i]); Object.assign(missing, got.missing);
  // Same bits, except that a NaN's sign may differ (wasm leaves it open; LLVM folds to +NaN, x86 makes -NaN).
  const bits = o => JSON.stringify(o, (k, v) => v && typeof v === 'object' && typeof v.n === 'string' && Object.keys(v).length === 1 && Number.isNaN(dec(v)) ? 'NaN-bits' : v);
  if (bits(got.values) !== bits(ga.values) || JSON.stringify(got.missing) !== JSON.stringify(ga.missing)) { badAB++; if (badAB < 8) console.log('A/B DIFF', path.basename(file)); }
  for (const n of Object.keys(want)) {
    const x = norm(want[n]), y = norm(dec(got.values[n])); let diff;
    if (Array.isArray(x)) { items += x.length; if (!Array.isArray(y) || x.length !== y.length) diff = `${n} length ${x.length} / ${y?.length}`; else x.forEach((q, j) => { if (!same(q, y[j])) diff ??= `${n}[${j}] TW ${JSON.stringify(q)} / B ${JSON.stringify(y[j])}`; }); }
    else if (!same(x, y)) diff = `${n} TW ${JSON.stringify(x)} / B ${JSON.stringify(y)}`;
    if (diff) { bad++; if (bad < 8) console.log('DIFF', path.basename(file), diff); break; }
  }
});
console.log(`${projects.length} projects, ${items} list items, ${bad} differ from TurboWarp, ${badAB} differ from backend A`, Object.keys(missing).length ? 'unimplemented: ' + JSON.stringify(missing) : '');
if (!process.env.KEEP) fs.rmSync(dir, { recursive: true, force: true }); else console.log('kept', dir);
process.exit(bad || badAB || !projects.length ? 1 : 0);
