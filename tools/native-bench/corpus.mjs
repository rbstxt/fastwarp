// Real projects in made-up time in TurboWarp and FastWarp's engine, both in Chromium with their real renderers, and in
// FastWarp Native: the same frames with the same input, time and random numbers, so that the time their scripts take
// can be compared, and what the sprites hold afterwards has to be the same.
// The projects are other people's work: engine/tools/corpus/fetch.mjs and engine/tools/conform/fetch-replay.mjs put them
// into engine/corpus, which has to be a link to a temporary directory outside the repository that is deleted afterwards.
// Nothing but numbers and the names of blocks, sprites and variables is printed.
// usage: node tools/native-bench/corpus.mjs [--reps 3] [--frames 120] [--engines tw,int,bw,native] [--recordings DIR] [--memory] [--perf] [--code] [--items] [--json OUT.json] ID...
//   --engines     int is scratch-vm's interpreter with Scratch's own arithmetic: who is right where TurboWarp's compiler
//                 and FastWarp Native differ. It plays once and is not timed.
//                 native:NAME=VALUE is FastWarp Native with a variable of the environment set
//   --frames      so many after the project has loaded (scenarios.json knows when that is)
//   --recordings  scratch-bench's projects/recordings: whose keys and clicks to use where scenarios.json has none
//   --memory      also load time and memory of whole processes, without a renderer for the two in Node
//   --perf        also where FastWarp Native spends its time (Linux's perf), and what the busiest functions are made of
//   --code        with --perf, the machine code around the busiest places. It is made from somebody's project: not in Actions
//   --items       also the values that differ and the first items of a list that do: not in Actions either
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync, spawnSync} from 'node:child_process';
import {median, parseArgs, round, runOnce, timingOf} from './measure.mjs';
import {binary} from './virtual.mjs';
import {stateDiff} from '../../engine/tools/conform/state.mjs';

const {opt, pos: ids} = parseArgs(process.argv.slice(2), ['reps', 'frames', 'engines', 'recordings', 'json', 'replays'], ['memory', 'perf', 'code', 'items']);
const reps = +(opt.reps ?? 3), engines = (opt.engines ?? 'tw,bw,native').split(','), LIMIT = 15000;
const root = new URL('../../engine/', import.meta.url).pathname, here = path.dirname(new URL(import.meta.url).pathname);
const browsers = engines.some(e => !e.startsWith('native')) ? await import('../../engine/tools/conform/common.mjs') : null;
const server = browsers && await (await import('../../engine/tools/ref/server.mjs')).serve(), browser = browsers && await browsers.launch();
const scenarios = JSON.parse(fs.readFileSync(root + 'tools/conform/scenarios.json', 'utf8')).projects;
const NAME = {tw: 'TurboWarp', int: "scratch-vm's interpreter", bw: 'engine in V8', native: 'FastWarp Native'};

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

/** Pages in which `new Date()` tells the made-up time too: page.js only changes what `Date.now()` says. */
const pages = browser && {newPage: async options => {
    const page = await browser.newPage(options);
    await page.addInitScript(() => { const Real = Date; globalThis.Date = class Date extends Real { constructor (...args) { super(...(args.length ? args : [globalThis.Date.now()])); } }; });
    return page;
}};

async function inBrowser (name, id, {actions, frames, checkpoints}) {
    const engine = name === 'int' ? 'tw' : name;
    const {page, info, errors} = await browsers.openProject(pages, server, engine, id, {virtual: true, seed: 1, ...(name === 'int' && {compiler: false, scratch: true})});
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
function native (id, what, env = {}) {
    const run = spawnSync(binary(), ['--math', math, 'play'], {env: {...process.env, ...env}, input: spec(id, what), maxBuffer: 1 << 30, encoding: 'utf8', timeout: 4 * LIMIT});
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
/** What the functions of the project's wasm are made of: instructions, loops and whom they call. By perf's names. */
function wasmFunctions (file, wanted) {
    try {
        const wasm = fs.readFileSync(file), imports = [], out = {};
        let at = 8;
        const leb = () => { let n = 0, scale = 1, byte; do { byte = wasm[at++]; n += (byte & 127) * scale; scale *= 128; } while (byte & 128); return n; };
        const text = () => { const n = leb(); return wasm.toString('utf8', at, at += n); }, limits = () => { const flags = leb(); leb(); if (flags & 1) leb(); };
        const NAMES = {2: 'block', 3: 'loop', 4: 'if', 12: 'br', 13: 'br_if', 14: 'br_table', 15: 'return', 16: 'call', 17: 'call_indirect', 27: 'select', 32: 'local.get', 33: 'local.set', 34: 'local.tee', 35: 'global.get', 36: 'global.set', 40: 'i32.load', 41: 'i64.load', 43: 'f64.load', 45: 'i32.load8', 54: 'i32.store', 55: 'i64.store', 57: 'f64.store', 58: 'i32.store8', 65: 'i32.const', 66: 'i64.const', 68: 'f64.const',
            153: 'f64.abs', 154: 'f64.neg', 155: 'f64.ceil', 156: 'f64.floor', 157: 'f64.trunc', 159: 'f64.sqrt', 160: 'f64.add', 161: 'f64.sub', 162: 'f64.mul', 163: 'f64.div', 170: 'i32.trunc_f64', 183: 'f64.convert_i32', 189: 'i64.reinterpret', 191: 'f64.reinterpret'};
        while (at < wasm.length) {
            const section = wasm[at++], size = leb(), end = at + size;
            if (section === 2) for (let n = leb(); n > 0; n--) {
                const name = `${text()}.${text()}`, kind = wasm[at++];
                if (kind === 0) { leb(); imports.push(name); } else if (kind === 1) { leb(); limits(); } else if (kind === 2) limits(); else if (kind === 3) at += 2; else { at++; leb(); }
            }
            if (section === 10) for (let n = leb(), f = imports.length; n > 0; n--, f++) {
                const length = leb(), over = at + length, ops = new Map(), calls = new Map();
                if (!wanted.includes(`project:f${f}`)) { at = over; continue; }
                for (let groups = leb(); groups > 0; groups--) { leb(); leb(); }
                const memarg = () => { if (leb() & 64) leb(); leb(); };
                while (at < over) {
                    const op = wasm[at++];
                    let name = NAMES[op] ?? (op >= 97 && op <= 102 ? 'f64.compare' : op >= 69 && op <= 90 ? 'int.compare' : op >= 103 && op <= 138 ? 'int.arithmetic' : `0x${op.toString(16)}`);
                    if ((op >= 2 && op <= 4) || op === 6 || op === 31) leb();
                    if (op === 31) for (let k = leb(); k > 0; k--) { const kind = wasm[at++]; if (kind < 2) leb(); leb(); }
                    else if ([7, 8, 9, 24, 12, 13, 37, 38, 65, 66, 208, 210, 63, 64].includes(op) || (op >= 32 && op <= 36)) leb();
                    else if (op === 14) for (let k = leb() + 1; k > 0; k--) leb();
                    else if (op === 16 || op === 18) { const callee = leb(), who = imports[callee] ?? (callee === f ? 'itself' : `f${callee}`); calls.set(who, (calls.get(who) ?? 0) + 1); }
                    else if (op === 17 || op === 19) { leb(); leb(); } else if (op === 28) for (let k = leb(); k > 0; k--) leb();
                    else if (op >= 40 && op <= 62) memarg(); else if (op === 67) at += 4; else if (op === 68) at += 8;
                    else if (op === 252) { const sub = leb(); name = sub < 8 ? 'trunc_sat' : `0xfc.${sub}`; if ([8, 10, 12, 14].includes(sub)) { leb(); leb(); } else if (sub > 8) leb(); }
                    else if (op === 253) { const sub = leb(); name = 'simd'; if (sub < 12 || sub === 92 || sub === 93) memarg(); else if (sub < 14) at += 16; else if (sub > 20 && sub < 35) at++; else if (sub > 83 && sub < 92) { memarg(); at++; } }
                    if (op !== 11 && op !== 5) ops.set(name, (ops.get(name) ?? 0) + 1);
                }
                at = over;
                const top = (map, n) => [...map].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `${k} ${v}`).join(', ');
                out[`project:f${f}`] = `${length} bytes; ${top(ops, 24)}; calls ${top(calls, 16)}`;
            }
            at = end;
        }
        return out;
    } catch (error) { return {error: String(error.message ?? error).slice(0, 200)}; }
}
/** Share of the samples by function, and the busiest places of the busiest function of the project. */
function profile (id, what) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-')), data = path.join(dir, 'perf.data');
    let pid = null;
    try {
        const run = spawnSync('perf', ['record', '-q', '-e', 'cpu-clock', '-F', process.env.FASTWARP_FRAMES ? '1999' : '1999', '-o', data, binary(), ...(opt.replays ? [path.resolve(root, 'corpus', id), '--replay', path.join(opt.replays, path.basename(id) + '.json'), '--replay-id', path.basename(id), '--replay-budget', '10000'] : ['--math', math, 'play'])], {input: opt.replays ? '' : spec(id, what), maxBuffer: 1 << 30, env: {...process.env, FASTWARP_PERF_MAP: '1', FASTWARP_LAZY: 'off'}});
        if (run.error) return [String(run.error)];
        console.log(`STDOUT ${String(run.stdout).replace(/[^\x20-\x7e\n]/g, '').split('\n').filter(l => l.startsWith('[PROJECT]')).join(' ').slice(0, 300)}`);
        const text = execFileSync('perf', ['script', '-i', data, '-F', 'pid,ip,sym,dso'], {maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'ignore']}).toString();
        if (process.env.CALLERS) {
            const file = data + 'g';
            spawnSync('perf', ['record', '-q', '--call-graph', 'fp', '-e', 'cpu-clock', '-F', '499', '-o', file, binary(), path.resolve(root, 'corpus', id), '--replay', path.join(opt.replays, path.basename(id) + '.json'), '--replay-id', path.basename(id), '--replay-budget', '10000'], {stdio: 'ignore', env: {...process.env, FASTWARP_PERF_MAP: '1', FASTWARP_LAZY: 'off'}});
            const chains = new Map(), script = execFileSync('perf', ['script', '-i', file, '-F', 'pid,ip,sym,dso'], {maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'ignore']}).toString(), who = /^\s*(\d+)/.exec(script)[1], exported = runtimeNames();
            const table = fs.readFileSync(`/tmp/perf-${who}.map`, 'utf8').trim().split('\n').map(l => l.split(' ')).map(([start, size, name]) => [parseInt(start, 16), parseInt(size, 16), exported[name] ?? name]).sort((x, y) => x[0] - y[0]);
            for (const part of script.split('\n\n')) {
                const names = part.trim().split('\n').slice(1).map(l => {
                    const m = /^\s*([0-9a-f]+) (.*)$/.exec(l), at = parseInt(m?.[1], 16);
                    let low = 0, high = table.length;
                    while (low < high) { const mid = low + high >> 1; if (table[mid][0] <= at) low = mid + 1; else high = mid; }
                    const t = table[low - 1];
                    return t && at < t[0] + t[1] ? t[2] : (m?.[2] ?? l).replace(/::h[0-9a-f]{16}/, '').slice(0, 60);
                }).filter((n, i, all) => n !== all[i - 1]);
                if (!/libc/.test(names[0] ?? '')) continue;
                const key = names.slice(0, 7).join(' < ');
                chains.set(key, (chains.get(key) ?? 0) + 1);
            }
            const top = [...chains].sort((a, b) => b[1] - a[1]).slice(0, 6), callers = [...new Set(top.slice(0, 2).flatMap(([key]) => key.match(/project:f\d+/g) ?? []))];
            for (const [key, n] of top) console.log('CHAIN', n, key);
            for (const [name, what] of Object.entries(wasmFunctions(`/tmp/perf-${who}.wasm`, callers))) console.log('CALLER', name, what);
        }
        const count = new Map(), places = new Map(), names = runtimeNames();
        let all = 0, map = [];
        for (const line of text.split('\n')) {
            const m = /^\s*(\d+)\s+([0-9a-f]+)\s+(.+?)\s+\(([^()]*)\)$/.exec(line);
            if (!m) continue;
            if (pid === null) {
                pid = m[1];
                map = fs.readFileSync(`/tmp/perf-${pid}.map`, 'utf8').trim().split('\n').map(l => l.split(' ')).map(([start, size, name]) => [parseInt(start, 16), parseInt(size, 16), names[name] ?? name]).sort((a, b) => a[0] - b[0]);
            }
            const ip = parseInt(m[2], 16);
            let low = 0, high = map.length;
            while (low < high) { const mid = low + high >> 1; if (map[mid][0] <= ip) low = mid + 1; else high = mid; }
            const f = map[low - 1], known = f && ip < f[0] + f[1], name = known ? f[2] : m[3] === '[unknown]' ? `[unknown] ${path.basename(m[4])} ..${m[2].slice(-5, -1)}` : m[3].replace(/::h[0-9a-f]{16}$/, '');
            if (opt.replays && !known && /regalloc|cranelift|wasmparser|serde|wasmtime|gimli|zlib|inflate|png|usvg|resvg|roxml|fontdb|page|fault|spin|tlb|kernel|clear_|mprotect|_fini|bwc/i.test(name)) continue;
            all++;
            count.set(name, (count.get(name) ?? 0) + 1);
            if (known && name.startsWith('project:')) places.set(ip, [name, (places.get(ip)?.[1] ?? 0) + 1]);
        }
        { const own = [...count].filter(([n]) => n.startsWith('project:')).reduce((x, [, n]) => x + n, 0), rest = [...count].filter(([n, k]) => !n.startsWith('project:') && k / all > 0.004).sort((a, b) => b[1] - a[1]).slice(0, 24); console.log('SHARE', path.basename(id), all, JSON.stringify([['project', own], ...rest].map(([n, k]) => [n.slice(0, 70), +(k / all * 100).toFixed(1)]))); }
        if (process.env.SHARES) return [];
        const share = n => `${(n / all * 100).toFixed(1)}%`, sorted = [...count].sort((a, b) => b[1] - a[1]);
        const out = [`${all} samples`, ...sorted.slice(0, 25).filter(([, n]) => n / all > 0.01).map(([name, n]) => `${share(n)} ${name.slice(0, 110)}`)];
        const hot = sorted.map(([name]) => name).filter(name => name.startsWith('project:')).slice(0, 4), made = wasmFunctions(`/tmp/perf-${pid}.wasm`, hot);
        // Three samples or so make a place.
        const file = fs.readdirSync('/tmp').find(f => f.startsWith(`perf-${pid}.project.`)), base = parseInt(file?.split('.')[2], 16);
        // The busiest stretches of machine code: which instructions and registers, no numbers of the project.
        if (file) for (const name of hot.slice(0, 2)) {
            const [start, size] = map.find(f => f[2] === name) ?? [];
            const lines = execFileSync('objdump', ['-D', '-b', 'binary', '-m', 'i386:x86-64', '-M', 'intel', '--no-show-raw-insn', `--adjust-vma=0x${base.toString(16)}`, `--start-address=${start}`, `--stop-address=${start + size}`, '/tmp/' + file], {maxBuffer: 1 << 28}).toString().split('\n')
                .map(l => /^\s*([0-9a-f]+):\s+(.*)$/.exec(l)).filter(Boolean).map(m => { const ip = parseInt(m[1], 16), n = places.get(ip); return {ip, n: n && n[0] === name ? n[1] : 0, text: m[2].replace(/#.*$/, '').replace(/\s+/g, ' ').replace(/\b([QDX]MM)?(QWORD|DWORD|XMMWORD) PTR /g, '').replace(/^(j\w+|call) 0x([0-9a-f]+)/, (_, j, to) => j + ' ' + (parseInt(to, 16) - start).toString(16)).replace(/0x[0-9a-f]{3,}/g, x => /^0x[0-9a-f]{3}$/.test(x) ? x : '#')}; });
            const total = lines.reduce((x, l) => x + l.n, 0), keep = new Set();
            lines.forEach((l, i) => { if (l.n > total / 250) for (let k = i - 8; k < i + 6; k++) keep.add(k); });
            console.log(`HOT ${path.basename(id)} ${name} ${total} samples of ${all}`);
            let last = -1, shown = 0;
            lines.forEach((l, i) => { if (!keep.has(i) || shown > 420) return; if (i !== last + 1) console.log('HOT ...'); last = i; shown++; console.log(`HOT ${l.n || ''}\t${(l.ip - start).toString(16)}\t${l.text}`); });
        }
        for (const name of hot) {
            const [start, size] = map.find(f => f[2] === name) ?? [], kinds = new Map(), windows = new Map();
            let of = 0;
            if (file) for (const line of execFileSync('objdump', ['-D', '-b', 'binary', '-m', 'i386:x86-64', '--no-show-raw-insn', `--adjust-vma=0x${base.toString(16)}`, `--start-address=${start}`, `--stop-address=${start + size}`, '/tmp/' + file], {maxBuffer: 1 << 28}).toString().split('\n')) {
                const m = /^\s*([0-9a-f]+):\s+(\S+)(.*)$/.exec(line), n = m && places.get(parseInt(m[1], 16));
                if (!m) continue;
                const place = /%r[sb]p\)$/.test(m[3].trim()) ? '=stack' : /\),/.test(m[3]) || !/\(/.test(m[3]) ? '' : '=memory', kind = m[2] + (/%r[sb]p\),/.test(m[3]) ? '/stack' : /\),/.test(m[3]) ? '/memory' : place);
                // What stands in each 512 bytes, for the busiest of them.
                const at = Math.floor((parseInt(m[1], 16) - start) / 512), w = windows.get(at) ?? {samples: 0, kinds: new Map()};
                windows.set(at, w);
                w.kinds.set(kind, (w.kinds.get(kind) ?? 0) + 1);
                if (!n || n[0] !== name) continue;
                w.samples += n[1];
                kinds.set(kind, (kinds.get(kind) ?? 0) + n[1]);
                of += n[1];
            }
            out.push(`${name} ${size} bytes: samples at ${[...kinds].sort((a, b) => b[1] - a[1]).slice(0, 16).map(([k, n]) => `${k} ${(n / of * 100).toFixed(0)}%`).join(', ')}`, ...[...windows].sort((a, b) => b[1].samples - a[1].samples).slice(0, 4).map(([at, w]) => `  ${(w.samples / of * 100).toFixed(0)}% in 512 bytes at ${at * 512}: ${[...w.kinds].sort((a, b) => b[1] - a[1]).slice(0, 18).map(([k, n]) => `${k} ${n}`).join(', ')}`), `${name} from wasm: ${made[name] ?? made.error}`);
        }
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

/** Every variable and property in which sprites differ, by name; numbers only. */
function differences (want, got) {
    const out = [], plain = v => (typeof v === 'number' || typeof v === 'boolean' ? v : typeof v === 'string' ? (v !== '' && Number.isFinite(+v) ? +v : `text of ${v.length}`) : v);
    if (want.length !== got.length) return ['sprites', want.length, got.length];
    for (const [i, t] of want.entries()) {
        const o = got[i], said = (what, a, b) => { if (JSON.stringify([plain(a)]) !== JSON.stringify([plain(b)]) && String(a) !== String(b)) out.push([t.name + (t.clone ? ' (clone)' : ''), what, plain(a), plain(b)]); };
        for (const k of ['x', 'y', 'direction', 'size', 'costume', 'visible']) said(k, t[k], o[k]);
        t.effects.forEach((v, k) => said(`effect ${k}`, v, o.effects[k]));
        // Two variables of a sprite may have the same name.
        const numbered = all => { const seen = {}; return [...all].sort((x, y) => (String(x) < String(y) ? -1 : 1)).map(([name, ...rest]) => [seen[name] ? `${name} (${seen[name]++ + 1})` : (seen[name] = 1, name), ...rest]); };
        const vars = new Map(numbered(o.vars)), lists = new Map(o.lists.map(([name, ...rest]) => [name, rest]));
        for (const [name, v] of numbered(t.vars)) if (vars.has(name)) said(`variable ${name}`, v, vars.get(name));
        for (const [name, n, sum] of t.lists) if (lists.has(name)) { said(`length of ${name}`, n, lists.get(name)[0]); if (n === lists.get(name)[0]) said(`items of ${name}`, sum, lists.get(name)[1]); }
    }
    return [out.length, ...out.slice(0, 14)];
}
/** Of the scripts that touch what differs, their hats and how often they use which blocks. */
function scriptsOf (id, name) {
    const blocks = JSON.parse(fs.readFileSync(path.join(root, 'corpus', id, 'project.json'), 'utf8')).targets.find(t => t.name === name)?.blocks ?? {}, out = [];
    for (const [top, hat] of Object.entries(blocks)) if (hat.topLevel && !Array.isArray(hat) && /when|start_as_clone|definition/.test(hat.opcode)) {
        const count = new Map(), todo = [top], seen = new Set();
        while (todo.length) {
            const at = todo.pop(), b = blocks[at];
            if (!b || Array.isArray(b) || seen.has(at)) continue;
            seen.add(at);
            count.set(b.opcode, (count.get(b.opcode) ?? 0) + 1);
            todo.push(b.next, ...Object.values(b.inputs).flat().filter(v => typeof v === 'string'));
        }
        out.push([...count].filter(([op]) => op !== 'argument_reporter_string_number').map(([op, n]) => (n > 1 ? `${op} ${n}` : op)).join(', ').slice(0, 700));
    }
    return out.slice(0, 12);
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
    if (opt.replays) { console.log(`DATA ${JSON.stringify({id: path.basename(id), profile: profile(id, {})})}`); continue; }
    if (!fs.existsSync(path.join(root, 'corpus', id, 'project.json'))) { console.log(`${id}: not fetched`); continue; }
    const what = plan(id), runs = Object.fromEntries(engines.map(e => [e, []])), failed = {};
    for (let i = 0; i < reps; i++) for (let j = 0; j < engines.length; j++) {
        const e = engines[(i + j + k) % engines.length];
        if (failed[e] || (e === 'int' && i)) continue;
        try { runs[e].push(e.startsWith('native') ? native(id, what, Object.fromEntries(e.split(':').slice(1).map(v => v.split('=')))) : await inBrowser(e, id, what)); } catch (error) { failed[e] = String(error.message ?? error).slice(0, 300); }
    }
    const done = Math.min(...engines.filter(e => e !== 'int').map(e => Math.min(Infinity, ...runs[e].map(r => r.ms.length)))), out = results[id] = {frames: done, wanted: what.frames, failed};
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
                const official = e !== 'int' && runs.int?.[0]?.states[f];
                if (official) (out[e].official ??= {})[f] = stateDiff(JSON.parse(JSON.stringify(official, tag)), JSON.parse(JSON.stringify(first.states[f], tag))) ? differences(official, first.states[f]) : 'same';
                if (!d) { out[e].same_until = f; continue; }
                // The names in the path say more than their numbers.
                const [, t, kind, n] = /^\$\[(\d+)\](?:\.(\w+)\[(\d+)\])?/.exec(d.path) ?? [], state = first.states[f];
                out[e].differs = {frame: f, path: d.path, sprite: state[t]?.name, what: kind, name: n && [...state[t][kind]].sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0))[n]?.[0], ...(opt.items && {tw: d.a, got: d.b})};
                if (!t) {
                    const count = (all, name) => all.filter(s => s.name === name).length;
                    out[e].differs.sprites = [...new Set([...want[f], ...state].map(s => s.name))].map(name => [name, count(want[f], name), count(state, name)]).filter(([, a, b]) => a !== b).slice(0, 8);
                }
                out[e].differs.all = differences(want[f], first.states[f]);
                if (e === 'native' && engines.includes('int')) out[e].differs.scripts = scriptsOf(id, out[e].differs.sprites?.[0]?.[0] ?? state[t]?.name);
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
