// The engine's wasm and its real JavaScript host (engine/web/host), run by V8 in Node with no browser and no renderer.
// A baseline for FastWarp Native: the same wasm and the same scheduler, but V8 instead of a Rust host.
// It runs a project the way engine/tools/conform/scratchbench.mjs does in the browser: green flag, then a real
// 30 fps clock (step once, wait for the next 1/30 s slot) until no thread is left or the time limit has passed.
// usage: node tools/native-bench/v8-host.mjs DIR [--limit SECONDS] [--list output] [--json]
//   DIR holds project.json and assets/ (tools/native-bench/suite.sh makes one); needs engine/dist/{rt,bwc}.wasm.
import fs from 'node:fs';
import path from 'node:path';
import {loadProjectData} from '../../engine/web/host/loader.js';
import HostAudio from '../../engine/web/host/audio.js';
import createFallbackRenderer from '../../engine/web/host/fallback-renderer.js';
import {imageHeader} from '../../engine/web/render/image-size.js';

const args = process.argv.slice(2), flag = (name, fallback) => {
    const i = args.indexOf(name);
    return i === -1 ? fallback : args.splice(i, 2)[1];
};
const json = args.includes('--json') && args.splice(args.indexOf('--json'), 1);
const limitMs = +flag('--limit', 420) * 1000, listName = flag('--list', 'output');
const dir = args[0];
if (!dir) { console.error('usage: node tools/native-bench/v8-host.mjs DIR [--limit SECONDS] [--list output] [--json]'); process.exit(2); }
const engineDist = new URL('../../engine/dist/', import.meta.url).pathname;

// Costume sizes: there is no renderer, so they come from the file itself, as the WebGL renderer measures them:
// a bitmap's pixel size from its PNG/JPEG header (engine/web/render/image-size.js) divided by its resolution,
// an SVG's from its width/height attributes or else its viewBox. Where neither can be read, the fallback
// renderer's guess (twice the rotation centre) stays. The centre is always the costume's own cx/cy.
// Only "if on edge, bounce", touching and the like read these, and with no renderer those are stubbed anyway.
function measure (spec) {
    const {bytes, dataFormat} = spec, res = +spec.res || 1;
    if (!bytes) return null;
    if (String(dataFormat).toLowerCase() === 'svg') {
        const head = new TextDecoder().decode(bytes.subarray(0, 4096)), tag = (head.match(/<svg\b[^>]*>/i) || [''])[0];
        const attr = name => { const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*["']\\s*([\\d.]+)(px)?\\s*["']`)); return m ? +m[1] : NaN; };
        let w = attr('width'), h = attr('height');
        const box = tag.match(/viewBox\s*=\s*["']([^"']+)["']/i);
        if (!(w > 0 && h > 0) && box) [, , w, h] = box[1].trim().split(/[\s,]+/).map(Number);
        return w > 0 && h > 0 ? {width: w, height: h} : null;
    }
    const known = imageHeader(bytes);
    if (!known) return null;
    const scale = res === 1 ? 1 : res; // the renderer doubles res-1 bitmaps and then halves them again
    return {width: known[0] / scale, height: known[1] / scale};
}

function nodeRenderer () {
    const renderer = createFallbackRenderer(null);
    const addCostume = renderer.addCostume;
    renderer.addCostume = async (globalId, spec) => {
        const fallback = await addCostume(globalId, spec);
        return Object.assign(fallback, measure(spec) || {});
    };
    // Every frame counts as needing a draw (renderer.stale is undefined, as with the fallback renderer); drawing does nothing.
    return renderer;
}

const read = file => new Uint8Array(fs.readFileSync(file));
const t0 = performance.now();
const result = await loadProjectData({
    projectBytes: read(path.join(dir, 'project.json')),
    assetBytes: async name => read(path.join(dir, 'assets', name)),
    rtBytes: read(engineDist + 'rt.wasm'),
    bwcBytes: read(engineDist + 'bwc.wasm'),
    renderer: nodeRenderer(),
    audio: new HostAudio({headless: true, now: () => Date.now()}),
    monitors: null, // monitors draw into the DOM
    // Real clocks and Math.random, as in the browser run.
    env: {now: () => Date.now(), perfNow: () => performance.now(), random: () => Math.random(), username: () => ''}
});
const {runtime, timing} = result, loadMs = performance.now() - t0;
if (result.missing.length) console.error('missing assets:', result.missing.join(', '));
if (result.info.unsupported?.length) console.error('unsupported blocks:', result.info.unsupported.join(', '));

let rssPeak = process.memoryUsage().rss, frames = 0;
runtime.greenFlag();
const start = performance.now();
let due = start, threads = 1;
while (threads && performance.now() - start < limitMs) {
    runtime.step();
    frames++;
    threads = runtime.threads.length;
    await null; // as ref.step does after each step
    const rss = process.memoryUsage().rss;
    if (rss > rssPeak) rssPeak = rss;
    due = Math.max(due + 1000 / 30, performance.now());
    await new Promise(done => setTimeout(done, due - performance.now()));
}
const took = performance.now() - start;

const list = name => {
    for (const t of runtime.targets) for (const v of t.info.lists || []) if (v.name === name) return t.readListItems(v, 0, t.listLength(v));
    return null;
};
const lines = (list(listName) ?? []).map(String);
const rows = lines.filter(x => / \| /.test(x) && !x.startsWith('id |')).map(line => {
    const [id, , , rate, , sum] = line.split(' | ');
    return {id, rate: +rate, sum, line};
});
const summary = {
    rows, errors: runtime.errors, frames, threadsLeft: threads, wallMs: Math.round(took), loadMs: Math.round(loadMs),
    timing, rssPeakMB: +(rssPeak / 2 ** 20).toFixed(1), node: process.version
};
if (json) console.log(JSON.stringify(summary));
else {
    for (const line of lines) console.log(line);
    console.log(`\n${rows.length} tests, ${frames} frames, ${(took / 1000).toFixed(1)} s wall${threads ? ` (time limit, ${threads} threads left)` : ''}, ` +
        `load ${Math.round(loadMs)} ms (compile ${Math.round(timing.compile)} ms), peak RSS ${summary.rssPeakMB} MB, node ${process.version}`);
    if (runtime.errors.length) console.log('errors:', runtime.errors.join(' ; ').slice(0, 600));
}
if (!rows.length) process.exitCode = 1;
