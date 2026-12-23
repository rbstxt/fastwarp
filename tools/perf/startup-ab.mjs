#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Compares the startup of two web/dist builds on one runner under the same
// emulated network line and CPU speed. Runs alternate base/head in fresh browser
// contexts (A B B A ...) and reports medians for first paint, the first app
// frame, the point where the page is operable, and when a player project starts
// running after the green flag is pressed at the first operable frame.
//
// Environment:
//   STARTUP_SPEED_BASE, STARTUP_SPEED_HEAD   built web/dist directories
//   STARTUP_SPEED_BASE_SHA, STARTUP_SPEED_HEAD_SHA
//   STARTUP_SPEED_PAIRS      pairs per scenario (default 5)
//   STARTUP_SPEED_OUTPUT     output directory (default perf-results/startup)
//   STARTUP_SPEED_LATENCY_MS added latency in ms (default 100)
//   STARTUP_SPEED_DOWN_MBPS  download throughput in MB/s (default 1.6)
//   STARTUP_SPEED_UP_MBPS    upload throughput in MB/s (default 0.75)
//   STARTUP_SPEED_CPU         CPU throttling factor (default 4)
//   STARTUP_SPEED_SCENARIOS  comma separated: home,player (default home,player)
import {appendFile, mkdir, writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {join, resolve} from 'node:path';
import {serveDist} from './startup-server.mjs';

const require = createRequire(new URL('../pixeldiff/package.json', import.meta.url));
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const VIEWPORT = {width: 1280, height: 720};
const SAMPLE_TIMEOUT_MS = 180_000;

// --- Project fixture for the player route -----------------------------------
// Served through Playwright routes so both sides fetch identical bytes without
// touching the real Scratch/trampoline origins.

const FIXTURE_COSMETIC_ID = '0123456789abcdef0123456789abcdef';
const FIXTURE_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="#f00"/></svg>';
const FIXTURE_ASSET_ID = createHash('md5').update(FIXTURE_SVG).digest('hex');
const FIXTURE_MD5EXT = `${FIXTURE_ASSET_ID}.svg`;

function fixtureProject() {
    const block = (opcode, more = {}) => ({
        opcode, next: null, parent: null, inputs: {}, fields: {}, shadow: false, topLevel: false, ...more,
    });
    const number = value => [1, [4, String(value)]];
    const costume = {
        name: 'red', bitmapResolution: 1, dataFormat: 'svg',
        assetId: FIXTURE_ASSET_ID, md5ext: FIXTURE_MD5EXT,
        rotationCenterX: 20, rotationCenterY: 20,
    };
    const blocks = {
        flag: block('event_whenflagclicked', {next: 'loop', topLevel: true, x: 0, y: 0}),
        loop: block('control_forever', {parent: 'flag', inputs: {SUBSTACK: [2, 'up']}}),
        up: block('data_changevariableby', {
            parent: 'loop', next: 'move', inputs: {VALUE: number(1)},
            fields: {VARIABLE: ['count', 'count']},
        }),
        move: block('motion_changexby', {parent: 'up', inputs: {DX: number(2)}}),
    };
    return {
        targets: [
            {
                isStage: true, name: 'Stage', variables: {count: ['count', 0]}, lists: {}, broadcasts: {},
                blocks: {}, comments: {}, currentCostume: 0, costumes: [{...costume, name: 'backdrop'}],
                sounds: [], volume: 100, layerOrder: 0, tempo: 60, videoTransparency: 50,
                videoState: 'on', textToSpeechLanguage: null,
            },
            {
                isStage: false, name: 'Runner', variables: {}, lists: {}, broadcasts: {}, blocks,
                comments: {}, currentCostume: 0, costumes: [costume], sounds: [], volume: 100,
                layerOrder: 1, visible: true, x: 0, y: 0, size: 100, direction: 90,
                draggable: false, rotationStyle: 'all around',
            },
        ],
        monitors: [],
        extensions: [],
        meta: {semver: '3.0.0', vm: '0.2.0', agent: ''},
    };
}

const FIXTURE_PROJECT = JSON.stringify(fixtureProject());
const FIXTURE_META = JSON.stringify({
    id: '60917032',
    title: 'Startup fixture',
    project_token: 'startup-fixture-token',
    author: {id: 424242, username: 'Fixture'},
    instructions: '',
    description: '',
});

const EXTERNAL_ROUTE = /^https:\/\/(?:projects\.scratch\.mit\.edu|assets\.scratch\.mit\.edu|trampoline\.turbowarp\.org|trampoline\.turbowarp\.xyz)\//;

async function routeFixtures(context) {
    await context.route(EXTERNAL_ROUTE, async route => {
        const request = route.request();
        const url = new URL(request.url());
        const cors = {'access-control-allow-origin': '*', 'cache-control': 'no-store'};
        try {
            if (url.hostname === 'assets.scratch.mit.edu') {
                await route.fulfill({
                    status: 200,
                    headers: {...cors, 'content-type': 'image/svg+xml'},
                    body: FIXTURE_SVG,
                });
            } else if (url.hostname === 'projects.scratch.mit.edu') {
                await route.fulfill({
                    status: 200,
                    headers: {...cors, 'content-type': 'application/json'},
                    body: FIXTURE_PROJECT,
                });
            } else if (url.pathname.startsWith('/api/projects/')) {
                await route.fulfill({
                    status: 200,
                    headers: {...cors, 'content-type': 'application/json'},
                    body: FIXTURE_META,
                });
            } else if (url.pathname.startsWith('/api/studios/')) {
                await route.fulfill({
                    status: 200,
                    headers: {...cors, 'content-type': 'application/json'},
                    body: '[]',
                });
            } else {
                await route.fulfill({status: 404, headers: cors, body: ''});
            }
        } catch {
            // The page may have navigated away or aborted the request.
        }
    });
}

// --- In-page probe ----------------------------------------------------------
// Runs at document start in every measured page. It records timestamps on the
// performance.now() clock and drives the player scenario as soon as the page is
// operable, so Node-side polling latency never enters the measured interval.

function probeScript({playerMode}) {
    const probe = {
        playerMode,
        splashRemovedAt: null,
        firstUiFrameAt: null,
        conditionAt: null,
        readyAt: null,
        flagClickedAt: null,
        sessionsAt: null,
        runningAt: null,
        firstBloodFrameAt: null,
        mirrorHadFlag: null,
        error: null,
    };
    Object.defineProperty(window, '__startupProbe', {value: probe, configurable: true});
    const now = () => performance.now();
    const operable = () => {
        const ui = document.getElementById('rustwarp-canvas');
        const stage = document.getElementById('stage-canvas');
        return Boolean(ui && ui.width > 0 && ui.height > 0 &&
            window.rustwarpHost && window.vm?.runtime?.targets?.length >= 1 &&
            stage && stage.width > 0 && stage.height > 0 && stage.offsetWidth > 0);
    };
    const greenFlagButton = () =>
        document.querySelector('#rustwarp-a11y-mirror [data-a11y-id="stage.greenFlag"]') ||
        Array.from(document.querySelectorAll('#rustwarp-a11y-mirror [data-a11y-id]'))
            .find(el => /greenflag/i.test(el.dataset.a11yId || '')) || null;
    const clickGreenFlag = () => {
        const button = greenFlagButton();
        probe.mirrorHadFlag = Boolean(button);
        probe.flagClickedAt = now();
        if (button) {
            button.click();
        } else {
            // The player on this build may not expose the mirror control yet.
            window.vm.greenFlag();
        }
    };
    const advance = () => {
        const vm = window.vm;
        if (!vm?.blood) return false;
        if (!probe.sessionsAt) {
            if (vm.blood.status === 'bloodwarp' && vm.blood.session?.()) probe.sessionsAt = now();
            else return false;
        }
        try {
            vm.blood.pull?.(true);
            const session = vm.blood.session?.();
            if (!session) return false;
            const stage = vm.runtime.targets.find(target => target.isStage);
            const sprite = vm.runtime.targets.find(target => !target.isStage);
            const count = Number(stage?.variables?.count?.value ?? 0);
            if (count > 0 || (sprite && sprite.x !== 0)) {
                probe.runningAt = now();
                requestAnimationFrame(() => {
                    probe.firstBloodFrameAt = now();
                });
                return true;
            }
        } catch (error) {
            probe.error = String(error?.message || error);
        }
        return false;
    };
    const tick = () => {
        if (probe.splashRemovedAt === null && document.body &&
            !document.getElementById('rustwarp-splash')) {
            probe.splashRemovedAt = now();
            requestAnimationFrame(() => requestAnimationFrame(() => {
                probe.firstUiFrameAt = now();
            }));
        }
        if (probe.conditionAt === null && operable()) {
            probe.conditionAt = now();
            requestAnimationFrame(() => requestAnimationFrame(() => {
                if (probe.readyAt !== null) return;
                probe.readyAt = now();
                if (probe.flagClickedAt === null) {
                    if (playerMode) {
                        clickGreenFlag();
                    } else {
                        // Operability probe for the homepage: pressing the green
                        // flag must start the default project.
                        probe.mirrorHadFlag = Boolean(greenFlagButton());
                        probe.flagClickedAt = now();
                        greenFlagButton()?.click();
                    }
                }
            }));
        }
        if (probe.flagClickedAt !== null && probe.runningAt === null) advance();
        requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
}

// --- CDP request log --------------------------------------------------------

function trackRequests(cdp) {
    const started = new Map();
    const finished = [];
    let documentStartedAt = null;
    const relative = timestamp => (documentStartedAt === null ? 0 : (timestamp - documentStartedAt) * 1000);
    cdp.on('Network.requestWillBeSent', event => {
        if (event.type === 'Document' || documentStartedAt === null) {
            if (documentStartedAt === null && event.type === 'Document') documentStartedAt = event.timestamp;
        }
        started.set(event.requestId, {
            url: event.request.url,
            method: event.request.method,
            type: event.type || 'Other',
            priority: event.request.initialPriority || null,
            startAt: event.timestamp,
            wallStart: event.wallTime,
        });
    });
    cdp.on('Network.responseReceived', event => {
        const request = started.get(event.requestId);
        if (!request) return;
        request.status = event.response.status;
        request.mimeType = event.response.mimeType;
        request.fromDiskCache = Boolean(event.response.fromDiskCache);
        request.fromServiceWorker = Boolean(event.response.fromServiceWorker);
        if (event.type) request.type = event.type;
        request.headers = event.response.headers || {};
        request.responseAt = event.timestamp;
    });
    cdp.on('Network.loadingFinished', event => {
        const request = started.get(event.requestId);
        if (!request) return;
        started.delete(event.requestId);
        finished.push({...request, endAt: event.timestamp, encodedDataLength: event.encodedDataLength});
    });
    cdp.on('Network.loadingFailed', event => {
        const request = started.get(event.requestId);
        if (!request) return;
        started.delete(event.requestId);
        finished.push({...request, endAt: event.timestamp, encodedDataLength: 0, failed: event.errorText || true});
    });
    return {
        collect() {
            return finished.map(request => ({
                url: request.url,
                type: request.type,
                priority: request.priority,
                status: request.status ?? null,
                mimeType: request.mimeType ?? null,
                startMs: Math.round(relative(request.startAt) * 10) / 10,
                responseMs: request.responseAt ? Math.round(relative(request.responseAt) * 10) / 10 : null,
                endMs: Math.round(relative(request.endAt) * 10) / 10,
                encodedBytes: request.encodedDataLength ?? null,
                failed: request.failed ?? null,
                fromCache: request.fromDiskCache ?? null,
            }));
        },
    };
}

// --- Measurement ------------------------------------------------------------

async function measureSample(browser, {side, scenario, origin, throttle}) {
    const context = await browser.newContext({
        viewport: VIEWPORT,
        deviceScaleFactor: 1,
        locale: 'en-US',
        serviceWorkers: 'allow',
    });
    let page = null;
    try {
        await context.addInitScript(probeScript, {playerMode: scenario.player});
        await routeFixtures(context);
        page = await context.newPage();
        const errors = [];
        page.on('pageerror', error => errors.push(String(error?.stack || error)));
        page.on('console', message => {
            if (message.type() === 'error') errors.push(`console: ${message.text()}`);
        });
        const cdp = await context.newCDPSession(page);
        const requests = trackRequests(cdp);
        await cdp.send('Network.enable');
        await cdp.send('Network.emulateNetworkConditions', {
            offline: false,
            latency: throttle.latencyMs,
            downloadThroughput: throttle.downloadBytesPerSecond,
            uploadThroughput: throttle.uploadBytesPerSecond,
            connectionType: 'cellular4g',
        });
        await cdp.send('Emulation.setCPUThrottlingRate', {rate: throttle.cpu});
        const startedAt = Date.now();
        await page.goto(origin + scenario.path, {waitUntil: 'commit', timeout: SAMPLE_TIMEOUT_MS});
        const final = await page.waitForFunction(playerMode => {
            const probe = window.__startupProbe;
            if (!probe || probe.readyAt === null) return false;
            // The player scenario also waits for the project to advance, so the
            // operability probe and the project-start interval end together.
            if (playerMode && probe.runningAt === null) return false;
            // Every scenario verifies the green-flag activation reached the VM.
            if (probe.sessionsAt === null && probe.runningAt === null) return false;
            return {
                splashRemovedAt: probe.splashRemovedAt,
                firstUiFrameAt: probe.firstUiFrameAt,
                conditionAt: probe.conditionAt,
                readyAt: probe.readyAt,
                flagClickedAt: probe.flagClickedAt,
                sessionsAt: probe.sessionsAt,
                runningAt: probe.runningAt,
                firstBloodFrameAt: probe.firstBloodFrameAt,
                mirrorHadFlag: probe.mirrorHadFlag,
                error: probe.error,
            };
        }, scenario.player, {timeout: SAMPLE_TIMEOUT_MS, polling: 100}).then(handle => handle.jsonValue());
        // Let the paint after the ready frame land before collecting metrics.
        const timing = await page.evaluate(() => new Promise(resolve => {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve({
                fcpMs: performance.getEntriesByName('first-contentful-paint', 'paint')[0]?.startTime ?? null,
                navigation: performance.getEntriesByType('navigation')[0]?.toJSON?.() ?? null,
                marks: Object.fromEntries(performance.getEntriesByType('mark')
                    .filter(entry => entry.name.startsWith('rustwarp:'))
                    .map(entry => [entry.name.slice('rustwarp:'.length), entry.startTime])),
            })));
        }));
        const requestLog = requests.collect();
        const byType = {};
        for (const request of requestLog) {
            if (request.failed) continue;
            const key = request.type || 'Other';
            byType[key] = (byType[key] || 0) + (request.encodedBytes || 0);
        }
        return {
            side,
            scenario: scenario.name,
            startedAt,
            wallDurationMs: Date.now() - startedAt,
            fcpMs: timing.fcpMs,
            splashRemovedAt: final.splashRemovedAt,
            firstUiFrameAt: final.firstUiFrameAt,
            conditionAt: final.conditionAt,
            readyAt: final.readyAt,
            flagClickedAt: final.flagClickedAt,
            sessionsAt: final.sessionsAt,
            runningAt: final.runningAt,
            firstBloodFrameAt: final.firstBloodFrameAt,
            mirrorHadFlag: final.mirrorHadFlag,
            probeError: final.error,
            flagToSessionMs: final.sessionsAt !== null && final.flagClickedAt !== null ?
                final.sessionsAt - final.flagClickedAt : null,
            flagToRunningMs: final.runningAt !== null && final.flagClickedAt !== null ?
                final.runningAt - final.flagClickedAt : null,
            requests: requestLog,
            transferBytes: requestLog.reduce((total, request) => total + (request.encodedBytes || 0), 0),
            transferByType: byType,
            errors,
        };
    } finally {
        await context.close().catch(() => {});
    }
}

function median(values) {
    const sorted = values.filter(Number.isFinite).toSorted((a, b) => a - b);
    if (sorted.length === 0) return NaN;
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function percentile(values, p) {
    const sorted = values.filter(Number.isFinite).toSorted((a, b) => a - b);
    if (sorted.length === 0) return NaN;
    const index = (sorted.length - 1) * p;
    const lower = Math.floor(index);
    const upper = Math.ceil(index);
    return sorted[lower] + (sorted[upper] - sorted[lower]) * (index - lower);
}

function fmt(value, digits = 1) {
    return Number.isFinite(value) ? value.toFixed(digits) : 'n/a';
}

function ratio(head, base) {
    if (!Number.isFinite(head) || !Number.isFinite(base) || base === 0) return 'n/a';
    const percent = ((head - base) / base) * 100;
    return `${percent >= 0 ? '+' : ''}${percent.toFixed(1)}%`;
}

const METRICS = [
    {key: 'fcpMs', label: 'First paint (FCP)', digits: 1},
    {key: 'firstUiFrameAt', label: 'First app frame (splash removed + 2 rAF)', digits: 1},
    {key: 'readyAt', label: 'Operable (ready condition + 2 rAF)', digits: 1},
    {key: 'sessionsAt', label: 'Project starts: BloodWarp session attached', digits: 1,
        only: sample => sample.scenario === 'player'},
    {key: 'runningAt', label: 'Project running (first moved frame)', digits: 1,
        only: sample => sample.scenario === 'player'},
    {key: 'flagToRunningMs', label: 'Green flag click → project running', digits: 1,
        only: sample => sample.scenario === 'player'},
];

function summarize(samples) {
    const result = {};
    for (const metric of METRICS) {
        const base = samples.base.map(sample => sample[metric.key]).filter(Number.isFinite);
        const head = samples.head.map(sample => sample[metric.key]).filter(Number.isFinite);
        if (base.length === 0 && head.length === 0) continue;
        result[metric.key] = {
            label: metric.label,
            base: {median: median(base), p25: percentile(base, 0.25), p75: percentile(base, 0.75), n: base.length},
            head: {median: median(head), p25: percentile(head, 0.25), p75: percentile(head, 0.75), n: head.length},
        };
    }
    for (const key of ['transferBytes']) {
        const base = samples.base.map(sample => sample[key]);
        const head = samples.head.map(sample => sample[key]);
        result[key] = {
            label: 'Cold transfer (KiB)',
            base: {median: median(base) / 1024, p25: percentile(base, 0.25) / 1024, p75: percentile(base, 0.75) / 1024, n: base.length},
            head: {median: median(head) / 1024, p25: percentile(head, 0.25) / 1024, p75: percentile(head, 0.75) / 1024, n: head.length},
        };
    }
    return result;
}

function requestLabel(rawUrl) {
    try {
        const url = new URL(rawUrl);
        if (url.hostname === 'localhost' || url.hostname === '127.0.0.1') return url.pathname;
        return rawUrl;
    } catch {
        return rawUrl;
    }
}

function requestTable(sample) {
    if (!sample) return ['(no sample)'];
    const lines = [
        '| Start (ms) | End (ms) | Type | Encoded (KiB) | URL |',
        '| ---: | ---: | --- | ---: | --- |',
    ];
    // data: and blob: images are in-page rasterization work, not network requests.
    const requests = sample.requests
        .filter(request => !/^(?:data|blob):/.test(request.url))
        .toSorted((a, b) => a.startMs - b.startMs);
    for (const request of requests) {
        const label = requestLabel(request.url);
        lines.push(`| ${fmt(request.startMs)} | ${fmt(request.endMs)} | ${request.type} | ${fmt((request.encodedBytes || 0) / 1024, 1)} | ${label.length > 140 ? label.slice(0, 137) + '…' : label} |`);
    }
    return lines;
}

function buildSummary({baseSha, headSha, browserVersion, platform, pairs, throttle, results, samples, failure}) {
    const lines = [
        '## Startup speed (editor / player page)',
        '',
        `Base \`${baseSha}\` → head \`${headSha}\`, ${browserVersion}, ${platform}, 1280×720 CSS px, DPR 1, \`en-US\`, ${pairs} pairs per scenario (A B B A …), fresh browser context per sample.`,
        `Emulated line: ${throttle.latencyMs} ms added latency, ${(throttle.downloadBytesPerSecond * 8 / 1e6).toFixed(1)} Mbps down / ${(throttle.uploadBytesPerSecond * 8 / 1e6).toFixed(1)} Mbps up; CPU throttling ${throttle.cpu}×.`,
        '',
    ];
    for (const [name, summary] of Object.entries(results)) {
        lines.push(`### ${name}`, '');
        lines.push('| Metric | Base median ms | Head median ms | Head vs base | Base n / Head n |');
        lines.push('| --- | ---: | ---: | ---: | --- |');
        for (const metric of Object.values(summary)) {
            lines.push(`| ${metric.label} | ${fmt(metric.base.median)} | ${fmt(metric.head.median)} | ${ratio(metric.head.median, metric.base.median)} | ${metric.base.n} / ${metric.head.n} |`);
        }
        lines.push('');
        const firstBase = samples[name].base[0];
        const firstHead = samples[name].head[0];
        if (firstBase) lines.push('Base cold requests (first sample):', '', ...requestTable(firstBase), '');
        if (firstHead) lines.push('Head cold requests (first sample):', '', ...requestTable(firstHead), '');
    }
    if (failure) lines.push(`**Failure:** ${failure}`, '');
    return lines.join('\n') + '\n';
}

async function main() {
    const baseDir = resolve(process.env.STARTUP_SPEED_BASE ?? 'perf-dist/base');
    const headDir = resolve(process.env.STARTUP_SPEED_HEAD ?? 'perf-dist/head');
    const outputDir = resolve(process.env.STARTUP_SPEED_OUTPUT ?? 'perf-results/startup');
    const baseSha = process.env.STARTUP_SPEED_BASE_SHA ?? 'base';
    const headSha = process.env.STARTUP_SPEED_HEAD_SHA ?? 'head';
    const pairs = Number(process.env.STARTUP_SPEED_PAIRS ?? 5);
    if (!Number.isInteger(pairs) || pairs < 1 || pairs > 20) {
        throw new Error(`STARTUP_SPEED_PAIRS must be an integer from 1 to 20, got ${process.env.STARTUP_SPEED_PAIRS}`);
    }
    const throttle = {
        latencyMs: Number(process.env.STARTUP_SPEED_LATENCY_MS ?? 100),
        downloadBytesPerSecond: Number(process.env.STARTUP_SPEED_DOWN_MBPS ?? 1.6) * 1024 * 1024,
        uploadBytesPerSecond: Number(process.env.STARTUP_SPEED_UP_MBPS ?? 0.75) * 1024 * 1024,
        cpu: Number(process.env.STARTUP_SPEED_CPU ?? 4),
    };
    const scenarioDefs = {
        home: {name: 'home', label: 'Homepage `/` (default project, player chrome)', path: '/', player: false},
        player: {name: 'player', label: 'Player `/<id>` (fixture project, green flag at operable)', path: '/60917032', player: true},
    };
    const requested = (process.env.STARTUP_SPEED_SCENARIOS ?? 'home,player').split(',').map(value => value.trim()).filter(Boolean);
    const scenarios = requested.map(name => {
        if (!scenarioDefs[name]) throw new Error(`Unknown STARTUP_SPEED_SCENARIOS entry: ${name}`);
        return scenarioDefs[name];
    });
    const launchArgs = (process.env.SMOKE_GPU_ARGS ?? process.env.GPU_ARGS ??
        '--use-angle=swiftshader --enable-unsafe-swiftshader --enable-unsafe-webgpu --enable-features=Vulkan --use-vulkan=swiftshader --use-webgpu-adapter=swiftshader --ignore-gpu-blocklist')
        .split(/\s+/).filter(Boolean);

    await mkdir(outputDir, {recursive: true});
    await writeFile(join(outputDir, 'samples.jsonl'), '');
    const servers = {
        base: await serveDist(baseDir),
        head: await serveDist(headDir),
    };
    const origins = {base: servers.base.origin, head: servers.head.origin};
    let browser = null;
    let browserVersion = 'unknown';
    let failure = null;
    const samples = {};
    for (const scenario of scenarios) samples[scenario.name] = {base: [], head: []};
    const results = {};
    try {
        browser = await chromium.launch({channel: 'chromium', headless: true, args: launchArgs});
        browserVersion = browser.version();
        for (const scenario of scenarios) {
            for (let pair = 0; pair < pairs; pair++) {
                // Pair 0: base, head; pair 1: head, base; ... → A B B A A B ...
                const order = pair % 2 === 0 ? ['base', 'head'] : ['head', 'base'];
                for (const side of order) {
                    const iteration = samples[scenario.name][side].length + 1;
                    console.log(`[${scenario.name} pair ${pair + 1}/${pairs}] ${side} sample ${iteration}`);
                    const sample = await measureSample(browser, {
                        side,
                        scenario,
                        origin: origins[side],
                        throttle,
                    });
                    samples[scenario.name][side].push(sample);
                    await appendFile(join(outputDir, 'samples.jsonl'), JSON.stringify(sample) + '\n');
                    console.log(`  ${side}: fcp=${fmt(sample.fcpMs)} firstFrame=${fmt(sample.firstUiFrameAt)} ` +
                        `operable=${fmt(sample.readyAt)} session=${fmt(sample.sessionsAt)} running=${fmt(sample.runningAt)} ` +
                        `transfer=${fmt(sample.transferBytes / 1024, 0)} KiB wall=${fmt(sample.wallDurationMs / 1000, 1)} s`);
                    if (sample.errors.length) {
                        console.warn(`  ${side} page errors: ${sample.errors.slice(0, 3).join(' | ')}`);
                    }
                }
            }
            results[scenario.name] = summarize(samples[scenario.name]);
        }
    } catch (error) {
        failure = String(error?.stack || error);
        console.error(failure);
    } finally {
        await browser?.close().catch(() => {});
        await servers.base.close().catch(() => {});
        await servers.head.close().catch(() => {});
    }

    const summary = buildSummary({
        baseSha, headSha, browserVersion,
        platform: `${process.platform} ${process.arch}`,
        pairs, throttle, results, samples, failure,
    });
    await writeFile(join(outputDir, 'results.json'), JSON.stringify({
        generatedAt: new Date().toISOString(),
        base: {sha: baseSha, dir: baseDir},
        head: {sha: headSha, dir: headDir},
        browser: browserVersion,
        platform: `${process.platform} ${process.arch}`,
        pairs,
        order: 'A B B A ...',
        throttle,
        scenarios: scenarios.map(({name, path, player}) => ({name, path, player})),
        results,
        samples,
        failure,
    }, null, 2) + '\n');
    await writeFile(join(outputDir, 'summary.md'), summary);
    if (process.env.GITHUB_STEP_SUMMARY) {
        await appendFile(process.env.GITHUB_STEP_SUMMARY, summary + '\n');
    }
    console.log(summary);
    if (failure) process.exitCode = 1;
}

main().catch(error => {
    console.error('[startup-speed]', error);
    process.exit(1);
});
