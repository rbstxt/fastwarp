// Fetches the seven light projects used to study the first three frames of a replay, and their
// recordings, into corpus/ (git-ignored). Project files are other people's work and are never kept
// in the repository.
//
// usage: node tools/conform/fetch-first.mjs [--ids a,b] [--corpus corpus/replay] [--recordings corpus/first-recordings]
import { readFileSync, writeFileSync, mkdirSync, rmSync, renameSync, readdirSync, existsSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

export const FIRST_IDS = ['318213127', '413927134', '625878759', '258666126', '1044907724', '16586232', '1187984452'];
const BLOBS = {
  // Pinned by scratch-bench's projects/manifest.json and TurboWarp's pianola.
  '318213127': '2477a5f1428078cadb92d2381d28ed3bb1e205463bf1d730fc0ad70d85522408',
  '1044907724': '6fd8d1a90abb3564f88e4ca8cb8792dfd5852196d2ab048df666c1f9eaee8c0a',
};
const RECORDINGS = {
  '318213127': 'https://raw.githubusercontent.com/gradylink/scratch-bench/2e07c81779cbc4d4af0880df99f39cae0358e2cb/projects/recordings/318213127.json',
  '1044907724': 'https://raw.githubusercontent.com/TurboWarp/pianola/895c94ac6ede4764cbe06391abdf5c398137c9c0/recordings/1044907724.json',
};

const opt = {};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) opt[argv[i].slice(2)] = argv[++i];
const ids = (opt.ids ?? FIRST_IDS.join(',')).split(/[,\s]+/).filter(Boolean);
const corpus = resolve(opt.corpus ?? 'corpus/replay');
const recordings = resolve(opt.recordings ?? 'corpus/first-recordings');
mkdirSync(corpus, { recursive: true });
mkdirSync(recordings, { recursive: true });

const get = async (url, attempts = 4) => {
  let last;
  for (let i = 0; i < attempts; i++) {
    try {
      const r = await fetch(url);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return Buffer.from(await r.arrayBuffer());
    } catch (e) {
      last = e;
      await new Promise(r => setTimeout(r, 400 * 2 ** i));
    }
  }
  throw new Error(`${url}: ${last?.message ?? last}`);
};

const unpack = (bytes, dir) => {
  const tmp = join(tmpdir(), `first-${process.pid}-${Date.now()}`);
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  const sb3 = join(tmp, 'project.sb3');
  writeFileSync(sb3, bytes);
  execFileSync('unzip', ['-q', '-o', sb3, '-d', tmp]);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, 'assets'), { recursive: true });
  renameSync(join(tmp, 'project.json'), join(dir, 'project.json'));
  for (const name of readdirSync(tmp)) {
    const p = join(tmp, name);
    if (name === 'project.sb3' || name === 'project.json') continue;
    if (statSync(p).isFile()) renameSync(p, join(dir, 'assets', name));
  }
  rmSync(tmp, { recursive: true, force: true });
};

const fromScratch = async (id, dir) => {
  const meta = JSON.parse((await get(`https://api.scratch.mit.edu/projects/${id}`)).toString('utf8'));
  const token = meta.project_token;
  if (!token) throw new Error(`${id}: no project_token`);
  const project = await get(`https://projects.scratch.mit.edu/${id}?token=${encodeURIComponent(token)}`);
  const json = JSON.parse(project.toString('utf8'));
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, 'assets'), { recursive: true });
  writeFileSync(join(dir, 'project.json'), project);
  const assets = new Set();
  for (const t of json.targets ?? []) for (const x of [...(t.costumes ?? []), ...(t.sounds ?? [])]) if (x.md5ext) assets.add(x.md5ext);
  const list = [...assets];
  let at = 0;
  const worker = async () => {
    while (at < list.length) {
      const name = list[at++];
      const file = join(dir, 'assets', name);
      if (existsSync(file)) continue;
      const bytes = await get(`https://assets.scratch.mit.edu/${name}`);
      writeFileSync(file, bytes);
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
};

for (const id of ids) {
  const dir = join(corpus, id);
  if (existsSync(join(dir, 'project.json')) && existsSync(join(dir, 'assets'))) {
    console.log(`${id}\tproject cached`);
  } else if (BLOBS[id]) {
    const bytes = await get(`https://blobs.turbowarp.xyz/benchmarks/v1/${BLOBS[id]}.sb3`);
    const sha = createHash('sha256').update(bytes).digest('hex');
    if (sha !== BLOBS[id]) throw new Error(`${id}: sha256 ${sha} != ${BLOBS[id]}`);
    unpack(bytes, dir);
    console.log(`${id}\tblob ${sha.slice(0, 12)}\t${bytes.length} bytes`);
  } else {
    await fromScratch(id, dir);
    console.log(`${id}\tscratch`);
  }

  const recFile = join(recordings, `${id}.json`);
  if (!existsSync(recFile)) {
    if (RECORDINGS[id]) {
      writeFileSync(recFile, await get(RECORDINGS[id]));
      console.log(`${id}\trecording fetched`);
    } else {
      const passes = Array.from({ length: 300 }, () => 1);
      writeFileSync(recFile, JSON.stringify({ framerate: 30, frames: 300, passes, inputs: [{ frame: 0, type: 'greenFlag' }] }));
      console.log(`${id}\trecording synthetic`);
    }
  }
}
