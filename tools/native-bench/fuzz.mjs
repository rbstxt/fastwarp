// Random projects (engine/compiler/test/fuzz.mjs) run by TurboWarp and by FastWarp Native; every variable and list must match.
// usage: node tools/native-bench/fuzz.mjs [seed] [count] [size] [num]   (needs engine/dist and engine/tools/ref/dist/vm.cjs)
import fs from 'fs'; import os from 'os'; import path from 'path'; import { execFileSync } from 'child_process';
const root = new URL('../../', import.meta.url).pathname;
process.argv[1] = ''; // fuzz.mjs runs its own loop only when it is the main module
const { gen, tw } = await import(root + 'engine/compiler/test/fuzz.mjs');
const [seed = 1, count = 100, size = 30, mode] = process.argv.slice(2);
const bin = process.env.FASTWARP_RUN ?? root + 'target/release/fastwarp-run';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'native-fuzz-'));
// fuzz.mjs reads its seed from process.argv[2]; generate with the same sequence.
process.argv[2] = String(seed); process.argv[5] = mode ?? '';
const dec = v => v && typeof v === 'object' && 'n' in v ? new Float64Array(new BigUint64Array([BigInt('0x' + v.n)]).buffer)[0] : Array.isArray(v) ? v.map(dec) : v;
const norm = v => Array.isArray(v) ? v.map(norm) : typeof v === 'string' && String(Number(v)) === v && v !== 'NaN' ? Number(v) : v;
const same = (a, b) => Object.is(a, b) || (a === 0 && b === 0);
const projects = [];
for (let k = 0; k < +count; k++) {
  const p = gen(+size); let want;
  try { want = await tw(p); } catch { continue; }
  const file = path.join(dir, `p${k}.json`); fs.writeFileSync(file, JSON.stringify(p)); projects.push({ file, want });
}
const out = execFileSync(bin, ['--engine', root + 'engine/dist', 'flag-dump', ...projects.map(p => p.file)], { maxBuffer: 1 << 30 }).toString().trim().split('\n');
let bad = 0, items = 0, missing = {};
projects.forEach(({ file, want }, i) => {
  const got = JSON.parse(out[i]); Object.assign(missing, got.missing);
  for (const n of Object.keys(want)) {
    const x = norm(want[n]), y = norm(dec(got.values[n])); let diff;
    if (Array.isArray(x)) { items += x.length; if (!Array.isArray(y) || x.length !== y.length) diff = `${n} length ${x.length} / ${y?.length}`; else x.forEach((q, j) => { if (!same(q, y[j])) diff ??= `${n}[${j}] TW ${JSON.stringify(q)} / native ${JSON.stringify(y[j])}`; }); }
    else if (!same(x, y)) diff = `${n} TW ${JSON.stringify(x)} / native ${JSON.stringify(y)}`;
    if (diff) { bad++; if (bad < 8) console.log('DIFF', path.basename(file), diff); break; }
  }
});
console.log(`${projects.length} projects, ${items} list items, ${bad} bad`, Object.keys(missing).length ? 'unimplemented: ' + JSON.stringify(missing) : '');
process.exit(bad || !projects.length ? 1 : 0);
