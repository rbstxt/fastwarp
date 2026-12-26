// Chooses the pianola projects for ttw-pair.yml and divides them into shards. The pianola checkout
// itself is fetched in the job at a pinned commit; this script only reads its metadata.
//
// usage: node tools/ttw-pair/shards.mjs --pianola DIR --ids "all or comma/space separated ids" \
//          --shards 1 --github-output "$GITHUB_OUTPUT"
import { existsSync, readFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';

const opt = {};
for (let i = 2; i < process.argv.length; i++) {
  if (!process.argv[i].startsWith('--')) throw new Error(`unexpected argument ${process.argv[i]}`);
  opt[process.argv[i].slice(2)] = process.argv[++i];
}
if (!opt.pianola) throw new Error('--pianola is required');
const shards = Math.max(1, Math.min(16, Number(opt.shards || 1) | 0));
const corpus = JSON.parse(readFileSync(join(opt.pianola, 'corpus.json'), 'utf8'));
const eligible = Object.entries(corpus).flatMap(([id, p]) => {
  const sha256 = /\/([0-9a-f]{64})\.sb3$/.exec(p.url)?.[1];
  return sha256 && existsSync(join(opt.pianola, 'recordings', `${id}.json`)) ? [id] : [];
});
let ids;
const wanted = String(opt.ids || '').trim();
if (!wanted || wanted === 'smoke') {
  ids = '164324717 307476661 395531778 425324462 557412338 1368517951 1333527871'.split(/\s+/);
} else if (wanted === 'all') {
  ids = eligible;
} else {
  ids = wanted.split(/[,\s]+/).filter(Boolean);
}
if (!ids.length) throw new Error('no project ids');
if (ids.some(id => !/^\d+$/.test(id))) throw new Error(`bad project id in ${ids.join(' ')}`);
const missing = ids.filter(id => !eligible.includes(id));
if (missing.length) throw new Error(`ids without Scratch 3 pinned recordings: ${missing.join(' ')}`);
const groups = Array.from({ length: Math.min(shards, ids.length) }, () => []);
ids.forEach((id, i) => groups[i % groups.length].push(id));
const include = groups.filter(g => g.length).map((g, i) => ({ part: i + 1, ids: g.join(','), count: g.length }));
const matrix = JSON.stringify({ include });
console.log(`${ids.length} projects in ${include.length} shard(s)`);
for (const row of include) console.log(`shard ${row.part}: ${row.count} projects`);
if (opt['github-output']) appendFileSync(opt['github-output'], `matrix=${matrix}\nids=${ids.join(',')}\n`);
