// Makes a manifest for replay.mjs and fetch-replay.mjs from TurboWarp's pianola (https://github.com/TurboWarp/pianola), a
// corpus of real projects with a recorded play of each. ScratchBench's own projects come from it.
//
// usage: node tools/conform/pianola.mjs PIANOLA_DIR ID|K/N OUT.json     K/N: every Nth project from K on
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

/** So much of a recording is played at most, and for so long. */
const FRAMES = 600, BUDGET_MS = 10_000;

const [dir, part, out] = process.argv.slice(2);
const [k, n] = part.includes('/') ? part.split('/').map(Number) : [null, null];
const all = Object.entries(JSON.parse(readFileSync(`${dir}/corpus.json`, 'utf8')))
  .map(([id, { title, url }]) => ({ id, title, sha256: /([0-9a-f]{64})\.sb3$/.exec(url)?.[1] }))
  .filter(p => p.sha256 && existsSync(`${dir}/recordings/${p.id}.json`)); // the others are Scratch 2 projects
const chosen = all.filter((p, i) => (n ? i % n === k : p.id === part));
writeFileSync(out, JSON.stringify(chosen.map(p => ({ ...p, frames: FRAMES, budgetMs: BUDGET_MS }))));
console.log(`${chosen.length} of ${all.length} projects`);
