// Runs a project in Node with the engine of the browser: the same wasm and the same JavaScript host, without a picture.
// usage: node headless/node.mjs PROJECT.sb3 [--list output] [--limit SECONDS]
// The green flag, then 30 frames a second by the real clock. What arrives in the list, or what the debugger's blocks log,
// is printed as "[PROJECT] text" after each frame. It ends when no script has run for two seconds.
// Without a renderer nothing touches anything and no color is seen: use headless/index.html for that.
import fs from 'node:fs';
import {loadProjectData} from '../web/host/loader.js';
import {readSB3} from '../web/host/zip.js';
import HostAudio from '../web/host/audio.js';
import createFallbackRenderer from '../web/host/fallback-renderer.js';

const args = process.argv.slice(2), option = (name, usual) => { const i = args.indexOf(name); return i < 0 ? usual : args.splice(i, 2)[1]; };
const list = option('--list', 'output'), limit = option('--limit', Infinity) * 1000, [file] = args;
if (!file) { console.error('usage: node headless/node.mjs PROJECT.sb3 [--list output] [--limit SECONDS]'); process.exit(2); }
process.stdout.on('error', () => process.exit(0));

const read = path => new Uint8Array(fs.readFileSync(path)), wasm = name => read(new URL(`../dist/${name}.wasm`, import.meta.url));
const project = await readSB3(new Blob([fs.readFileSync(file)]));
const {runtime, info} = await loadProjectData({
    projectBytes: project.projectBytes, assetBytes: async name => (await project.assets.get(name)?.()) ?? null,
    rtBytes: wasm('rt'), bwcBytes: wasm('bwc'),
    renderer: createFallbackRenderer(null), audio: new HostAudio({headless: true}), monitors: null,
    env: {now: Date.now, perfNow: () => performance.now(), random: Math.random, username: () => '', log: (_, text) => print([text])}
});
function print (lines) { if (lines.length) fs.writeSync(1, lines.map(text => `[PROJECT] ${text}\n`).join('')); }

let printed = 0, idle = null;
function look () {
    if (info.logs) return; // printed as it happens
    for (const target of runtime.targets) for (const variable of target.info.lists || []) {
        if (variable.name !== list) continue;
        const length = target.listLength(variable);
        if (length < printed) printed = 0;
        if (length > printed) print(target.readListItems(variable, printed, length - printed));
        printed = length;
        return;
    }
}
runtime.greenFlag();
const start = performance.now();
for (let due = start; performance.now() - start < limit;) {
    runtime.step();
    look();
    if (runtime.threads.length) idle = null;
    else if (performance.now() - (idle ??= performance.now()) > 2000) break;
    due = Math.max(due + 1000 / 30, performance.now());
    await new Promise(done => setTimeout(done, due - performance.now()));
}
process.exit(0);
