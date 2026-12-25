// The costumes of projects in TurboWarp and in FastWarp Native: sizes, centres and how many texels differ.
// Prints numbers and kinds of files only. usage: pictures.mjs NATIVE ID...
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { launch, openProject, root } from './common.mjs';
import { serve } from '../ref/server.mjs';
const [native, ...ids] = process.argv.slice(2);
const server = await serve(0), sums = {};
const browser = await launch();
for (const id of ids) {
  const dir = mkdtempSync(`${tmpdir()}/pictures-`);
  try {
    const project = JSON.parse(readFileSync(`${root}corpus/${id}/project.json`, 'utf8'));
    const run = spawnSync(native, ['run', `${root}corpus/${id}`, '--frames', '1', '--limit', '1'], { env: { ...process.env, FASTWARP_PICTURES: dir }, timeout: 120_000 });
    const { page } = await openProject(browser, server, 'tw', id);
    let global = 0, same = 0, all = 0; const odd = [];
    for (const t of project.targets) for (const [i, c] of t.costumes.entries()) {
      const file = `${dir}/${global++}`; if (!existsSync(file)) continue;
      const tw = await page.evaluate(async ([name, stage, i]) => {
        const t = ref.vm.runtime.targets.find(t => t.isOriginal && t.isStage === stage && t.getName() === name), c = t?.getCostumes()[i], skin = c && ref.render._allSkins[c.skinId];
        if (!skin) return null;
        const [cx, cy] = skin.rotationCenter; let w = 0, h = 0, data = '';
        try { skin.updateSilhouette([100, 100]); } catch (e) { return { size: skin.size, cx, cy, w: -1, h: -1, data: '' }; }
        const s = skin._silhouette; s.unlazy?.(); w = s._width; h = s._height;
        if (w * h && w * h <= 4e6 && s._colorData) {
          const out = new Uint8ClampedArray(s._colorData.length), d = s._colorData;
          for (let k = 0; k < d.length; k += 4) { const a = d[k + 3] / 255; out[k] = d[k] * a; out[k + 1] = d[k + 1] * a; out[k + 2] = d[k + 2] * a; out[k + 3] = d[k + 3]; }
          data = await new Promise(r => { const f = new FileReader(); f.onload = () => r(f.result.slice(f.result.indexOf(',') + 1)); f.readAsDataURL(new Blob([out])); });
        }
        return { size: skin.size, cx, cy, w, h, data };
      }, [t.name, t.isStage, i]);
      if (!tw) continue;
      const b = readFileSync(file), nl = b.indexOf(10), [mw, mh, cx, cy, w, h] = b.toString('latin1', 0, nl).split(' ').map(Number), mine = b.subarray(nl + 1), his = Buffer.from(tw.data, 'base64');
      let differ = 0, most = 0, alpha = 0;
      if (w === tw.w && h === tw.h && mine.length === his.length) for (let k = 0; k < mine.length; k += 4) {
        let d = 0; for (let j = 0; j < 4; j++) d = Math.max(d, Math.abs(mine[k + j] - his[k + j]));
        if (d) { differ++; most = Math.max(most, d); if ((mine[k + 3] > 0) !== (his[k + 3] > 0)) alpha++; }
      }
      const near = (a, b) => Math.abs(a - b) < 1e-4, sizes = near(mw, tw.size[0]) && near(mh, tw.size[1]) && near(cx, tw.cx) && near(cy, tw.cy), kind = c.dataFormat + (c.dataFormat === 'svg' ? '' : ' res' + (c.bitmapResolution ?? '-'));
      const sum = sums[kind] ??= { all: 0, same: 0, sizes: 0, shape: 0 };
      all++; sum.all++; sum.sizes += !sizes; sum.shape += w !== tw.w || h !== tw.h;
      if (sizes && !differ && w === tw.w && h === tw.h) { same++; sum.same++; } else if (c.dataFormat !== 'svg' || !sizes || w !== tw.w || h !== tw.h)
        odd.push(`${kind} native ${[mw, mh, cx, cy]} ${w}x${h} tw ${[...tw.size, tw.cx, tw.cy]} ${tw.w}x${tw.h} differ ${differ} most ${most} edge ${alpha}`);
    }
    console.log(`${id}: ${same} of ${all} the same${run.status === 0 ? '' : ' (native status ' + run.status + ')'}`);
    const seen = {}; for (const o of odd) { const k = o.split(' ')[0]; if ((seen[k] = (seen[k] ?? 0) + 1) <= 6) console.log('  ', o); }
    await page.close();
  } catch (e) { console.log(`${id}: ${String(e?.message ?? e).split('\n')[0].slice(0, 160)}`); }
  rmSync(dir, { recursive: true, force: true });
}
console.log(JSON.stringify(sums));
await browser.close(); server.close();
