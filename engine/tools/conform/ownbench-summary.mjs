// Merges ownbench result files and writes a table sorted by TurboWarp / FastWarp ratio.
// usage: node tools/conform/ownbench-summary.mjs out/ownbench-*.json [--out out/ownbench-summary.json] [--md out/ownbench-summary.md]
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const files = [], opt = {};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--out') opt.out = argv[++i];
  else if (argv[i] === '--md') opt.md = argv[++i];
  else files.push(argv[i]);
}
const problems = [];
for (const f of files) {
  const data = JSON.parse(readFileSync(f, 'utf8'));
  for (const p of Object.values(data.problems ?? {})) problems.push(p);
}
const order = ['chip8', 'fluid', 'astar', 'nbody', 'raster', 'raytrace', 'lexer', 'text', 'heap', 'ring', 'sort', 'bignum', 'matmul'];
problems.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
const md = [
  '| problem | TurboWarp script ms | FastWarp script ms | TurboWarp / FastWarp | answer TW | answer FW | verdict |',
  '| --- | ---: | ---: | ---: | --- | --- | --- |',
];
for (const p of problems) {
  md.push(`| ${p.id} (${p.title}) | ${p.tw.cpuMs ?? '-'} (${p.tw.minMs ?? '-'}–${p.tw.maxMs ?? '-'}) | ${p.bw.cpuMs ?? '-'} (${p.bw.minMs ?? '-'}–${p.bw.maxMs ?? '-'}) | ${p.ratio ?? '-'} | ${p.tw.ok ? 'ok' : 'FAIL'} | ${p.bw.ok ? 'ok' : 'FAIL'} | ${p.verdict} |`);
}
const wrong = problems.filter(p => p.tw.ok && !p.bw.ok);
const slow = problems.filter(p => p.ratio != null && p.ratio < 1).sort((a, b) => a.ratio - b.ratio);
md.push('', `FastWarp answered wrong or failed on ${wrong.length} of ${problems.length} problems.` + (wrong.length ? ' ' + wrong.map(p => p.id).join(', ') : ''));
if (slow.length) md.push(`FastWarp was slower than TurboWarp on ${slow.length}: ` + slow.map(p => `${p.id} (${p.ratio}x)`).join(', '));
const out = { problems, wrong: wrong.map(p => ({ id: p.id, answers: p.runs.filter(r => r.engine === 'bw').map(r => r.answers), expected: p.expected, errors: p.runs.filter(r => r.engine === 'bw').flatMap(r => r.errors ?? []).slice(0, 6) })), slow: slow.map(p => ({ id: p.id, ratio: p.ratio })) };
if (opt.out) { mkdirSync(dirname(resolve(opt.out)), { recursive: true }); writeFileSync(resolve(opt.out), JSON.stringify(out, null, 1)); }
if (opt.md) { mkdirSync(dirname(resolve(opt.md)), { recursive: true }); writeFileSync(resolve(opt.md), md.join('\n') + '\n'); }
console.log(md.join('\n'));
