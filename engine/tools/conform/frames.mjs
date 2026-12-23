// Temporary diagnosis: per-frame CPU time of a BloodWarp project together with a timing breakdown
// of the renderer methods. usage: node tools/conform/frames.mjs [--frames 180] [--skip 30] id...
import { serve } from '../ref/server.mjs';
import { launch, openProject, parseArgs, median, quantile, round } from './common.mjs';

const { opt, pos } = parseArgs();
const frames = +(opt.frames ?? 180), skip = +(opt.skip ?? 30);
const server = await serve();
const browser = await launch();
try {
    for (const id of pos) {
        const { page } = await openProject(browser, server, 'bw', id, {virtual: false, seed: 1});
        try {
            const report = await page.evaluate(async ([maxFrames]) => {
                const renderer = ref.player.renderer;
                const costumes = renderer.costumes;
                const acc = {};
                const counts = {};
                const active = () => acc;
                const wrap = (obj, name, key) => {
                    const orig = obj[name];
                    if (typeof orig !== 'function') return;
                    obj[name] = function (...args) {
                        const t = performance.now();
                        try { return orig.apply(this, args); }
                        finally {
                            const d = performance.now() - t;
                            acc[key] = (acc[key] || 0) + d;
                            counts[key] = (counts[key] || 0) + 1;
                        }
                    };
                };
                for (const name of ['drawFrame', '_consumePen', '_uploadLines', '_drawStamps', '_addInstance', '_visibleParts',
                    '_addPart', '_addBlocks', '_flushInstances', '_drawSegment', '_programFor', '_selectProgram',
                    '_stillReady', '_prepareCostumeState', '_updatePenSilhouette', '_penChanges', '_drawBubbles', 'finish']) wrap(renderer, name, name);
                for (const name of ['variantFor', '_rasterizeSvgMIP', '_visibleRegion', '_store', 'useNearest',
                    'silhouetteFor', '_evict', 'open']) wrap(costumes, name, 'costumes.' + name);
                wrap(costumes.atlas, 'insert', 'atlas.insert');
                wrap(costumes.atlas, '_paddedSource', 'atlas._paddedSource');
                globalThis.__coverStat = {calls: 0, prove: 0, paint: 0, read: 0, scan: 0, color: 0, opaque: 0, merge: 0, ppaint: 0, pread: 0, pscan: 0, holes: 0};
                globalThis.__storeStat = {insert: 0, upload: 0, stores: 0};
                ref.flag();
                const out = [];
                const now = () => performance.now();
                const start = now();
                while (out.length < maxFrames && now() - start < 10000) {
                    for (const k of Object.keys(acc)) delete acc[k];
                    for (const k of Object.keys(counts)) delete counts[k];
                    const c0 = {...globalThis.__coverStat}, s0 = {...globalThis.__storeStat};
                    const t = now();
                    const r = await ref.step(1, { budget: 1e9 });
                    const d = now() - t;
                    const c1 = globalThis.__coverStat, s1 = globalThis.__storeStat;
                    const cover = {}, store = {};
                    for (const k of Object.keys(c1)) cover[k] = c1[k] - (c0[k] || 0);
                    for (const k of Object.keys(s1)) store[k] = s1[k] - (s0[k] || 0);
                    for (const [k, v] of Object.entries(cover)) if (v) acc['cover.' + k] = v;
                    for (const [k, v] of Object.entries(store)) if (v) acc['store.' + k] = v;
                    out.push({cpu: r.cpu[0], wall: d, acc: {...acc}, counts: {...counts},
                        stamps: renderer.drawStats.stamps, lines: renderer.drawStats.lines, drawCalls: renderer.drawStats.drawCalls,
                        bytes: costumes.bytes, pages: costumes.atlas.pages.length, programs: renderer.instancePrograms.filter(Boolean).length});
                    const rest = 1000 / 30 - (now() - t);
                    if (rest > 0) await new Promise(resolve => setTimeout(resolve, rest));
                }
                return {out, renderer: {drawStats: renderer.drawStats, examined: renderer.examined}};
            }, [frames]);
            const rows = report.out.map((r, i) => ({frame: i + 1, ...r}));
            const cpu = rows.slice(skip).map(r => r.cpu);
            const sorted = [...rows.slice(skip)].sort((a, b) => b.cpu - a.cpu);
            console.log(`\n==== ${id} median ${median(cpu).toFixed(2)} p95 ${quantile(cpu, 0.95).toFixed(2)} max ${Math.max(...cpu).toFixed(2)}`);
            const keys = new Set();
            for (const r of sorted) for (const k of Object.keys(r.acc)) keys.add(k);
            const total = {};
            for (const r of rows.slice(skip)) for (const [k, v] of Object.entries(r.acc)) total[k] = (total[k] || 0) + v;
            console.log('totals ms:', Object.entries(total).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v.toFixed(1)}`).join(', '));
            console.log('cover totals:', Object.entries(total).filter(([k]) => k.startsWith('cover.') || k.startsWith('store.')).map(([k, v]) => `${k} ${v.toFixed(1)}`).join(', '));
            for (const r of sorted.slice(0, 8)) {
                const parts = Object.entries(r.acc).filter(([, v]) => v > 0.05).sort((a, b) => b[1] - a[1])
                    .map(([k, v]) => `${k} ${v.toFixed(2)}${r.counts[k] ? 'x' + r.counts[k] : ''}`).join(', ');
                console.log(` f${r.frame} cpu ${r.cpu.toFixed(2)} stamps ${r.stamps} lines ${r.lines} draws ${r.drawCalls} pages ${r.pages} bytes ${(r.bytes / 1048576).toFixed(1)}M prog ${r.programs} | ${parts}`);
            }
            if (opt.all) for (const r of rows) console.log(`  f${r.frame} cpu ${r.cpu.toFixed(2)}`);
        } finally {
            await page.close().catch(() => {});
        }
    }
} finally {
    await browser.close().catch(() => {});
    server.close();
}
