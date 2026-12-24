import {appendFile, mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium} from '../pixeldiff/node_modules/playwright/index.mjs';
import {serveDist} from './startup-server.mjs';

const iterations = 8;
const settleMs = 2_000;
const timeout = 60_000;
const browserOptions = {
    channel: 'chromium',
    headless: true,
    viewport: {width: 1280, height: 720},
    deviceScaleFactor: 1,
    locale: 'en-US',
    // Match Web smoke so Chromium can exercise the normal WebGPU path on a CPU runner.
    args: [
        '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--enable-unsafe-webgpu',
        '--enable-features=Vulkan', '--use-vulkan=swiftshader', '--use-webgpu-adapter=swiftshader',
        '--ignore-gpu-blocklist',
    ],
};

function trackTransfer(cdp) {
    const requests = new Map();
    const completed = [];
    function finish(requestId, encodedDataLength) {
        const request = requests.get(requestId);
        requests.delete(requestId);
        if (request) completed.push({...request, encodedDataLength});
    }

    cdp.on('Network.requestWillBeSent', ({requestId, request, redirectResponse}) => {
        if (redirectResponse) finish(requestId, redirectResponse.encodedDataLength);
        if (/^https?:/.test(request.url)) requests.set(requestId, {url: request.url});
    });
    cdp.on('Network.requestServedFromCache', ({requestId}) => {
        const request = requests.get(requestId);
        if (request) request.fromMemoryCache = true;
    });
    cdp.on('Network.responseReceived', ({requestId, response}) => {
        const request = requests.get(requestId);
        if (request) {
            const {status, fromDiskCache, fromServiceWorker, headers} = response;
            Object.assign(request, {status, fromDiskCache, fromServiceWorker});
            if (/\.wasm(?:\.gz)?$/.test(new URL(response.url).pathname)) {
                request.headers = Object.fromEntries(Object.entries(headers).filter(([key]) =>
                    /^(cache-control|content-(encoding|length|type)|etag|cf-cache-status)$/i.test(key)));
            }
        }
    });
    cdp.on('Network.loadingFinished', ({requestId, encodedDataLength}) => finish(requestId, encodedDataLength));
    cdp.on('Network.loadingFailed', ({requestId}) => requests.delete(requestId));
    return {
        reset() {
            requests.clear();
            completed.length = 0;
        },
        collect() {
            return {
                transferBytes: completed.reduce((total, request) => (
                    request.fromMemoryCache || request.fromDiskCache || request.fromServiceWorker
                        ? total : total + Math.max(0, request.encodedDataLength)
                ), 0),
                wasmRequests: completed.filter(request => /\.wasm(?:\.gz)?$/.test(new URL(request.url).pathname)),
            };
        },
    };
}

async function measure(page, network, target, warm) {
    network.reset();
    const options = {waitUntil: 'domcontentloaded', timeout};
    const response = warm ? await page.reload(options) : await page.goto(target.url, options);
    if (!response?.ok() && response?.status() !== 304) {
        throw new Error(`Navigation returned HTTP ${response?.status() ?? 'no response'}`);
    }
    await page.waitForFunction(rustwarp => {
        if (rustwarp) {
            const ui = document.getElementById('rustwarp-canvas');
            const stage = document.getElementById('stage-canvas');
            return Boolean(ui?.width > 0 && ui.height > 0 &&
                window.rustwarpHost && window.vm?.runtime?.targets?.length >= 1 &&
                stage?.width > 0 && stage.height > 0 && stage.offsetWidth > 0);
        }
        const canvas = document.querySelector('canvas');
        return Boolean(canvas?.offsetWidth > 0 && !document.querySelector('[class*="loader_background"]'));
    }, target.rustwarp, {timeout});
    const readyMs = await page.evaluate(() => new Promise(resolve => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now())));
    }));

    // Keep the cold profile open for cache writes before reloading. The same
    // window on warm loads gives late startup measures and transfers equal time.
    await page.waitForTimeout(settleMs);
    const timing = await page.evaluate(() => ({
        fcpMs: performance.getEntriesByName('first-contentful-paint', 'paint')[0]?.startTime ?? null,
        serviceWorkerControlled: Boolean(navigator.serviceWorker?.controller),
        marks: Object.fromEntries(performance.getEntriesByType('mark')
            .filter(entry => entry.name.startsWith('rustwarp:'))
            .map(entry => [entry.name.slice('rustwarp:'.length), entry.startTime])),
        phases: Object.fromEntries(performance.getEntriesByType('measure')
            .filter(entry => entry.name.startsWith('rustwarp:'))
            .map(entry => [entry.name.slice('rustwarp:'.length), entry.duration])),
    }));
    if (timing.fcpMs === null) throw new Error('Chromium did not report first-contentful-paint');
    return {url: page.url(), readyMs, ...timing, ...network.collect()};
}

async function measurePair(target) {
    const profile = await mkdtemp(join(tmpdir(), 'editor-startup-'));
    let context;
    try {
        context = await chromium.launchPersistentContext(profile, browserOptions);
        const page = context.pages()[0] || await context.newPage();
        const cdp = await context.newCDPSession(page);
        const {product: browser} = await cdp.send('Browser.getVersion');
        const network = trackTransfer(cdp);
        await cdp.send('Network.enable');
        const cold = await measure(page, network, target, false);
        const warm = await measure(page, network, target, true);
        return {browser, cold, warm};
    } finally {
        try {
            await context?.close();
        } finally {
            await rm(profile, {recursive: true, force: true, maxRetries: 3});
        }
    }
}

function quartiles(values, digits = 1) {
    const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
    if (!sorted.length) return 'unavailable';
    const percentile = p => {
        const index = (sorted.length - 1) * p;
        const lower = Math.floor(index);
        return (sorted[lower] + (sorted[Math.ceil(index)] - sorted[lower]) * (index - lower)).toFixed(digits);
    };
    return `${percentile(0.5)} [${percentile(0.25)}, ${percentile(0.75)}]`;
}

function report(targets, pairs, proxy) {
    const lines = [
        `## Editor startup · ${proxy ? 'CI build on loopback' : 'production'}`,
        '',
        `${pairs[0].browser}, 1280×720, DPR 1, en-US, ${iterations} pairs per target. Median [p25, p75].`,
        `Warm reloads reuse the cold profile after a ${settleMs} ms settle. Transfer counts completed page requests through that window.`,
        '',
        '| Target | Cache | Editor Ready (ms) | FCP (ms) | Transfer (KiB) |',
        '| --- | --- | ---: | ---: | ---: |',
    ];
    for (const target of targets) {
        for (const cache of ['cold', 'warm']) {
            const samples = pairs.filter(pair => pair.name === target.name).map(pair => pair[cache]);
            lines.push(`| ${target.name} | ${cache} | ${quartiles(samples.map(s => s.readyMs))} | ${quartiles(samples.map(s => s.fcpMs))} | ${quartiles(samples.map(s => s.transferBytes / 1024))} |`);
        }
    }

    const rustwarp = pairs.filter(pair => pair.name === targets[0].name);
    const phases = [...new Set(rustwarp.flatMap(({cold, warm}) =>
        [...Object.keys(cold.phases), ...Object.keys(warm.phases)]))].sort();
    if (phases.length) {
        lines.push('', '### RustWarp phases', '',
            '| Phase (ms) | Cold | Warm | Samples (cold / warm) |',
            '| --- | ---: | ---: | ---: |');
        for (const phase of phases) {
            const cold = rustwarp.map(pair => pair.cold.phases[phase]).filter(Number.isFinite);
            const warm = rustwarp.map(pair => pair.warm.phases[phase]).filter(Number.isFinite);
            lines.push(`| ${phase} | ${quartiles(cold)} | ${quartiles(warm)} | ${cold.length} / ${warm.length} |`);
        }
    } else {
        lines.push('', 'RustWarp did not report startup phases.');
    }
    if (proxy) lines.push('', `Build revision \`${process.env.GITHUB_SHA || 'unknown'}\`.`);
    if (process.env.DEPLOY_RUN_URL) {
        lines.push('', `Triggered by [the Pages deploy workflow](${process.env.DEPLOY_RUN_URL}).`);
    }
    return lines.join('\n') + '\n';
}

async function main() {
    const proxy = process.env.PERF_DIST ? await serveDist(process.env.PERF_DIST) : null;
    try {
        const targets = [
            {name: proxy ? 'RustWarp loopback' : 'RustWarp production', rustwarp: true,
                url: `${proxy?.origin || 'https://fastwarp.1zworks.com'}/editor?perf=1`},
            {name: 'TurboWarp production', rustwarp: false, url: 'https://turbowarp.org/editor'},
        ];
        const output = process.env.PERF_OUTPUT || 'perf-results/production';
        await mkdir(output, {recursive: true});
        const samples = join(output, 'samples.jsonl');
        await writeFile(samples, '');
        const pairs = [];
        for (let index = 0; index < iterations; index++) {
            // Reverse the order on alternating iterations to balance runner and edge timing.
            for (const target of index % 2 ? [...targets].reverse() : targets) {
                try {
                    const pair = {iteration: index + 1, name: target.name, ...await measurePair(target)};
                    pairs.push(pair);
                    await appendFile(samples, JSON.stringify(pair) + '\n');
                    console.log(`[${pair.iteration}/${iterations}] ${pair.name}: ${pair.cold.readyMs.toFixed(1)} ms cold, ${pair.warm.readyMs.toFixed(1)} ms warm`);
                } catch (error) {
                    throw new Error(`Iteration ${index + 1}, ${target.name}`, {cause: error});
                }
            }
        }
        const summary = report(targets, pairs, proxy);
        await writeFile(join(output, 'summary.md'), summary);
        if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary + '\n');
        console.log(summary);
    } finally {
        await proxy?.close();
    }
}

await main();
