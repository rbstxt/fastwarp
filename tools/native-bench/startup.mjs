// Start-up time and peak memory of fastwarp-run: how long from spawning the process until a project's scripts could start.
// usage: node tools/native-bench/startup.mjs [--runs N] [--env NAME=VALUE]... project.json binary[=name] ...
// Several binaries take turns, so that a busy machine is equally unfair to all of them. A binary may carry arguments:
// "path/fastwarp-run --engine engine/dist=old". Peak memory is VmHWM, which Linux keeps per program image; the
// maxrss of wait4 is not used because a child starts with the maxrss of the process that forked it.
import fs from 'fs'; import { spawn } from 'child_process'; import { performance } from 'perf_hooks';
const args = process.argv.slice(2); let runs = 20; const env = { ...process.env };
while (args[0]?.startsWith('--')) { const f = args.shift(), v = args.shift(); if (f === '--runs') runs = +v; else if (f === '--env') { const i = v.indexOf('='); env[v.slice(0, i)] = v.slice(i + 1); } else throw new Error('unknown option ' + f); }
const [project, ...specs] = args;
if (!project || !specs.length) { console.error('usage: startup.mjs [--runs N] [--env NAME=VALUE]... project.json binary[=name] ...'); process.exit(2); }
const bins = specs.map(s => { const m = /^(.*?)(?:=([^=\/]*))?$/.exec(s), cmd = m[1].split(' '); return { cmd, name: m[2] ?? cmd[0].split('/').slice(-1)[0], rows: [] }; });

const once = ({ cmd }) => new Promise((resolve, reject) => {
  const t0 = performance.now(), p = spawn(cmd[0], [...cmd.slice(1), 'startup', project], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '', first = 0;
  p.stdout.on('data', d => { first ||= performance.now() - t0; out += d; });
  p.on('error', reject);
  p.on('close', code => {
    if (code) return reject(new Error(`${cmd.join(' ')}: exit ${code}`));
    const phases = JSON.parse(out); resolve({ wall: first, ...phases });
  });
});
const q = (a, f) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(f * s.length))]; };
for (const b of bins) await once(b); // reads the file into the cache
for (let i = 0; i < runs; i++) for (const b of i % 2 ? [...bins].reverse() : bins) b.rows.push(await once(b));
const keys = [...new Set(bins.flatMap(b => Object.keys(b.rows[0])))], w = Math.max(12, ...bins.map(b => b.name.length + 2));
const load = fs.existsSync('/proc/loadavg') ? fs.readFileSync('/proc/loadavg', 'utf8').split(' ')[0] : '?';
console.log(`${runs} runs, taking turns; median (25%–75%); ms, rss in MB; load average ${load}`);
console.log(''.padEnd(12) + bins.map(b => b.name.padStart(w + 10)).join(''));
for (const k of keys) console.log(k.padEnd(12) + bins.map(b => {
  const v = b.rows.map(r => r[k]).filter(x => x !== undefined); if (!v.length) return '–'.padStart(w + 10);
  const d = k.startsWith('rss') ? 1 : 2; return `${q(v, .5).toFixed(d)} (${q(v, .25).toFixed(d)}–${q(v, .75).toFixed(d)})`.padStart(w + 10);
}).join(''));
