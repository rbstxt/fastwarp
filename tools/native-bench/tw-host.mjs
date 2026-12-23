// TurboWarp's own VM (engine/tools/ref/dist/vm.cjs, compiler on, default options) in Node, with no renderer,
// stepped by the same real 30 fps clock as v8-host.mjs and engine/tools/conform/scratchbench.mjs.
// usage: node tools/native-bench/tw-host.mjs DIR [--limit SECONDS] [--list output] [--json]
//   needs `node engine/tools/ref/build-node.mjs` (engine/tools/ref/dist/vm.cjs).
import fs from 'node:fs';
import path from 'node:path';
import {createRequire} from 'node:module';

const args = process.argv.slice(2), flag = (name, fallback) => {
    const i = args.indexOf(name);
    return i === -1 ? fallback : args.splice(i, 2)[1];
};
const json = args.includes('--json') && args.splice(args.indexOf('--json'), 1);
const limitMs = +flag('--limit', 420) * 1000, listName = flag('--list', 'output');
const dir = args[0];
if (!dir) { console.error('usage: node tools/native-bench/tw-host.mjs DIR [--limit SECONDS] [--list output] [--json]'); process.exit(2); }
const req = createRequire(import.meta.url);
const quiet = console.log;
console.warn = console.info = console.log = () => {}; // scratch-vm's log goes to the console
const VM = req('../../engine/tools/ref/dist/vm.cjs');

// The project goes in as an sb3-less JSON plus a storage that reads assets/ from disk.
const vm = new VM();
const SS = req('../../engine/tools/ref/node_modules/@turbowarp/scratch-storage'), ScratchStorage = SS.ScratchStorage ?? SS;
const storage = new ScratchStorage();
storage.addHelper({
    load (assetType, assetId, dataFormat) {
        const file = path.join(dir, 'assets', `${assetId}.${dataFormat}`);
        if (!fs.existsSync(file)) return Promise.resolve(null);
        return Promise.resolve(storage.createAsset(assetType, dataFormat, new Uint8Array(fs.readFileSync(file)), assetId));
    }
}, 100);
vm.attachStorage(storage);
const errors = [];
vm.on('COMPILE_ERROR', (t, e) => errors.push(`${t.sprite.name}: ${e}`));
const t0 = performance.now();
await vm.loadProject(fs.readFileSync(path.join(dir, 'project.json'), 'utf8'));
const loadMs = performance.now() - t0;
const rt = vm.runtime;
rt.currentStepTime = 1000 / (rt.frameLoop.framerate || 30);

let rssPeak = process.memoryUsage().rss, frames = 0;
vm.greenFlag();
const start = performance.now();
let due = start, threads = 1;
while (threads && performance.now() - start < limitMs) {
    rt._step();
    frames++;
    threads = rt.threads.length;
    await null;
    const rss = process.memoryUsage().rss;
    if (rss > rssPeak) rssPeak = rss;
    due = Math.max(due + 1000 / 30, performance.now());
    await new Promise(done => setTimeout(done, due - performance.now()));
}
const took = performance.now() - start;

let lines = [];
for (const t of rt.targets) for (const v of Object.values(t.variables)) if (v.type === 'list' && v.name === listName) lines = v.value.map(String);
const rows = lines.filter(x => / \| /.test(x) && !x.startsWith('id |')).map(line => {
    const [id, , , rate, , sum] = line.split(' | ');
    return {id, rate: +rate, sum, line};
});
const summary = {rows, errors, frames, threadsLeft: threads, wallMs: Math.round(took), loadMs: Math.round(loadMs), rssPeakMB: +(rssPeak / 2 ** 20).toFixed(1), node: process.version};
console.log = quiet;
if (json) console.log(JSON.stringify(summary));
else {
    for (const line of lines) console.log(line);
    console.log(`\n${rows.length} tests, ${frames} frames, ${(took / 1000).toFixed(1)} s wall${threads ? ` (time limit, ${threads} threads left)` : ''}, ` +
        `load ${Math.round(loadMs)} ms, peak RSS ${summary.rssPeakMB} MB, node ${process.version}`);
    if (errors.length) console.log('errors:', errors.join(' ; ').slice(0, 600));
}
if (!rows.length) process.exitCode = 1;
