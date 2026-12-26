// Steady-state frames at 60 fps in FastWarp and in the rival. After a warm-up, 300 frames
// are measured; one pixel is read back after every frame so queued GPU work is part of the frame.
import {chromium} from 'playwright';
import {execFileSync} from 'node:child_process';

const id = process.argv[2];
const ORDER = +process.argv[3] % 2 ? ['rival', 'fast'] : ['fast', 'rival'];
const WARM_MS = 2000;
const MEASURE_MS = 6000;
const WANT_FRAMES = 300;
let browser;

const usage = async () => {
    const cdp = await browser.newBrowserCDPSession();
    const {processInfo} = await cdp.send('SystemInfo.getProcessInfo');
    await cdp.detach();
    const kb = execFileSync('ps', ['-o', 'rss=', '-p', processInfo.map(p => p.id).join(',')], {encoding: 'utf8'}).trim().split(/\s+/);
    return {cpu: processInfo.reduce((a, p) => a + p.cpuTime, 0) * 1000, mb: Math.round(kb.reduce((a, k) => a + +k, 0) / 1024)};
};
const med = list => list.length ? [...list].sort((a, b) => a - b)[list.length >> 1] : NaN;
const mean = list => list.length ? list.reduce((a, b) => a + b, 0) / list.length : NaN;

const spy = () => {
    if (window.__idleSpy) return;
    window.__idleSpy = true;
    window.__frameOps = null;
    window.__beginOps = () => { window.__frameOps = {}; };
    window.__finishOps = () => {
        const ops = window.__frameOps || {};
        window.__frameOps = null;
        const out = {};
        for (const [name, op] of Object.entries(ops)) out[name] = {ms: +op.ms.toFixed(4), n: op.n, max: +op.max.toFixed(4)};
        return out;
    };
    window.__discardOps = () => { window.__frameOps = null; };
    const record = (name, ms) => {
        const ops = window.__frameOps;
        if (!ops) return;
        const op = ops[name] ||= {ms: 0, n: 0, max: 0};
        op.ms += ms;
        op.n++;
        if (ms > op.max) op.max = ms;
    };
    window.__recordOp = record;
    window.__wrapOwn = (object, name, label) => {
        try {
            const original = object && object[name];
            if (typeof original !== 'function' || original.__idleWrapped) return;
            const replacement = function (...args) {
                const start = performance.now();
                try {
                    return original.apply(this, args);
                } finally {
                    record(label || `fn:${name}`, performance.now() - start);
                }
            };
            replacement.__idleWrapped = true;
            object[name] = replacement;
        } catch (_) {
            // wasm exports are read-only; the methods measured here are ordinary host objects.
        }
    };
};

const open = async url => {
    const page = await browser.newPage({viewport: {width: 1280, height: 800}});
    await page.addInitScript(spy);
    page.on('pageerror', e => console.log('page error', String(e).slice(0, 160)));
    await page.goto(url, {waitUntil: 'load', timeout: 60000});
    return page;
};

const engines = {
    fast: async () => {
        const page = await open(`http://localhost:8124/${id}?fps=60`);
        await page.waitForFunction(() => document.body.innerText.includes('Project loaded'), null, {timeout: 60000, polling: 200});
        await page.waitForTimeout(2500);
        await page.evaluate(() => {
            const px = new Uint8Array(4);
            const bloodStep = vm.runtime._step;
            let script = 0;
            const installMethodSpies = session => {
                if (!session || session.__idleMethods) return;
                session.__idleMethods = true;
                const twin = session.twin;
                const renderer = twin.renderer;
                const scheduler = twin.scheduler;
                window.__wrapOwn(twin, 'step', 'engine:step');
                window.__wrapOwn(twin, 'updateFrameIO', 'engine:updateFrameIO');
                window.__wrapOwn(twin, 'syncClones', 'engine:syncClones');
                window.__wrapOwn(twin, 'startHats', 'engine:startHats');
                window.__wrapOwn(twin, 'needsDraw', 'engine:needsDraw');
                window.__wrapOwn(twin, 'clearTargetDirty', 'engine:clearTargetDirty');
                window.__wrapOwn(twin, 'syncVisualRedraw', 'engine:syncVisualRedraw');
                window.__wrapOwn(twin, 'drawFrame', 'engine:drawFrame');
                window.__wrapOwn(twin, 'flushPendingMemoryFrees', 'engine:flushPendingMemoryFrees');
                if (twin.monitors) window.__wrapOwn(twin.monitors, 'update', 'engine:monitors');
                window.__wrapOwn(scheduler, 'sweep', 'sched:sweep');
                window.__wrapOwn(scheduler, '_settle', 'sched:settle');
                window.__wrapOwn(renderer, 'drawFrame', 'render:drawFrame');
                window.__wrapOwn(renderer, 'missingImages', 'render:missingImages');
                window.__wrapOwn(renderer, '_consumePen', 'render:consumePen');
                window.__wrapOwn(renderer, '_unchanged', 'render:unchanged');
                window.__wrapOwn(renderer, 'isBehind', 'render:isBehind');
                window.__wrapOwn(renderer, 'submit', 'render:submit');
                window.__wrapOwn(renderer.costumes, 'nextPass', 'render:costumeNextPass');
                window.__wrapOwn(vm.runtime, 'updateThreadMap', 'iface:updateThreadMap');
                window.__wrapOwn(vm.runtime, 'emit', 'iface:emit');
                window.__wrapOwn(vm.runtime, '_updateGlows', 'iface:updateGlows');
                window.__wrapOwn(vm.runtime, '_emitProjectRunStatus', 'iface:runStatus');
                if (!scheduler.__idleScript) {
                    scheduler.__idleScript = true;
                    const run = scheduler.stepThreads;
                    scheduler.stepThreads = function (...args) {
                        const start = performance.now();
                        try {
                            return run.apply(this, args);
                        } finally {
                            script = performance.now() - start;
                            window.__recordOp('sched:stepThreads', script);
                        }
                    };
                }
            };
            window.go = () => {
                window.frameRows = [];
                window.t0 = performance.now();
                return vm.greenFlag();
            };
            window.reset = () => {
                window.frameRows = [];
                window.t0 = performance.now();
            };
            vm.runtime._step = function () {
                const session = vm.blood.session();
                const before = session?.frame;
                installMethodSpies(session);
                script = 0;
                window.__beginOps();
                const started = performance.now();
                const result = bloodStep.apply(this, arguments);
                if (session && session.frame > before) {
                    const gl = session.twin.renderer.gl;
                    const readStart = performance.now();
                    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
                    const readback = performance.now() - readStart;
                    window.__recordOp('readback', readback);
                    const total = performance.now() - started;
                    const ops = window.__finishOps();
                    if (window.frameRows) frameRows.push({
                        at: +(started - t0).toFixed(1),
                        script: +script.toFixed(4),
                        total: +total.toFixed(4),
                        readback: +readback.toFixed(4),
                        ops
                    });
                    window.size = [gl.drawingBufferWidth, gl.drawingBufferHeight];
                } else window.__discardOps();
                return result;
            };
        });
        return page;
    },
    rival: async () => {
        const page = await open(`http://localhost:8137/web/?fps=60#${id}`);
        await page.waitForFunction(() => !document.getElementById('start').hidden, null, {timeout: 60000, polling: 200});
        await page.waitForTimeout(2500);
        await page.evaluate(() => {
            const {player, canvas} = __cur();
            const px = new Uint8Array(4);
            const step = player.step.bind(player);
            const draw = player.draw.bind(player);
            canvas.width = player.width;
            canvas.height = player.height;
            window.t0 = performance.now();
            player.renderer.invalidate();
            player.draw();
            const gl = player.renderer.gl;
            let started = 0;
            let scriptDone = 0;
            player.step = () => {
                started = performance.now();
                step();
                scriptDone = performance.now();
            };
            player.draw = () => {
                window.__beginOps();
                const result = draw();
                const drawEnd = performance.now();
                gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
                const readback = performance.now() - drawEnd;
                window.__recordOp('readback', readback);
                const ops = window.__finishOps();
                if (window.frameRows) frameRows.push({
                    at: +(started - t0).toFixed(1),
                    script: +(scriptDone - started).toFixed(4),
                    total: +(performance.now() - started).toFixed(4),
                    readback: +readback.toFixed(4),
                    drawCpu: +(drawEnd - scriptDone).toFixed(4),
                    ops
                });
                window.size = [gl.drawingBufferWidth, gl.drawingBufferHeight];
                return result;
            };
            window.go = () => {
                window.frameRows = [];
                window.t0 = performance.now();
                document.getElementById('start').hidden = true;
                return player.greenFlag();
            };
            window.reset = () => {
                window.frameRows = [];
                window.t0 = performance.now();
            };
        });
        return page;
    }
};

const aggregate = frames => {
    const keys = new Set();
    for (const frame of frames) for (const key of Object.keys(frame.ops || {})) keys.add(key);
    const parts = {};
    for (const key of keys) {
        const values = frames.map(frame => frame.ops?.[key]?.ms || 0);
        parts[key] = {mean: +mean(values).toFixed(4), median: +med(values).toFixed(4)};
    }
    return Object.fromEntries(Object.entries(parts).sort((a, b) => b[1].median - a[1].median));
};

for (const name of ORDER) {
    try {
        browser = await chromium.launch({channel: 'chrome', args: ['--ignore-gpu-blocklist', '--use-angle=metal']});
        const began = performance.now();
        const page = await engines[name]();
        const load = Math.round(performance.now() - began - 2500);
        await page.evaluate(() => go());
        await page.waitForTimeout(WARM_MS);
        const before = await usage();
        await page.evaluate(() => reset());
        await page.waitForTimeout(MEASURE_MS);
        const {frames, size} = await page.evaluate(() => ({frames: (window.frameRows || []).slice(0, 300), size: window.size}));
        const after = await usage();
        const total = frames.map(f => f.total);
        const script = frames.map(f => f.script);
        const readback = frames.map(f => f.readback);
        const sorted = [...total].sort((a, b) => a - b);
        console.log('ROW', JSON.stringify({
            id, name, size: size?.join('x'), load,
            frames: frames.length,
            script: +mean(script).toFixed(3),
            scriptMedian: +med(script).toFixed(3),
            total: +mean(total).toFixed(3),
            median: +med(total).toFixed(3),
            readback: +mean(readback).toFixed(3),
            readbackMedian: +med(readback).toFixed(3),
            p95: +sorted[Math.floor(sorted.length * .95)]?.toFixed(2),
            worst: total.length ? +Math.max(...total).toFixed(1) : null,
            cpu: Math.round(after.cpu - before.cpu),
            mb: after.mb,
            parts: aggregate(frames)
        }));
    } catch (error) {
        console.log('ROW', JSON.stringify({id, name, error: String(error).slice(0, 240)}));
    }
    await browser?.close();
}
process.exit(0);
