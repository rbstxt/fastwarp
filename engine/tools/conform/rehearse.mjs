// usage: node tools/conform/rehearse.mjs [--reps 3] [--frames 240] [--out out/rehearse/all.json] [ids...]
// Measures the first frames of the real player with and without the rehearsal worker. `engine/oldweb`
// is a copy of engine/web with the base revision's host files; projects come from engine/corpus and
// are never written anywhere else.
import { appendFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { serve } from '../ref/server.mjs';
import { allIds, launch, median, quantile, round, writeJson, parseArgs } from './common.mjs';

const { opt, pos } = parseArgs();
const ids = pos.length ? pos : allIds.slice(0, 12);
const reps = +(opt.reps ?? 3);
const frameCount = +(opt.frames ?? 240);
const delays = String(opt.delays ?? '0,2000').split(',').map(x => +x).filter(x => Number.isFinite(x) && x >= 0);
if (!reps || !frameCount || !delays.length) throw new Error('bad reps, frames or delays');
const variants = opt.old === 'false' ? ['new'] : ['new', 'old'];

const sum = xs => xs.reduce((a, b) => a + b, 0);
const cpuStats = frames => {
    const cpu = frames.map(frame => frame.cpu).filter(x => Number.isFinite(x));
    if (!cpu.length) return {count: 0, total: null, mean: null, median: null, p95: null, max: null};
    return {
        count: cpu.length,
        total: round(sum(cpu), 3),
        mean: round(sum(cpu) / cpu.length, 3),
        median: round(median(cpu), 3),
        p95: round(quantile(cpu, 0.95), 3),
        max: round(Math.max(...cpu), 3)
    };
};
const segment = (frames, first, last) => cpuStats(frames.slice(first - 1, last));

function pageUrl(server, variant) {
    const dir = variant === 'old' ? 'oldweb' : 'web';
    return `http://127.0.0.1:${server.address().port}/${dir}/index.html`;
}


const chromiumPids = new WeakMap();

async function chromiumPid(browser) {
    if (chromiumPids.has(browser)) return chromiumPids.get(browser);
    let session = null;
    try {
        session = await browser.newBrowserCDPSession();
        const {processInfo} = await session.send('SystemInfo.getProcessInfo');
        const browserProcess = (processInfo || []).find(process => process.type === 'browser');
        chromiumPids.set(browser, browserProcess && browserProcess.id > 0 ? browserProcess.id : null);
    } catch (_) {
        chromiumPids.set(browser, null);
    } finally {
        if (session) await session.detach().catch(() => {});
    }
    return chromiumPids.get(browser);
}

async function sampleMemory(page, browser) {
    const pageMemory = await page.evaluate(async () => {
        const out = {jsHeap: performance.memory ? performance.memory.usedJSHeapSize : null, measureMemory: null};
        const measure = performance.measureUserAgentSpecificMemory || performance.measureMemory;
        if (measure) {
            try {
                const measured = await measure.call(performance);
                out.measureMemory = measured.bytes || null;
            } catch (_) { /* not available in every headless configuration */ }
        }
        return out;
    }).catch(() => ({jsHeap: null, measureMemory: null}));
    pageMemory.processRss = null;
    try {
        const rootPid = await chromiumPid(browser);
        if (rootPid) {
            const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,rss='], {encoding: 'utf8'});
            const children = new Map(), rss = new Map();
            for (const line of rows.split('\n')) {
                const parts = line.trim().split(/\s+/).map(Number);
                if (parts.length < 3 || parts.some(x => !Number.isFinite(x))) continue;
                const [pid, ppid, memory] = parts;
                rss.set(pid, memory * 1024);
                if (!children.has(ppid)) children.set(ppid, []);
                children.get(ppid).push(pid);
            }
            let total = 0;
            const queue = [rootPid], seen = new Set();
            while (queue.length) {
                const pid = queue.shift();
                if (seen.has(pid)) continue;
                seen.add(pid);
                total += rss.get(pid) || 0;
                queue.push(...(children.get(pid) || []));
            }
            pageMemory.processRss = total;
            pageMemory.processes = [...seen].map(pid => ({pid, bytes: rss.get(pid) || 0})).sort((a, b) => b.bytes - a.bytes).slice(0, 6);
        }
    } catch (_) { /* ps is a diagnostic fallback, never the measurement itself */ }
    return pageMemory;
}

async function measure(server, variant, id, delay, {memory = false} = {}) {
    const started = Date.now();
    let browser = null, page = null;
    try {
        browser = await launch();
        page = await browser.newPage({viewport: {width: 480, height: 360}});
        const errors = [];
        page.on('pageerror', error => errors.push(String(error).slice(0, 500)));
        page.on('console', message => { if (message.type() === 'error') errors.push(message.text().slice(0, 500)); });
        await page.goto(pageUrl(server, variant));
        await page.waitForFunction(() => window.ref && window.ref.player, null, {timeout: 10000});

        const opened = await page.evaluate(async ([id, variantDir]) => {
            const player = window.ref.player;
            const {loadProject} = await import(`/${variantDir}/host/loader.js`);
            const start = performance.now();
            const result = await player.open(options => loadProject(id, Object.assign(options, {saved: true})), () => {});
            const end = performance.now();
            return {
                loadMs: end - start,
                openedAt: end,
                compileMs: result.timing.compile,
                instantiateMs: result.timing.instantiate,
                assetsMs: result.timing.assets,
                framerate: result.runtime.config.framerate
            };
        }, [id, variant === 'old' ? 'oldweb' : 'web']);

        const setup = await page.evaluate(() => {
            const player = window.ref.player;
            const runtime = player.runtime;
            if (runtime.renderer) runtime.renderer.isBehind = () => false;
            const measure = window.measure = {
                frames: [], flagAt: null, drawMs: 0, warmupStarts: 0, warmupOutcomes: [], warmupCancels: []
            };
            // Report script time separately from renderer work inside drawFrame; rehearsal warms only scripts.
            const drawFrame = runtime.drawFrame.bind(runtime);
            runtime.drawFrame = () => {
                const start = performance.now();
                try {
                    return drawFrame();
                } finally {
                    measure.drawMs += performance.now() - start;
                }
            };
            const step = runtime.step.bind(runtime);
            runtime.step = () => {
                const start = performance.now(), drawStart = measure.drawMs;
                const result = step();
                const end = performance.now();
                const wall = end - start, draw = measure.drawMs - drawStart;
                measure.frames.push({start, end, cpu: Math.max(0, wall - draw), wall, draw, threads: runtime.threads.length});
                return result;
            };
            const greenFlag = runtime.greenFlag.bind(runtime);
            runtime.greenFlag = () => {
                measure.flagAt = performance.now();
                return greenFlag();
            };
            let current = null;
            const watch = warmup => {
                if (!warmup || warmup.__watched) return;
                warmup.__watched = true;
                warmup.outcome.then(outcome => {
                    measure.warmupOutcomes.push({time: performance.now(), reason: outcome.reason, steps: outcome.steps, ms: outcome.ms});
                });
                const cancel = warmup.cancel.bind(warmup);
                warmup.cancel = reason => {
                    measure.warmupCancels.push({time: performance.now(), reason});
                    cancel(reason);
                };
            };
            Object.defineProperty(player, 'warmup', {
                configurable: true,
                get: () => current,
                set: warmup => {
                    current = warmup;
                    if (warmup) {
                        measure.warmupStarts++;
                        watch(warmup);
                    }
                }
            });
            return {framerate: runtime.config.framerate, threads: runtime.threads.length};
        });

        const memoryBefore = memory ? await sampleMemory(page, browser) : null;
        let memoryDuring = null;
        if (delay) {
            const firstWait = memory ? Math.min(600, Math.max(0, delay - 1)) : delay;
            if (firstWait) await page.waitForTimeout(firstWait);
            if (memory) memoryDuring = await sampleMemory(page, browser);
            if (delay - firstWait) await page.waitForTimeout(delay - firstWait);
        }
        const beforeFlag = await page.evaluate(() => ({
            warmupStarts: window.measure.warmupStarts,
            warmupOutcomes: window.measure.warmupOutcomes.slice(),
            warmupActive: Boolean(window.ref.player.warmup),
            frames: window.measure.frames.length
        }));

        await page.evaluate(() => {
            window.measure.clickedAt = performance.now();
            document.querySelector('[data-flag]').click();
        });
        await page.waitForFunction(() => window.measure.flagAt && window.measure.frames.some(frame => frame.start >= window.measure.flagAt), null, {timeout: 10000});
        await page.evaluate(() => window.ref.player.stopLoop());

        const steppedPromise = page.evaluate(async frameCount => {
            const player = window.ref.player;
            const runtime = player.runtime;
            const measure = window.measure;
            const postFlag = () => measure.frames.filter(frame => frame.start >= measure.flagAt);
            const start = performance.now();
            const fps = +runtime.config.framerate === 0 ? 60 : +runtime.config.framerate;
            const period = 1000 / fps;
            let steps = 0;
            while (postFlag().length < frameCount && performance.now() - start < 45000) {
                const at = performance.now();
                runtime.step();
                steps++;
                // Keep the player's own cadence: tier-up compilation has the same idle time it
                // would have after a real green flag, instead of the artificial rush of a tight loop.
                const rest = period - (performance.now() - at);
                if (rest > 0) await new Promise(resolve => setTimeout(resolve, rest));
                else if ((steps & 15) === 0) await new Promise(resolve => setTimeout(resolve, 0));
            }
            return {
                frames: measure.frames,
                flagAt: measure.flagAt,
                clickedAt: measure.clickedAt,
                warmupStarts: measure.warmupStarts,
                warmupOutcomes: measure.warmupOutcomes,
                warmupCancels: measure.warmupCancels,
                postFlag: postFlag().length,
                elapsed: performance.now() - start
            };
        }, frameCount);

        let memoryAfter = null;
        if (memory) {
            // The worker is never allowed to outlive the flag. Sampling five seconds after the click,
            // while the controlled frames continue, is therefore five seconds after its last possible end.
            await page.waitForTimeout(5000);
            memoryAfter = await sampleMemory(page, browser);
        }
        const stepped = await steppedPromise;
        const refErrors = await page.evaluate(() => window.ref.errors || []).catch(() => []);
        errors.push(...refErrors.map(error => String(error).slice(0, 500)));

        const frames = stepped.frames.filter(frame => frame.start >= stepped.flagAt).slice(0, frameCount);
        const first = frames[0] || null;
        const result = {
            ok: frames.length >= Math.min(frameCount, 20) && first,
            id, variant, delay,
            loadMs: round(opened.loadMs), openedAt: round(opened.openedAt), compileMs: round(opened.compileMs), instantiateMs: round(opened.instantiateMs), assetsMs: round(opened.assetsMs),
            warmupBeforeFlag: beforeFlag.warmupStarts,
            warmupActiveAtFlag: beforeFlag.warmupActive,
            warmupOutcomes: stepped.warmupOutcomes,
            warmupCancels: stepped.warmupCancels,
            clickedAt: stepped.clickedAt == null ? null : round(stepped.clickedAt),
            flagAt: stepped.flagAt == null ? null : round(stepped.flagAt),
            flagToFirstMs: first ? round(first.end - stepped.flagAt, 3) : null,
            firstClickMs: first ? round(first.end - stepped.clickedAt, 3) : null,
            firstFrameCpuMs: first ? round(first.cpu, 3) : null,
            frames1_20: segment(frames, 1, 20),
            frames21_120: segment(frames, 21, 120),
            frames121_240: segment(frames, 121, 240),
            late: cpuStats(frames.slice(120)),
            stepped: frames.length,
            samples: frames.map(frame => round(frame.cpu, 3)),
            drawSamples: frames.map(frame => round(frame.draw || 0, 3)),
            wallSamples: frames.map(frame => round(frame.wall == null ? frame.cpu : frame.wall, 3)),
            errors,
            memory: memory ? {before: memoryBefore, during: memoryDuring, after5s: memoryAfter} : null,
            wallMs: Date.now() - started
        };
        return result;
    } catch (error) {
        return {ok: false, id, variant, delay, error: String(error && error.stack || error).slice(0, 800), wallMs: Date.now() - started};
    } finally {
        if (browser) await browser.close().catch(() => {});
    }
}


const geomean = values => {
    const good = values.filter(x => Number.isFinite(x) && x > 0);
    return good.length ? Math.exp(good.reduce((a, x) => a + Math.log(x), 0) / good.length) : null;
};
const fmt = (x, digits = 2) => x == null || !Number.isFinite(x) ? '-' : x.toFixed(digits);

function markdownReport(output) {
    const rows = [];
    const ratios = {flagToFirstMs: [], frames1_20Ms: [], frames21_120Ms: [], lateMs: [], loadMs: []};
    for (const [id, byDelay] of Object.entries(output.projects)) {
        for (const [delay, pair] of Object.entries(byDelay)) {
            const oldM = pair.old || {}, newM = pair.new || {};
            const cell = key => {
                const before = oldM[key]?.median, after = newM[key]?.median;
                const ratio = Number.isFinite(before) && Number.isFinite(after) && after > 0 ? before / after : null;
                if (ratio) ratios[key].push(ratio);
                return {before, after, ratio};
            };
            const first = cell('flagToFirstMs'), early = cell('frames1_20Ms'), middle = cell('frames21_120Ms'), late = cell('lateMs'), load = cell('loadMs');
            rows.push({id, delay: +delay, first, early, middle, late, load});
        }
    }
    const ratioText = ratio => ratio == null ? '-' : `${fmt(ratio, 2)}x`;
    const lineFor = row => `| ${row.id} | ${row.delay} | ${fmt(row.first.before)} → ${fmt(row.first.after)} | ${ratioText(row.first.ratio)} | ${fmt(row.early.before)} → ${fmt(row.early.after)} | ${ratioText(row.early.ratio)} | ${fmt(row.middle.before)} → ${fmt(row.middle.after)} | ${ratioText(row.middle.ratio)} | ${fmt(row.late.before)} → ${fmt(row.late.after)} | ${ratioText(row.late.ratio)} | ${fmt(row.load.before)} → ${fmt(row.load.after)} |`;
    const memoryLines = [];
    for (const [id, byDelay] of Object.entries(output.projects)) {
        for (const [delay, pair] of Object.entries(byDelay)) {
            const mem = variant => {
                const memory = pair[variant]?.memory;
                return memory && memory.samples ? `${fmt(memory.duringDeltaMB)} / ${fmt(memory.after5sDeltaMB)}` : '-';
            };
            memoryLines.push(`| ${id} | ${delay} | ${mem('old')} | ${mem('new')} |`);
        }
    }
    const lines = [
        '### Rehearsal before/after',
        '',
        'Milliseconds are medians of alternating fresh-browser repetitions. Ratios are old/new, so above 1 means the rehearsal is faster. Script time is the sum of CPU milliseconds in the named frames.',
        '',
        '| id | delay ms | flag→first old → new | ratio | frames 1–20 old → new | ratio | frames 21–120 old → new | ratio | late old → new | ratio | load old → new |',
        '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
        ...rows.map(lineFor),
        '',
        `**Geometric-mean ratios:** flag→first ${ratioText(geomean(ratios.flagToFirstMs))}; frames 1–20 ${ratioText(geomean(ratios.frames1_20Ms))}; frames 21–120 ${ratioText(geomean(ratios.frames21_120Ms))}; late ${ratioText(geomean(ratios.lateMs))}.`,
        '',
        'Tab memory is the median increase in measured bytes from just after loading, in MiB: while rehearsal may be running / five seconds after it ended.',
        '',
        '| id | delay ms | old during / after 5 s | new during / after 5 s |',
        '| --- | ---: | ---: | ---: |',
        ...memoryLines,
        ''
    ];
    return lines.join('\n');
}

const server = await serve();
try {
    // The very first Chromium launch pays for executable, font and shader caches that no later
    // repetition pays again. Keep that one-time cost out of the alternating comparison.
    const warmBrowser = await launch();
    try {
        const page = await warmBrowser.newPage();
        await page.goto(pageUrl(server, 'new'));
    } finally {
        await warmBrowser.close().catch(() => {});
    }
    const runs = [];
    for (const [projectIndex, id] of ids.entries()) {
        for (let rep = 0; rep < reps; rep++) {
            const order = (rep + projectIndex) % 2 ? [...variants].reverse() : variants;
            for (const variant of order) {
                for (const delay of delays) {
                    const memory = rep === 0 && delay === Math.max(...delays);
                    const result = await measure(server, variant, id, delay, {memory});
                    runs.push({rep, ...result});
                    const key = `${id} ${variant} ${delay}ms rep${rep}`;
                    if (!result.ok) console.error(`${key} FAILED ${result.error || result.errors?.join('; ') || 'incomplete'}`);
                    else console.error(`${key} first ${result.flagToFirstMs}ms cpu1-20 ${result.frames1_20.total}ms cpu21-120 ${result.frames21_120.total}ms`);
                }
            }
        }
    }

    const projects = {};
    for (const id of ids) {
        projects[id] = {};
        for (const delay of delays) {
            projects[id][delay] = {};
            for (const variant of variants) {
                const good = runs.filter(run => run.id === id && run.variant === variant && run.delay === delay && run.ok);
                const pick = key => good.map(run => {
                    if (key.startsWith('frames')) return run[key].total;
                    if (key === 'late') return run.late.total;
                    return run[key];
                }).filter(x => Number.isFinite(x));
                const stats = key => {
                    const values = pick(key);
                    return values.length ? {median: round(median(values)), min: round(Math.min(...values)), max: round(Math.max(...values)), n: values.length} : null;
                };
                const memValue = sample => sample ? (sample.processRss ?? sample.measureMemory ?? sample.jsHeap) : null;
                const memoryRuns = good.filter(run => run.memory);
                const memoryDelta = key => {
                    const values = memoryRuns.map(run => {
                        const before = memValue(run.memory.before), at = memValue(run.memory[key]);
                        return Number.isFinite(before) && Number.isFinite(at) ? (at - before) / 1048576 : null;
                    }).filter(Number.isFinite);
                    return values.length ? round(median(values), 3) : null;
                };
                projects[id][delay][variant] = {
                    ok: good.length,
                    flagToFirstMs: stats('flagToFirstMs'),
                    firstFrameCpuMs: stats('firstFrameCpuMs'),
                    frames1_20Ms: stats('frames1_20'),
                    frames21_120Ms: stats('frames21_120'),
                    lateMs: stats('late'),
                    loadMs: stats('loadMs'),
                    memory: {
                        samples: memoryRuns.length,
                        duringDeltaMB: memoryDelta('during'),
                        after5sDeltaMB: memoryDelta('after5s')
                    }
                };
            }
        }
    }

    const output = {options: {ids, reps, frameCount, delays, variants}, projects, runs};
    const outFile = opt.out ?? `out/rehearse/${ids.length === 1 ? ids[0] : 'all'}.json`;
    writeJson(outFile, output);
    console.log('RESULT ' + JSON.stringify({projects}));
    const markdown = markdownReport(output);
    console.log(markdown);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown + '\n');
    console.log(`wrote ${outFile}`);
} finally {
    server.close();
}
