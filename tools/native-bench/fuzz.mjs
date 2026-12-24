// Random projects run by scratch-vm's interpreter (what Scratch answers), by TurboWarp's compiler and by FastWarp
// Native; every variable and list must be Scratch's. A difference is run through the browser's host too
// (fuzz-engines.mjs), and its first line says who gives which answer:
//   native  only FastWarp Native differs: a fault in crates/rw-native-engine
//   engine  the same wasm answers so in the browser as well: a fault in engine/ (or its host)
//   turbowarp  as `engine`, but TurboWarp's compiler differs from Scratch in the same way
// usage: node tools/native-bench/fuzz.mjs [seed] [count] [size] [num|odd] [--shrink] [--show N] [--avoid a,b] [--allow turbowarp]
//   --avoid: leaves known differences out of odd projects (the list is in fuzz-odd.mjs; `known` is all of them), and
//     `wrap` out of the others too.
//   --allow: kinds that do not fail the run.
//   num: engine/compiler/test/fuzz.mjs's numeric projects; odd: those of fuzz-odd.mjs; neither: its usual ones.
//   Needs engine/dist and engine/tools/ref/dist/vm.cjs. FASTWARP_RUN names the binary; the maths follow this Node's V8.
import { fileURLToPath } from 'node:url';
import fs from 'fs'; import os from 'os'; import path from 'path'; import { spawnSync } from 'child_process';
import { official, turbowarp, browserEngine } from './fuzz-engines.mjs';
import { genOdd, known } from './fuzz-odd.mjs';
const root = fileURLToPath(new URL('../../', import.meta.url));
const args = process.argv.slice(2), shrinking = args.includes('--shrink') && !!args.splice(args.indexOf('--shrink'), 1);
const show = args.includes('--show') ? +args.splice(args.indexOf('--show'), 2)[1] : 8;
const avoid = args.includes('--avoid') ? args.splice(args.indexOf('--avoid'), 2)[1].split(',').flatMap(x => (x === 'known' ? known : x)) : [];
const allowed = args.includes('--allow') ? args.splice(args.indexOf('--allow'), 2)[1].split(',') : [];
const [seed = 1, count = 100, size = 30, mode = ''] = args;
const target = root + 'crates/rw-native-engine/target/';
const bin = process.env.FASTWARP_RUN ?? [target + 'release/fastwarp-run', target + 'fast/fastwarp-run'].find(f => fs.existsSync(f));
if (!bin) { console.error('no fastwarp-run: build crates/rw-native-engine or set FASTWARP_RUN'); process.exit(2); }
const v8 = parseFloat(process.versions.v8), math = process.env.FASTWARP_MATH ?? (v8 >= 15.2 ? 'chrome' : v8 >= 13 ? 'node24' : 'legacy');

// fuzz.mjs runs its own loop only when it is the main module, and reads its seed and mode from process.argv.
process.argv[1] = ''; process.argv[2] = String(seed); process.argv[5] = mode;
const { gen, dump } = await import(new URL('../../engine/compiler/test/fuzz.mjs', import.meta.url));
const tame = p => (avoid.includes('wrap') ? JSON.parse(JSON.stringify(p), (k, v) => (typeof v === 'string' && Math.abs(Number(v)) >= 2 ** 31 && isFinite(Number(v)) ? '7' : v)) : p);
const make = k => (mode === 'odd' ? genOdd(+seed * 100003 + k, +size, avoid) : tame(gen(+size)));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'native-fuzz-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
const f64 = new Float64Array(1), bits = new BigUint64Array(f64.buffer);
const dec = v => {
  if (Array.isArray(v)) return v.map(dec);
  if (v && typeof v === 'object') { if ('u' in v) return String.fromCharCode(...v.u); bits[0] = BigInt('0x' + v.n); return f64[0]; }
  return v;
};
let missing = {};
function native (projects) {
  const files = projects.map((p, i) => { const f = path.join(dir, i + '.json'); fs.writeFileSync(f, JSON.stringify(p)); return f; });
  const r = spawnSync(bin, ['--math', math, '--engine', root + 'engine/dist', 'flag-dump', ...files], { maxBuffer: 1 << 30, encoding: 'utf8' });
  const lines = (r.stdout ?? '').split('\n').filter(Boolean);
  if (lines.length < projects.length) { // it stops at the project that fails
    const got = lines.map(parse), error = new Error(String(r.stderr || r.error).trim().split('\n').slice(0, 3).join(' | '));
    return [...got, error, ...(projects.length > got.length + 1 ? native(projects.slice(got.length + 1)) : [])];
  }
  return lines.map(parse);
}
const parse = line => { const o = JSON.parse(line); Object.assign(missing, o.missing); return Object.fromEntries(Object.entries(o.values).map(([k, v]) => [k, dec(v)])); };

// Text that is exactly how a number prints is not told apart from the number.
const norm = v => (typeof v === 'string' && v !== 'NaN' && String(Number(v)) === v ? Number(v) : v);
const same = (a, b) => { a = norm(a); b = norm(b); return Object.is(a, b) || (a === 0 && b === 0); };
const brief = v => { const s = typeof v === 'string' ? JSON.stringify(v) : String(v); return s.length > 90 ? `${s.slice(0, 60)}...(${s.length})` : s; };
/** The first place where `got` is not `want`: [name, index or null], or null. */
function where (want, got) {
  if (got instanceof Error) return ['', null];
  for (const n of Object.keys(want)) {
    const x = want[n], y = got[n];
    if (!Array.isArray(x)) { if (!same(x, y)) return [n, null]; continue; }
    for (let i = 0; i < Math.max(x.length, y?.length ?? 0); i++) if (i >= x.length || i >= (y?.length ?? 0) || !same(x[i], y[i])) return [n, i];
  }
  return null;
}
const at = (o, [n, i]) => (o instanceof Error ? 'failed: ' + o.message.slice(0, 200) : i === null ? brief(o[n]) : i < (o[n]?.length ?? 0) ? brief(o[n][i]) : 'nothing');
const tryRun = async (run, p) => { try { return await run(p); } catch (e) { return e instanceof Error ? e : new Error(String(e)); } };

async function classify (p, want, got) {
  const place = where(want, got); if (!place) return null;
  const tw = await tryRun(turbowarp, p), web = await tryRun(browserEngine, p);
  const value = o => (place[1] === null ? o[place[0]] : o[place[0]][place[1]]);
  const agrees = o => !(o instanceof Error) && !(got instanceof Error) && place[0] in o && same(value(o), value(got));
  const kind = !agrees(web) ? 'native' : agrees(tw) ? 'turbowarp' : 'engine';
  return { kind, line: `${place[0]}${place[1] === null ? '' : `[${place[1]}]`} Scratch ${at(want, place)} / TurboWarp ${at(tw, place)} / browser ${at(web, place)} / native ${at(got, place)}` };
}

// Drops runs of blocks, then replaces inputs by plain ones, while the project still differs in the same way. The
// browser's host stands in for FastWarp Native where both differ alike, because starting the binary is slow.
async function shrink (p, kind) {
  const differs = async q => {
    const want = await tryRun(official, q); if (want instanceof Error) return false;
    const got = kind === 'native' ? native([q])[0] : await tryRun(browserEngine, q);
    return (await classify(q, want, got))?.kind === kind;
  };
  const B = () => p.targets.at(-1).blocks, reach = () => {
    const seen = [], walk = k => { for (; B()[k]; k = B()[k].next) { seen.push(k); for (const i of Object.values(B()[k].inputs)) if (typeof i[1] === 'string') walk(i[1]); } };
    for (const [k, b] of Object.entries(B())) if (b.topLevel) walk(k); return seen;
  };
  let changed;
  const attempt = async change => { const q = structuredClone(p); change(q.targets.at(-1).blocks); if (!(await differs(q))) return false; p = q; return changed = true; };
  do {
    changed = false;
    for (let run = 32; run >= 1; run >>= 1) for (const k of reach()) while (B()[k]?.next && !B()[k].shadow) {
      let to = k; for (let i = 0; i <= run && to; i++) to = B()[to].next;
      if (!(await attempt(Q => { Q[k].next = to; }))) break;
    }
    for (const k of reach()) for (const i of Object.keys(B()[k]?.inputs ?? {})) {
      const v = B()[k].inputs[i]; if (typeof v[1] !== 'string' || B()[k].opcode === 'operator_random' || i === 'custom_block' || /SUBSTACK/.test(i)) continue;
      const inner = Object.entries(B()[v[1]].inputs).filter(([n]) => !/SUBSTACK/.test(n)).map(([, x]) => x);
      for (const x of [[1, [10, '1']], [1, [10, '']], [1, [10, 'x']], ...inner]) if (await attempt(Q => { Q[k].inputs[i] = x; })) break;
    }
    const keep = new Set(reach()); for (const k of Object.keys(B())) if (!keep.has(k)) delete B()[k];
  } while (changed);
  return p;
}

const projects = [], wants = []; let failed = 0;
for (let k = 0; k < +count; k++) {
  const p = make(k), want = await tryRun(official, p);
  if (want instanceof Error) { failed++; if (failed < 4) console.log('SKIPPED', k, want.message.slice(0, 200)); continue; }
  projects.push([k, p]); wants.push(want);
}
let items = 0; const kinds = { native: 0, engine: 0, turbowarp: 0 };
for (let i = 0; i < projects.length; i += 200) {
  const got = native(projects.slice(i, i + 200).map(([, p]) => p));
  for (let j = 0; j < got.length; j++) {
    const [k, p] = projects[i + j], want = wants[i + j];
    for (const v of Object.values(want)) items += Array.isArray(v) ? v.length : 1;
    const diff = await classify(p, want, got[j]); if (!diff) continue;
    if (kinds[diff.kind]++ < show) {
      console.log(`${diff.kind.toUpperCase()} project ${k}: ${diff.line}`);
      if (shrinking) {
        const q = await shrink(p, diff.kind), used = new Set(Object.values(q.targets.at(-1).blocks).flatMap(b => ['VARIABLE', 'LIST'].map(f => b.fields[f]?.[0])));
        const start = q.targets.flatMap(t => [...Object.values(t.variables), ...Object.values(t.lists)]).filter(([n]) => used.has(n)).map(([n, v]) => `${n}=${JSON.stringify(v)}`).join(' ');
        console.log('  ' + dump(q).slice(0, 1500) + '\n  ' + start.slice(0, 600) + '\n  ' + (await classify(q, await official(q), native([q])[0]))?.line);
      }
    }
  }
}
console.log(`${projects.length} projects (${failed} skipped), ${items} values: ` + Object.entries(kinds).map(([k, n]) => `${k} ${n}`).join(', '), Object.keys(missing).length ? 'unimplemented: ' + JSON.stringify(missing) : '');
process.exit(Object.entries(kinds).some(([k, n]) => n && !allowed.includes(k)) || !projects.length ? 1 : 0);
