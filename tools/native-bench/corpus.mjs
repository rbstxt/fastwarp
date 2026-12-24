// Real projects in made-up time in TurboWarp and FastWarp's engine, both in Chromium with their real renderers, and in
// FastWarp Native: the same frames with the same input, time and random numbers, so that the time their scripts take
// can be compared, and what the sprites hold afterwards has to be the same.
// The projects are other people's work: engine/tools/corpus/fetch.mjs and engine/tools/conform/fetch-replay.mjs put them
// into engine/corpus, which has to be a link to a temporary directory outside the repository that is deleted afterwards.
// Nothing but numbers and the names of blocks, sprites and variables is printed.
// usage: node tools/native-bench/corpus.mjs [--reps 3] [--frames 120] [--engines tw,bw,native] [--recordings DIR] [--memory] [--perf] [--code] [--items] [--json OUT.json] ID...
//   --frames      so many after the project has loaded (scenarios.json knows when that is)
//   --recordings  scratch-bench's projects/recordings: whose keys and clicks to use where scenarios.json has none
//   --memory      also load time and memory of whole processes, without a renderer for the two in Node
//   --perf        also where FastWarp Native spends its time (Linux's perf)
//   --code        with --perf, the machine code around the busiest places. It is made from somebody's project: not in Actions
//   --items       also the values that differ and the first items of a list that do: not in Actions either
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync, spawnSync} from 'node:child_process';
import {median, parseArgs, round, runOnce, timingOf} from './measure.mjs';
import {binary} from './virtual.mjs';
import {stateDiff} from '../../engine/tools/conform/state.mjs';

const {opt, pos: ids} = parseArgs(process.argv.slice(2), ['reps', 'frames', 'engines', 'recordings', 'json'], ['memory', 'perf', 'code', 'items']);
const reps = +(opt.reps ?? 3), engines = (opt.engines ?? 'tw,bw,native').split(','), LIMIT = 15000;
const root = new URL('../../engine/', import.meta.url).pathname, here = path.dirname(new URL(import.meta.url).pathname);
const browsers = engines.some(e => e !== 'native') ? await import('../../engine/tools/conform/common.mjs') : null;
const server = browsers && await (await import('../../engine/tools/ref/server.mjs')).serve(), browser = browsers && await browsers.launch();
const scenarios = JSON.parse(fs.readFileSync(root + 'tools/conform/scenarios.json', 'utf8')).projects;
const NAME = {tw: 'TurboWarp', bw: 'engine in V8', native: 'FastWarp Native'};

/** What to do before which frame, counted from 1, and how long. */
function plan (id) {
    const known = scenarios[id], file = opt.recordings && path.join(opt.recordings, `${id}.json`);
    let actions = (known?.actions ?? []).map(a => (a.type === 'key' || a.key ? {frame: +a.frame, key: a.key, down: a.down !== false} :
        {frame: +a.frame, x: a.x ?? 240, y: a.y ?? 180, down: a.type === 'click' ? 'click' : !!a.down}));
    if (!actions.length && file && fs.existsSync(file)) {
        actions = JSON.parse(fs.readFileSync(file, 'utf8')).inputs.filter(i => i.type === 'key' || i.type === 'mouse')
            .map(i => (i.type === 'key' ? {frame: i.frame + 1, key: i.key, down: i.down} : {frame: i.frame + 1, x: i.x + 240, y: 180 - i.y, down: i.down}));
    }
    actions = actions.flatMap(a => (a.down === 'click' ? [{...a, down: true}, {...a, down: false}] : [a])).sort((a, b) => a.frame - b.frame);
    const start = Math.min(known?.loadingEnd ?? 1, 700), frames = start + +(opt.frames ?? 120);
    return {actions, frames, checkpoints: [...new Set([1, 2, 10, start, start + 30, frames])].filter(f => f <= frames).sort((a, b) => a - b)};
}

async function inBrowser (engine, id, {actions, frames, checkpoints}) {
    const {page, info, errors} = await browsers.openProject(browser, server, engine, id, {virtual: true, seed: 1});
    try {
        // Drawings load after the project; their sizes are wrong until then. The stage itself is not drawn: FastWarp Native does not either.
        await page.evaluate(async engine => {
            const wait = globalThis.setTimeout, pending = s => s?._svgImage && !s._svgImageLoaded && s.size[0] > 0 && s.size[1] > 0;
            for (let i = 0; engine === 'tw' && i < 1000 && ref.render._allSkins.some(pending); i++) await new Promise(done => wait(done, 10));
            if (engine === 'tw') ref.render.draw = () => {};
            else (ref.player.runtime).drawFrame = () => {};
            ref.flag();
        }, engine);
        const ms = [], states = {}, todo = [...actions], begun = performance.now();
        while (ms.length < frames && performance.now() - begun < LIMIT) {
            const frame = ms.length + 1;
            while (todo[0]?.frame <= frame) {
                const a = todo.shift();
                await page.evaluate(a => ('key' in a ? ref.key(a.key, a.down) : ref.mouse(a.x, a.y, a.down)), a);
            }
            const next = Math.min(todo[0]?.frame ?? Infinity, 1 + checkpoints.find(f => f >= frame), frame + 50);
            const {cpu} = await page.evaluate(n => ref.step(n, {budget: 5000}), next - frame);
            ms.push(...cpu);
            if (checkpoints.includes(ms.length)) {
                states[ms.length] = await page.evaluate(() => ref.state(true));
                if (opt.items && engine === 'tw') (states.items ??= {})[ms.length] = await page.evaluate(() => ref.vm.runtime.targets.map(t => Object.values(t.variables).filter(v => v.type === 'list').map(v => [v.name, v.value.slice(0, 2000)])));
            }
        }
        return {ms, states, load_ms: info.load_ms, errors: [...errors, ...await page.evaluate(() => ref.errors ?? [])].map(e => String(e).slice(0, 200))};
    } finally { await page.close().catch(() => {}); }
}

const f64 = new Float64Array(1), bits = new BigUint64Array(f64.buffer);
const decode = v => {
    if (Array.isArray(v)) return v.map(decode);
    if (v === null || typeof v !== 'object') return v;
    if ('n' in v && Object.keys(v).length === 1) { bits[0] = BigInt('0x' + v.n); return f64[0]; }
    if ('u' in v && Object.keys(v).length === 1) return String.fromCharCode(...v.u);
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, decode(x)]));
};
/** As page.js sums up the first items of a list. */
const digest = items => { let h = 0; for (const c of items.map(String).join('\n')) h = (h * 31 + c.charCodeAt(0)) | 0; return h; };
const v8 = parseFloat(browser?.version() ?? '0'), math = process.env.FASTWARP_MATH ?? (v8 >= 152 ? 'chrome' : v8 >= 130 ? 'node24' : 'legacy');
const spec = (id, {actions, frames, checkpoints}) => JSON.stringify({
    project: path.join(root, 'corpus', id), frames, checkpoints, seed: 1, listLimit: false, listItems: 2000, limitMs: LIMIT,
    actions: actions.map(a => ('key' in a ? {at: a.frame - 1, key: a.key, down: a.down} : {at: a.frame - 1, mouse: [a.x - 240, 180 - a.y], down: a.down}))
}) + '\n';
function native (id, what) {
    const run = spawnSync(binary(), ['--math', math, 'play'], {input: spec(id, what), maxBuffer: 1 << 30, encoding: 'utf8', timeout: 4 * LIMIT});
    const line = run.stdout?.split('\n')[0];
    if (!line) throw new Error(`${run.error?.code ?? run.signal ?? `status ${run.status}`}: ${run.stderr?.trim().slice(-300)}`);
    const {failed, ...out} = JSON.parse(line);
    if (failed) throw new Error(failed);
    for (const [frame, state] of Object.entries(out.states)) (out.items ??= {})[frame] = decode(state).map(t => t.lists.map(([name, , items]) => [name, items]));
    for (const [frame, state] of Object.entries(out.states)) out.states[frame] = decode(state).map(t => ({...t, lists: t.lists.map(([name, n, items]) => [name, n, digest(items)])}));
    return out;
}

/** The exports of rt.wasm by the names that wasmtime gives functions without one. */
function runtimeNames () {
    const wasm = fs.readFileSync(root + 'dist/rt.wasm'), names = {};
    let at = 8;
    const number = () => { let n = 0, shift = 0, byte; do { byte = wasm[at++]; n |= (byte & 127) << shift; shift += 7; } while (byte & 128); return n >>> 0; };
    while (at < wasm.length) {
        const section = wasm[at++], size = number(), end = at + size;
        for (let left = section === 7 ? number() : 0; left > 0; left--) {
            const length = number(), name = wasm.toString('utf8', at, at += length), kind = wasm[at++], index = number();
            if (kind === 0) names[`rt:f${index}`] = 'rt:' + name;
        }
        at = end;
    }
    return names;
}
/** Share of the samples by function, and the busiest places of the busiest function of the project. */
function profile (id, what) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-')), data = path.join(dir, 'perf.data');
    let pid = null;
    try {
        const run = spawnSync('perf', ['record', '-q', '-e', 'cpu-clock', '-F', '1999', '-o', data, binary(), '--math', math, 'play'], {input: spec(id, what), maxBuffer: 1 << 30, env: {...process.env, FASTWARP_PERF_MAP: '1'}});
        if (run.error) return [String(run.error)];
        const text = execFileSync('perf', ['script', '-i', data, '-F', 'pid,ip,sym'], {maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'ignore']}).toString();
        const count = new Map(), places = new Map(), names = runtimeNames();
        let all = 0, map = [];
        for (const line of text.split('\n')) {
            const m = /^\s*(\d+)\s+([0-9a-f]+)\s+(.+)$/.exec(line);
            if (!m) continue;
            if (pid === null) {
                pid = m[1];
                map = fs.readFileSync(`/tmp/perf-${pid}.map`, 'utf8').trim().split('\n').map(l => l.split(' ')).map(([start, size, name]) => [parseInt(start, 16), parseInt(size, 16), names[name] ?? name]).sort((a, b) => a[0] - b[0]);
            }
            const ip = parseInt(m[2], 16);
            let low = 0, high = map.length;
            while (low < high) { const mid = low + high >> 1; if (map[mid][0] <= ip) low = mid + 1; else high = mid; }
            const f = map[low - 1], known = f && ip < f[0] + f[1], name = known ? f[2] : m[3].replace(/::h[0-9a-f]{16}$/, '');
            all++;
            count.set(name, (count.get(name) ?? 0) + 1);
            if (known && name.startsWith('project:')) places.set(ip, [name, (places.get(ip)?.[1] ?? 0) + 1]);
        }
        const share = n => `${(n / all * 100).toFixed(1)}%`, sorted = [...count].sort((a, b) => b[1] - a[1]);
        const out = [`${all} samples`, ...sorted.slice(0, 25).filter(([, n]) => n / all > 0.01).map(([name, n]) => `${share(n)} ${name.slice(0, 110)}`)];
        // Three samples or so make a place.
        const file = fs.readdirSync('/tmp').find(f => f.startsWith(`perf-${pid}.project.`)), base = parseInt(file?.split('.')[2], 16);
        if (opt.code) for (const [ip, [name, n]] of [...places].sort((a, b) => b[1][1] - a[1][1]).slice(0, 6).filter(([, [, n]]) => n / all > 0.02)) {
            const code = execFileSync('objdump', ['-D', '-b', 'binary', '-m', 'i386:x86-64', '--no-show-raw-insn', '-M', 'intel', `--adjust-vma=0x${base.toString(16)}`, `--start-address=${map.find(f => f[2] === name && ip >= f[0] && ip < f[0] + f[1])[0]}`, `--stop-address=${ip + 24}`, '/tmp/' + file], {maxBuffer: 1 << 28}).toString().trim().split('\n');
            out.push(`${share(n)} at ${ip.toString(16)} in ${name}: ${code.slice(-22).map(l => l.replace(/\s+/g, ' ').trim()).join(' ; ')}`);
        }
        return out;
    } finally {
        fs.rmSync(dir, {recursive: true, force: true});
        for (const f of pid ? fs.readdirSync('/tmp').filter(f => f.startsWith(`perf-${pid}.`)) : []) fs.rmSync('/tmp/' + f);
    }
}

async function memory (id, what) {
    const dir = path.join(root, 'corpus', id), out = {}, args = ['--frames', String(Math.min(what.frames, 90)), '--limit', '20', '--timing'];
    const commands = {tw: ['node', path.join(here, 'tw-host.mjs'), dir, '--stream', ...args], bw: ['node', path.join(here, 'v8-host.mjs'), dir, '--stream', ...args], native: [binary(), 'run', dir, ...args]};
    for (const [name, cmd] of Object.entries(commands)) {
        const run = await runOnce({cmd}, {isDone: () => false, untilExit: true, timeoutMs: 90000}), t = timingOf(run);
        out[name] = t ? {load_ms: round(t.load_ms), first_step_ms: round(t.first_step_ms), peak_mb: round(Math.max(run.peak_rss_mb ?? 0, t.rss_peak_mb ?? 0)), ...(name === 'native' && {parts: t})} : {error: run.error ?? 'no timing'};
    }
    return out;
}

/** The first list in which a sprite's items differ: which of them, and how many. */
function firstItems (want = [], got = []) {
    const others = new Map(got);
    for (const [name, items] of want) {
        const other = others.get(name) ?? [], odd = items.map((v, i) => (String(v) === String(other[i]) ? -1 : i)).filter(i => i >= 0);
        if (odd.length) return {name, count: odd.length, of: items.length, at: odd.slice(0, 8).map(i => [i, items[i], other[i]].map(v => String(v).slice(0, 30)))};
    }
    return null;
}

const sum = list => list.reduce((a, b) => a + b, 0), results = {}, rows = [];
for (const [k, id] of ids.entries()) {
    if (!fs.existsSync(path.join(root, 'corpus', id, 'project.json'))) { console.log(`${id}: not fetched`); continue; }
    const what = plan(id), runs = Object.fromEntries(engines.map(e => [e, []])), failed = {};
    for (let i = 0; i < reps; i++) for (let j = 0; j < engines.length; j++) {
        const e = engines[(i + j + k) % engines.length];
        if (failed[e]) continue;
        try { runs[e].push(e === 'native' ? native(id, what) : await inBrowser(e, id, what)); } catch (error) { failed[e] = String(error.message ?? error).slice(0, 300); }
    }
    const done = Math.min(...engines.map(e => Math.min(Infinity, ...runs[e].map(r => r.ms.length)))), out = results[id] = {frames: done, wanted: what.frames, failed};
    const title = JSON.parse(fs.readFileSync(path.join(root, 'corpus', id, 'project.json'), 'utf8')).targets.length;
    for (const e of engines) if (runs[e].length) {
        const first = runs[e][0];
        out[e] = {ms: round(median(runs[e].map(r => sum(r.ms.slice(0, done)))), 1), later: round(median(runs[e].map(r => sum(r.ms.slice(1, done)))), 1), worst: round(median(runs[e].map(r => Math.max(...r.ms.slice(0, done)))), 1), load_ms: round(median(runs[e].map(r => r.load_ms)))};
        if (first.errors?.length) out[e].errors = first.errors.slice(0, 3);
        if (e === 'native') Object.assign(out[e], {unsupported: first.unsupported, missing: first.missing, memory: first.memory});
        if (e !== 'tw' && runs.tw?.length) {
            const want = runs.tw[0].states;
            for (const f of what.checkpoints.filter(f => want[f] && first.states[f])) {
                const d = stateDiff(JSON.parse(JSON.stringify(want[f], tag)), JSON.parse(JSON.stringify(first.states[f], tag)));
                if (!d) { out[e].same_until = f; continue; }
                // The names in the path say more than their numbers.
                const [, t, kind, n] = /^\$\[(\d+)\](?:\.(\w+)\[(\d+)\])?/.exec(d.path) ?? [], state = first.states[f];
                out[e].differs = {frame: f, path: d.path, sprite: state[t]?.name, what: kind, name: n && [...state[t][kind]].sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0))[n]?.[0], ...(opt.items && {tw: d.a, got: d.b})};
                if (!t) {
                    const count = (all, name) => all.filter(s => s.name === name).length;
                    out[e].differs.sprites = [...new Set([...want[f], ...state].map(s => s.name))].map(name => [name, count(want[f], name), count(state, name)]).filter(([, a, b]) => a !== b).slice(0, 8);
                }
                if (kind === 'lists' && opt.items && first.items) out[e].differs.items = firstItems(runs.tw[0].states.items?.[f]?.[t], first.items[f][t]);
                break;
            }
        }
    }
    if (opt.memory) out.processes = await memory(id, what);
    if (opt.perf) out.profile = profile(id, what);
    const cell = (e, key) => out[e]?.[key] ?? '';
    const verdict = e => (!out[e] ? failed[e]?.slice(0, 80) ?? '' : out[e].differs ? `differs at ${out[e].differs.frame}` : 'same');
    rows.push([id, title, `${done}/${what.frames}`, ...['tw', 'bw', 'native'].flatMap(e => [cell(e, 'ms'), cell(e, 'worst')]), round(cell('tw', 'ms') / cell('native', 'ms'), 1), round(cell('bw', 'ms') / cell('native', 'ms'), 1),
        ...['tw', 'bw', 'native'].map(e => out.processes?.[e]?.load_ms ?? cell(e, 'load_ms')), ...['tw', 'bw', 'native'].map(e => out.processes?.[e]?.peak_mb ?? ''), verdict('native'), verdict('bw')]);
    console.log(`DATA ${JSON.stringify({id, ...out})}`);
}
function tag (key, v) { return typeof v === 'number' && !Number.isFinite(v) ? 'num:' + v : Object.is(v, -0) ? 0 : v; }
const head = ['project', 'targets', 'frames', 'TW ms', 'worst', 'V8 ms', 'worst', 'native ms', 'worst', 'TW/native', 'V8/native', 'TW load', 'V8 load', 'native load', 'TW MB', 'V8 MB', 'native MB', 'native state', 'V8 state'];
console.log(`\n${[head, head.map(() => '---'), ...rows].map(r => `| ${r.join(' | ')} |`).join('\n')}\n\nTurboWarp and the engine: Chromium's V8, script time only (${Object.values(NAME).join(', ')}).`);
if (opt.json) fs.writeFileSync(opt.json, JSON.stringify(results, null, 1));
await browser?.close();
server?.close();
