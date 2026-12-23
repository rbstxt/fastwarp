// Compares the two scratch-parity runs and lists the tests that fail only in FastWarp's engine.
// usage: node tools/conform/parity-summary.mjs out/parity-tw.json out/parity-bw.json [--out out/parity-summary.json] [--md out/parity-summary.md]
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const args = process.argv.slice(2), files = [], opt = {};
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--out') opt.out = args[++i];
  else if (args[i] === '--md') opt.md = args[++i];
  else files.push(args[i]);
}
const [twFile, bwFile] = files;
const tw = JSON.parse(readFileSync(twFile, 'utf8'));
const bw = JSON.parse(readFileSync(bwFile, 'utf8'));
const twGroups = tw.groups ?? {}, bwGroups = bw.groups ?? {};

const onlyFastWarp = [], shared = [], onlyTurboWarp = [];
for (const [name, g] of Object.entries(bwGroups)) {
  const t = twGroups[name];
  if (!t) {
    onlyFastWarp.push({ group: name, header: g.line, failures: g.failures.slice() });
    continue;
  }
  const tSet = new Set(t.failures);
  const own = g.failures.filter(f => !tSet.has(f));
  const tOnly = t.failures.filter(f => !g.failures.includes(f));
  if (own.length || !g.failures.length) onlyFastWarp.push({ group: name, header: g.line, failures: own.length ? own : [g.line] });
  else shared.push(name);
  for (const f of tOnly) onlyTurboWarp.push({ group: name, failure: f });
}
for (const [name, t] of Object.entries(twGroups)) {
  if (!bwGroups[name]) for (const f of t.failures) onlyTurboWarp.push({ group: name, failure: f });
}
const byArea = {};
for (const entry of onlyFastWarp) {
  const area = entry.group.split(/[:\-–—]/)[0].trim() || entry.group;
  byArea[area] = (byArea[area] ?? 0) + Math.max(1, entry.failures.length);
}
const summary = {
  turboWarp: { header: tw.header, passed: tw.passed, timedOut: tw.timedOut, failures: tw.failures, failedGroups: tw.groupCount, tookMs: tw.tookMs, errors: tw.errors },
  fastWarp: { header: bw.header, passed: bw.passed, timedOut: bw.timedOut, failures: bw.failures, failedGroups: bw.groupCount, tookMs: bw.tookMs, errors: bw.errors },
  onlyFastWarp, onlyTurboWarp, shared,
  counts: { onlyFastWarpGroups: onlyFastWarp.length, onlyFastWarpItems: onlyFastWarp.reduce((n, g) => n + g.failures.length, 0), sharedGroups: shared.length, onlyTurboWarpItems: onlyTurboWarp.length },
  byArea,
};
const out = opt.out ?? 'out/parity-summary.json';
mkdirSync(dirname(resolve(out)), { recursive: true });
writeFileSync(resolve(out), JSON.stringify(summary, null, 1));

const md = [];
md.push('# Scratch Parity Test: TurboWarp vs FastWarp', '');
md.push(`- TurboWarp: ${tw.header ?? '-'} | passed=${tw.passed} | failed groups=${tw.groupCount ?? '-'} | test failures=${tw.failures ?? '-'}${tw.timedOut ? ' | TIMED OUT' : ''}`);
md.push(`- FastWarp: ${bw.header ?? '-'} | passed=${bw.passed} | failed groups=${bw.groupCount ?? '-'} | test failures=${bw.failures ?? '-'}${bw.timedOut ? ' | TIMED OUT' : ''}`);
md.push(`- Tests failing only in FastWarp: ${summary.counts.onlyFastWarpItems} in ${summary.counts.onlyFastWarpGroups} groups`);
md.push(`- Tests failing only in TurboWarp (environment/baseline): ${summary.counts.onlyTurboWarpItems}`, '');
if (Object.keys(byArea).length) {
  md.push('| area | failing items only in FastWarp |', '| --- | ---: |');
  for (const [area, n] of Object.entries(byArea).sort((a, b) => b[1] - a[1])) md.push(`| ${area} | ${n} |`);
  md.push('');
}
md.push('## Groups and tests failing only in FastWarp', '');
for (const g of onlyFastWarp) {
  md.push(`- ${g.header}`);
  for (const f of g.failures) md.push(`  - ${f}`);
}
md.push('');
if (opt.md) { mkdirSync(dirname(resolve(opt.md)), { recursive: true }); writeFileSync(resolve(opt.md), md.join('\n')); }
console.log(md.join('\n'));
console.log(`wrote ${out}${opt.md ? ' and ' + opt.md : ''}`);
