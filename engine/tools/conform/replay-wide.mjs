// Turns a checkout of TurboWarp's pianola (its corpus of real projects and the recorded inputs for
// them) into the manifest that fetch-replay.mjs and replay.mjs read. Nothing of it is kept in the repository.
//
// usage: node tools/conform/replay-wide.mjs PIANOLA_DIR OUT_MANIFEST [--frames 300] [--part I/N] [--ids a,b]
//        node tools/conform/replay-wide.mjs --summary RESULT.json...
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const argv = process.argv.slice(2);
if (argv[0] === '--summary') {
  const rows = [];
  for (const file of argv.slice(1)) {
    for (const p of Object.values(JSON.parse(readFileSync(file, 'utf8')).projects)) {
      const s = p.summary, stopped = p.runs.find(r => r.engine === 'bw' && (r.cut || r.error));
      const why = stopped ? (stopped.error ? `error: ${String(stopped.error).split('\n')[0].slice(0, 80)}` : `hung in frame ${stopped.frames + 1}`)
        : !p.pairs.some(x => x.compared) ? 'not compared'
        // Cut short by the time budget, both still agreed as far as both went.
        : s.firstDiffFrame !== null ? `differs from frame ${s.firstDiffFrame} ${s.detail?.target ?? ''} ${s.detail?.field ?? ''}` : '';
      rows.push({ id: p.id, title: (p.title ?? '').replace(/[|\s]+/g, ' ').slice(0, 40), ratio: why ? null : s.ratio ?? p.pairs.find(x => x.compared).ratio, tw: s.twScriptMs, bw: s.bwScriptMs, at: p.pairs[0]?.furthest ?? '-', why });
    }
  }
  rows.sort((a, b) => (a.ratio ?? 1e9) - (b.ratio ?? 1e9));
  const good = rows.filter(r => r.ratio > 0);
  const mean = Math.exp(good.reduce((a, r) => a + Math.log(r.ratio), 0) / good.length);
  const f = v => (typeof v === 'number' ? v.toFixed(2) : '-');
  console.log(`${rows.length} projects, ${good.length} compared, script time ${f(mean)}x TurboWarp's speed (geometric mean), ${good.filter(r => r.ratio < 1).length} slower\n`);
  console.log('| project | title | TW ms | FastWarp ms | speed | last frame compared | not counted because |\n|---|---|---|---|---|---|---|');
  for (const r of rows) console.log(`| ${r.id} | ${r.title} | ${f(r.tw)} | ${f(r.bw)} | ${f(r.ratio)} | ${r.at} | ${r.why.replaceAll('|', '/')} |`);
} else {
  const opt = { frames: 300, part: '0/1', ids: '' }, pos = [];
  for (let i = 0; i < argv.length; i++) argv[i].startsWith('--') ? (opt[argv[i].slice(2)] = argv[++i]) : pos.push(argv[i]);
  const [dir, out] = pos, ids = String(opt.ids).split(/[,\s]+/).filter(Boolean), [part, parts] = opt.part.split('/').map(Number);
  const corpus = JSON.parse(readFileSync(join(dir, 'corpus.json'), 'utf8'));
  const all = Object.entries(corpus).flatMap(([id, p]) => {
    const sha256 = /\/([0-9a-f]{64})\.sb3$/.exec(p.url)?.[1]; // Scratch 2 files are left out
    return sha256 && existsSync(join(dir, 'recordings', `${id}.json`)) ? [{ id, title: p.title, author: p.author, sha256, frames: +opt.frames }] : [];
  });
  const mine = all.filter((p, i) => (ids.length ? ids.includes(p.id) : i % parts === part));
  writeFileSync(out, JSON.stringify(mine));
  console.log(mine.map(p => p.id).join('\n'));
}
