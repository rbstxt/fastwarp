#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Measures project loading (project ID pages and opening an .sb3 file) of two builds on the same
// runner, from navigation to the first stage picture, the project being operable, and the green
// flag starting the project (through the first BloodWarp frame).
//
// Both builds are served on loopback and measured in alternating order (A B B A ...), each sample
// in a fresh browser context. The synthetic project is generated here at run time (never
// committed, never uploaded): hundreds of costume assets (mostly SVG), dozens of sounds and
// 20,000 block records. Public Scratch projects are fetched by the browser from Scratch directly
// during the run; only timings and memory numbers leave the page, never project data.
//
// Stage boundaries come from `performance.mark` / `performance.measure` entries the page records
// when opened with `?perf=1` (web/perf-marks.js). `LOAD_SPEED_PROFILE=1` additionally records a
// V8 CPU profile of one head sample per scenario and reports the largest self-time functions.

import {createHash} from 'node:crypto';
import {appendFile, mkdir, readFile, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {buildSyntheticProject} from './project-load-fixture.mjs';
import {serveDist} from './startup-server.mjs';
import {chromium} from '../pixeldiff/node_modules/playwright/index.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = join(here, '../..');
const requireFromPixeldiff = createRequire(join(repoRoot, 'tools/pixeldiff/package.json'));
const {PNG} = requireFromPixeldiff('pngjs');

const VIEWPORT = {width: 1280, height: 720};
const TIMEOUT = 120_000;
const SYNTHETIC_ID = '4242424242';
const PUBLIC_APPEL = '60917032';
const PUBLIC_MINECRAFT = '10128407';

const SCENARIOS = {
    'synthetic-editor': {kind: 'synthetic', path: id => `/${id}/editor`, mode: 'editor'},
    'synthetic-player': {kind: 'synthetic', path: id => `/${id}`, mode: 'player'},
    'synthetic-sb3': {kind: 'sb3', path: () => '/editor', mode: 'editor'},
    'appel-editor': {kind: 'public', id: PUBLIC_APPEL, path: id => `/${id}/editor`, mode: 'editor', minTargets: 20, minCostumes: 300},
    'appel-player': {kind: 'public', id: PUBLIC_APPEL, path: id => `/${id}`, mode: 'player', minTargets: 20, minCostumes: 300},
    'minecraft-editor': {kind: 'public', id: PUBLIC_MINECRAFT, path: id => `/${id}/editor`, mode: 'editor', minTargets: 20, minCostumes: 500},
    // Picture-reading projects used by the open-needed bench branch. The numbers are the
    // costume/target counts checked when these scenarios were chosen; validation treats them
    // as minimums because a project author can technically update a shared project.
    'pic-1240409773': {kind: 'public', id: '1240409773', path: id => `/${id}`, mode: 'player', minTargets: 9, minCostumes: 554, mustBlood: true},
    'pic-622435399': {kind: 'public', id: '622435399', path: id => `/${id}`, mode: 'player', minTargets: 32, minCostumes: 2432, mustBlood: true},
    'pic-322341152': {kind: 'public', id: '322341152', path: id => `/${id}`, mode: 'player', minTargets: 37, minCostumes: 1132, mustBlood: true},
    'pic-1268851318': {kind: 'public', id: '1268851318', path: id => `/${id}`, mode: 'player', minTargets: 13, minCostumes: 739, mustBlood: true},
    'pic-531881458': {kind: 'public', id: '531881458', path: id => `/${id}`, mode: 'player', minTargets: 14, minCostumes: 622, mustBlood: true},
    'pic-335899468': {kind: 'public', id: '335899468', path: id => `/${id}`, mode: 'player', minTargets: 9, minCostumes: 572, mustBlood: true},
    'pic-843162693': {kind: 'public', id: '843162693', path: id => `/${id}`, mode: 'player', minTargets: 16, minCostumes: 313, mustBlood: true},
};
const DEFAULT_SCENARIOS = [
    'synthetic-editor', 'synthetic-player', 'synthetic-sb3',
    'appel-editor', 'appel-player', 'minecraft-editor',
];


// Runs in every page before the app. Records the project-loaded event, memory peaks, the wasm
// linear memories and the start of the project on the green flag, all with performance.now().
function installProbe() {
    if (window.__loadBench) return;
    const LB = window.__loadBench = {
        projectLoadedCount: 0,
        projectLoadedAt: null,
        stagePaintedAt: null,
        flagSentAt: null,
        bloodStartedAt: null,
        startedPaintedAt: null,
        ticksAt: null,
        engine: null,
        ticks: null,
        heapMax: 0,
        heapNow: 0,
        wasmMax: 0,
        memories: [],
        samples: 0,
    };
    const sample = () => {
        try {
            const used = performance.memory?.usedJSHeapSize || 0;
            if (used > LB.heapMax) LB.heapMax = used;
            LB.heapNow = used;
        } catch {
            // memory API unavailable
        }
        let wasm = 0;
        for (const memory of LB.memories) {
            try {
                wasm += memory.buffer.byteLength;
            } catch {
                // detached buffer
            }
        }
        if (wasm > LB.wasmMax) LB.wasmMax = wasm;
        LB.samples++;
    };
    setInterval(sample, 20);

    const addMemory = memory => {
        try {
            if (memory && memory.buffer instanceof ArrayBuffer && typeof memory.grow === 'function' &&
                !LB.memories.includes(memory)) {
                LB.memories.push(memory);
                sample();
            }
        } catch {
            // ignore
        }
    };
    const trackExports = instance => {
        if (!instance?.exports) return;
        for (const key of Object.keys(instance.exports)) {
            try {
                addMemory(instance.exports[key]);
            } catch {
                // ignore throwing getters
            }
        }
    };
    try {
        const OriginalMemory = WebAssembly.Memory;
        WebAssembly.Memory = new Proxy(OriginalMemory, {
            construct(target, args, newTarget) {
                const memory = Reflect.construct(target, args, newTarget);
                addMemory(memory);
                return memory;
            },
        });
    } catch {
        // ignore
    }
    for (const name of ['instantiateStreaming', 'instantiate']) {
        try {
            const original = WebAssembly[name];
            if (typeof original !== 'function') continue;
            WebAssembly[name] = function (...args) {
                const result = original.apply(this, args);
                if (result && typeof result.then === 'function') {
                    return result.then(value => {
                        trackExports(value?.instance ? value.instance : value);
                        return value;
                    });
                }
                trackExports(result?.instance ? result.instance : result);
                return result;
            };
        } catch {
            // ignore
        }
    }

    let currentVm = null;
    const hookVm = vm => {
        if (!vm || vm.__loadBenchHooked) return;
        vm.__loadBenchHooked = true;
        vm.runtime?.on?.('PROJECT_LOADED', () => {
            LB.projectLoadedCount++;
            LB.projectLoadedAt = performance.now();
        });
    };
    try {
        Object.defineProperty(window, 'vm', {
            configurable: true,
            get: () => currentVm,
            set(value) {
                currentVm = value;
                hookVm(value);
            },
        });
    } catch {
        // fall back to polling window.vm
    }

    // Watch the host's event queue for a reported load failure (for example a rejected project)
    // so a failed load is reported at once instead of waiting for the load timeout.
    LB.loadError = null;
    let hostObject = null;
    try {
        Object.defineProperty(window, 'rustwarpHost', {
            configurable: true,
            get: () => hostObject,
            set(value) {
                hostObject = value;
                if (!value || typeof value.poll !== 'function' || value.__loadBenchPoll) return;
                const originalPoll = value.poll.bind(value);
                Object.defineProperty(value, '__loadBenchPoll', {value: true});
                value.poll = () => {
                    const output = originalPoll();
                    if (typeof output === 'string' && output.length > 2 &&
                        /"(?:type)":"(?:projectLoadError|error)"/.test(output)) {
                        LB.loadError = output.slice(0, 600);
                    }
                    return output;
                };
            },
        });
    } catch {
        // The host object is still readable from window directly.
    }
    LB.waitUntil = (fn, timeoutMs = 120000, interval = 5) => new Promise((resolveFn, rejectFn) => {
        const startedAt = performance.now();
        const tick = () => {
            let ok = false;
            try {
                if (LB.loadError) throw new Error(`project load reported an error: ${LB.loadError}`);
                ok = Boolean(fn());
            } catch (error) {
                rejectFn(error);
                return;
            }
            if (ok) {
                resolveFn(performance.now());
            } else if (performance.now() - startedAt > timeoutMs) {
                rejectFn(new Error(`load benchmark timed out after ${timeoutMs} ms`));
            } else {
                setTimeout(tick, interval);
            }
        };
        tick();
    });
    LB.nextFrames = (count = 2) => new Promise(resolveFn => {
        let left = count;
        const tick = () => {
            if (--left <= 0) resolveFn(performance.now());
            else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
    });
    LB.resetForFileOpen = () => {
        LB.projectLoadedCount = 0;
        LB.projectLoadedAt = null;
        LB.stagePaintedAt = null;
        LB.flagSentAt = null;
        LB.bloodStartedAt = null;
        LB.startedPaintedAt = null;
        LB.ticksAt = null;
        LB.engine = null;
        LB.ticks = null;
        LB.loadError = null;
    };
    LB.markProjectPainted = async expectedCount => {
        await LB.waitUntil(() => LB.projectLoadedCount >= expectedCount);
        await LB.nextFrames(2);
        LB.stagePaintedAt = performance.now();
        // Press the green flag the moment the first stage frame has been requested, from inside
        // the page so a busy main thread cannot delay the press behind a DevTools round trip.
        LB.sendGreenFlag();
        return LB.stagePaintedAt;
    };
    LB.sendGreenFlag = () => {
        LB.flagSentAt = performance.now();
        performance.mark('bench:green-flag');
        window.rustwarpHost.send(JSON.stringify({type: 'greenFlag'}));
    };
    LB.waitStarted = async () => {
        await LB.waitUntil(() => {
            const vm = currentVm;
            const blood = vm?.blood;
            if (blood?.running) {
                const session = blood.session();
                if (session && session.frame >= 1) {
                    LB.engine = 'bloodwarp';
                    return true;
                }
                return false;
            }
            if (vm?.runtime?.threads?.length > 0) {
                LB.engine = `vm:${blood?.status ?? ''}`;
                return true;
            }
            return false;
        }, 60000);
        LB.bloodStartedAt = performance.now();
        await LB.nextFrames(2);
        LB.startedPaintedAt = performance.now();
        return {engine: LB.engine};
    };
    LB.readTicks = () => {
        const vm = currentVm;
        const session = vm?.blood?.session?.();
        if (session?.pairs?.[0]) {
            const twin = session.pairs[0].twin;
            twin.values.refresh();
            const variable = twin.variableByName('ticks');
            if (variable) return Number(twin.readVariable(variable));
        }
        const stage = vm?.runtime?.getTargetForStage?.();
        return stage?.variables?.ticks ? Number(stage.variables.ticks.value) : null;
    };
    LB.waitTicks = async () => {
        await LB.waitUntil(() => (LB.readTicks() ?? 0) >= 2, 15000, 10);
        LB.ticksAt = performance.now();
        LB.ticks = LB.readTicks();
        return LB.ticks;
    };
    LB.startFrameCapture = count => {
        const state = LB.frameCapture = {result: null, done: null};
        state.done = (async () => {
            // connectBlood replaces runtime._step when it is attached, so wait for that replacement
            // before adding the frame probe. The page has often not even created window.vm yet when
            // capture is installed right after navigation.
            await LB.waitUntil(() => currentVm?.blood && typeof currentVm.runtime?._step === 'function', 30000, 10);
            const runtime = currentVm?.runtime;
            if (!runtime || typeof runtime._step !== 'function') throw new Error('no runtime step to capture');
            const frames = [];
            const digests = [];
            let copy = null;
            let context = null;
            let width = 0;
            let height = 0;
            const hex = buffer => [...new Uint8Array(buffer)].map(byte => byte.toString(16).padStart(2, '0')).join('');
            let finish;
            let fail;
            const finished = new Promise((resolve, reject) => { finish = resolve; fail = reject; });
            const capture = frame => {
                if (frames.length >= count) return;
                const blood = currentVm?.blood;
                const canvas = blood?.canvas;
                if (!canvas) throw new Error('no running BloodWarp canvas to capture');
                if (!copy || canvas.width !== width || canvas.height !== height) {
                    width = canvas.width;
                    height = canvas.height;
                    copy = document.createElement('canvas');
                    copy.width = width;
                    copy.height = height;
                    context = copy.getContext('2d', {willReadFrequently: true});
                }
                context.drawImage(canvas, 0, 0);
                const image = context.getImageData(0, 0, width, height);
                const pixels = image.data;
                let sum = 0;
                let minimum = 255;
                let maximum = 0;
                for (let at = 0; at < pixels.length; at += 4) {
                    const light = (pixels[at] + pixels[at + 1] + pixels[at + 2]) / 3;
                    sum += light;
                    if (light < minimum) minimum = light;
                    if (light > maximum) maximum = light;
                }
                const entry = {
                    frame,
                    hash: '',
                    mean: +(sum / (pixels.length / 4)).toFixed(3),
                    minimum: +minimum.toFixed(1),
                    maximum: +maximum.toFixed(1),
                };
                frames.push(entry);
                digests.push(crypto.subtle.digest('SHA-256', pixels.buffer).then(digest => {
                    entry.hash = hex(digest);
                }));
                if (frames.length === count) finish();
            };
            const originalStep = runtime._step;
            const wrappedStep = function (...args) {
                const before = currentVm?.blood?.session?.()?.frame || 0;
                try {
                    return originalStep.apply(this, args);
                } finally {
                    try {
                        const frame = currentVm?.blood?.session?.()?.frame || 0;
                        if (frame && frame !== before) capture(frame);
                    } catch (error) {
                        fail(error);
                    }
                    if (frames.length >= count && runtime._step === wrappedStep) runtime._step = originalStep;
                }
            };
            runtime._step = wrappedStep;
            const timeout = setTimeout(() => fail(new Error(`captured only ${frames.length}/${count} Blood frames`)), 120000);
            try {
                await finished;
            } finally {
                clearTimeout(timeout);
                if (runtime._step === wrappedStep) runtime._step = originalStep;
            }
            await Promise.all(digests);
            if (!(width > 0 && height > 0)) throw new Error(`bad capture canvas size ${width}x${height}`);
            if (frames.every(frame => frame.mean === 0 && frame.maximum === 0)) {
                throw new Error('every captured frame was black; copying the WebGL canvas failed');
            }
            state.result = {width, height, frames};
            return state.result;
        })();
        // The result is awaited through readFrameCapture; this prevents an unhandled rejection if
        // the page is closed before that point.
        state.done.catch(() => {});
        return true;
    };
    LB.readFrameCapture = async () => {
        if (!LB.frameCapture) throw new Error('frame capture was not started');
        return LB.frameCapture.done;
    };
    LB.collect = () => {
        sample();
        const vm = currentVm;
        const targets = vm?.runtime?.targets || [];
        let blocks = 0;
        let costumes = 0;
        let sounds = 0;
        for (const target of targets) {
            blocks += Object.keys(target.blocks?._blocks || {}).length;
            costumes += target.sprite?.costumes?.length || 0;
            sounds += target.sprite?.sounds?.length || 0;
        }
        const marks = performance.getEntriesByType('mark')
            .filter(entry => entry.name.startsWith('rustwarp:') || entry.name.startsWith('bench:'))
            .map(({name, startTime}) => ({name, startTime}));
        const measures = performance.getEntriesByType('measure')
            .filter(entry => entry.name.startsWith('rustwarp:'))
            .map(({name, startTime, duration}) => ({name, startTime, duration}));
        return {
            projectLoadedCount: LB.projectLoadedCount,
            points: {
                projectLoaded: LB.projectLoadedAt,
                stagePainted: LB.stagePaintedAt,
                flagSent: LB.flagSentAt,
                bloodStarted: LB.bloodStartedAt,
                startedPainted: LB.startedPaintedAt,
                ticks: LB.ticksAt,
            },
            engine: LB.engine,
            ticks: LB.ticks,
            state: {
                targets: targets.length,
                blocks,
                costumes,
                sounds,
                bloodStatus: vm?.blood?.status ?? null,
                hasHost: typeof window.rustwarpHost === 'object',
            },
            memory: {
                heapMax: LB.heapMax,
                heapNow: LB.heapNow,
                wasmMax: LB.wasmMax,
                samples: LB.samples,
            },
            marks,
            measures,
        };
    };
}

const launchArgs = [
    ...(process.env.GPU_ARGS?.trim() ||
        '--use-angle=swiftshader --enable-unsafe-swiftshader --enable-unsafe-webgpu ' +
        '--enable-features=Vulkan --use-vulkan=swiftshader --use-webgpu-adapter=swiftshader ' +
        '--ignore-gpu-blocklist').split(/\s+/).filter(Boolean),
    '--enable-precise-memory-info',
];

async function newContext(browser, synthetic, seedRandom = false) {
    const context = await browser.newContext({
        viewport: VIEWPORT,
        deviceScaleFactor: 1,
        locale: 'en-US',
        colorScheme: 'light',
        reducedMotion: 'reduce',
        serviceWorkers: 'block',
    });
    await context.addInitScript(installProbe);
    if (seedRandom) {
        // Frame-picture comparison runs use one deterministic stream on both sides. Timed
        // samples keep the browser's normal Math.random.
        await context.addInitScript(() => {
            let state = 0x6d2b79f5;
            Math.random = () => {
                state ^= state << 13;
                state ^= state >>> 17;
                state ^= state << 5;
                return (state >>> 0) / 4294967296;
            };
            // Frame copies are only for comparison. Keeping the WebGL drawing buffer lets the
            // probe copy a frame that drew nothing new; timed samples use the normal context.
            const originalGetContext = HTMLCanvasElement.prototype.getContext;
            HTMLCanvasElement.prototype.getContext = function (type, options) {
                if (type === 'webgl2') return originalGetContext.call(this, type, {...(options || {}), preserveDrawingBuffer: true});
                return originalGetContext.call(this, type, options);
            };
        });
    }
    if (synthetic) {
        // The synthetic project only exists in memory here; its ID route is served to the page
        // exactly like the real hosts would answer, so no project bytes touch disk or artifacts.
        const avatar = PNG.sync.write((() => {
            const png = new PNG({width: 48, height: 48});
            png.data.fill(190);
            return png;
        })(), {colorType: 6});
        const meta = JSON.stringify({
            id: Number(SYNTHETIC_ID),
            title: 'Synthetic Load Benchmark',
            project_token: 'synthetic-token',
            author: {id: 1, username: 'bench'},
        });
        await context.route(/^https:\/\//, async route => {
            const url = route.request().url();
            const parsed = new URL(url);
            const ok = body => route.fulfill({
                status: 200,
                body,
                headers: {
                    'access-control-allow-origin': '*',
                    'cache-control': 'no-store',
                    'content-type': typeof body === 'string' ? 'application/json' : 'application/octet-stream',
                },
            });
            if (/^trampoline\.turbowarp\.(?:org|xyz)$/.test(parsed.hostname)) {
                if (parsed.pathname === `/api/projects/${SYNTHETIC_ID}`) return ok(meta);
                if (parsed.pathname.startsWith('/avatars/')) {
                    return route.fulfill({status: 200, body: avatar, headers: {'access-control-allow-origin': '*', 'content-type': 'image/png'}});
                }
            }
            if (parsed.origin === 'https://projects.scratch.mit.edu' && parsed.pathname === `/${SYNTHETIC_ID}`) {
                return route.fulfill({
                    status: 200,
                    body: synthetic.json,
                    headers: {'access-control-allow-origin': '*', 'cache-control': 'no-store', 'content-type': 'application/json'},
                });
            }
            const assetMatch = /^\/internalapi\/asset\/([^/]+)\/get\/?$/.exec(parsed.pathname);
            if (parsed.origin === 'https://assets.scratch.mit.edu' && assetMatch) {
                const data = synthetic.assets.get(decodeURIComponent(assetMatch[1]));
                if (data) return ok(data);
                return route.fulfill({status: 404, body: '', headers: {'access-control-allow-origin': '*'}});
            }
            return route.abort();
        });
    }
    return context;
}

function attachDiagnostics(page) {
    const diagnostics = {pageErrors: [], consoleErrors: [], consoleWarnings: []};
    page.on('pageerror', error => diagnostics.pageErrors.push(String(error?.stack || error)));
    page.on('console', message => {
        if (message.type() === 'error') diagnostics.consoleErrors.push(message.text().slice(0, 300));
        else if (message.type() === 'warning') diagnostics.consoleWarnings.push(message.text().slice(0, 300));
    });
    return diagnostics;
}

async function runLoad(page, scenario, synthetic, origin, diagnostics, captureFrames = 0) {
    const id = scenario.kind === 'synthetic' ? SYNTHETIC_ID : scenario.id;
    if (scenario.kind === 'sb3') {
        await page.goto(`${origin}/editor?perf=1&nosw=1`, {waitUntil: 'domcontentloaded', timeout: TIMEOUT});
        await page.waitForFunction(() => Boolean(
            window.__loadBench && window.rustwarpHost && window.vm?.editingTarget &&
            document.getElementById('rustwarp-canvas')?.width > 0 &&
            document.getElementById('stage-canvas')?.offsetWidth > 0,
        ), null, {timeout: TIMEOUT});
        // Let the default project settle before opening the file.
        await page.evaluate(async () => {
            await window.__loadBench.waitUntil(() => window.__loadBench.projectLoadedCount >= 1, 30000);
            await new Promise(resolve => setTimeout(resolve, 600));
            window.__loadBench.resetForFileOpen();
            performance.mark('bench:file-open');
        });
        await page.setInputFiles('#project-file', {
            name: 'synthetic-load.sb3',
            mimeType: 'application/zip',
            buffer: synthetic.sb3,
        });
    } else {
        await page.goto(`${origin}${scenario.path(id)}?perf=1&nosw=1`, {waitUntil: 'domcontentloaded', timeout: TIMEOUT});
    }
    if (captureFrames > 0) {
        await page.evaluate(count => window.__loadBench.startFrameCapture(count), captureFrames);
    }
    await page.evaluate(() => window.__loadBench.markProjectPainted(1));
    const started = await page.evaluate(() => window.__loadBench.waitStarted());
    if (scenario.kind !== 'public') {
        await page.evaluate(() => window.__loadBench.waitTicks());
    } else {
        await page.evaluate(() => window.__loadBench.nextFrames(2));
    }
    await delay(180);
    const result = await page.evaluate(() => window.__loadBench.collect());
    result.checks = validateSample(scenario, synthetic, result, diagnostics);
    if (result.engine !== 'bloodwarp' && scenario.kind === 'synthetic') {
        throw new Error(`synthetic project did not run in BloodWarp: engine=${result.engine} status=${result.state.bloodStatus}`);
    }
    return result;
}

function validateSample(scenario, synthetic, result, diagnostics) {
    const {state} = result;
    const checks = {targets: state.targets, costumes: state.costumes, sounds: state.sounds, blocks: state.blocks, engine: result.engine};
    if (diagnostics.pageErrors.length > 0) {
        throw new Error(`page errors: ${diagnostics.pageErrors.join(' | ').slice(0, 500)}`);
    }
    if (!state.hasHost) throw new Error('host was never created');
    if (scenario.kind === 'public') {
        if (state.targets < (scenario.minTargets ?? 1)) throw new Error(`only ${state.targets} targets loaded`);
        if (state.costumes < (scenario.minCostumes ?? 1)) throw new Error(`only ${state.costumes} costumes loaded`);
        if (!result.engine) throw new Error('green flag did not start the project');
        if (scenario.mustBlood && result.engine !== 'bloodwarp') {
            throw new Error(`project did not run in BloodWarp: engine=${result.engine} status=${result.state.bloodStatus}`);
        }
        return checks;
    }
    const expected = synthetic.info;
    if (state.targets !== expected.targets) throw new Error(`targets ${state.targets} != ${expected.targets}`);
    if (state.costumes !== expected.costumes) throw new Error(`costumes ${state.costumes} != ${expected.costumes}`);
    if (state.sounds !== expected.sounds) throw new Error(`sounds ${state.sounds} != ${expected.sounds}`);
    if (!(state.blocks >= expected.jsonBlocks)) {
        throw new Error(`blocks ${state.blocks} < ${expected.jsonBlocks} project.json records`);
    }
    if (result.engine !== 'bloodwarp') throw new Error(`engine is ${result.engine}`);
    if (!(result.ticks >= 2)) throw new Error(`green flag script did not advance ticks: ${result.ticks}`);
    return checks;
}

async function measureSample(browser, {side, pair, origin, scenarioName, scenario, synthetic, captureFrames = 0}) {
    const context = await newContext(browser, scenario.kind === 'synthetic' ? synthetic : null, captureFrames > 0);
    const diagnostics = {pageErrors: [], consoleErrors: [], consoleWarnings: []};
    try {
        const page = await context.newPage();
        Object.assign(diagnostics, attachDiagnostics(page));
        const started = Date.now();
        const result = await runLoad(page, scenario, synthetic, origin, diagnostics, captureFrames);
        if (captureFrames > 0) result.frameCapture = await page.evaluate(() => window.__loadBench.readFrameCapture());
        return {
            side,
            pair,
            scenario: scenarioName,
            elapsedMs: Date.now() - started,
            diagnostics: {
                pageErrors: diagnostics.pageErrors.length,
                consoleErrors: diagnostics.consoleErrors.length,
                consoleWarnings: diagnostics.consoleWarnings.length,
            },
            ...result,
        };
    } finally {
        await context.close().catch(() => {});
    }
}

async function profileSample(browser, {origin, scenarioName, scenario, synthetic, outputDir, distDir}) {
    const context = await newContext(browser, scenario.kind === 'synthetic' ? synthetic : null);
    const sourceCache = new Map();
    const lineOf = async (url, lineNumber, columnNumber) => {
        try {
            const pathname = new URL(url).pathname;
            if (!/\.js$/.test(pathname)) return '';
            if (!sourceCache.has(pathname)) {
                sourceCache.set(pathname, readFile(join(distDir, pathname.replace(/^\/+/, '')), 'utf8')
                    .then(text => text.split('\n')).catch(() => []));
            }
            const lines = await sourceCache.get(pathname);
            const line = lines[lineNumber] ?? '';
            const start = Math.max(0, columnNumber - 90);
            return line.slice(start, columnNumber + 140).replace(/\s+/g, ' ').trim();
        } catch {
            return '';
        }
    };
    try {
        const page = await context.newPage();
        const diagnostics = attachDiagnostics(page);
        const cdp = await context.newCDPSession(page);
        await cdp.send('Profiler.enable');
        await cdp.send('Profiler.setSamplingInterval', {interval: 250});
        await cdp.send('Profiler.start');
        await runLoad(page, scenario, synthetic, origin, diagnostics);
        await delay(600);
        const {profile} = await cdp.send('Profiler.stop');
        const byNode = new Map();
        const byId = new Map();
        const parentOf = new Map();
        for (const node of profile.nodes) {
            byNode.set(node.id, node.callFrame);
            byId.set(node.id, node);
            for (const child of node.children || []) parentOf.set(child, node.id);
        }
        const selfTime = new Map();
        let total = 0;
        for (let i = 0; i < profile.samples.length; i++) {
            const delta = profile.timeDeltas[i] || 0;
            const nodeId = profile.samples[i];
            const frame = byNode.get(nodeId);
            if (!frame) continue;
            total += delta;
            const key = `${nodeId}`;
            const entry = selfTime.get(key) || {us: 0, frame, nodeId};
            entry.us += delta;
            selfTime.set(key, entry);
        }
        const callersOf = nodeId => {
            const names = [];
            let at = parentOf.get(nodeId);
            while (at !== undefined && names.length < 4) {
                const frame = byNode.get(at);
                if (frame && frame.functionName) names.push(frame.functionName);
                at = parentOf.get(at);
            }
            return names.join(' ← ');
        };
        const ranked = [...selfTime.values()].sort((a, b) => b.us - a.us).slice(0, 28);
        const top = [];
        for (const {us, frame, nodeId} of ranked) {
            const {functionName, url, lineNumber, columnNumber} = frame;
            const file = url.startsWith('http') ? url.replace(/^https?:\/\/[^/]+\//, '').split(/[?#]/)[0].slice(0, 70) : (url || '(native)');
            let where = file;
            let snippet = '';
            if (url.startsWith('http') && /\.js/.test(file)) {
                const line = Number(lineNumber) + 1;
                where = `${file}:${line}:${Number(columnNumber) + 1}`;
                snippet = await lineOf(url, Number(lineNumber), Number(columnNumber));
            } else if (functionName) {
                where = `${file} (${functionName})`;
            }
            top.push({
                name: functionName || '(anonymous)',
                where,
                snippet,
                callers: callersOf(nodeId),
                ms: +(us / 1000).toFixed(1),
                percent: +(100 * us / (total || 1)).toFixed(1),
            });
        }
        await writeFile(join(outputDir, `profile-${scenarioName}.json`), JSON.stringify({scenario: scenarioName, totalMs: +(total / 1000).toFixed(1), top}, null, 2) + '\n');
        return {scenario: scenarioName, totalMs: +(total / 1000).toFixed(1), top};
    } finally {
        await context.close().catch(() => {});
    }
}

function median(values) {
    const sorted = values.filter(Number.isFinite).toSorted((a, b) => a - b);
    if (sorted.length === 0) return null;
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function t0Of(sample, scenarioName) {
    if (SCENARIOS[scenarioName].kind !== 'sb3') return 0;
    const mark = sample.marks.find(entry => entry.name === 'bench:file-open');
    return mark ? mark.startTime : 0;
}

const POINT_LABELS = {
    projectLoaded: '→ project loaded (PROJECT_LOADED)',
    stagePainted: '→ first stage frame requested (2 rAF)',
    flagSent: '→ green flag sent',
    bloodStarted: '→ project started (BloodWarp frame 1 / VM threads)',
    startedPainted: '→ started frame drawn (2 rAF)',
    ticks: '→ script advanced 2 ticks',
};

function summarizeSide(samples, scenarioName) {
    const marks = new Map();
    const measures = new Map();
    const heapMax = [];
    const wasmMax = [];
    const heapNow = [];
    for (const sample of samples) {
        const t0 = t0Of(sample, scenarioName);
        for (const [point, at] of Object.entries(sample.points)) {
            if (!Number.isFinite(at)) continue;
            const key = `point:${point}`;
            if (!marks.has(key)) marks.set(key, []);
            marks.get(key).push(at - t0);
        }
        const seen = new Set();
        for (const mark of sample.marks) {
            if (mark.startTime < t0 || seen.has(mark.name)) continue;
            seen.add(mark.name);
            if (!marks.has(mark.name)) marks.set(mark.name, []);
            marks.get(mark.name).push(mark.startTime - t0);
        }
        const sums = new Map();
        for (const measure of sample.measures) {
            if (measure.startTime < t0 - 1) continue;
            sums.set(measure.name, (sums.get(measure.name) || 0) + measure.duration);
        }
        for (const [name, value] of sums) {
            if (!measures.has(name)) measures.set(name, []);
            measures.get(name).push(value);
        }
        heapMax.push(sample.memory.heapMax);
        wasmMax.push(sample.memory.wasmMax);
        heapNow.push(sample.memory.heapNow);
    }
    const markMedians = new Map([...marks].map(([name, values]) => [name, median(values)]));
    const measureMedians = new Map([...measures].map(([name, values]) => [name, median(values)]));
    return {
        count: samples.length,
        markMedians,
        measureMedians,
        memory: {
            heapPeakMedian: median(heapMax),
            heapPeakMax: Math.max(...heapMax),
            wasmPeakMedian: median(wasmMax),
            wasmPeakMax: Math.max(...wasmMax),
            heapEndMedian: median(heapNow),
            heapEndMax: Math.max(...heapNow),
        },
    };
}

const fmt = (value, digits = 1) => (Number.isFinite(value) ? value.toFixed(digits) : '—');
const signed = (value, digits = 1) => (Number.isFinite(value) ? `${value >= 0 ? '+' : ''}${value.toFixed(digits)}` : '—');
const mib = bytes => (Number.isFinite(bytes) ? (bytes / 1048576).toFixed(1) : '—');
const displayName = name => POINT_LABELS[name.slice('point:'.length)] || name.replace(/^rustwarp:/, '');

function captureSequenceDigest(capture) {
    return createHash('sha256').update(capture.frames.map(frame => frame.hash).join('\n')).digest('hex');
}

function buildSummary({baseSha, headSha, browserVersion, platform, pairs, samples, scenariosRun, synthetic, profiles, captures = [], failure}) {
    const lines = [];
    lines.push('## Project load speed (base vs head, same runner)');
    lines.push('');
    lines.push(`- base \`${baseSha.slice(0, 12)}\` → head \`${headSha.slice(0, 12)}\`, ${platform}, Chromium ${browserVersion}`);
    lines.push(`- ${pairs} pairs per scenario = ${pairs} base + ${pairs} head samples, alternating order A B B A …; fresh browser context per sample.`);
    lines.push(`- synthetic fixture (generated in memory at run time, not committed): ${synthetic.info.targets} targets, ` +
        `${synthetic.info.costumes} costumes (${synthetic.info.svgCostumes} SVG, ${synthetic.info.pngCostumes} PNG), ` +
        `${synthetic.info.sounds} WAV sounds, ${synthetic.info.jsonBlocks} block records in project.json; ` +
        `project.json ${mib(synthetic.info.jsonBytes)} MiB, assets ${mib(synthetic.info.assetBytes)} MiB, .sb3 ${mib(synthetic.info.sb3Bytes)} MiB.`);
    lines.push('- public projects (Appel v1.4 #60917032, Paper Minecraft v11.7 #10128407) are fetched from Scratch by the browser during the run; nothing from them is stored in the repository or uploaded as an artifact.');
    lines.push('- checkpoints are `performance.now()` relative to navigation start (for the .sb3 scenario: relative to the file-open mark); spans are summed durations per sample from `?perf=1` marks; memory is the peak of a 20 ms sampler of `performance.memory.usedJSHeapSize` and the tracked wasm linear memories.');
    lines.push('');
    if (failure) {
        lines.push('**Run failed before all samples finished:**');
        lines.push('```');
        lines.push(String(failure).slice(0, 4000));
        lines.push('```');
        lines.push('');
    }
    for (const scenarioName of scenariosRun) {
        const scenario = SCENARIOS[scenarioName];
        const all = samples.filter(sample => sample.scenario === scenarioName);
        const baseSamples = all.filter(sample => sample.side === 'base');
        const headSamples = all.filter(sample => sample.side === 'head');
        const base = summarizeSide(baseSamples, scenarioName);
        const head = summarizeSide(headSamples, scenarioName);
        lines.push(`### ${scenarioName}`);
        const engines = [...new Set(all.map(sample => sample.engine))].join(', ');
        const sampleCheck = headSamples[0] ?? baseSamples[0];
        if (sampleCheck) {
            lines.push(`checks: targets ${sampleCheck.checks.targets}, costumes ${sampleCheck.checks.costumes}, ` +
                `sounds ${sampleCheck.checks.sounds}, VM blocks ${sampleCheck.checks.blocks}, engine ${engines}; ` +
                `${baseSamples.length} base + ${headSamples.length} head samples, 0 failures.`);
        }
        lines.push('');
        const relative = (sideSamples, point) => median(sideSamples.map(sample =>
            sample.points[point] - sample.points.flagSent,
        ).filter(Number.isFinite));
        const baseFrame = relative(baseSamples, 'bloodStarted');
        const headFrame = relative(headSamples, 'bloodStarted');
        const basePainted = relative(baseSamples, 'startedPainted');
        const headPainted = relative(headSamples, 'startedPainted');
        lines.push('| key timing (ms from the green flag) | base | head | Δ |');
        lines.push('| --- | ---: | ---: | ---: |');
        lines.push(`| first Blood frame reached | ${fmt(baseFrame)} | ${fmt(headFrame)} | ${signed(headFrame - baseFrame)} |`);
        lines.push(`| first started frame painted (2 rAF) | ${fmt(basePainted)} | ${fmt(headPainted)} | ${signed(headPainted - basePainted)} |`);
        lines.push('');
        lines.push('| checkpoint (ms from start) | base | head | Δ |');
        lines.push('| --- | ---: | ---: | ---: |');
        const markNames = new Set([...base.markMedians.keys(), ...head.markMedians.keys()]);
        const markRows = [...markNames].map(name => ({
            name,
            base: base.markMedians.get(name) ?? null,
            head: head.markMedians.get(name) ?? null,
        }));
        markRows.sort((a, b) => ((a.head ?? a.base ?? 0) - (b.head ?? b.base ?? 0)) || a.name.localeCompare(b.name));
        for (const row of markRows) {
            const delta = row.base !== null && row.head !== null ? row.head - row.base : null;
            lines.push(`| ${displayName(row.name)} | ${fmt(row.base)} | ${fmt(row.head)} | ${signed(delta)} |`);
        }
        lines.push('');
        lines.push('| span (summed ms per sample) | base | head | Δ |');
        lines.push('| --- | ---: | ---: | ---: |');
        const spanNames = new Set([...base.measureMedians.keys(), ...head.measureMedians.keys()]);
        const spanRows = [...spanNames].map(name => ({
            name,
            base: base.measureMedians.get(name) ?? null,
            head: head.measureMedians.get(name) ?? null,
        }));
        spanRows.sort((a, b) => ((b.base ?? 0) - (a.base ?? 0)) || a.name.localeCompare(b.name));
        for (const row of spanRows) {
            const delta = row.base !== null && row.head !== null ? row.head - row.base : null;
            lines.push(`| ${row.name.replace(/^rustwarp:/, '')} | ${fmt(row.base)} | ${fmt(row.head)} | ${signed(delta)} |`);
        }
        lines.push('');
        lines.push('| memory (MiB) | base | head |');
        lines.push('| --- | ---: | ---: |');
        lines.push(`| JS heap peak, median of per-sample maxima | ${mib(base.memory.heapPeakMedian)} | ${mib(head.memory.heapPeakMedian)} |`);
        lines.push(`| JS heap peak, largest sample | ${mib(base.memory.heapPeakMax)} | ${mib(head.memory.heapPeakMax)} |`);
        lines.push(`| wasm memory peak, median of per-sample maxima | ${mib(base.memory.wasmPeakMedian)} | ${mib(head.memory.wasmPeakMedian)} |`);
        lines.push(`| JS heap at end of sample, median | ${mib(base.memory.heapEndMedian)} | ${mib(head.memory.heapEndMedian)} |`);
        lines.push('');
        const baseCapture = captures.find(capture => capture.scenario === scenarioName && capture.side === 'base');
        const headCapture = captures.find(capture => capture.scenario === scenarioName && capture.side === 'head');
        if (baseCapture || headCapture) {
            lines.push('first 30 frame pictures (canvas pixels; SHA-256, no pictures stored):');
            lines.push('');
            if (baseCapture?.captureError) lines.push(`- base capture failed: ${baseCapture.captureError}`);
            if (headCapture?.captureError) lines.push(`- head capture failed: ${headCapture.captureError}`);
            const baseFrames = baseCapture?.frameCapture;
            const headFrames = headCapture?.frameCapture;
            if (baseFrames && headFrames) {
                const count = Math.min(baseFrames.frames.length, headFrames.frames.length);
                let equal = 0;
                let firstMismatch = null;
                for (let index = 0; index < count; index++) {
                    if (baseFrames.frames[index].hash === headFrames.frames[index].hash) equal++;
                    else if (firstMismatch === null) {
                        firstMismatch = {
                            index: index + 1,
                            baseFrame: baseFrames.frames[index].frame,
                            headFrame: headFrames.frames[index].frame,
                            baseHash: baseFrames.frames[index].hash,
                            headHash: headFrames.frames[index].hash,
                        };
                    }
                }
                lines.push(`- exact frame-hash matches: ${equal}/${count}`);
                lines.push(`- base sequence SHA-256: \`${captureSequenceDigest(baseFrames)}\` (${baseFrames.width}×${baseFrames.height})`);
                lines.push(`- head sequence SHA-256: \`${captureSequenceDigest(headFrames)}\` (${headFrames.width}×${headFrames.height})`);
                if (firstMismatch) {
                    lines.push(`- first mismatch at picture ${firstMismatch.index}: base frame ${firstMismatch.baseFrame} \`${firstMismatch.baseHash}\`, head frame ${firstMismatch.headFrame} \`${firstMismatch.headHash}\``);
                }
            }
            lines.push('');
        }
    }
    if (profiles.length > 0) {
        lines.push('### CPU profile (head, top self-time functions, ms)');
        lines.push('');
        for (const profile of profiles) {
            lines.push(`#### ${profile.scenario} (${profile.totalMs} ms sampled)`);
            lines.push('```');
            for (const row of profile.top.slice(0, 26)) {
                lines.push(`${String(row.ms).padStart(7)} ms ${String(row.percent).padStart(4)}%  ${row.name}  @ ${row.where}`);
                if (row.callers) lines.push(`                       called by: ${row.callers.slice(0, 140)}`);
                if (row.snippet) lines.push(`                       ${row.snippet.slice(0, 180)}`);
            }
            lines.push('```');
            lines.push('');
        }
    }
    return lines.join('\n') + '\n';
}

async function main() {
    const args = process.argv.slice(2);
    let pairsArg = null;
    for (const arg of args) {
        if (arg.startsWith('--pairs=')) pairsArg = arg.slice('--pairs='.length);
    }
    const pairs = Number(process.env.LOAD_SPEED_PAIRS ?? pairsArg ?? 5);
    if (!Number.isInteger(pairs) || pairs < 1 || pairs > 20) {
        throw new Error(`pairs must be an integer from 1 to 20, got ${pairs}`);
    }
    const captureFrameCount = Number(process.env.LOAD_SPEED_CAPTURE_FRAMES ?? 0);
    if (!Number.isInteger(captureFrameCount) || captureFrameCount < 0 || captureFrameCount > 120) {
        throw new Error(`capture frames must be an integer from 0 to 120, got ${captureFrameCount}`);
    }
    const baseDir = resolve(process.env.LOAD_SPEED_BASE ?? 'perf-dist/base');
    const headDir = resolve(process.env.LOAD_SPEED_HEAD ?? 'perf-dist/head');
    const outputDir = resolve(process.env.LOAD_SPEED_OUTPUT ?? 'perf-results/load');
    const baseSha = process.env.LOAD_SPEED_BASE_SHA ?? 'base';
    const headSha = process.env.LOAD_SPEED_HEAD_SHA ?? 'head';
    const requested = (process.env.LOAD_SPEED_SCENARIOS ?? '')
        .split(',').map(name => name.trim()).filter(Boolean);
    const scenariosRun = requested.length > 0 ? requested : DEFAULT_SCENARIOS;
    for (const name of scenariosRun) {
        if (!SCENARIOS[name]) throw new Error(`unknown scenario: ${name}`);
    }
    const withProfile = process.env.LOAD_SPEED_PROFILE === '1';
    const profileOnly = process.env.LOAD_SPEED_PROFILE_ONLY === '1';

    await mkdir(outputDir, {recursive: true});
    const synthetic = buildSyntheticProject(PNG);
    await writeFile(join(outputDir, 'fixture.json'), JSON.stringify(synthetic.info, null, 2) + '\n');
    await writeFile(join(outputDir, 'samples.jsonl'), '');

    const servers = {
        base: await serveDist(baseDir),
        head: await serveDist(headDir),
    };
    let browser = null;
    let browserVersion = 'unknown';
    let failure = null;
    const samples = [];
    const profiles = [];
    const captures = [];
    try {
        browser = await chromium.launch({channel: 'chromium', headless: true, args: launchArgs});
        browserVersion = browser.version();
        if (withProfile) {
            for (const scenarioName of scenariosRun) {
                const scenario = SCENARIOS[scenarioName];
                const profile = await profileSample(browser, {
                    origin: servers.head.origin,
                    scenarioName,
                    scenario,
                    synthetic,
                    outputDir,
                    distDir: headDir,
                });
                profiles.push(profile);
                console.log(`[profile] ${scenarioName}: ${profile.totalMs} ms sampled, top: ${profile.top[0]?.name} ${profile.top[0]?.ms} ms`);
            }
        }
        if (!profileOnly) {
            for (let pair = 0; pair < pairs; pair++) {
                for (const scenarioName of scenariosRun) {
                    const scenario = SCENARIOS[scenarioName];
                    // Pair order alternates A B B A ... so slow drift in network or runner load
                    // cannot favour one side.
                    const order = pair % 2 === 0 ? ['base', 'head'] : ['head', 'base'];
                    for (const side of order) {
                        const iteration = samples.filter(sample => sample.side === side && sample.scenario === scenarioName).length + 1;
                        console.log(`[pair ${pair + 1}/${pairs}] ${scenarioName} ${side} (sample ${iteration})`);
                        const sample = await measureSample(browser, {
                            side,
                            pair: pair + 1,
                            origin: servers[side].origin,
                            scenarioName,
                            scenario,
                            synthetic,
                        });
                        sample.orderIndex = samples.length;
                        samples.push(sample);
                        await appendFile(join(outputDir, 'samples.jsonl'), JSON.stringify(sample) + '\n');
                        console.log(`  ${scenarioName} ${side} ${iteration}: loaded ${fmt(sample.points.projectLoaded)} ms, ` +
                            `painted ${fmt(sample.points.stagePainted)} ms, started ${fmt(sample.points.bloodStarted)} ms ` +
                            `(${sample.engine}), heap ${mib(sample.memory.heapMax)} MiB, wasm ${mib(sample.memory.wasmMax)} MiB`);
                    }
                }
            }
        }
        if (!profileOnly && captureFrameCount > 0) {
            await writeFile(join(outputDir, 'captures.jsonl'), '');
            for (const [scenarioIndex, scenarioName] of scenariosRun.entries()) {
                const scenario = SCENARIOS[scenarioName];
                const order = scenarioIndex % 2 === 0 ? ['base', 'head'] : ['head', 'base'];
                for (const side of order) {
                    console.log(`[capture] ${scenarioName} ${side}: first ${captureFrameCount} frames`);
                    try {
                        const capture = await measureSample(browser, {
                            side,
                            pair: 0,
                            origin: servers[side].origin,
                            scenarioName,
                            scenario,
                            synthetic,
                            captureFrames: captureFrameCount,
                        });
                        captures.push(capture);
                        await appendFile(join(outputDir, 'captures.jsonl'), JSON.stringify(capture) + '\n');
                        console.log(`  captured ${capture.frameCapture.frames.length} frames, canvas ${capture.frameCapture.width}x${capture.frameCapture.height}`);
                    } catch (error) {
                        const captureError = error?.stack || String(error);
                        captures.push({side, scenario: scenarioName, captureError});
                        await appendFile(join(outputDir, 'captures.jsonl'), JSON.stringify({side, scenario: scenarioName, captureError}) + '\n');
                        console.error(`  capture failed: ${captureError.split('\n')[0]}`);
                    }
                }
            }
        }
    } catch (error) {
        failure = error?.stack || String(error);
        console.error(error?.stack || String(error));
    } finally {
        await browser?.close().catch(() => {});
        await servers.base.close().catch(() => {});
        await servers.head.close().catch(() => {});
    }

    const summary = buildSummary({
        baseSha,
        headSha,
        browserVersion,
        platform: `${process.platform} ${process.arch}`,
        pairs,
        samples,
        scenariosRun,
        synthetic,
        profiles,
        captures,
        failure,
    });
    const payload = {
        generatedAt: new Date().toISOString(),
        base: {sha: baseSha, dir: baseDir},
        head: {sha: headSha, dir: headDir},
        platform: `${process.platform} ${process.arch}`,
        browser: browserVersion,
        pairs,
        order: 'A B B A ...',
        fixture: synthetic.info,
        samples,
        profiles,
        captures,
        failure: failure ? String(failure) : null,
    };
    await writeFile(join(outputDir, 'results.json'), JSON.stringify(payload, null, 2) + '\n');
    await writeFile(join(outputDir, 'summary.md'), summary);
    if (process.env.GITHUB_STEP_SUMMARY) {
        await appendFile(process.env.GITHUB_STEP_SUMMARY, summary + '\n');
    }
    console.log(summary);
    if (captureFrameCount > 0) {
        for (const scenarioName of scenariosRun) {
            for (const side of ['base', 'head']) {
                const capture = captures.find(entry => entry.scenario === scenarioName && entry.side === side);
                if (!capture?.frameCapture) {
                    console.error(`missing ${side} frame capture for ${scenarioName}`);
                    process.exitCode = 1;
                }
            }
        }
    }
    if (failure) process.exitCode = 1;
}

main().catch(error => {
    console.error('[project-load]', error);
    process.exit(1);
});
