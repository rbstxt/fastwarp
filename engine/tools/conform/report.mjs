// Turns the RESULT lines of real.mjs (the logs of a speed.yml run or of colab.sh) into docs/speed: every result as JSON, the
// tables in docs/speed/README.md, and the two charts README.md shows.
//   node engine/tools/conform/report.mjs <log file> <run url or how it was run> <commit> [titles.json: {id: title}]
import fs from 'node:fs';

const [log, run, commit, titleFile] = process.argv.slice(2);
if (!commit) throw new Error('usage: report.mjs <log file> <run url or how it was run> <commit> [titles.json]');
const out = new URL('../../../docs/speed/', import.meta.url);
const titles = titleFile ? JSON.parse(fs.readFileSync(titleFile)) : {};
const HEAVY = 16.7;

const median = a => { a = [...a].sort((x, y) => x - y); const n = a.length; return n % 2 ? a[(n - 1) / 2] : (a[n / 2 - 1] + a[n / 2]) / 2; };
const results = fs.readFileSync(log, 'utf8').split('\n').map(line => line.match(/RESULT (\{.*\})/)?.[1]).filter(Boolean).map(JSON.parse);
if (new Set(results.map(r => r.id)).size !== results.length) throw new Error('a project appears twice');
// TurboWarp goes round a waiting loop until its time is up (thousands of times a frame) where BloodWarp stops. That
// saves CPU but does not make the project faster, so such projects are left out of the charts and the medians.
const spins = x => !x.passes && x.twPasses > 1000 && x.bwPasses < x.twPasses / 100;
const rows = results.map(r => {
  const reps = r.reps.filter(x => Number.isFinite(x.ratio)), of = key => median(reps.map(x => x[key]));
  if (!reps.length) return { id: r.id, title: titles[r.id] ?? '', group: 'none', errors: [...new Set(r.reps.flatMap(x => x.errors ?? []).filter(x => typeof x === 'string'))] };
  const tw = of('tw'), waits = reps.filter(spins).length * 2 > reps.length;
  return {
    id: r.id, title: titles[r.id] ?? '', group: waits ? 'waits' : tw > HEAVY ? 'heavy' : 'light',
    ratio: of('ratio'), low: Math.min(...reps.map(x => x.ratio)), high: Math.max(...reps.map(x => x.ratio)), reps: reps.length,
    byWork: reps.filter(x => x.passes).length * 2 > reps.length, tw, bw: of('bw'), twP95: of('twP95'), bwP95: of('bwP95'), frames: Math.min(...reps.flatMap(x => x.frames)),
  };
}).sort((a, b) => (b.ratio ?? 0) - (a.ratio ?? 0));
const group = name => rows.filter(row => row.group === name);
const heavy = group('heavy'), light = group('light'), waits = group('waits'), none = group('none'), timed = [...heavy, ...light];
const REPS = Math.max(...results.map(r => r.reps.length));
const machine = [...new Set(results.map(r => `${r.cpu}, ${r.gpu}`))];
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(new URL('results.json', out), `${JSON.stringify({ run, commit, machine, results }, null, 1)}\n`);

const x = n => `${n.toFixed(n < 10 ? 1 : 0)}倍`, ms = n => n < 1 ? n.toFixed(2) : n.toFixed(1);
const esc = s => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
// Full-width characters take twice the room.
const clip = (s, max) => { let n = 0, r = ''; for (const c of s) { n += c.codePointAt(0) > 0x2000 ? 2 : 1; if (n > max) return `${r.trimEnd()}…`; r += c; } return r; };
const name = (row, max = 34) => row.title ? clip(row.title.replace(/\s+/g, ' ').trim(), max) : `作品 ${row.id}`;

const THEMES = {
  light: { bg: '#ffffff', ink: '#191919', soft: '#666666', grid: '#e4e4e4', bar: '#257de0' },
  dark: { bg: '#191919', ink: '#efefef', soft: '#9c9c9c', grid: '#383838', bar: '#338ced' },
};
const W = 860;
const svg = (t, height, title, sub, body) => `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${height}" viewBox="0 0 ${W} ${height}" role="img" aria-label="${esc(title)}" font-family="-apple-system,'Hiragino Sans','Noto Sans JP','Yu Gothic',Meiryo,sans-serif" font-size="13">
<rect width="${W}" height="${height}" fill="${t.bg}"/>
<text x="24" y="34" font-size="18" font-weight="600" fill="${t.ink}">${esc(title)}</text>
<text x="24" y="56" fill="${t.soft}">${esc(sub)}</text>
${body.join('\n')}
</svg>
`;
// A bar whose far end is rounded and whose base is square.
const across = (x0, y, w, h, fill, tip) => { const r = Math.min(4, w); return `<path d="M${x0} ${y}h${(w - r).toFixed(1)}q${r} 0 ${r} ${r}v${h - 2 * r}q0 ${r} ${-r} ${r}h${(r - w).toFixed(1)}z" fill="${fill}"><title>${esc(tip)}</title></path>`; };
const up = (x0, base, w, h, fill, tip) => { const r = Math.min(4, h); return h ? `<path d="M${x0} ${base}v${r - h}q0 ${-r} ${r} ${-r}h${w - 2 * r}q${r} 0 ${r} ${r}v${h - r}z" fill="${fill}"><title>${esc(tip)}</title></path>` : ''; };

function heavyChart(t) {
  const left = 284, right = W - 64, top = 100, row = 26, bottom = top + heavy.length * row, max = Math.ceil(Math.max(3, ...heavy.map(r => r.ratio)));
  const at = v => left + (right - left) * v / max, body = [];
  for (let v = 0; v <= max; v++) body.push(`<path d="M${at(v)} ${top - 6}V${bottom}" stroke="${t.grid}"/><text x="${at(v)}" y="${bottom + 20}" text-anchor="middle" fill="${t.soft}">${v}倍</text>`);
  heavy.forEach((r, i) => {
    const y = top + i * row;
    body.push(`<text x="${left - 12}" y="${y + 14}" text-anchor="end" fill="${t.ink}">${esc(name(r))}</text>`,
      across(at(0), y + 1, at(r.ratio) - at(0), 16, t.bar, `${r.title || r.id}: ${r.ratio.toFixed(2)}倍（${r.reps} 回の範囲 ${r.low.toFixed(2)}～${r.high.toFixed(2)}）`),
      `<text x="${at(r.ratio) + 7}" y="${y + 14}" fill="${t.ink}" font-weight="600" stroke="${t.bg}" stroke-width="4" paint-order="stroke">${x(r.ratio)}</text>`);
  });
  body.unshift(`<path d="M${at(1)} ${top - 6}V${bottom}" stroke="${t.soft}" stroke-width="1.5" stroke-dasharray="6 4"/><text x="${at(1)}" y="${top - 13}" text-anchor="middle" fill="${t.soft}">TurboWarp = 1倍</text>`);
  const twice = heavy.filter(r => r.ratio >= 2).length;
  return svg(t, bottom + 38, `重い作品 ${heavy.length} 本のうち ${twice} 本が 2 倍以上`, `TurboWarp を 1 としたときの BloodWarp の速さ（${REPS} 回の中央値）。待ち時間だけの作品は除く`, body);
}
const BINS = [[0, 1, '1倍未満'], [1, 1.5, '1～1.5倍'], [1.5, 2, '1.5～2倍'], [2, 3, '2～3倍'], [3, 5, '3～5倍'], [5, 10, '5～10倍'], [10, Infinity, '10倍以上']];
const bin = ([from, to]) => timed.filter(r => r.ratio >= from && r.ratio < to).length;
function allChart(t) {
  const base = 262, tall = 150, step = (W - 48) / BINS.length, most = Math.max(...BINS.map(bin)), body = [];
  BINS.forEach((b, i) => {
    const n = bin(b), h = Math.round(tall * n / most), cx = 24 + step * (i + 0.5);
    body.push(up(cx - 12, base, 24, h, t.bar, `${b[2]}: ${n} 本`), `<text x="${cx}" y="${base - h - 8}" text-anchor="middle" font-weight="600" fill="${t.ink}">${n}</text>`, `<text x="${cx}" y="${base + 20}" text-anchor="middle" fill="${t.soft}">${b[2]}</text>`);
  });
  body.push(`<path d="M24 ${base}H${W - 24}" stroke="${t.grid}"/>`);
  return svg(t, base + 38, `軽い作品も含めた ${timed.length} 本の中央値は ${median(timed.map(r => r.ratio)).toFixed(1)} 倍`, '速さの倍率ごとの作品数。待ち時間だけの作品は除く', body);
}
for (const [mode, t] of Object.entries(THEMES)) {
  fs.writeFileSync(new URL(`heavy-${mode}.svg`, out), heavyChart(t));
  fs.writeFileSync(new URL(`all-${mode}.svg`, out), allChart(t));
}

const cell = s => s.replace(/\|/g, '\\|');
const table = list => ['| 作品 | 倍率 | 最小～最大 | TurboWarp ms（中央値 / 95%） | BloodWarp ms（中央値 / 95%） | 比較したフレーム |', '| --- | ---: | ---: | ---: | ---: | ---: |',
  ...list.map(r => `| [${cell(name(r, 60)).replace(/[[\]]/g, '\\$&')}](https://scratch.mit.edu/projects/${r.id}) | ${r.ratio.toFixed(2)}${r.byWork ? ' ※' : ''} | ${r.low.toFixed(2)}～${r.high.toFixed(2)} | ${ms(r.tw)} / ${ms(r.twP95)} | ${ms(r.bw)} / ${ms(r.bwP95)} | ${r.frames} |`)].join('\n');
const count = (list, k) => list.filter(r => r.ratio >= k).length;
const page = new URL('README.md', out), text = fs.existsSync(page) ? fs.readFileSync(page, 'utf8') : '<!-- results -->\n';
fs.writeFileSync(page, `${text.split('<!-- results -->')[0]}<!-- results -->
<!-- この下は engine/tools/conform/report.mjs が書きます -->
- 計測: ${/^https:/.test(run) ? `[GitHub Actions の実行記録](${run})` : run}、コミット ${commit}、${REPS} 回ずつ
- 機械: ${machine.join(' / ')}
- 生の結果: [results.json](results.json)

| 区分 | 作品数 | 中央値 | 2 倍以上 | 1 倍未満 |
| --- | ---: | ---: | ---: | ---: |
${[['重い作品', heavy], ['軽い作品', light], ['待ち時間だけの作品', waits]].filter(([, l]) => l.length).map(([n, l]) => `| ${n} | ${l.length} | ${median(l.map(r => r.ratio)).toFixed(2)} | ${count(l, 2)} | ${l.length - count(l, 1)} |`).join('\n')}

## 重い作品

${table(heavy)}

## 軽い作品

${table(light)}
${waits.length ? `\n## 待ち時間だけの作品\n\n${table(waits)}\n` : ''}${none.length ? `\n## 測れなかった作品\n\n${none.map(r => `- [${name(r, 60)}](https://scratch.mit.edu/projects/${r.id})${r.errors.length ? `: ${r.errors[0].slice(0, 200)}` : ''}`).join('\n')}\n` : ''}`);
console.log(JSON.stringify({ projects: rows.length, heavy: heavy.length, heavyMedian: median(heavy.map(r => r.ratio)), heavyTwice: count(heavy, 2), heavySlower: heavy.length - count(heavy, 1), light: light.length, waits: waits.map(r => [r.id, +r.ratio.toFixed(1)]), none: none.map(r => r.id), over10: timed.filter(r => r.ratio >= 10).map(r => r.id) }));
