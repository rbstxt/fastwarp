// SPDX-License-Identifier: GPL-3.0-only
//
// Measures the standalone addon settings page (`/addons`) on two builds served on
// loopback, under the same CDP network throttle and CPU slowdown, alternating the
// order of the two builds (A B / B A ...). Every sample is taken with an empty cache
// and then again with the cache enabled in the same context.
//
// Usage: node tools/perf/addons-page-speed.mjs
// Env: ADDONS_SPEED_BASE (base web/dist), ADDONS_SPEED_HEAD (head web/dist),
//      ADDONS_SPEED_PAIRS (default 5), ADDONS_SPEED_OUTPUT (default perf-results/addons-page),
//      ADDONS_SPEED_BASE_SHA / ADDONS_SPEED_HEAD_SHA (optional build-sha.txt check).

import {appendFile, mkdir, readFile, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {chromium} from '../pixeldiff/node_modules/playwright/index.mjs';
import {serveDist} from './startup-server.mjs';

const baseDir = resolve(process.env.ADDONS_SPEED_BASE || 'perf-dist/base');
const headDir = resolve(process.env.ADDONS_SPEED_HEAD || 'perf-dist/head');
const pairs = Number(process.env.ADDONS_SPEED_PAIRS || 5);
const output = process.env.ADDONS_SPEED_OUTPUT || 'perf-results/addons-page';
const timeout = 180_000;
const VIEWPORT = {width: 1280, height: 720};

// One fixed throttling profile for both builds: roughly "Slow 4G" and a 4x CPU slowdown.
// CDP throughput is in bytes per second.
const THROTTLE = Object.freeze({
    latency: 150,
    downloadThroughput: 500 * 1024,
    uploadThroughput: 250 * 1024,
    cpuRate: 4,
});
const THROTTLE_LABEL = 'CDP 150 ms RTT, 4 Mbps down / 2 Mbps up, CPU ×4';

const launch = {
    channel: 'chromium',
    headless: true,
    args: process.platform === 'darwin' ? ['--enable-unsafe-webgpu'] : [
        '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--enable-unsafe-webgpu',
        '--enable-features=Vulkan', '--use-vulkan=swiftshader', '--use-webgpu-adapter=swiftshader',
        '--ignore-gpu-blocklist',
    ],
};

function installProbe() {
    window.addonPerf = {firstVisible: null, settingsPaint: null, firstToggle: null};
    // The updated head paints a static skeleton from the HTML before the Wasm is ready.
    // Record the first animation frame that shows it; on a build without the skeleton
    // the fallback below is the first egui frame.
    const watchSkeleton = () => {
        if (window.addonPerf.firstVisible !== null) return;
        if (document.getElementById('rustwarp-addons-skeleton')) {
            // This animation frame paints the skeleton; its callback time is the first
            // visible content (one frame before eframe would otherwise show anything).
            window.addonPerf.firstVisible = performance.now();
        } else if (document.readyState === 'loading') {
            requestAnimationFrame(watchSkeleton);
        }
    };
    requestAnimationFrame(watchSkeleton);
    const fillText = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (label, ...rest) {
        if (label === 'Debugger') {
            CanvasRenderingContext2D.prototype.fillText = fillText;
            // The addon title was rasterized within the egui pass. The next RAF runs
            // after eframe has submitted the first frame.
            requestAnimationFrame(() => {
                window.addonPerf.settingsPaint = performance.now();
                if (window.addonPerf.firstVisible === null) {
                    window.addonPerf.firstVisible = window.addonPerf.settingsPaint;
                }
            });
        }
        return fillText.call(this, label, ...rest);
    };
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
        const result = setItem.call(this, key, value);
        if (key === 'tw:addons' && window.addonPerf.firstToggle === null &&
            JSON.parse(value).debugger?.enabled === true) {
            window.addonPerf.firstToggle = performance.now();
        }
        return result;
    };
}

async function openThrottledPage(context) {
    const page = await context.newPage();
    page.on('pageerror', error => console.error('pageerror:', error.message));
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Emulation.setCPUThrottlingRate', {rate: THROTTLE.cpuRate});
    await cdp.send('Network.emulateNetworkConditions', {
        offline: false,
        latency: THROTTLE.latency,
        downloadThroughput: THROTTLE.downloadThroughput,
        uploadThroughput: THROTTLE.uploadThroughput,
    });
    return {page, cdp};
}

async function openAndMeasure(page, cdp, url, cacheDisabled) {
    await cdp.send('Network.setCacheDisabled', {cacheDisabled});
    const response = await page.goto(url, {waitUntil: 'commit', timeout: 60_000});
    if (!response?.ok()) throw new Error(`Navigation returned HTTP ${response?.status() ?? 'no response'}`);
    await page.waitForFunction(() => window.addonPerf?.settingsPaint !== null &&
        Number.isFinite(window.addonPerf?.settingsPaint), undefined, {timeout});
    // The first switch is the Debugger card at the top of the list (1280×720).
    await page.mouse.click(46, 116);
    await page.waitForFunction(() => Number.isFinite(window.addonPerf?.firstToggle), undefined, {timeout});
    return page.evaluate(() => {
        const paint = name => performance.getEntriesByName(name, 'paint')[0]?.startTime ?? null;
        const firstFrame = performance.getEntriesByName('rustwarp:addons-first-frame')[0]?.startTime ?? null;
        const phases = {};
        for (const {name, duration, startTime} of performance.getEntriesByType('measure')) {
            if (name.startsWith('rustwarp:') && startTime < window.addonPerf.settingsPaint) {
                const phase = name.slice('rustwarp:'.length);
                phases[phase] = (phases[phase] ?? 0) + duration;
            }
        }
        const resources = performance.getEntriesByType('resource').map(entry => ({
            name: entry.name.split('/').pop(),
            transferSize: entry.transferSize,
            encodedBodySize: entry.encodedBodySize,
            decodedBodySize: entry.decodedBodySize,
        }));
        const wasm = resources.find(entry => /^rw_addons_page_bg\..*\.wasm(?:\.gz)?$/.test(entry.name)) ?? null;
        return {
            firstPaint: paint('first-paint'),
            fcp: paint('first-contentful-paint'),
            firstVisible: window.addonPerf.firstVisible,
            addonsFirstFrame: firstFrame,
            settingsPaint: window.addonPerf.settingsPaint,
            firstToggle: window.addonPerf.firstToggle,
            phases,
            wasm,
        };
    });
}

async function newThrottledContext(browser) {
    const context = await browser.newContext({
        viewport: VIEWPORT, deviceScaleFactor: 1, locale: 'en-US', colorScheme: 'light',
    });
    await context.addInitScript(installProbe);
    return context;
}

async function measure(browser, target) {
    const url = `${target.origin}/addons?perf=1`;
    // Cold: a fresh context whose cache is disabled from the first request.
    let context = await newThrottledContext(browser);
    let cold;
    try {
        const {page, cdp} = await openThrottledPage(context);
        cold = await openAndMeasure(page, cdp, url, true);
    } finally {
        await context.close();
    }

    // Warm: a fresh context loads the page once with caching enabled (filling the HTTP
    // cache and the service worker cache, exactly as a returning visitor would), then
    // the measured reload reopens it from those caches.
    context = await newThrottledContext(browser);
    let warm;
    try {
        const {page, cdp} = await openThrottledPage(context);
        await cdp.send('Network.setCacheDisabled', {cacheDisabled: false});
        const response = await page.goto(url, {waitUntil: 'commit', timeout: 60_000});
        if (!response?.ok()) throw new Error(`Warm-up navigation returned HTTP ${response?.status() ?? 'no response'}`);
        await page.waitForFunction(() => window.addonPerf?.settingsPaint !== null &&
            Number.isFinite(window.addonPerf?.settingsPaint), undefined, {timeout});
        // Let the first visit finish registering/activating its service worker and posting
        // the shell/bundle warm message before the measured reload.
        await page.evaluate(async () => {
            try {
                await Promise.race([
                    navigator.serviceWorker?.ready,
                    new Promise(resolve => setTimeout(resolve, 5000)),
                ]);
            } catch {}
        });
        await page.waitForTimeout(1200);
        warm = await openAndMeasure(page, cdp, url, false);
    } finally {
        await context.close();
    }
    return {cold, warm};
}

function median(values) {
    const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
    if (!sorted.length) return null;
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

const format = value => (value === null || value === undefined ? '—' : value.toFixed(1));
const delta = (before, after, unit = 'ms') => {
    if (before === null || after === null || before === undefined || after === undefined) return '—';
    const change = after - before;
    const percent = before === 0 ? 0 : (change / before) * 100;
    const sign = change >= 0 ? '+' : '';
    return `${unit === 'bytes' ? `${sign}${change} bytes` : `${sign}${change.toFixed(1)} ms`} (${sign}${percent.toFixed(0)}%)`;
};

function summarize(results, browserVersion, shas, pkgShas) {
    const metrics = [
        ['First visible content (skeleton paint; base: first settings frame)', sample => sample.firstVisible, format, 'ms'],
        ['First settings frame (egui page rasterized)', sample => sample.settingsPaint, format, 'ms'],
        ['Interactive: first switch applied', sample => sample.firstToggle, format, 'ms'],
        ['Wasm bytes transferred (cold)', sample => sample.wasm?.encodedBodySize ?? null, v => (v === null || v === undefined ? '—' : String(v)), 'bytes'],
    ];
    const lines = [
        '## Addon Settings page speed',
        '',
        `Chromium ${browserVersion}, 1280×720 DPR 1, light, en-US. ${pairs} alternating pair(s) per metric; table shows medians.`,
        `Throttling for every sample: ${THROTTLE_LABEL}.`,
        '`cold` = fresh browser context with CDP cache disabled; `warm` = fresh context that loads the page once with the cache enabled, then reopens it (measured) with the cache enabled.',
        'First visible content is the first animation frame showing the HTML skeleton; a build without the skeleton renders a blank page until its first settings frame, which is used as its fallback.',
        `base: \`${shas.base}\` (Wasm pkg \`${pkgShas.base}\`) — head: \`${shas.head}\` (Wasm pkg \`${pkgShas.head}\`)`,
        '',
        '| Metric (ms unless noted) | base cold | head cold | Δ cold | base warm | head warm | Δ warm |',
        '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    ];
    for (const [label, select, fmt, unit] of metrics) {
        const value = (side, mode) => median(results[side][mode].map(select));
        const baseCold = value('base', 'cold');
        const headCold = value('head', 'cold');
        const baseWarm = value('base', 'warm');
        const headWarm = value('head', 'warm');
        lines.push(`| ${label} | ${fmt(baseCold)} | ${fmt(headCold)} | ${delta(baseCold, headCold, unit)} | ${fmt(baseWarm)} | ${fmt(headWarm)} | ${delta(baseWarm, headWarm, unit)} |`);
    }
    for (const [side, name] of [['base', 'base'], ['head', 'head']]) {
        for (const mode of ['cold', 'warm']) {
            const phases = new Set(results[side][mode].flatMap(sample => Object.keys(sample.phases)));
            if (!phases.size) continue;
            lines.push('', `### ${name} ${mode} phases (median ms)`, '', '| Phase | ms |', '| --- | ---: |');
            for (const phase of [...phases].sort()) {
                lines.push(`| \`${phase}\` | ${format(median(results[side][mode].map(sample => sample.phases[phase])))} |`);
            }
        }
    }
    return lines.join('\n') + '\n';
}

// The Wasm package is cached by the hash of the Rust sources (workflow cache key), not by
// the commit: a commit that only changes JS/HTML reuses a Wasm built at an earlier commit.
// Record the pkg's own build-sha so the summary shows which Wasm commit was measured.
async function readPkgBuildSha(directory) {
    try {
        return (await readFile(join(directory, 'build-sha.txt'), 'utf8')).trim();
    } catch {
        return 'unknown';
    }
}

async function main() {
    if (!Number.isInteger(pairs) || pairs < 1) throw new Error('ADDONS_SPEED_PAIRS must be a positive integer');
    const shas = {
        base: process.env.ADDONS_SPEED_BASE_SHA || 'unknown',
        head: process.env.ADDONS_SPEED_HEAD_SHA || 'unknown',
    };
    const pkgShas = {
        base: await readPkgBuildSha(baseDir),
        head: await readPkgBuildSha(headDir),
    };
    for (const side of ['base', 'head']) {
        if (pkgShas[side] !== shas[side]) {
            console.warn(`${side}: Wasm package was built at ${pkgShas[side]} (same Rust sources as ${shas[side]})`);
        }
    }
    await mkdir(output, {recursive: true});
    const servers = {base: await serveDist(baseDir), head: await serveDist(headDir)};
    const results = {base: {cold: [], warm: []}, head: {cold: [], warm: []}};
    let browser;
    try {
        browser = await chromium.launch(launch);
        for (let pair = 0; pair < pairs; pair++) {
            // ABBA…: alternate which build is measured first so runner drift cancels out.
            const order = pair % 2 === 0 ? ['base', 'head'] : ['head', 'base'];
            for (const side of order) {
                const target = {origin: servers[side].origin};
                let sample;
                try {
                    sample = await measure(browser, target);
                } catch (error) {
                    throw new Error(`${side}, pair ${pair + 1}`, {cause: error});
                }
                results[side].cold.push(sample.cold);
                results[side].warm.push(sample.warm);
                console.log(`${side} pair ${pair + 1}/${pairs}: cold visible ${sample.cold.firstVisible?.toFixed(1)} / settings ${sample.cold.settingsPaint.toFixed(1)} / toggle ${sample.cold.firstToggle.toFixed(1)} ms; ` +
                    `warm visible ${sample.warm.firstVisible?.toFixed(1)} / settings ${sample.warm.settingsPaint.toFixed(1)} / toggle ${sample.warm.firstToggle.toFixed(1)} ms`);
                await appendFile(join(output, 'samples.jsonl'), JSON.stringify({side, pair: pair + 1, ...sample}) + '\n');
            }
        }
        const summary = summarize(results, browser.version(), shas, pkgShas);
        await writeFile(join(output, 'summary.md'), summary);
        await writeFile(join(output, 'samples.json'), JSON.stringify({throttle: THROTTLE, shas, pkgShas, results}, null, 2));
        if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
        console.log(summary);
    } finally {
        await browser?.close();
        await Promise.all(Object.values(servers).map(server => server.close()));
    }
}

await main();
