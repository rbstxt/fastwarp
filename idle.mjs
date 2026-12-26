// Steady-state frames at 60 fps in FastWarp and in the rival. After a warm-up, 300 frames
// are measured; one pixel is read back after every frame so queued GPU work is part of the frame.
import {chromium} from 'playwright';
import {execFileSync} from 'node:child_process';

const id = process.argv[2];
const ORDER = +process.argv[3] % 2 ? ['branch', 'main'] : ['main', 'branch'];
const WARM_MS = 6000;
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
const med = list => {
    if (!list.length) return NaN;
    const sorted = [...list].sort((a, b) => a - b), middle = list.length >> 1;
    return list.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const mean = list => list.length ? list.reduce((a, b) => a + b, 0) / list.length : NaN;

const spy = () => {
    if (window.__idleSpy) return;
    window.__idleSpy = true;
    window.__frameOps = null;
    window.__stats = null;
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
    window.__webgpu = {getCurrentTexture: 0, submit: 0, submits: 0};
    try {
        const gpuContext = typeof GPUCanvasContext === 'undefined' ? null : GPUCanvasContext.prototype;
        if (gpuContext?.getCurrentTexture) {
            const getTexture = gpuContext.getCurrentTexture;
            gpuContext.getCurrentTexture = function (...args) {
                window.__webgpu.getCurrentTexture++;
                return getTexture.apply(this, args);
            };
        }
        if (GPUQueue?.prototype?.submit) {
            const submit = GPUQueue.prototype.submit;
            GPUQueue.prototype.submit = function (...args) {
                window.__webgpu.submit++;
                window.__webgpu.submits += args[0]?.length || 0;
                return submit.apply(this, args);
            };
        }
    } catch (_) {}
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


const probeReadbackFloor = async () => {
    const page = await open('about:blank');
    const result = await page.evaluate(async () => {
        const px = new Uint8Array(4);
        const summarize = rows => {
            const sorted = [...rows].sort((a, b) => a - b);
            return {
                median: +sorted[sorted.length >> 1].toFixed(4),
                mean: +(rows.reduce((a, b) => a + b, 0) / rows.length).toFixed(4),
                p95: +sorted[Math.floor(sorted.length * .95)].toFixed(4)
            };
        };
        const measure = (attributes, draw) => new Promise(resolve => {
            const canvas = document.createElement('canvas');
            canvas.width = 480;
            canvas.height = 360;
            document.body.appendChild(canvas);
            const gl = canvas.getContext('webgl2', attributes);
            if (!gl) return resolve(null);
            const rows = [];
            const frame = () => {
                if (draw) {
                    gl.clearColor(0, 0, 0, 1);
                    gl.clear(gl.COLOR_BUFFER_BIT);
                }
                const start = performance.now();
                gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
                rows.push(performance.now() - start);
                if (rows.length < 100) requestAnimationFrame(frame);
                else {
                    canvas.remove();
                    resolve(summarize(rows.slice(20)));
                }
            };
            requestAnimationFrame(frame);
        });
        const variants = {
            exact: {alpha: false, depth: true, antialias: false},
        };
        const out = {};
        for (const [name, attributes] of Object.entries(variants)) out[name] = await measure(attributes, false);
        out.exactClear = await measure(variants.exact, true);
        return out;
    });
    await page.close();
    return result;
};


const fastEngine = port => async (lightMeasure = false) => {
        const page = await open(`http://localhost:${port}/${id}?fps=60`);
        await page.waitForFunction(() => document.body.innerText.includes('Project loaded'), null, {timeout: 60000, polling: 200});
        await page.waitForTimeout(2500);
        await page.evaluate(lightMeasure => {
            window.__lightMeasure = lightMeasure;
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
                if (!window.__monitorInfo) {
                    const monitors = [...(vm.runtime._monitorState?.map?.values?.() || [])];
                    window.__monitorInfo = {
                        total: monitors.length,
                        visible: monitors.filter(record => record.visible).length,
                        visibleOpcodes: monitors.filter(record => record.visible).map(record => `${record.opcode}:${record.mode || ''}`).sort()
                    };
                }
                if (lightMeasure) {
                    if (!scheduler.__idleScript) {
                        scheduler.__idleScript = true;
                        const run = scheduler.stepThreads;
                        scheduler.stepThreads = function (...args) {
                            const start = performance.now();
                            try {
                                return run.apply(this, args);
                            } finally {
                                script = performance.now() - start;
                            }
                        };
                    }
                    return;
                }
                window.__wrapOwn(twin, 'updateFrameIO', 'engine:updateFrameIO');
                window.__wrapOwn(twin, 'syncClones', 'engine:syncClones');
                window.__wrapOwn(twin, 'startHats', 'engine:startHats');
                window.__wrapOwn(twin, 'needsDraw', 'engine:needsDraw');
                window.__wrapOwn(twin, 'clearTargetDirty', 'engine:clearTargetDirty');
                window.__wrapOwn(twin, 'syncVisualRedraw', 'engine:syncVisualRedraw');
                const hostDrawFrame = twin.drawFrame;
                twin.drawFrame = function (...args) {
                    if (window.__stats) window.__stats.hostDraw++;
                    const start = performance.now();
                    try {
                        return hostDrawFrame.apply(this, args);
                    } finally {
                        window.__recordOp('engine:drawFrame', performance.now() - start);
                    }
                };
                window.__wrapOwn(twin, 'flushPendingMemoryFrees', 'engine:flushPendingMemoryFrees');
                if (twin.monitors) window.__wrapOwn(twin.monitors, 'update', 'engine:monitors');
                window.__wrapOwn(scheduler, 'sweep', 'sched:sweep');
                window.__wrapOwn(scheduler, '_settle', 'sched:settle');
                const renderFrame = renderer.drawFrame;
                renderer.drawFrame = function (...args) {
                    if (window.__stats) window.__stats.renderDraw++;
                    const start = performance.now();
                    try {
                        return renderFrame.apply(this, args);
                    } finally {
                        window.__recordOp('render:drawFrame', performance.now() - start);
                        if (window.__stats && renderer.drew) window.__stats.drew++;
                    }
                };
                window.__wrapOwn(renderer, 'missingImages', 'render:missingImages');
                const consumePen = renderer._consumePen;
                renderer._consumePen = function (...args) {
                    const start = performance.now();
                    try {
                        return consumePen.apply(this, args);
                    } finally {
                        window.__recordOp('render:consumePen', performance.now() - start);
                    }
                };
                const unchanged = renderer._unchanged;
                renderer._unchanged = function (...args) {
                    const start = performance.now();
                    const result = unchanged.apply(this, args);
                    window.__recordOp('render:unchanged', performance.now() - start);
                    if (window.__stats) {
                        window.__stats.unchanged++;
                        if (result) window.__stats.same++;
                    }
                    return result;
                };
                window.__wrapOwn(renderer, 'isBehind', 'render:isBehind');
                window.__wrapOwn(renderer, 'submit', 'render:submit');
                window.__wrapOwn(renderer.costumes, 'nextPass', 'render:costumeNextPass');
                try {
                    const penPlan = twin.rt.rt_pen_plan;
                    twin.rt.rt_pen_plan = function (...args) {
                        const start = performance.now();
                        const result = penPlan.apply(this, args);
                        window.__recordOp('engine:penPlan', performance.now() - start);
                        window.__recordOp(`engine:penPlan:${result}`, 0);
                        return result;
                    };
                } catch (_) {}
                window.__wrapOwn(vm.runtime, 'updateThreadMap', 'iface:updateThreadMap');
                if (!vm.runtime.__idleMonitorWrites) {
                    vm.runtime.__idleMonitorWrites = true;
                    const requestMonitor = vm.runtime.requestUpdateMonitor;
                    vm.runtime.requestUpdateMonitor = function (delta) {
                        if (window.__stats) {
                            const writes = window.__stats.monitorWrites ||= {};
                            const id = delta?.id ?? '?';
                            const entry = writes[id] ||= {n: 0, first: delta?.value, last: delta?.value};
                            entry.n++;
                            entry.last = delta?.value;
                        }
                        return requestMonitor.apply(this, arguments);
                    };
                }
                const runtimeEmit = vm.runtime.emit;
                vm.runtime.emit = function (event, ...args) {
                    const start = performance.now();
                    try {
                        return runtimeEmit.apply(this, [event, ...args]);
                    } finally {
                        const elapsed = performance.now() - start;
                        window.__recordOp('iface:emit', elapsed);
                        window.__recordOp(`iface:emit:${event}`, elapsed);
                    }
                };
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
                window.__stats = {hostDraw: 0, renderDraw: 0, drew: 0, unchanged: 0, same: 0, penHeld: 0, monitorWrites: {}};
                window.__webgpu = {getCurrentTexture: 0, submit: 0, submits: 0};
            };
            vm.runtime._step = function () {
                const session = vm.blood.session();
                const before = session?.frame;
                installMethodSpies(session);
                script = 0;
                if (!lightMeasure) window.__beginOps();
                const started = performance.now();
                const result = bloodStep.apply(this, arguments);
                if (session && session.frame > before) {
                    const gl = session.twin.renderer.gl;
                    const readStart = performance.now();
                    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
                    const readback = performance.now() - readStart;
                    if (!lightMeasure) window.__recordOp('readback', readback);
                    const total = performance.now() - started;
                    const ops = lightMeasure ? {} : window.__finishOps();
                    if (window.frameRows) frameRows.push({
                        at: +(started - t0).toFixed(1),
                        script: +script.toFixed(4),
                        total: +total.toFixed(4),
                        readback: +readback.toFixed(4),
                        threads: session.twin.threads.length,
                        passes: session.twin.scheduler.passes,
                        ops
                    });
                    window.size = [gl.drawingBufferWidth, gl.drawingBufferHeight];
                } else if (!lightMeasure) window.__discardOps();
                return result;
            };
        }, lightMeasure);
        return page;
};

const engines = {
    main: fastEngine(8124),
    branch: fastEngine(8125)
};


const profilePage = async page => {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Profiler.enable');
    await cdp.send('Profiler.setSamplingInterval', {interval: 100});
    await cdp.send('Profiler.start');
    await page.waitForTimeout(3000);
    const {profile} = await cdp.send('Profiler.stop');
    await cdp.detach();
    const nodes = new Map((profile.nodes || []).map(node => [node.id, node]));
    const self = new Map();
    const samples = profile.samples || [];
    const deltas = profile.timeDeltas || [];
    for (let i = 0; i < samples.length; i++) self.set(samples[i], (self.get(samples[i]) || 0) + (deltas[i] || 0));
    const rows = [...self].map(([id, us]) => {
        const node = nodes.get(id), call = node?.callFrame || {};
        const url = (call.url || '').replace(/^https?:\/\/[^/]+/, '').replace(/\?.*$/, '');
        return {
            ms: +(us / 1000).toFixed(2),
            fn: call.functionName || '(anonymous)',
            at: `${url}:${call.lineNumber + 1}:${call.columnNumber + 1}`
        };
    }).filter(row => row.ms > 0.5).sort((a, b) => b.ms - a.ms).slice(0, 24);
    return rows;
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

// One alternating pair keeps the detailed operation breakdown; four further pairs measure
// the same total with almost all spies off, so the comparison is not mostly instrumentation.
const ROUNDS = 6;
const measuredRows = [];
let floorDone = false;
const profiled = new Set();
for (let round = 0; round < ROUNDS; round++) {
    const name = ORDER[round % ORDER.length];
    const lightMeasure = round >= 2;
    try {
        browser = await chromium.launch({channel: 'chrome', args: ['--ignore-gpu-blocklist', '--use-angle=metal']});
        if (!floorDone) {
            floorDone = true;
            console.log('FLOOR', JSON.stringify({id, ...(await probeReadbackFloor())}));
        }
        const began = performance.now();
        const page = await engines[name](lightMeasure);
        const load = Math.round(performance.now() - began - 2500);
        await page.evaluate(() => go());
        await page.waitForTimeout(WARM_MS);
        const before = await usage();
        await page.evaluate(() => reset());
        await page.waitForTimeout(MEASURE_MS);
        const {frames, size, monitorInfo} = await page.evaluate(() => ({frames: (window.frameRows || []).slice(0, 300), size: window.size, monitorInfo: window.__monitorInfo}));
        const after = await usage();
        if (!lightMeasure && !profiled.has(name)) {
            profiled.add(name);
            const profile = await profilePage(page);
            console.log('PROFILE', JSON.stringify({id, name, profile}));
        }
        const total = frames.map(f => f.total);
        const script = frames.map(f => f.script);
        const readback = frames.map(f => f.readback);
        const core = frames.map(f => f.total - f.readback);
        const sorted = [...total].sort((a, b) => a - b);
        const row = {
            id, name, round, mode: lightMeasure ? 'light' : 'detail', size: size?.join('x'), load, monitorInfo,
            frames: frames.length,
            script: +mean(script).toFixed(3),
            scriptMedian: +med(script).toFixed(3),
            total: +mean(total).toFixed(3),
            median: +med(total).toFixed(3),
            readback: +mean(readback).toFixed(3),
            readbackMedian: +med(readback).toFixed(3),
            core: +mean(core).toFixed(3),
            coreMedian: +med(core).toFixed(3),
            fixed: +mean(core.map((value, index) => value - (script[index] || 0))).toFixed(3),
            fixedMedian: +med(core.map((value, index) => value - (script[index] || 0))).toFixed(3),
            p95: +sorted[Math.floor(sorted.length * .95)]?.toFixed(2),
            worst: total.length ? +Math.max(...total).toFixed(1) : null,
            cpu: Math.round(after.cpu - before.cpu),
            mb: after.mb,
            stats: await page.evaluate(() => window.__stats),
            webgpu: await page.evaluate(() => window.__webgpu),
            threads: +mean(frames.map(f => f.threads || 0)).toFixed(2),
            passes: +mean(frames.map(f => f.passes || 0)).toFixed(2),
            parts: aggregate(frames)
        };
        measuredRows.push(row);
        console.log('ROW', JSON.stringify(row));
    } catch (error) {
        console.log('ROW', JSON.stringify({id, name, round, error: String(error).slice(0, 240)}));
    }
    await browser?.close();
}
const summaryGroups = {};
for (const row of measuredRows) {
    const key = `${row.name}:${row.mode}`;
    const group = summaryGroups[key] ||= {rows: 0, total: [], median: [], script: [], scriptMedian: [], readbackMedian: [], cpu: 0};
    group.rows++;
    group.total.push(row.total);
    group.median.push(row.median);
    group.script.push(row.script);
    group.scriptMedian.push(row.scriptMedian);
    group.readbackMedian.push(row.readbackMedian);
    (group.core ||= []).push(row.core);
    (group.coreMedian ||= []).push(row.coreMedian);
    (group.fixed ||= []).push(row.fixed);
    (group.fixedMedian ||= []).push(row.fixedMedian);
    group.cpu += row.cpu;
}
for (const group of Object.values(summaryGroups)) {
    group.total = +mean(group.total).toFixed(3);
    group.median = +med(group.median).toFixed(3);
    group.script = +mean(group.script).toFixed(3);
    group.scriptMedian = +med(group.scriptMedian).toFixed(3);
    group.readbackMedian = +med(group.readbackMedian).toFixed(3);
    group.core = +mean(group.core).toFixed(3);
    group.coreMedian = +med(group.coreMedian).toFixed(3);
    group.fixed = +mean(group.fixed).toFixed(3);
    group.fixedMedian = +med(group.fixedMedian).toFixed(3);
}
console.log('SUMMARY', JSON.stringify({id, groups: summaryGroups}));

// The rival once, with the same artificial readback separated. Its loop calls step and draw
// separately, so script is the player step and fixed is what remains outside script and readback.
try {
    browser = await chromium.launch({channel: 'chrome', args: ['--ignore-gpu-blocklist', '--use-angle=metal']});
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
        player.renderer.invalidate();
        player.draw();
        const gl = player.renderer.gl;
        let started = 0;
        let stepped = 0;
        player.step = () => {
            started = performance.now();
            step();
            stepped = performance.now();
        };
        player.draw = () => {
            const result = draw();
            const readStart = performance.now();
            gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
            const readback = performance.now() - readStart;
            if (window.frameRows) frameRows.push({
                script: +(stepped - started).toFixed(4),
                total: +(performance.now() - started).toFixed(4),
                readback: +readback.toFixed(4),
            });
            window.size = [gl.drawingBufferWidth, gl.drawingBufferHeight];
            return result;
        };
        window.go = () => {
            window.frameRows = [];
            document.getElementById('start').hidden = true;
            player.greenFlag();
        };
    });
    await page.evaluate(() => go());
    await page.waitForTimeout(WARM_MS);
    await page.evaluate(() => { window.frameRows = []; });
    await page.waitForTimeout(MEASURE_MS);
    const frames = await page.evaluate(() => (window.frameRows || []).slice(0, WANT_FRAMES));
    const script = frames.map(frame => frame.script);
    const total = frames.map(frame => frame.total);
    const readback = frames.map(frame => frame.readback);
    const core = frames.map(frame => frame.total - frame.readback);
    const fixed = frames.map(frame => frame.total - frame.readback - frame.script);
    console.log('RIVAL', JSON.stringify({
        id,
        frames: frames.length,
        scriptMedian: +med(script).toFixed(3),
        totalMedian: +med(total).toFixed(3),
        readbackMedian: +med(readback).toFixed(3),
        coreMedian: +med(core).toFixed(3),
        fixedMedian: +med(fixed).toFixed(3),
    }));
} catch (error) {
    console.log('RIVAL', JSON.stringify({id, error: String(error).slice(0, 240)}));
} finally {
    await browser?.close();
}

process.exit(0);
