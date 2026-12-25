// turns.mjs 回数 dist,dist,… 作品… : 作品ごとにdistを交互に動かし、最速と基準との比を並べる
import {execFileSync} from 'child_process';
const [n, ds, ...fs] = process.argv.slice(2), D = ds.split(','); const all = D.map(() => 0);
for (const f of fs) { const best = D.map(() => 0), sum = new Set();
  for (let k = 0; k < +n; k++) for (let i = 0; i < D.length; i++) { const j = (i + k) % D.length;
    const o = execFileSync('node', [import.meta.dirname + '/bn.mjs', D[j], f], {encoding: 'utf8', env: {...process.env, REPS: '1'}, stdio: ['ignore', 'pipe', 'ignore']}), m = /最速 ([\d.]+).*検算 (\S+)/.exec(o);
    if (m) { best[j] = Math.max(best[j], +m[1]); sum.add(m[2]); } }
  best.forEach((b, i) => { all[i] += Math.log(b / best[0]); });
  console.log('##', f.padEnd(24), best[0].toFixed(0).padStart(14), ...best.map(b => (b / best[0]).toFixed(3)), sum.size > 1 && !/sched/.test(f) ? '検算が違う' : ''); }
console.log('## 平均', ...all.map(x => Math.exp(x / fs.length).toFixed(3)), D.join(' '));
