// Temporary: where BloodWarp spends real-clock frame time in the compute-heavy projects.
import { serve } from '../../tools/ref/server.mjs';
import { launch, openProject } from '../../tools/conform/common.mjs';

const ids = process.argv.slice(2);
const server = await serve(), browser = await launch();
const kind = ({ functionName: name, url }) => {
  if (/rt\.wasm/.test(url)) return 'runtime';
  if (/^wasm:|wasm-function/.test(url) || /^wasm-function/.test(name)) return 'code';
  if (/web\/render\//.test(url)) return 'draw';
  if (name === '(idle)' || name === '(program)' || name === '(root)' || name === 'readPixels') return null;
  if (name === '(garbage collector)') return 'gc';
  return url ? 'host' : 'browser';
};
for (const id of ids) {
  try {
    const { page } = await openProject(browser, server, 'bw', id, { virtual: false, seed: 1 });
    await page.evaluate(async () => { ref.flag(); for (let i = 0; i < 30; i++) await ref.step(1, { budget: 1e9 }); });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Profiler.enable'); await cdp.send('Profiler.setSamplingInterval', { interval: 250 }); await cdp.send('Profiler.start');
    const cpu = await page.evaluate(async () => { const out = []; for (let i = 0; i < 60; i++) { const r = await ref.step(1, { budget: 1e9 }); out.push(r.cpu[0] ?? 0); } return out; });
    const { profile } = await cdp.send('Profiler.stop'), nodes = new Map(profile.nodes.map(n => [n.id, n.callFrame])), sum = {}, by = {};
    const frames = cpu.length;
    profile.samples.forEach((s, i) => {
      const f = nodes.get(s), k = kind(f), ms = profile.timeDeltas[i] / 1000 / frames;
      if (!k) return;
      sum[k] = (sum[k] ?? 0) + ms;
      const name = `${k} ${f.functionName.slice(0, 70)}:${f.columnNumber}`;
      by[name] = (by[name] ?? 0) + ms;
    });
    const all = Object.values(sum).reduce((a, b) => a + b, 0), share = k => `${k} ${(sum[k] ?? 0).toFixed(2)} (${Math.round(100 * (sum[k] ?? 0) / all)}%)`;
    console.log(`${id}\tms/frame ${all.toFixed(2)}\t${['code', 'runtime', 'host', 'draw', 'browser', 'gc'].map(share).join('\t')}`);
    for (const [k, v] of Object.entries(by).sort((a, b) => b[1] - a[1]).slice(0, 30)) console.log(`   ${v.toFixed(3)} ${k}`);
    await page.close();
  } catch (e) { console.log(`${id}\tstopped: ${String(e).slice(0, 300)}`); process.exitCode = 1; }
}
await browser.close(); server.close();
