#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Compares projects exported by this checkout's FastWarp Packager with the published
// TurboWarp Packager. Both exports are made in this job; project bytes never leave the
// temporary export directory and only sizes/timings are written to the result JSON.
//
// usage: node tools/perf/packaged-bench.mjs --fastwarp-dist web/dist --projects DIR --out DIR [--runs 5]
import {createRequire} from 'node:module';
import {createServer} from 'node:http';
import {existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {extname, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {serveDist} from './startup-server.mjs';

const require = createRequire(new URL('../pixeldiff/package.json', import.meta.url));
const PNG = require('pngjs').PNG;
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const zipRequire = createRequire(new URL('../../web/package.json', import.meta.url));
const jszipModule = zipRequire('@turbowarp/jszip');
const JSZip = jszipModule.default || jszipModule;

const options = {runs: 5, types: 'html,zip', twUrl: 'https://packager.turbowarp.org/'};
for (let i = 2; i < process.argv.length; i += 2) {
    const key = process.argv[i].replace(/^--/, '').replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    options[key] = process.argv[i + 1];
}
if (!options.fastwarpDist || !options.projects) throw new Error('--fastwarp-dist and --projects are required');
options.runs = Number(options.runs || 5);
const outDirectory = resolve(options.out || 'perf-results/packaged');
mkdirSync(outDirectory, {recursive: true});

const types = String(options.types).split(',').filter(Boolean);
const projects = readdirSync(resolve(options.projects))
    .filter(name => name.endsWith('.sb3'))
    .sort()
    .map(name => ({name: name.slice(0, -4), file: join(resolve(options.projects), name)}));
if (!projects.length) throw new Error('no .sb3 projects found');

const MIME = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json',
    '.svg': 'image/svg+xml', '.png': 'image/png', '.wav': 'audio/wav', '.mp3': 'audio/mpeg',
    '.woff2': 'font/woff2', '.wasm': 'application/wasm', '.zip': 'application/zip', '.sb3': 'application/x.scratch.sb3',
};
const serveDirectory = async directory => {
    const root = resolve(directory);
    const server = createServer((request, response) => {
        const pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
        const file = resolve(join(root, pathname === '/' ? 'index.html' : pathname.slice(1)));
        if (!file.startsWith(root) || !existsSync(file) || !statSync(file).isFile()) {
            response.writeHead(404).end();
            return;
        }
        response.writeHead(200, {
            'content-type': MIME[extname(file).toLowerCase()] || 'application/octet-stream',
            'cache-control': 'no-store',
            'access-control-allow-origin': '*',
        });
        response.end(readFileSync(file));
    });
    await new Promise((resolveListen, reject) => {
        server.once('error', reject);
        server.listen(0, 'localhost', resolveListen);
    });
    return {origin: `http://localhost:${server.address().port}`, close: () => new Promise(done => server.close(done))};
};

const probeSource = `(() => {
    const probe = {
        hookAt: performance.now(), projectLoadedAt: null, firstFrameAt: null,
        launchVisibleAt: null, clickAt: null, startedAt: null, firstStepAt: null, error: null,
    };
    Object.defineProperty(window, '__packagedProbe', {value: probe, configurable: true});
    const now = () => performance.now();
    let hooked = false;
    let scaffoldingValue;
    Object.defineProperty(window, 'scaffolding', {
        configurable: true,
        get: () => scaffoldingValue,
        set(value) {
            scaffoldingValue = value;
            if (value && typeof value.loadProject === 'function' && !value.loadProject.__packagedWrapped) {
                const loadProject = value.loadProject.bind(value);
                const wrapped = (...args) => loadProject(...args).then(result => {
                    if (probe.projectLoadedAt === null) probe.projectLoadedAt = now();
                    return result;
                });
                wrapped.__packagedWrapped = true;
                value.loadProject = wrapped;
            }
            hook();
        },
    });
    const hook = () => {
        const scaffolding = window.scaffolding;
        const vm = window.vm;
        if (!scaffolding || !vm || hooked) return;
        hooked = true;
        try {
            if (typeof scaffolding.loadProject === 'function' && !scaffolding.loadProject.__packagedWrapped) {
                const loadProject = scaffolding.loadProject.bind(scaffolding);
                const wrappedLoad = (...args) => loadProject(...args).then(result => {
                    if (probe.projectLoadedAt === null) probe.projectLoadedAt = now();
                    return result;
                });
                wrappedLoad.__packagedWrapped = true;
                scaffolding.loadProject = wrappedLoad;
            }
            const renderer = vm.renderer;
            if (renderer && typeof renderer.draw === 'function') {
                const draw = renderer.draw.bind(renderer);
                renderer.draw = (...args) => {
                    const result = draw(...args);
                    if (probe.projectLoadedAt !== null && probe.firstFrameAt === null) probe.firstFrameAt = now();
                    return result;
                };
            }
            const runtime = vm.runtime;
            if (runtime) {
                const active = () => Boolean(
                    vm.blood?.running ||
                    (runtime._nonMonitorThreadCount | 0) > 0 ||
                    (Array.isArray(runtime.threads) && runtime.threads.length > 0)
                );
                const emit = typeof runtime.emit === 'function' && runtime.emit.bind(runtime);
                if (emit) {
                    runtime.emit = (type, ...args) => {
                        if (probe.clickAt !== null && (type === 'PROJECT_START' || type === 'PROJECT_RUN_START') && probe.startedAt === null) {
                            probe.startedAt = now();
                        }
                        return emit(type, ...args);
                    };
                }
                const stepName = typeof runtime._step === 'function' ? '_step' : typeof runtime.step === 'function' ? 'step' : null;
                if (stepName) {
                    const step = runtime[stepName].bind(runtime);
                    runtime[stepName] = (...args) => {
                        if (probe.clickAt !== null && probe.startedAt === null && active()) probe.startedAt = now();
                        if (probe.clickAt !== null && probe.startedAt !== null && probe.firstStepAt === null) probe.firstStepAt = now();
                        return step(...args);
                    };
                }
            }
        } catch (error) {
            probe.error = String(error && error.message || error);
        }
    };
    const tick = () => {
        hook();
        if (probe.projectLoadedAt !== null && probe.firstFrameAt === null && window.vm?.blood?.running === true) {
            probe.firstFrameAt = now();
        }
        const launch = document.getElementById('launch');
        if (launch && !launch.hidden && probe.launchVisibleAt === null) probe.launchVisibleAt = now();
        if (launch && !launch.hidden && probe.clickAt === null) {
            probe.clickAt = now();
            launch.click();
        }
        requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
})();`;

const exportFastWarp = async (browser, packagerURL, projectURL, project, target, output) => {
    const page = await browser.newPage({viewport: {width: 900, height: 700}, locale: 'en-US'});
    page.setDefaultTimeout(120000);
    try {
        await page.goto(packagerURL);
        await page.waitForFunction(() => window.__fastwarpPackagerReady);
        await page.evaluate(url => window.fastwarpPackager.load('url', url), projectURL);
        await page.waitForFunction(() => window.fastwarpPackagerDebug?.().includes('project=true'));
        const title = `fw-${project.name}`;
        const [download] = await Promise.all([
            page.waitForEvent('download', {timeout: 120000}),
            page.evaluate(({target, title}) => window.fastwarpPackager.pack(JSON.stringify({
                target,
                app: {windowTitle: title, packageName: title.toLowerCase().replace(/[^a-z0-9]+/g, '-')},
            })), {target, title}),
        ]);
        await download.saveAs(output);
    } finally {
        await page.close();
    }
};

const clickButtonByText = async (page, text) => {
    const locator = page.locator('button').filter({hasText: text}).last();
    await locator.click();
};

const exportTurboWarp = async (browser, project, target, output, twURL) => {
    const page = await browser.newPage({viewport: {width: 900, height: 700}, locale: 'en-US'});
    page.setDefaultTimeout(120000);
    try {
        await page.goto(twURL, {waitUntil: 'domcontentloaded'});
        await page.locator('input[name="project-type"][value="file"]').check();
        await page.locator('input[type="file"][accept=".sb,.sb2,.sb3"]').setInputFiles(project.file);
        await page.waitForSelector('input[name="environment"]', {timeout: 120000});
        await page.locator(`input[name="environment"][value="${target}"]`).check();
        const [download] = await Promise.all([
            page.waitForEvent('download', {timeout: 120000}),
            clickButtonByText(page, 'Package'),
        ]);
        await download.saveAs(output);
    } finally {
        await page.close();
    }
};

const unpackZip = async (zipFile, directory) => {
    rmSync(directory, {recursive: true, force: true});
    mkdirSync(directory, {recursive: true});
    const zip = await JSZip.loadAsync(readFileSync(zipFile));
    for (const entry of Object.values(zip.files)) {
        if (entry.dir) continue;
        const output = resolve(join(directory, entry.name));
        if (!output.startsWith(resolve(directory) + '/')) throw new Error(`unsafe zip path: ${entry.name}`);
        mkdirSync(resolve(output, '..'), {recursive: true});
        writeFileSync(output, await entry.async('nodebuffer'));
    }
};

// The stage as the compositor shows it right after the first frame: what share of its pixels
// is not the plain white backing. A first frame missing its costumes is nearly all white;
// the reference packager's first frame of the same scene is the comparison.
const captureStage = async (page, capturePath) => {
    const rect = await page.evaluate(() => {
        let best = null;
        for (const canvas of document.querySelectorAll('canvas')) {
            const box = canvas.getBoundingClientRect();
            const area = box.width * box.height;
            if (area > 1000 && (!best || area >= best.area)) best = {area, x: box.x, y: box.y, width: box.width, height: box.height};
        }
        return best;
    });
    if (!rect) return null;
    const clip = {
        x: Math.max(0, rect.x), y: Math.max(0, rect.y),
        width: Math.min(rect.width, 640 - Math.max(0, rect.x)),
        height: Math.min(rect.height, 480 - Math.max(0, rect.y)),
    };
    if (clip.width < 20 || clip.height < 20) return null;
    const png = PNG.sync.read(await page.screenshot({clip}));
    let ink = 0;
    const total = png.width * png.height;
    for (let at = 0; at < png.data.length; at += 4) {
        const r = png.data[at], g = png.data[at + 1], b = png.data[at + 2];
        if (r < 240 || g < 240 || b < 240) ink++;
    }
    writeFileSync(capturePath, PNG.sync.write(png));
    return Math.round(ink / total * 10000) / 10000;
};

const measureOne = async (browser, url, closeServer, capturePath = null) => {
    const context = await browser.newContext({viewport: {width: 640, height: 480}, locale: 'en-US'});
    try {
        await context.addInitScript(probeSource);
        const page = await context.newPage();
        const cdp = await context.newCDPSession(page);
        await cdp.send('Emulation.setCPUThrottlingRate', {rate: 4}).catch(() => {});
        const perfUrl = url + (url.includes('?') ? '&' : '?') + 'perf=1';
        await page.goto(perfUrl, {waitUntil: 'domcontentloaded', timeout: 60000});
        page.on('pageerror', error => console.error(`[measure pageerror] ${error.message}`));
        try {
            await page.waitForFunction(() => {
                const probe = window.__packagedProbe;
                return probe && probe.firstFrameAt !== null && probe.firstStepAt !== null;
            }, null, {timeout: 60000});
        } catch (error) {
            console.error('measure stuck', JSON.stringify(await page.evaluate(() => ({
                probe: window.__packagedProbe ? {
                    projectLoadedAt: window.__packagedProbe.projectLoadedAt,
                    firstFrameAt: window.__packagedProbe.firstFrameAt,
                    clickAt: window.__packagedProbe.clickAt,
                    startedAt: window.__packagedProbe.startedAt,
                    firstStepAt: window.__packagedProbe.firstStepAt,
                    error: window.__packagedProbe.error,
                } : null,
                debug: window.vm?.blood?.debug?.(),
                threads: window.vm?.runtime?.threads?.length,
                error: document.getElementById('error-message')?.textContent,
                stack: document.getElementById('error-stack')?.textContent,
            })).catch(String)));
            throw error;
        }
        let firstFrameInk = null;
        if (capturePath) {
            try {
                firstFrameInk = await captureStage(page, capturePath);
            } catch (error) {
                console.error(`[capture] ${error.message}`);
            }
        }
        const measured = await page.evaluate(() => {
            const probe = window.__packagedProbe;
            const perf = {};
            for (const entry of performance.getEntriesByType('measure')) {
                if (entry.name.startsWith('rustwarp:')) perf[entry.name.slice(9)] = Math.round(entry.duration * 10) / 10;
            }
            return {
                firstFrame: probe.firstFrameAt,
                firstStep: probe.firstStepAt,
                click: probe.clickAt,
                projectLoaded: probe.projectLoadedAt,
                error: probe.error,
                perf,
            };
        });
        if (firstFrameInk !== null) measured.firstFrameInk = firstFrameInk;
        return measured;
    } finally {
        await context.close();
        if (closeServer) await closeServer();
    }
};

const median = values => {
    const sorted = values.filter(value => Number.isFinite(value)).sort((a, b) => a - b);
    if (!sorted.length) return null;
    return sorted[Math.floor(sorted.length / 2)];
};

const browser = await chromium.launch({
    headless: true,
    args: (process.env.SMOKE_GPU_ARGS || '').split(/\s+/).filter(Boolean),
});
const results = [];
try {
    const fastwarpDist = await serveDist(resolve(options.fastwarpDist));
    const projectServer = await serveDirectory(resolve(options.projects));
    try {
        for (const project of projects) {
            console.log(`project ${project.name}`);
            const temporary = join(outDirectory, 'work', project.name);
            rmSync(temporary, {recursive: true, force: true});
            mkdirSync(temporary, {recursive: true});
            const row = {project: project.name, sourceBytes: statSync(project.file).size, sides: {}};
            for (const target of types) {
                const fwFile = join(temporary, `fastwarp.${target === 'html' ? 'html' : 'zip'}`);
                const twFile = join(temporary, `turbowarp.${target === 'html' ? 'html' : 'zip'}`);
                await exportFastWarp(
                    browser,
                    `${fastwarpDist.origin}/packager.html`,
                    `${projectServer.origin}/${encodeURIComponent(project.name)}.sb3`,
                    project,
                    target,
                    fwFile,
                );
                await exportTurboWarp(browser, project, target, twFile, options.twUrl);
                for (const [side, file] of [['fastwarp', fwFile], ['turbowarp', twFile]]) {
                    row.sides[side] ||= {};
                    row.sides[side][target] = {bytes: statSync(file).size, samples: []};
                }

                const urls = {};
                let zipServer = null;
                if (target === 'html') {
                    urls.fastwarp = pathToFileURL(fwFile).href;
                    urls.turbowarp = pathToFileURL(twFile).href;
                } else {
                    const fwDir = join(temporary, 'fastwarp-unpacked');
                    const twDir = join(temporary, 'turbowarp-unpacked');
                    await unpackZip(fwFile, fwDir);
                    await unpackZip(twFile, twDir);
                    // One server is enough at a time; measurements use absolute paths under it.
                    const combined = join(temporary, 'served');
                    rmSync(combined, {recursive: true, force: true});
                    mkdirSync(combined, {recursive: true});
                    await unpackZip(fwFile, join(combined, 'fastwarp'));
                    await unpackZip(twFile, join(combined, 'turbowarp'));
                    zipServer = await serveDirectory(combined);
                    urls.fastwarp = `${zipServer.origin}/fastwarp/index.html`;
                    urls.turbowarp = `${zipServer.origin}/turbowarp/index.html`;
                }

                try {
                    for (let run = 0; run < options.runs; run++) {
                        const order = run % 2 === 0 ? ['fastwarp', 'turbowarp'] : ['turbowarp', 'fastwarp'];
                        for (const side of order) {
                            console.log(`${project.name} ${target} ${side} run ${run + 1}`);
                            const capturePath = run === 0 ? join(outDirectory, 'captures', `${project.name}-${target}-${side}.png`) : null;
                            if (capturePath) mkdirSync(join(outDirectory, 'captures'), {recursive: true});
                            const measurement = await measureOne(browser, urls[side], undefined, capturePath);
                            row.sides[side][target].samples.push({run, ...measurement});
                        }
                    }
                } finally {
                    if (zipServer) await zipServer.close();
                }
                for (const side of ['fastwarp', 'turbowarp']) {
                    const entry = row.sides[side][target];
                    entry.medianFirstFrame = median(entry.samples.map(sample => sample.firstFrame));
                    entry.medianFirstStep = median(entry.samples.map(sample => sample.firstStep));
                    delete entry.samplesError;
                }
            }
            results.push(row);
            rmSync(temporary, {recursive: true, force: true});
            writeFileSync(join(outDirectory, 'packaged-results.json'), JSON.stringify({createdAt: new Date().toISOString(), results}, null, 2));
        }
    } finally {
        await projectServer.close();
        await fastwarpDist.close();
    }
} finally {
    await browser.close();
}

writeFileSync(join(outDirectory, 'packaged-results.json'), JSON.stringify({createdAt: new Date().toISOString(), results}, null, 2));

const lines = ['project\tside\thtml bytes\tzip bytes\tfirst frame ms\tfirst step ms'];
for (const row of results) {
    for (const side of ['fastwarp', 'turbowarp']) {
        const html = row.sides[side]?.html || {};
        const zip = row.sides[side]?.zip || {};
        lines.push([
            row.project, side,
            html.bytes ?? '', zip.bytes ?? '',
            zip.medianFirstFrame?.toFixed(1) ?? html.medianFirstFrame?.toFixed(1) ?? '',
            zip.medianFirstStep?.toFixed(1) ?? html.medianFirstStep?.toFixed(1) ?? '',
        ].join('\t'));
    }
}
writeFileSync(join(outDirectory, 'packaged-summary.tsv'), lines.join('\n') + '\n');
console.log(lines.join('\n'));
