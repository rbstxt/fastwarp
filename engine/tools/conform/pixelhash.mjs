// Replays a project with drawing on and prints a hash of the final frame's picture.
// usage: node tools/conform/pixelhash.mjs --manifest all.json --recordings DIR --ids a,b --corpus-root replay --out out.json
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { serve } from '../ref/server.mjs';
import { launch, pagePath } from './common.mjs';

const opt = {}, argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) opt[argv[i].slice(2)] = argv[++i];
const manifest = JSON.parse(readFileSync(opt.manifest, 'utf8'));
const ids = (opt.ids ?? '').split(/[,\s]+/).filter(Boolean);
const corpusRoot = opt['corpus-root'] ?? 'replay';
const out = {};
for (const entry of manifest) {
  if (ids.length && !ids.includes(String(entry.id))) continue;
  const recording = JSON.parse(readFileSync(resolve(`${opt.recordings}/${entry.id}.json`), 'utf8'));
  if (entry.frames) recording.frames = Math.min(recording.frames, entry.frames);
  const budget = +(entry.budgetMs ?? opt.budget ?? Math.round(recording.frames * 1000 / (recording.framerate || 30)));
  const corpusId = `${corpusRoot}/${entry.project ?? entry.id}`;
  const s = await serve(), br = await launch();
  const page = await br.newPage({ viewport: { width: 480, height: 360 } });
  page.setDefaultTimeout(180_000);
  const errors = [];
  page.on('pageerror', e => errors.push(String(e).slice(0, 400)));
  try {
    await page.goto(`http://127.0.0.1:${s.address().port}/${pagePath('bw')}`);
    await page.addScriptTag({ url: `http://127.0.0.1:${s.address().port}/tools/conform/replay-page.js` });
    await page.evaluate(async id => { Replay.install(); return ref.load(id, { virtual: false, seed: 1 }); }, corpusId);
    await page.evaluate(([rec]) => Replay.prepare('bw', rec, { withDrawing: true }), [recording]);
    const outcome = await page.evaluate(([rec, id, budgetMs]) => Replay.run(rec, { id, budgetMs, withDrawing: true, maxFrames: 0 }), [recording, entry.id, budget])
      .catch(e => ({ error: String(e && e.message || e).slice(0, 800) }));
    const shot = await page.evaluate(() => {
      const data = window.ref.shot();
      let h = 0x811c9dc5;
      for (let i = 0; i < data.length; i++) { h ^= data.charCodeAt(i); h = Math.imul(h, 0x01000193); }
      return {hash: (h >>> 0).toString(16), length: data.length};
    }).catch(e => ({error: String(e && e.message || e).slice(0, 300)}));
    out[String(entry.id)] = {frames: outcome.frames, recorded: outcome.recorded, scriptMs: outcome.scriptMs, drawMs: outcome.drawMs, error: outcome.error, errors, shot};
    console.error(`${entry.id}: frames ${outcome.frames} shot ${shot.hash ?? shot.error}`);
  } catch (e) {
    out[String(entry.id)] = {error: String(e && e.stack || e).slice(0, 800), errors};
  } finally {
    await Promise.race([br.close().catch(() => {}), new Promise(r => setTimeout(r, 3000))]);
    s.close();
  }
}
mkdirSync(dirname(resolve(opt.out)), { recursive: true });
writeFileSync(resolve(opt.out), JSON.stringify(out));
console.log('wrote', opt.out);
process.exit(0);
