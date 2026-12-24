// Collects replay result files into one table (markdown and JSON).
// usage: node tools/conform/replay-summary.mjs out/replay-*.json [--md out/replay.md] [--out out/replay-summary.json]
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const files = [], opt = {};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--md') opt.md = argv[++i];
  else if (argv[i] === '--out') opt.out = argv[++i];
  else files.push(argv[i]);
}
const projects = [];
for (const file of files) {
  const data = JSON.parse(readFileSync(file, 'utf8'));
  for (const p of Object.values(data.projects ?? {})) projects.push({ ...p, file });
}
projects.sort((a, b) => String(a.id).localeCompare(String(b.id)));
const rows = projects.map(p => {
  const s = p.summary;
  return {
    id: p.id, title: p.title, twMs: s.twScriptMs, bwMs: s.bwScriptMs, ratio: s.ratio,
    agreed: s.agreed, reason: s.reason ?? '-', comparedThrough: s.comparedThrough ?? [],
    firstDiffFrame: s.firstDiffFrame, detail: s.detail,
    frames: s.frames, drifted: s.drifted,
    twHash: p.runs.find(r => r.engine === 'tw')?.states?.[p.runs.find(r => r.engine === 'tw')?.frames] ?? null,
    bwHash: p.runs.find(r => r.engine === 'bw')?.states?.[p.runs.find(r => r.engine === 'bw')?.frames] ?? null,
    runs: p.runs.map(r => ({
      engine: r.engine, cut: r.cut, frames: r.frames, recorded: r.recorded, scriptMs: r.scriptMs, drawMs: r.drawMs,
      frameMs: r.frameMs, drifted: r.drifted, driftFrames: r.driftFrames ?? [], error: r.error ?? null, errors: r.errors?.slice(0, 2),
    })),
    checkpoints: p.runs.filter(r => !r.cut).map(r => ({ engine: r.engine, states: r.states })),
  };
});
const cell = x => String(x ?? '-').replace(/\|/g, '\\|').replace(/\n/g, ' ');
const md = [];
md.push('| project | TurboWarp script ms | FastWarp script ms | TurboWarp / FastWarp | state agreed | reason | compared through | first differing checkpoint | frames TW / FW | drift TW / FW |', '| --- | ---: | ---: | ---: | --- | --- | --- | --- | --- | --- |');
for (const r of rows) {
  const fr = r.frames ?? { tw: [], bw: [] };
  const through = Array.isArray(r.comparedThrough) ? r.comparedThrough.map(x => x ?? '-').join('/') : cell(r.comparedThrough);
  const frames = `${fr.tw?.join('/') || '-'} / ${fr.bw?.join('/') || '-'}`;
  md.push(`| ${r.id}${r.title ? ' ' + r.title : ''} | ${r.twMs ?? '-'} | ${r.bwMs ?? '-'} | ${r.ratio ?? '-'} | ${r.agreed ? 'yes' : 'NO'} | ${cell(r.reason)} | ${through || '-'} | ${r.firstDiffFrame != null ? `${r.firstDiffFrame}: ${r.detail ? `${r.detail.target} / ${r.detail.field} (TW ${r.detail.tw} vs FW ${r.detail.bw})` : ''}` : '-'} | ${frames} | ${r.drifted?.tw ?? '-'} / ${r.drifted?.bw ?? '-'} |`);
}
for (const r of rows) if (r.detail) md.push('', `- ${r.id}: ${JSON.stringify(r.detail)}`);
for (const r of rows) {
  const bad = r.runs.filter(x => x.cut || x.error || x.errors?.length);
  for (const b of bad) md.push(`- ${r.id} ${b.engine}: ${b.cut ? 'cut after ' + b.frames + '/' + b.recorded + ' frames' : b.error ? 'error: ' + b.error : 'errors: ' + b.errors.join(' | ')}`);
}
const out = { projects: rows };
if (opt.out) { mkdirSync(dirname(resolve(opt.out)), { recursive: true }); writeFileSync(resolve(opt.out), JSON.stringify(out, null, 1)); }
if (opt.md) { mkdirSync(dirname(resolve(opt.md)), { recursive: true }); writeFileSync(resolve(opt.md), md.join('\n') + '\n'); }
console.log(md.join('\n'));
