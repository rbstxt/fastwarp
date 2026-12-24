// TurboWarp's own VM (engine/tools/ref/dist/vm.cjs, compiler on, default options) in Node, with no renderer,
// stepped by the same real 30 fps clock as v8-host.mjs and engine/tools/conform/scratchbench.mjs.
// usage: node tools/native-bench/tw-host.mjs DIR [--limit SECONDS] [--list output] [--json] [--stream] [--timing] [--frames N]
//   --stream prints each new item of the list as "[PROJECT] <text>" after the step that added it, --timing one JSON line
//   on stderr at the end, --frames stops after N steps: the command line of fastwarp-run, for scratchbench.mjs.
//   needs `node engine/tools/ref/build-node.mjs` (engine/tools/ref/dist/vm.cjs).
import fs from 'node:fs';
import path from 'node:path';
import {createRequire} from 'node:module';

const args = process.argv.slice(2), flag = (name, fallback) => {
    const i = args.indexOf(name);
    return i === -1 ? fallback : args.splice(i, 2)[1];
};
const has = name => args.includes(name) && !!args.splice(args.indexOf(name), 1);
const json = has('--json'), stream = has('--stream'), timing = has('--timing');
const limitMs = +flag('--limit', 420) * 1000, listName = flag('--list', 'output'), maxFrames = +flag('--frames', Infinity);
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

const findList = () => {
    for (const t of rt.targets) for (const v of Object.values(t.variables)) if (v.type === 'list' && v.name === listName) return v.value;
    return [];
};
// Blocks that print, as TurboWarp has them with its debugger add-on: at once, and then the list says nothing new.
const text = fs.readFileSync(path.join(dir, 'project.json'), 'utf8');
let logs = false;
for (const level of ['log', 'warn', 'error']) {
    const procedureCode = `\u200B\u200B${level}\u200B\u200B %s`;
    if (stream && (text.includes(procedureCode) || text.includes(`\\u200b\\u200b${level}\\u200b\\u200b %s`) || text.includes(`\\u200B\\u200B${level}\\u200B\\u200B %s`))) {
        logs = true;
        vm.addAddonBlock({procedureCode, arguments: ['content'], callback: ({content}) => { fs.writeSync(1, `[PROJECT] ${content}\n`); }});
    }
}
let printed = 0;
const flush = () => {
    if (logs) return;
    const list = findList();
    let text = '';
    if (list.length < printed) printed = 0; // the project cleared it
    while (printed < list.length) text += `[PROJECT] ${list[printed++]}\n`;
    if (text) process.stdout.write(text);
};

let rssPeak = process.memoryUsage().rss, frames = 0, firstStepMs = null;
vm.greenFlag();
const start = performance.now();
let due = start, threads = 1;
while (threads && frames < maxFrames && performance.now() - start < limitMs) {
    rt._step();
    firstStepMs ??= performance.now() - start;
    frames++;
    if (stream) flush();
    threads = rt.threads.length;
    await null;
    const rss = process.memoryUsage().rss;
    if (rss > rssPeak) rssPeak = rss;
    due = Math.max(due + 1000 / 30, performance.now());
    await new Promise(done => setTimeout(done, due - performance.now()));
}
const took = performance.now() - start;

if (timing) console.error(JSON.stringify({load_ms: loadMs, first_step_ms: firstStepMs, frames, rss_peak_mb: rssPeak / 2 ** 20}));
const lines = findList().map(String);
const rows = lines.filter(x => / \| /.test(x) && !x.startsWith('id |')).map(line => {
    const [id, , , rate, , sum] = line.split(' | ');
    return {id, rate: +rate, sum, line};
});
const summary = {rows, errors, frames, threadsLeft: threads, wallMs: Math.round(took), loadMs: Math.round(loadMs), rssPeakMB: +(rssPeak / 2 ** 20).toFixed(1), node: process.version};
console.log = quiet;
if (json) console.log(JSON.stringify(summary));
else if (!stream) {
    for (const line of lines) console.log(line);
    console.log(`\n${rows.length} tests, ${frames} frames, ${(took / 1000).toFixed(1)} s wall${threads ? ` (time limit, ${threads} threads left)` : ''}, ` +
        `load ${Math.round(loadMs)} ms, peak RSS ${summary.rssPeakMB} MB, node ${process.version}`);
    if (errors.length) console.log('errors:', errors.join(' ; ').slice(0, 600));
}
if (!rows.length && !stream) process.exitCode = 1;
