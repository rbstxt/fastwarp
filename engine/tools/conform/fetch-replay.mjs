// Downloads the projects of a scratch-bench manifest at their pinned SHA-256 and unpacks each into
// corpus/<root>/<id>/{project.json,assets/} for the conform tools. The project files are other
// people's work: nothing is written outside corpus/ (git-ignored) and no .sb3 is kept.
//
// usage: node tools/conform/fetch-replay.mjs --manifest DIR/manifest.json [--root replay]
//          [--corpus corpus] [--ids a,b] [--url https://blobs.turbowarp.xyz/benchmarks/v1]
import { readFileSync, writeFileSync, mkdirSync, rmSync, renameSync, readdirSync, existsSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const opt = {};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--manifest') opt.manifest = argv[++i];
  else if (argv[i].startsWith('--')) opt[argv[i].slice(2)] = argv[++i];
}
if (!opt.manifest) throw new Error('--manifest is required');
const manifest = JSON.parse(readFileSync(opt.manifest, 'utf8'));
const wanted = (opt.ids ?? '').split(/[,\s]+/).filter(Boolean);
const outRoot = resolve(opt.corpus ?? 'corpus', opt.root ?? 'replay');
const baseUrl = (opt.url ?? 'https://blobs.turbowarp.xyz/benchmarks/v1').replace(/\/$/, '');
mkdirSync(outRoot, { recursive: true });

for (const entry of manifest) {
  if (wanted.length && !wanted.includes(String(entry.id))) continue;
  const id = String(entry.id), dir = join(outRoot, id);
  if (existsSync(join(dir, 'project.json')) && existsSync(join(dir, 'assets'))) {
    console.log(`${id}\tcached`);
    continue;
  }
  const url = `${baseUrl}/${entry.sha256}.sb3`;
  let bytes;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const r = await fetch(url);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      bytes = Buffer.from(await r.arrayBuffer());
      break;
    } catch (e) {
      if (attempt === 3) throw new Error(`${id}: ${url}: ${e.message}`);
      await new Promise(r => setTimeout(r, 500 * 2 ** attempt));
    }
  }
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (digest !== entry.sha256) throw new Error(`${id}: SHA-256 ${digest} does not match pinned ${entry.sha256}`);
  const tmp = join(tmpdir(), `replay-${id}-${process.pid}-${Date.now()}`);
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  const sb3 = join(tmp, 'project.sb3');
  writeFileSync(sb3, bytes);
  execFileSync('unzip', ['-q', '-o', sb3, '-d', tmp]);
  const projectJson = join(tmp, 'project.json');
  if (!existsSync(projectJson)) throw new Error(`${id}: sb3 has no project.json`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, 'assets'), { recursive: true });
  renameSync(projectJson, join(dir, 'project.json'));
  for (const name of readdirSync(tmp)) {
    const p = join(tmp, name);
    if (name === 'project.sb3' || name === 'project.json') continue;
    if (statSync(p).isFile()) renameSync(p, join(dir, 'assets', name));
  }
  rmSync(tmp, { recursive: true, force: true });
  console.log(`${id}\t${entry.sha256.slice(0, 12)}\t${bytes.length} bytes\tunpacked`);
}
