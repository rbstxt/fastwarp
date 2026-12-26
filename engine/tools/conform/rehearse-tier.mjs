// usage: node tools/conform/rehearse-tier.mjs <id> [--out out/rehearse/tier.json]
// Starts Chromium itself so V8's wasm compilation trace can be captured. The interesting evidence is
// which compilations begin after the green flag: with module sharing, the rehearsal worker has already
// made the Liftoff code for the scripts the real instance then enters.
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve } from '../ref/server.mjs';
import { chromium, chromeExe, parseArgs, writeJson } from './common.mjs';

const { opt, pos } = parseArgs();
const id = pos[0];
if (!/^\d+$/.test(id || '')) throw new Error('usage: node tools/conform/rehearse-tier.mjs <id>');

const mac = process.platform === 'darwin';
const angle = process.env.SOFT ? '' : process.env.ANGLE ?? (mac ? 'metal' : '');
const gpuArgs = angle ? [`--use-angle=${angle}`, '--enable-gpu'] : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'];

function startChromium() {
    const exe = chromeExe();
    if (!exe) throw new Error('no Chromium executable; set CHROME');
    const profile = mkdtempSync(join(tmpdir(), 'rehearse-tier-'));
    const child = spawn(exe, [
        '--headless',
        '--remote-debugging-port=0',
        `--user-data-dir=${profile}`,
        '--no-first-run',
        '--disable-component-update',
        '--autoplay-policy=no-user-gesture-required',
        '--ignore-gpu-blocklist',
        ...gpuArgs,
        '--js-flags=--trace-wasm-compiler --trace-wasm-compilation-times',
        'about:blank'
    ], {stdio: ['ignore', 'pipe', 'pipe']});
    const lines = [];
    let resolveWs, rejectWs;
    const wsPromise = new Promise((resolve, reject) => { resolveWs = resolve; rejectWs = reject; });
    const feed = (stream, chunk, state) => {
        state.rest += chunk.toString();
        const parts = state.rest.split(/\r?\n/);
        state.rest = parts.pop();
        for (const line of parts) {
            if (!line) continue;
            lines.push({time: Date.now(), stream, line});
            const match = /DevTools listening on (ws:\/\/\S+)/.exec(line);
            if (match) resolveWs(match[1]);
        }
    };
    const stdout = {rest: ''}, stderr = {rest: ''};
    child.stdout.on('data', chunk => feed('stdout', chunk, stdout));
    child.stderr.on('data', chunk => feed('stderr', chunk, stderr));
    child.on('error', rejectWs);
    child.on('exit', code => rejectWs(new Error(`Chromium exited with ${code}`)));
    const closer = async () => {
        try { child.kill('SIGTERM'); } catch (_) {}
        await new Promise(resolve => {
            const timer = setTimeout(resolve, 1000);
            child.once('exit', () => { clearTimeout(timer); resolve(); });
        });
        rmSync(profile, {recursive: true, force: true});
    };
    return {child, lines, wsPromise, closer};
}

function compilationEvents(lines) {
    const starts = [], finishes = [];
    for (const event of lines) {
        let match = /Compiling wasm function (\d+) with (Liftoff|TurboFan)/i.exec(event.line);
        if (match) starts.push({time: event.time, fn: +match[1], tier: match[2].toLowerCase(), line: event.line});
        match = /Compiled function (\S+)#(\d+) using (Liftoff|TurboFan)/i.exec(event.line);
        if (match) finishes.push({time: event.time, module: match[1], fn: +match[2], tier: match[3].toLowerCase(), line: event.line});
    }
    return {starts, finishes};
}
const inWindow = (events, from, to) => events.filter(event => event.time >= from && event.time < to);
const countTiers = events => ({
    total: events.length,
    liftoff: events.filter(event => event.tier === 'liftoff').length,
    turbofan: events.filter(event => event.tier === 'turbofan').length
});

async function runVariant(server, variant) {
    const browserProcess = startChromium();
    let browser = null;
    try {
        const ws = await Promise.race([
            browserProcess.wsPromise,
            new Promise((_, reject) => setTimeout(() => reject(new Error('no DevTools websocket in 10 s')), 10000))
        ]);
        browser = await chromium.connectOverCDP(ws);
        const page = await browser.newPage({viewport: {width: 480, height: 360}});
        await page.goto(`http://127.0.0.1:${server.address().port}/${variant === 'old' ? 'oldweb' : 'web'}/index.html`);
        await page.waitForFunction(() => window.ref && window.ref.player, null, {timeout: 10000});
        const openStart = Date.now();
        await page.evaluate(async ([projectId, variantDir]) => {
            const {loadProject} = await import(`/${variantDir}/host/loader.js`);
            await window.ref.player.open(options => loadProject(projectId, Object.assign(options, {saved: true})), () => {});
        }, [id, variant === 'old' ? 'oldweb' : 'web']);
        const openEnd = Date.now();
        await page.waitForTimeout(2000);
        const beforeFlag = await page.evaluate(() => ({
            starts: window.ref.player.warmup ? 1 : 0,
            threads: window.ref.player.runtime.threads.length
        }));
        const flagAt = Date.now();
        await page.evaluate(() => document.querySelector('[data-flag]').click());
        await page.waitForFunction(() => window.ref.player.runtime.threads.length >= 0, null, {timeout: 10000});
        await page.waitForTimeout(1200);
        const endAt = Date.now();
        await browser.close().catch(() => {});
        browser = null;
        await new Promise(resolve => setTimeout(resolve, 250));
        const events = compilationEvents(browserProcess.lines);
        return {
            variant,
            times: {openStart, openEnd, flagAt, endAt},
            beforeFlag,
            counts: {
                load: countTiers(inWindow(events.finishes, openStart, openEnd)),
                rehearsal: countTiers(inWindow(events.finishes, openEnd, flagAt)),
                afterFlag: countTiers(inWindow(events.finishes, flagAt, endAt)),
                startsLoad: countTiers(inWindow(events.starts, openStart, openEnd)),
                startsRehearsal: countTiers(inWindow(events.starts, openEnd, flagAt)),
                startsAfterFlag: countTiers(inWindow(events.starts, flagAt, endAt))
            },
            modules: [...new Set(events.finishes.map(event => event.module))].length,
            samples: {
                rehearsal: inWindow(events.finishes, openEnd, flagAt).slice(0, 8).map(event => event.line),
                afterFlag: inWindow(events.finishes, flagAt, endAt).slice(0, 12).map(event => event.line)
            },
            tracedLines: browserProcess.lines.length,
            compileStarts: events.starts.length,
            compileFinishes: events.finishes.length
        };
    } finally {
        if (browser) await browser.close().catch(() => {});
        await browserProcess.closer();
    }
}

const server = await serve();
try {
    // New first warms any browser-code caching the platform has; old and new then alternate. The raw
    // windows are printed, so a spillover of background tier-up work is not mistaken for Liftoff work.
    const runs = [];
    for (const variant of ['new', 'old', 'new', 'old']) runs.push(await runVariant(server, variant));
    const medianAfter = which => {
        const values = runs.filter(run => run.variant === which).map(run => run.counts.afterFlag.liftoff).sort((a, b) => a - b);
        return values[values.length >> 1];
    };
    const output = {
        id,
        runs,
        evidence: {
            liftoffCompilesAfterFlagOld: medianAfter('old'),
            liftoffCompilesAfterFlagNew: medianAfter('new'),
            note: 'Liftoff compilations after the flag should approach zero in the new player when the worker-shared module already owns that code.'
        }
    };
    const outFile = opt.out ?? 'out/rehearse/tier.json';
    writeJson(outFile, output);
    console.log('TIER ' + JSON.stringify(output.evidence));
    for (const run of runs) console.log(`${run.variant} load ${run.counts.load.total} rehearsal ${run.counts.rehearsal.total} after-flag liftoff ${run.counts.afterFlag.liftoff} turbofan ${run.counts.afterFlag.turbofan}; rehearsal starts liftoff ${run.counts.startsRehearsal.liftoff} turbofan ${run.counts.startsRehearsal.turbofan}; trace lines ${run.tracedLines}`);
    if (process.env.GITHUB_STEP_SUMMARY) {
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n### Wasm compiler trace\n\n${JSON.stringify(output.evidence, null, 2)}\n\n`);
    }
    if (!runs.some(run => run.compileStarts || run.compileFinishes)) throw new Error('Chromium produced no wasm compiler trace lines');
} finally {
    server.close();
}
