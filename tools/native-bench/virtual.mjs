// Plays a project in made-up time, with input at given frames, in the four ways that are compared here:
//   official      scratch-vm's interpreter, which is what scratch.mit.edu runs
//   turbowarp     the same VM with TurboWarp's compiler
//   browserEngine the engine's wasm in V8 with its real JavaScript host: FastWarp in the browser, less the drawing
//   native        FastWarp Native (`fastwarp-run play`)
// The time is that of engine/tools/ref/page.js: it stands still within a pass over the scripts, moves 1 ms from pass to
// pass, and a frame lasts 1/29.7 s. `still` stops the made-up time and lets
// FastWarp Native go by the real one: for projects that do not look at the time, in the code that they really run in.
// A spec is {project, frames, seed, trace, actions, ...}, as crates/rw-native-engine/src/play.rs
// explains; the answer is {state, trace}: what every sprite and clone holds, and how long the list `trace` was after each frame.
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {officialTrig, link, VM} from './fuzz-engines.mjs';
import {loadProjectData} from '../../engine/web/host/loader.js';
import HostAudio from '../../engine/web/host/audio.js';
import createFallbackRenderer from '../../engine/web/host/fallback-renderer.js';
import {TargetOffset} from '../../engine/web/host/targets.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const EFFECTS = ['color', 'fisheye', 'whirl', 'pixelate', 'mosaic', 'brightness', 'ghost'];

/** Runs `body` with the clock, the random numbers and setTimeout of page.js in place of the real ones. */
async function inMadeUpTime (seed, body) {
    const real = {Date, perf: performance.now, random: Math.random, setTimeout: globalThis.setTimeout};
    const clock = {t: 1e6, looks: 0, stepping: false, timers: []};
    clock.pass = () => { clock.t += 1; clock.looks = 0; };
    clock.now = () => Math.floor(1.7e12 + (++clock.looks > 100000 ? (clock.t += 1 / 128) : clock.t));
    // Engines end a frame early where nothing more can happen in it; what comes between two frames sees the same time.
    clock.endFrame = () => { clock.t = Math.max(clock.t, clock.start + 26); };
    clock.nextFrame = async (more = () => {}) => {
        clock.start = clock.t = Math.floor(clock.t / 1000 * 29.7 + 1.0001) * 1000 / 29.7;
        const now = clock.now(), over = clock.timers.filter(timer => timer.end <= now);
        clock.timers = clock.timers.filter(timer => timer.end > now);
        for (const {f} of over) f();
        more();
        await settle();
    };
    // Another sequence while loading: scratch-vm makes the ids of sprites and clones from it, and two could be the same.
    let s = seed + 1e9;
    clock.reseed = () => { s = seed; };
    Math.random = () => (s = s * 16807 % 2147483647) / 2147483647;
    globalThis.Date = class extends real.Date {
        constructor (...parts) { super(...(parts.length ? parts : [clock.now()])); }
        static now () { return clock.now(); }
    };
    performance.now = () => clock.now() - 1.7e12;
    // Blocks such as "say for 2 seconds" wait with it. In whole milliseconds, as Date.now counts, which the engines use.
    globalThis.setTimeout = (f, ms, ...rest) => (clock.stepping ? -clock.timers.push({f: () => f(...rest), end: clock.now() + (ms || 0)}) : real.setTimeout(f, ms, ...rest));
    try {
        return await body(clock);
    } finally {
        globalThis.Date = real.Date; performance.now = real.perf; Math.random = real.random; globalThis.setTimeout = real.setTimeout;
    }
}
/** Lets promises go on, as they do between two frames. */
const settle = async () => { for (let i = 0; i < 12; i++) await null; };

/** The same project for all: scratch-vm and the engines take a folder's project.json or the project itself. */
const jsonOf = project => (typeof project === 'string' ? fs.readFileSync(fs.statSync(project).isDirectory() ? path.join(project, 'project.json') : project, 'utf8') : JSON.stringify(link(structuredClone(project))));

// A renderer that draws nothing. Without one scratch-vm never asks for a redraw, which is what ends a frame.
function blindRenderer () {
    let ids = 0;
    const box = {left: -10, right: 10, top: 10, bottom: -10, width: 20, height: 20};
    const known = {
        useHighQualityRender: false,
        getNativeSize: () => [480, 360],
        getFencedPositionOfDrawable: (id, position) => position,
        getBounds: () => box, getBoundsForBubble: () => box,
        getSkinSize: () => [20, 20], getCurrentSkinSize: () => [20, 20], getSkinRotationCenter: () => [10, 10],
        drawableTouching: () => false, isTouchingDrawables: () => false, isTouchingColor: () => false,
        pick: () => -1, getDrawableOrder: () => 0, setDrawableOrder: () => 0
    };
    const nothing = () => {}, create = () => ids++;
    return new Proxy(known, {get: (o, name) => (name in o ? o[name] : typeof name === 'string' && /^create/.test(name) ? create : nothing)});
}

// TurboWarp took out the end of lists at 200,000 items: scratch-vm's src/blocks/scratch3_data.js.
function officialLists (rt) {
    const LIMIT = 200000, primitives = rt._primitives, {data_addtolist: add, data_insertatlist: insert} = primitives;
    const items = (args, util) => util.target.lookupOrCreateList(args.LIST.id, args.LIST.name).value;
    primitives.data_addtolist = (args, util) => { if (items(args, util).length < LIMIT) add(args, util); };
    primitives.data_insertatlist = (args, util) => {
        const list = items(args, util), full = list.length >= LIMIT;
        if (full && (args.INDEX === 'last' || Number(args.INDEX) > LIMIT)) return;
        insert(args, util);
        if (list.length > LIMIT) list.pop();
    };
}

// The interpreter's "switch backdrop and wait" lets the scripts that it starts take the place of its own in the shared
// `util`, looks for the list of them in the wrong frame and throws, which ends that frame for all scripts. The next frame
// goes on as if nothing had happened. Broadcasts put `util` back (BlockUtility.startHats); so does this.
function mendBackdropWait (rt) {
    const mended = rt._primitives.looks_switchbackdroptoandwait;
    rt._primitives.looks_switchbackdroptoandwait = (args, util) => {
        const {thread, sequencer} = util, start = rt.startHats;
        rt.startHats = (...hat) => { const started = start.apply(rt, hat); util.thread = thread; util.sequencer = sequencer; return started; };
        try { return mended(args, util); } finally { delete rt.startHats; }
    };
}

/** scratch-audio's SoundBank without its sound: when what is played ends. */
class SilentBank {
    constructor (sounds, clock) {
        this.sounds = sounds;
        this.clock = clock;
        this.playing = new Map();
        sounds.forEach((sound, i) => { sound.soundId = i; });
    }
    rate (target) { return 2 ** ((target.soundEffects?.pitch ?? 0) / 120); }
    playSound (target, id) {
        this.end(id);
        const {sampleCount, rate} = this.sounds[id], player = {target, rate: this.rate(target), done: null};
        player.until = this.clock.now() + sampleCount / rate * 1000 / player.rate;
        this.playing.set(id, player);
        return new Promise(done => { player.done = done; });
    }
    end (id) { this.playing.get(id)?.done(); this.playing.delete(id); }
    stop (target, id) { if (this.playing.get(id)?.target === target) this.end(id); }
    stopAllSounds (target) { for (const [id, player] of this.playing) if (player.target === target) this.end(id); }
    setEffects (target) {
        const now = this.clock.now(), rate = this.rate(target);
        for (const player of this.playing.values()) if (player.target === target) { player.until = now + (player.until - now) * player.rate / rate; player.rate = rate; }
    }
    ring () { for (const [id, player] of this.playing) if (player.until <= this.clock.now()) this.end(id); }
}

async function scratchVm (spec, compiled) {
    globalThis.document ??= {hidden: false};
    const {seed = 1, actions = [], trace = null} = spec;
    return inMadeUpTime(seed, async clock => {
        const vm = new VM(), rt = vm.runtime;
        const errors = [];
        vm.setCompilerOptions({enabled: compiled});
        vm.on('COMPILE_ERROR', (t, e) => errors.push(String(e)));
        if (!compiled) { officialTrig(vm); officialLists(rt); mendBackdropWait(rt); }
        vm.attachRenderer(blindRenderer());
        await vm.loadProject(jsonOf(spec.project));
        rt.currentStepTime = 1000 / (rt.frameLoop.framerate || 30);
        const banks = rt.targets.map(t => (t.sprite.soundBank = new SilentBank(t.sprite.sounds, clock)));
        if (spec.turbo) vm.setTurboMode(true);
        const {timer} = rt.sequencer, elapsed = timer.timeElapsed.bind(timer), start = timer.start.bind(timer);
        let passes = 0;
        timer.start = () => { passes = 0; start(); };
        // Where time stands still a frame goes on until nothing happens any more; those that do not get there
        // in 300 passes are not for this.
        const now = () => JSON.stringify([rt.targets.map(t => Object.values(t.variables).map(x => (x.type === 'list' ? x.value.length : x.value))), rt.threads.map(t => [t.stack, t.status, t.stackFrames.map(f => [f.executionContext?.loopCounter, f.executionContext?.index])])]);
        timer.timeElapsed = () => {
            if (!spec.still) { clock.pass(); return elapsed(); }
            if (++passes < 300) return 0;
            const before = now();
            if (passes === 300) return void (timer.before = before) ?? 0;
            if (timer.before !== before) throw new Error('too many turns');
            return Infinity;
        };
        if (spec.turns) { // more than anyone wants to wait for
            const {sequencer} = rt, step = sequencer.stepThread;
            let turns = 0;
            sequencer.stepThread = thread => { if (++turns > spec.turns) throw new Error('too many turns'); step.call(sequencer, thread); };
        }
        clock.reseed();
        vm.greenFlag();
        const list = () => rt.targets.flatMap(t => Object.values(t.variables)).find(v => v.type === 'list' && v.name === trace);
        const lengths = [];
        for (let frame = 0; frame < spec.frames; frame++) {
            for (const a of actions) {
                if ((a.at ?? 0) !== frame) continue;
                if ('key' in a) vm.postIOData('keyboard', {key: a.key, isDown: a.down !== false});
                else if ('mouse' in a) vm.postIOData('mouse', {x: a.mouse[0] + 240, y: 180 - a.mouse[1], isDown: a.down, canvasWidth: 480, canvasHeight: 360});
                else if ('answer' in a) rt.emit('ANSWER', a.answer);
                else if ('broadcast' in a) rt.startHats('event_whenbroadcastreceived', {BROADCAST_OPTION: a.broadcast});
                else if (a.flag) vm.greenFlag();
                else if (a.stop) vm.stopAll();
            }
            await clock.nextFrame(() => banks.forEach(bank => bank.ring()));
            clock.stepping = true;
            rt._step();
            clock.stepping = false;
            clock.endFrame();
            await settle();
            if (trace) lengths.push(list().value.length);
        }
        const state = rt.targets.map(t => ({
            name: t.getName(), clone: !t.isOriginal, x: t.x, y: t.y, direction: t.direction, size: t.size,
            costume: t.currentCostume, visible: t.visible, effects: EFFECTS.map(k => t.effects[k]),
            vars: Object.values(t.variables).filter(v => v.type === '').map(v => [v.name, v.value]),
            lists: Object.values(t.variables).filter(v => v.type === 'list').map(v => [v.name, [...v.value]])
        }));
        vm.quit?.();
        return {state, trace: lengths, errors};
    });
}

export const official = spec => scratchVm(spec, false);
export const turbowarp = spec => scratchVm(spec, true);

let wasm = null;
export async function browserEngine (spec) {
    wasm ??= Object.fromEntries(['rt', 'bwc'].map(name => [name, new Uint8Array(fs.readFileSync(`${root}engine/dist/${name}.wasm`))]));
    const {seed = 1, actions = [], trace = null} = spec;
    return inMadeUpTime(seed, async clock => {
        const {runtime} = await loadProjectData({
            projectBytes: new TextEncoder().encode(jsonOf(spec.project)), 
            assetBytes: async name => (/\.wav$/.test(name) ? new Uint8Array(8) : null),
            rtBytes: wasm.rt, bwcBytes: wasm.bwc, renderer: {...createFallbackRenderer(null), pick: () => -1},
            audio: new HostAudio({headless: true, now: clock.now}), monitors: null,
            env: {now: clock.now, perfNow: clock.now, random: () => Math.random(), username: () => ''}
        });
        runtime.listLimit = spec.listLimit !== false; // as FastWarp Native and Scratch have it
        runtime.updateFrameIO();
        if (spec.turbo) runtime.turboMode = true;
        const {timer} = runtime.scheduler;
        const elapsed = timer.timeElapsed.bind(timer);
        let passes = 0;
        timer.timeElapsed = () => { if (!spec.still) clock.pass(); return spec.still && ++passes % 300 === 0 ? Infinity : elapsed(); };
        clock.reseed();
        runtime.greenFlag();
        const lengths = [], stage = runtime.targets.find(t => (t.info.lists || []).some(l => l.name === trace));
        for (let frame = 0; frame < spec.frames; frame++) {
            for (const a of actions) {
                if ((a.at ?? 0) !== frame) continue;
                if ('key' in a) runtime.input.key(a.key, a.down !== false);
                else if ('mouse' in a) runtime.input.mouseCanvas(a.mouse[0] + 240, 180 - a.mouse[1], a.down, 480, 360);
                else if ('answer' in a) runtime.submitAnswer(a.answer);
                else if ('broadcast' in a) runtime.startHats('broadcast', a.broadcast);
                else if (a.flag) runtime.greenFlag();
                else if (a.stop) runtime.stopAll();
            }
            await clock.nextFrame();
            runtime.step();
            clock.endFrame();
            await settle();
            if (stage) lengths.push(stage.listLength(stage.info.lists.find(l => l.name === trace)));
        }
        const state = runtime.targets.map(t => ({
            name: t.name, clone: !t.isOriginal, x: t.x, y: t.y, direction: t.direction, size: t.size,
            costume: t.costumeIndex, visible: t.visible, effects: EFFECTS.map((_, i) => t.f64(TargetOffset.effects + (i * 8))),
            vars: (t.info.variables || []).map(v => [v.name, t.readVariable(v)]),
            lists: (t.info.lists || []).map(v => [v.name, t.readListItems(v, 0, t.listLength(v))])
        }));
        return {state, trace: lengths, errors: runtime.errors.map(String)};
    });
}

const target = root + 'crates/rw-native-engine/target/';
export const binary = () => process.env.FASTWARP_RUN ?? [target + 'release/fastwarp-run', target + 'fast/fastwarp-run'].filter(f => fs.existsSync(f)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];

const f64 = new Float64Array(1), bits = new BigUint64Array(f64.buffer);
const decode = v => {
    if (Array.isArray(v)) return v.map(decode);
    if (v === null || typeof v !== 'object') return v;
    if ('n' in v && Object.keys(v).length === 1) { bits[0] = BigInt('0x' + v.n); return f64[0]; }
    if ('u' in v && Object.keys(v).length === 1) return String.fromCharCode(...v.u);
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, decode(x)]));
};

// One process plays them all: starting it takes longer than most projects.
let runner = null;
function startRunner () {
    const bin = binary();
    if (!bin) throw new Error('no fastwarp-run: build crates/rw-native-engine or set FASTWARP_RUN');
    const child = spawn(bin, ['--math', math, '--engine', root + 'engine/dist', 'play'], {stdio: ['pipe', 'pipe', 'pipe']});
    const waiting = [];
    let errors = '';
    child.stderr.setEncoding('utf8').on('data', text => { errors = (errors + text).slice(-2000); });
    child.stdin.on('error', () => {});
    createInterface({input: child.stdout}).on('line', line => waiting.shift()?.(line));
    child.on('close', (code, signal) => {
        if (runner?.child === child) runner = null;
        for (const done of waiting.splice(0)) done(new Error(`${signal ?? `status ${code}`}: ${errors.trim().split('\n').slice(0, 3).join(' | ')}`));
    });
    child.unref(); // it ends when its input does
    for (const stream of [child.stdin, child.stdout, child.stderr]) stream.unref();
    return {child, waiting};
}
// Each version of V8 has a Math of its own.
const v8 = parseFloat(process.versions.v8), math = process.env.FASTWARP_MATH ?? (v8 >= 15.2 ? 'chrome' : v8 >= 13 ? 'node24' : 'legacy');
/** Throws when the project cannot be played or the runner dies of it. */
export async function native (spec) {
    runner ??= startRunner();
    const {child, waiting} = runner;
    const project = typeof spec.project === 'string' ? path.resolve(spec.project) : link(structuredClone(spec.project));
    child.ref();
    child.stdout.ref();
    const line = await new Promise(done => { waiting.push(done); child.stdin.write(JSON.stringify({...spec, project}) + '\n'); });
    child.unref();
    child.stdout.unref();
    if (line instanceof Error) throw line;
    const {failed, ...answer} = JSON.parse(line);
    if (failed) throw new Error(failed);
    return {...answer, state: decode(answer.state)};
}

// A text that is exactly how a number prints is not told apart from the number, here as in stateDiff of
// engine/tools/conform/state.mjs, nor is -0 from 0.
const plain = v => (typeof v === 'string' && v !== 'NaN' && String(Number(v)) === v ? Number(v) : v);
const same = (a, b) => { a = plain(a); b = plain(b); return Object.is(a, b) || (a === 0 && b === 0); };
const brief = v => { const s = JSON.stringify(v, (k, x) => (typeof x === 'number' && !Number.isFinite(x) ? String(x) : x)) ?? 'nothing'; return s.length > 200 ? s.slice(0, 200) + '...' : s; };

/** The first difference as text, or null. Without `looks` only what scripts can store counts. */
export function difference (want, got, {ignored = () => false, looks = true} = {}) {
    if (got instanceof Error) return `failed: ${got.message.slice(0, 300)}`;
    const names = state => state.map(t => t.name + (t.clone ? '*' : ''));
    const [a, b] = [names(want.state), names(got.state)];
    for (const [i, t] of want.state.entries()) {
        const u = got.state[i];
        if (!u || a[i] !== b[i]) break;
        for (const kind of ['lists', 'vars']) {
            const others = new Map(u[kind]);
            for (const [name, value] of t[kind]) {
                if (ignored(name) || (kind === 'vars' && !others.has(name) && value === 0)) continue;
                const other = others.get(name);
                if (kind === 'vars') {
                    if (!same(value, other)) return `${a[i]}.${name}: ${brief(value)}, not ${brief(other)}`;
                    continue;
                }
                const n = Math.max(value.length, other?.length ?? 0);
                for (let k = 0; k < n; k++) {
                    if (k < value.length && k < (other?.length ?? 0) && same(value[k], other[k])) continue;
                    return `${a[i]}.${name}[${k}]: ${brief(value.slice(Math.max(0, k - 2), k + 6))}, not ${brief(other?.slice(Math.max(0, k - 2), k + 6))}`;
                }
            }
        }
        if (!looks) continue;
        for (const k of ['x', 'y', 'direction', 'size', 'costume', 'visible']) if (k in t && !same(t[k], u[k])) return `${a[i]} ${k}: ${brief(t[k])}, not ${brief(u[k])}`;
        for (const k of t.effects ? EFFECTS.keys() : []) if (!same(t.effects[k], u.effects[k])) return `${a[i]} ${EFFECTS[k]}: ${t.effects[k]}, not ${u.effects[k]}`;
    }
    if (a.join() !== b.join()) return `sprites: ${brief(a)}, not ${brief(b)}`;
    const frame = (want.trace ?? []).findIndex((n, i) => n !== got.trace[i]);
    if (frame >= 0) return `trace after frame ${frame}: ${brief(want.trace)}, not ${brief(got.trace)}`;
    return got.errors?.length ? `errors: ${got.errors.join(' | ').slice(0, 300)}` : null;
}
