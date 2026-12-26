import {STATUS_RUNNING, STATUS_YIELD_TICK} from '../../web/host/scheduler.js';
import {Input} from '../../web/host/input.js';
import Interpolator from '../../web/host/interpolate.js';
import {clearHoles, coverPixels, moveBox} from '../../web/render/cover.js';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {makeRuntime} from './fakes.js';
import {createOracle} from './oracle.js';
import createHostImports from '../../web/host/imports.js';
import createFallbackRenderer from '../../web/host/fallback-renderer.js';
import {compileProject, warmProject} from '../../web/host/loader.js';
import {wasmExports, warmRuntimeExports} from '../../web/host/precompile.js';
import {TargetOffset, LEGACY_PEN_MARK} from '../../web/host/targets.js';
import {ProjectBuilder, S} from '../projects/builder.mjs';

// A clean frame skips target scans and missing edge hats. Both can change on the next step.
{
    const {runtime, renderer, targets} = makeRuntime({scriptSpecs: [], behaviors: {}});
    renderer.stale = false;
    const hats = [];
    runtime.startHats = hat => hats.push(hat);
    runtime.step();
    const sprite = targets[1], word = sprite.dirtyWord;
    let reads = 0;
    Object.defineProperty(sprite, 'dirtyWord', {get () { reads++; return word; }});
    runtime.step();
    assert.equal(reads, 0);
    assert.deepEqual(hats, []);
    assert.equal(renderer.drawLog.length, 1);
    runtime.scriptsByHat.set('greater', []);
    runtime.scriptsByHat.set('touching', []);
    const {i32} = runtime.values;
    i32[(sprite.ptr + TargetOffset.visible) >>> 2] = 0;
    i32[word] = i32[(runtime.cmdPtr >>> 2) + 11] = 1;
    runtime.step();
    assert.deepEqual(hats, ['touching', 'greater']);
    assert.equal(renderer.drawLog.length, 2);
    assert.equal(i32[word], 0);
}

function* hostProgram (thread, runtime, script, log) {
    const waitThreads = function* (threads) {
        while (true) {
            const anyRunning = threads.some(other => runtime.threads.indexOf(other) !== -1);
            if (!anyRunning) return;
            const allWaiting = threads.every(other => runtime.scheduler.isWaitingThread(other));
            yield allWaiting ? 'tick' : 'yield';
        }
    };
    for (const action of script.actions || []) {
        switch (action.op) {
        case 'log':
            log.push(action.text);
            break;
        case 'step':
            log.push(`${thread.target.name}:${script.id}`);
            break;
        case 'yield':
            yield 'yield';
            break;
        case 'yieldTick':
            yield 'tick';
            break;
        case 'broadcast':
            runtime.startHats('broadcast', action.message);
            break;
        case 'broadcastWait':
            yield* waitThreads(runtime.startHats('broadcast', action.message));
            break;
        case 'volumeWait': {
            // sound_setvolumeto with misc limits: Promise.resolve() in scratch-vm, settling in the
            // microtasks before the next frame. The host shape is a one-tick frame promise.
            const h = runtime.allocateHandle({sleepUntil: -Infinity});
            while (runtime.handleBusy(h) !== 0) yield 'tick';
            break;
        }
        case 'stopOthers':
            runtime.stopForTarget(thread.target, thread);
            break;
        case 'stopAll':
            runtime.stopAll();
            return;
        case 'clone': {
            const source = action.name && action.name !== '_myself_' ? runtime.getSpriteTargetByName(action.name) : thread.target;
            if (source) source.makeClone();
            runtime.requestRedraw();
            break;
        }
        case 'deleteClone':
            if (!thread.target.isOriginal) {
                runtime.disposeTarget(thread.target, thread);
                return;
            }
            break;
        case 'redraw':
            runtime.requestRedraw();
            break;
        case 'foreverRedraw':
            while (true) {
                log.push(`${thread.target.name}:${script.id}`);
                runtime.requestRedraw();
                yield 'yield';
            }
            break;
        // The way compiled code asks: straight into memory, past the host.
        case 'foreverRedrawWord':
            while (true) {
                log.push(`${thread.target.name}:${script.id}`);
                new DataView(runtime.values.memory.buffer).setInt32(runtime.ioPtr + 20, 1, true);
                yield 'yield';
            }
            break;
        default:
            throw new Error(`unknown host op ${action.op}`);
        }
    }
}

function behaviorFor (script, log) {
    const generations = new Map();
    return context => {
        // Frames are used again by later threads, and come back cleared.
        let generator = context.state && generations.get(context.framePtr);
        if (!generator) {
            context.setState(1);
            generator = hostProgram(context.thread, context.runtime, script, log);
            generations.set(context.framePtr, generator);
        }
        const result = generator.next();
        if (result.done) {
            generations.delete(context.framePtr);
            return 0;
        }
        return result.value === 'tick' ? 2 : 1;
    };
}

function createHost (scenario, log, pass) {
    const names = scenario.targets.map(t => t.name);
    const layers = scenario.targets.map(t => t.layer ?? 0);
    const indexOf = new Map(names.map((name, index) => [name, index]));
    const behaviors = {};
    const scriptSpecs = scenario.scripts.map((script, index) => {
        script.index = index;
        script.id = script.id || `s${index}`;
        behaviors[script.id] = behaviorFor(script, log);
        return {
            target: indexOf.get(script.target),
            hat: script.hat,
            arg: script.arg,
            behavior: script.id
        };
    });
    const harness = makeRuntime({
        scriptSpecs,
        behaviors,
        targetCount: names.length,
        targetNames: names,
        layers,
        env: scenario.env || {},
        pass
    });
    return harness;
}

// Both ways of running a pass: thread by thread from here, and all of it in generated code.
function compareScenario (name, scenario, commands) {
    for (const pass of [false, true]) compareWith(name, scenario, commands, pass);
    console.log(`ok - ${name}`);
}

function compareWith (name, scenario, commands, pass) {
    const oracleLog = [], hostLog = [];
    const oracle = createOracle(scenario, oracleLog);
    const host = createHost(scenario, hostLog, pass);
    try {
        oracle.greenFlag();
        host.runtime.greenFlag();
        for (const command of commands) {
            if (command.key) {
                oracle.key(command.key);
                host.runtime.input.key(command.key === 'space' ? ' ' : command.key, true);
            }
            if (command.broadcast) {
                oracle.broadcast(command.broadcast);
                host.runtime.startHats('broadcast', command.broadcast);
            }
            oracle.step();
            host.runtime.step();
            assert.deepEqual(host.runtime.errors, [], name);
            assert.deepEqual(hostLog, oracleLog, `${name}: divergence after ${JSON.stringify(command)}`);
            assert.equal(host.runtime.threads.length, oracle.runtime.threads.length, `${name}: thread count after ${JSON.stringify(command)}`);
        }
    } finally {
        oracle.finish();
    }
}

const T = [
    {name: 'Stage', stage: true, layer: 0},
    {name: 'A', layer: 1},
    {name: 'B', layer: 2}
];

compareScenario('green flag target order', {
    targets: T,
    scripts: [
        {target: 'A', hat: 'flag', id: 'a', actions: [{op: 'step'}]},
        {target: 'B', hat: 'flag', id: 'b', actions: [{op: 'step'}]}
    ]
}, [{}]);

compareScenario('yield interleaving within one tick', {
    targets: T,
    scripts: [
        {target: 'A', hat: 'flag', id: 'a', actions: [{op: 'step'}, {op: 'yield'}, {op: 'log', text: 'a-resume'}]},
        {target: 'B', hat: 'flag', id: 'b', actions: [{op: 'step'}]}
    ]
}, [{}]);

compareScenario('broadcast starts a thread during the current pass', {
    targets: T,
    scripts: [
        {target: 'A', hat: 'flag', id: 'send', actions: [{op: 'step'}, {op: 'broadcast', message: 'go'}, {op: 'log', text: 'send-done'}]},
        {target: 'B', hat: 'broadcast', arg: 'go', id: 'recv', actions: [{op: 'step'}]}
    ]
}, [{}]);

compareScenario('broadcast and wait with tick-waiting receiver', {
    targets: T,
    scripts: [
        {target: 'A', hat: 'flag', id: 'send', actions: [{op: 'step'}, {op: 'broadcastWait', message: 'go'}, {op: 'log', text: 'wait-done'}]},
        {target: 'B', hat: 'broadcast', arg: 'go', id: 'recv', actions: [{op: 'step'}, {op: 'yieldTick'}, {op: 'log', text: 'recv-done'}]}
    ]
}, [{}, {}]);

compareScenario('broadcast restarts an existing receiver in place', {
    targets: T,
    scripts: [
        {target: 'B', hat: 'broadcast', arg: 'go', id: 'recv', actions: [{op: 'step'}, {op: 'yield'}, {op: 'log', text: 'recv-end'}]}
    ]
}, [{broadcast: 'go'}, {broadcast: 'go'}, {}]);

compareScenario('key hats do not restart while running', {
    targets: T,
    scripts: [
        {target: 'A', hat: 'key', arg: 'space', id: 'keyed', actions: [{op: 'step'}, {op: 'yield'}, {op: 'log', text: 'key-end'}]}
    ]
}, [{key: 'space'}, {key: 'space'}, {}]);

compareScenario('clone starts clone hats during the current pass', {
    targets: T,
    scripts: [
        {target: 'A', hat: 'flag', id: 'maker', actions: [{op: 'step'}, {op: 'clone'}, {op: 'yield'}, {op: 'log', text: 'maker-end'}]},
        {target: 'A', hat: 'clone', id: 'born', actions: [{op: 'step'}]}
    ]
}, [{}, {}]);

compareScenario('stop other scripts in sprite', {
    targets: T,
    scripts: [
        {target: 'A', hat: 'flag', id: 'killer', actions: [{op: 'step'}, {op: 'stopOthers'}, {op: 'log', text: 'killer-end'}]},
        {target: 'A', hat: 'flag', id: 'victim', actions: [{op: 'step'}, {op: 'yield'}, {op: 'log', text: 'victim-end'}]}
    ]
}, [{}]);

compareScenario('stop all', {
    targets: T,
    scripts: [
        {target: 'A', hat: 'flag', id: 'stopper', actions: [{op: 'step'}, {op: 'stopAll'}]},
        {target: 'B', hat: 'flag', id: 'other', actions: [{op: 'step'}, {op: 'yield'}, {op: 'log', text: 'other-end'}]}
    ]
}, [{}]);

compareScenario('redraw stops the inner sequencer loop', {
    targets: T,
    scripts: [
        {target: 'A', hat: 'flag', id: 'loop', actions: [{op: 'foreverRedraw'}]}
    ]
}, [{}, {}]);

compareScenario('a redraw asked for by compiled code stops it too', {
    targets: T,
    scripts: [
        {target: 'A', hat: 'flag', id: 'loop', actions: [{op: 'foreverRedrawWord'}]}
    ]
}, [{}, {}]);

compareScenario('broadcast matches names regardless of case', {
    targets: T,
    scripts: [
        {target: 'A', hat: 'flag', id: 'send', actions: [{op: 'step'}, {op: 'broadcast', message: 'MiXeD'}, {op: 'log', text: 'sent'}]},
        {target: 'B', hat: 'broadcast', arg: 'mixed', id: 'recv', actions: [{op: 'step'}, {op: 'log', text: 'received'}]}
    ]
}, [{}, {broadcast: 'MIXED'}, {}]);

compareScenario('restart keeps every receiver in its place', {
    targets: T,
    scripts: [
        {target: 'B', hat: 'broadcast', arg: 'go', id: 'r1', actions: [{op: 'step'}, {op: 'yield'}, {op: 'log', text: 'r1-end'}]},
        {target: 'A', hat: 'broadcast', arg: 'go', id: 'r2', actions: [{op: 'step'}, {op: 'yield'}, {op: 'log', text: 'r2-end'}]}
    ]
}, [{broadcast: 'go'}, {broadcast: 'go'}, {}, {}]);

compareScenario('stop others leaves other sprites running', {
    targets: T,
    scripts: [
        {target: 'A', hat: 'flag', id: 'killer', actions: [{op: 'step'}, {op: 'yield'}, {op: 'stopOthers'}, {op: 'log', text: 'killer-end'}]},
        {target: 'A', hat: 'flag', id: 'victim', actions: [{op: 'step'}, {op: 'yield'}, {op: 'log', text: 'victim-end'}]},
        {target: 'B', hat: 'flag', id: 'other', actions: [{op: 'step'}, {op: 'yield'}, {op: 'yield'}, {op: 'log', text: 'other-end'}]}
    ]
}, [{}, {}, {}]);

compareScenario('a broadcast receiver that stops all ends the pass', {
    targets: T,
    scripts: [
        {target: 'A', hat: 'flag', id: 'sender', actions: [{op: 'step'}, {op: 'broadcast', message: 'stop'}, {op: 'log', text: 'sender-after'}]},
        {target: 'B', hat: 'broadcast', arg: 'stop', id: 'stopper', actions: [{op: 'step'}, {op: 'stopAll'}]}
    ]
}, [{}, {}]);

compareScenario('clone hats of one sprite start in script order', {
    targets: T,
    scripts: [
        {target: 'A', hat: 'flag', id: 'maker', actions: [{op: 'step'}, {op: 'clone'}, {op: 'clone'}, {op: 'yield'}, {op: 'log', text: 'maker-end'}]},
        {target: 'A', hat: 'clone', id: 'c1', actions: [{op: 'step'}, {op: 'yield'}, {op: 'log', text: 'c1-end'}]},
        {target: 'A', hat: 'clone', id: 'c2', actions: [{op: 'step'}, {op: 'log', text: 'c2-end'}]}
    ]
}, [{}, {}, {}]);

compareScenario('broadcast and wait resumes after a receiver that ends at once', {
    targets: T,
    scripts: [
        {target: 'A', hat: 'flag', id: 'waiter', actions: [{op: 'step'}, {op: 'broadcastWait', message: 'go'}, {op: 'log', text: 'waiter-after'}]},
        {target: 'B', hat: 'broadcast', arg: 'go', id: 'quick', actions: [{op: 'step'}, {op: 'log', text: 'quick-end'}]}
    ]
}, [{}]);

compareScenario('repeated broadcasts reuse thread slots in step order', {
    targets: T,
    scripts: [
        {target: 'B', hat: 'broadcast', arg: 'tick', id: 'tick', actions: [{op: 'step'}, {op: 'yield'}, {op: 'log', text: 'tick-end'}]},
        {target: 'A', hat: 'flag', id: 'driver', actions: [{op: 'log', text: 'driver-start'}]}
    ]
}, Array.from({length: 12}, (_, i) => (i % 2 ? {broadcast: 'tick'} : {})));

// Random programs of the same steps, against scratch-vm's own order.
{
    let seed = 20261224;
    const random = n => (seed = Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x9e3779b9 | 0, ((seed ^ (seed >>> 13)) >>> 0) % n);
    const messages = ['m0', 'm1', 'm2', 'm3'];
    const rounds = Number(process.env.SCHEDULER_ROUNDS || 4000);
    for (let round = 0; round < rounds; round++) {
        const scripts = [];
        const count = 3 + random(6);
        for (let index = 0; index < count; index++) {
            // A message only sends later ones, so that no program sends forever within a pass.
            const kind = random(8), level = kind < 3 ? -1 : kind === 3 ? 3 : random(messages.length);
            const actions = [{op: 'step'}];
            for (let k = 1 + random(4); k > 0; k--) {
                const choice = random(16), later = level + 1 + random(Math.max(1, messages.length - level - 1));
                if (choice < 4) actions.push({op: 'yield'});
                else if (choice < 6) actions.push({op: 'yieldTick'});
                else if (choice < 11 && later < messages.length) actions.push({op: choice < 8 ? 'broadcast' : 'broadcastWait', message: messages[later]});
                else if (choice === 11) actions.push({op: 'stopOthers'});
                else if (choice === 12 && kind !== 3) actions.push({op: 'clone'});
                else if (choice === 13) actions.push({op: 'deleteClone'});
                else if (choice === 14) actions.push({op: 'redraw'});
                else if (choice === 15 && !random(4)) actions.push({op: 'stopAll'});
                actions.push({op: 'step'});
            }
            const target = ['A', 'B'][random(2)];
            scripts.push(kind < 3 ? {target, hat: 'flag', actions} : kind === 3 ? {target, hat: 'clone', actions} :
                {target, hat: 'broadcast', arg: messages[level], actions});
        }
        const commands = Array.from({length: 8}, () => (random(3) ? {} : {broadcast: messages[random(messages.length)]}));
        const program = {targets: T, scripts};
        for (const pass of [false, true]) {
            try {
                compareWith(`random program ${round}`, program, commands, pass);
            } catch (error) {
                console.log(JSON.stringify({pass, scripts, commands}));
                throw error;
            }
        }
    }
    console.log(`ok - ${rounds} random programs run in scratch-vm's order`);
}

// One script that fails does not take the others' turn, nor come back.
{
    const log = [];
    const names = ['a', 'bad', 'c'];
    const {runtime} = makeRuntime({
        pass: true,
        targetCount: 2,
        scriptSpecs: names.map(name => ({target: 1, hat: 'flag', behavior: name})),
        behaviors: Object.fromEntries(names.map(name => [name, ({runtime: host}) => {
            log.push(name);
            if (name === 'bad') throw new Error('bad');
            host.requestRedraw();
            return 1;
        }]))
    });
    runtime.greenFlag();
    runtime.step();
    runtime.step();
    assert.deepEqual(log, ['a', 'bad', 'c', 'a', 'c']);
    assert.equal(runtime.errors.length, 1);
    console.log('ok - a failing script ends alone');
}

// Cells near a see-through pixel hide nothing, also where a cell is smaller than a pixel's surroundings.
for (const [w, h] of [[256, 19], [19, 256], [256, 256], [16, 16]]) {
    for (const [x, y] of [[w >> 1, h >> 1], [0, 0], [w - 1, h - 1], [w >> 2, h >> 1]]) {
        const data = new Uint32Array(w * h).fill(0xffffffff), opaque = new Uint8Array(256).fill(1);
        data[(y * w) + x] = 0;
        clearHoles(opaque, data, w, h);
        for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) {
            const px = x + dx, py = y + dy;
            if (px < 0 || py < 0 || px >= w || py >= h) continue;
            assert.equal(opaque[(Math.floor(py * 16 / h) * 16) + Math.floor(px * 16 / w)], 0, `hole at ${x},${y} of ${w}x${h}`);
        }
    }
}
console.log('ok - holes in costumes');

// The cell masks of cover.js must find exactly what the per-pixel loops did.
{
    const CELLS = 16, MARGIN = 2;
    const cell = (value, size) => Math.max(0, Math.min(CELLS - 1, Math.floor(value * CELLS / size)));
    const referenceClear = (opaque, data, w, h) => {
        const edge = MARGIN + 1;
        for (let y = 0; y < h; y++) {
            const y0 = cell(y - edge, h) * CELLS, y1 = cell(y + 1 + edge, h) * CELLS;
            for (let x = 0; x < w; x++) {
                if (data[(y * w) + x] >>> 24 === 255) continue;
                const x0 = cell(x - edge, w), x1 = cell(x + 1 + edge, w);
                for (let row = y0; row <= y1; row += CELLS) for (let c = x0; c <= x1; c++) opaque[row + c] = 0;
            }
        }
    };
    const referencePixels = (data, w, h) => {
        const filled = new Uint8Array(CELLS * CELLS);
        let left = w, right = -1, top = h, bottom = -1, strongest = 0;
        const cellLeft = new Uint8Array(w), cellRight = new Uint8Array(w);
        for (let x = 0; x < w; x++) { cellLeft[x] = cell(x - MARGIN, w); cellRight[x] = cell(x + 1 + MARGIN, w); }
        for (let y = 0; y < h; y++) {
            const y0 = cell(y - MARGIN, h) * CELLS, y1 = cell(y + 1 + MARGIN, h) * CELLS, row = y * w;
            let some = false;
            for (let x = 0; x < w; x++) {
                const pixel = data[row + x];
                if (pixel >>> 24 === 0) continue;
                if (pixel >>> 24 > strongest >>> 24) strongest = pixel;
                if (x < left) left = x;
                if (x > right) right = x;
                some = true;
                for (let r = y0; r <= y1; r += CELLS) for (let c = cellLeft[x]; c <= cellRight[x]; c++) filled[r + c] = 1;
            }
            if (some) { if (y < top) top = y; bottom = y; }
        }
        const opaque = new Uint8Array(CELLS * CELLS);
        if (strongest >>> 24 === 255 && w >= CELLS && h >= CELLS) { opaque.fill(1); referenceClear(opaque, data, w, h); }
        let color = null;
        if (strongest >>> 24 >= 200) {
            const r = strongest & 255, g = (strongest >>> 8) & 255, b = (strongest >>> 16) & 255;
            color = [r / 255, g / 255, b / 255];
            for (let i = 0; i < data.length; i++) {
                const pixel = data[i];
                if (pixel === strongest || pixel >>> 24 === 0) continue;
                const off = Math.max(Math.abs((pixel & 255) - r), Math.abs(((pixel >>> 8) & 255) - g), Math.abs(((pixel >>> 16) & 255) - b));
                if (off * (pixel >>> 24) > 510) { color = null; break; }
            }
        }
        return {left, right, top, bottom, filled, color, opaque};
    };
    let seed = 0x12345678;
    const random = () => (seed = ((seed * 1664525) + 1013904223) >>> 0) / 0x100000000;
    for (const [w, h] of [[1, 1], [3, 7], [16, 16], [19, 31], [64, 48], [256, 19], [19, 256], [96, 64]]) {
        for (let mode = 0; mode < 4; mode++) {
            const data = new Uint32Array(w * h);
            const base = 0x7f336699;
            for (let i = 0; i < data.length; i++) {
                const r = random();
                if (mode === 0) data[i] = r < 0.7 ? 0 : (r < 0.85 ? base : 0xff120000 | ((i & 255) << 16));
                else if (mode === 1) data[i] = r < 0.3 ? 0 : base;
                else if (mode === 2) data[i] = r < 0.05 ? 0 : 0xff000000 | (i * 2654435761 >>> 8 & 0xffffff);
                else data[i] = (r * 0x100000000) >>> 0;
                if (mode === 0 && r < 0.4) data[i] = 0xffffffff;
            }
            const got = coverPixels(data, w, h), want = referencePixels(data, w, h);
            assert.equal(got.left, want.left, `left ${w}x${h} mode ${mode}`);
            assert.equal(got.right, want.right, `right ${w}x${h} mode ${mode}`);
            assert.equal(got.top, want.top, `top ${w}x${h} mode ${mode}`);
            assert.equal(got.bottom, want.bottom, `bottom ${w}x${h} mode ${mode}`);
            assert.deepEqual(got.filled, want.filled, `filled ${w}x${h} mode ${mode}`);
            assert.deepEqual(got.color, want.color, `color ${w}x${h} mode ${mode}`);
            assert.deepEqual(got.opaque, want.opaque, `opaque ${w}x${h} mode ${mode}`);
            const a = new Uint8Array(CELLS * CELLS).fill(1), b = new Uint8Array(CELLS * CELLS).fill(1);
            referenceClear(a, data, w, h);
            clearHoles(b, data, w, h);
            assert.deepEqual(b, a, `clearHoles ${w}x${h} mode ${mode}`);
        }
    }
    console.log('ok - cover cell masks');
}

// Fitting the visible box of a rotated or fisheye-distorted costume stays as close as before.
{
    const referenceMoveBox = (box, fisheye, whirled) => {
        if (!box.length) return box;
        const [left, top, right, bottom] = box;
        let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, far = 0, gap = 0, lastX = 0, lastY = 0;
        const steps = 24;
        for (let i = 0; i <= steps * 4; i++) {
            const side = Math.min(3, Math.floor(i / steps)), t = (i / steps) - side;
            let x = side === 0 ? left + ((right - left) * t) : side === 1 ? right : side === 2 ? right - ((right - left) * t) : left;
            let y = side === 0 ? top : side === 1 ? top + ((bottom - top) * t) : side === 2 ? bottom : bottom - ((bottom - top) * t);
            x = (x * 2) - 1; y = (y * 2) - 1;
            const length = Math.hypot(x, y);
            if (fisheye !== 1 && length > 0 && length < 1) {
                const k = Math.pow(length, (1 / fisheye) - 1);
                x *= k; y *= k;
            }
            far = Math.max(far, Math.hypot(x, y));
            if (i) gap = Math.max(gap, Math.hypot(x - lastX, y - lastY));
            lastX = x; lastY = y;
            x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
        }
        if (whirled) {
            x0 = Math.min(x0, -far); x1 = Math.max(x1, far); y0 = Math.min(y0, -far); y1 = Math.max(y1, far);
        }
        const slack = 0.01 + (gap / 2);
        const place = v => Math.max(0, Math.min(1, (v + 1) / 2));
        return [place(x0 - slack), place(y0 - slack), place(x1 + slack), place(y1 + slack)];
    };
    // Where a place of the costume shows
    const moved = (x, y, fisheye) => {
        const length = Math.hypot(x, y), k = length > 0 && length < 1 ? Math.pow(length, (1 / fisheye) - 1) : 1;
        return [((x * k) + 1) / 2, ((y * k) + 1) / 2];
    };
    for (const fisheye of [0.25, 0.5, 0.9, 1, 1.1, 2, 8]) for (const whirled of [false, true]) {
        assert.deepEqual(moveBox([], fisheye, whirled), []);
        for (const box of [[0, 0, 1, 1], [0.1, 0.2, 0.9, 0.8], [0.4, 0.05, 0.6, 0.95], [0.25, 0.25, 0.7, 0.7], [0.6, 0.55, 0.9, 0.7], [0, 0.1, 0.2, 0.3]]) {
            const got = moveBox(box, fisheye, whirled), loose = referenceMoveBox(box, fisheye, whirled), what = `moveBox ${box} fisheye ${fisheye} whirled ${whirled}`;
            assert.ok(got[0] > loose[0] - 1e-9 && got[1] > loose[1] - 1e-9 && got[2] < loose[2] + 1e-9 && got[3] < loose[3] + 1e-9, `${what} is wider than walking along its edge`);
            for (let i = 0; i <= 40; i++) for (let j = 0; j <= 40; j++) {
                const at = moved((box[0] + ((box[2] - box[0]) * i / 40)) * 2 - 1, (box[1] + ((box[3] - box[1]) * j / 40)) * 2 - 1, fisheye);
                for (let k = 0; k < 2; k++) assert.ok(Math.max(0, at[k]) >= got[k] - 1e-9 && Math.min(1, at[k]) <= got[k + 2] + 1e-9, `${what} leaves out ${at}`);
            }
        }
    }
    console.log('ok - moveBox');
}

// Interpolation: pictures on the way, nothing left behind in the project's numbers, no work at rest.
{
    const buffer = new ArrayBuffer(4096), f64 = new Float64Array(buffer), i32 = new Int32Array(buffer);
    const at = offset => (512 + offset) >> 3, seen = [];
    const target = {ptr: 512, isStage: false, approximateBounds: () => ({left: 0, right: 10, bottom: 0, top: 10})};
    const set = (x, y, direction, size, ghost) => [x, y, direction, size].forEach((v, i) => { f64[at(0) + i] = v; }) || (f64[at(40) + 6] = ghost);
    const get = () => [...f64.subarray(at(0), at(0) + 4), f64[at(40) + 6]];
    const renderer = {stale: false, penChanged: false, hq: true, late: false, isBehind () { return this.late; }, drawFrame () { seen.push(get()); }};
    const runtime = {values: {f64, i32, refresh () {}}, targets: [target], renderer, targetPointersBackToFront: () => [512]};
    const it = new Interpolator(runtime), step = (...to) => { it.remember(); set(...to); it.compare(); };
    i32[(512 + 100) >> 2] = 1;
    set(0, 0, 90, 100, 0);
    step(10, 20, 90, 150, 20);
    assert.equal(it.draw(0.5), true);
    assert.deepEqual(seen.pop(), [5, 10, 90, 125, 10]);
    assert.deepEqual(get(), [10, 20, 90, 150, 20]);
    assert.equal(it.draw(1), true);
    assert.deepEqual(seen.pop(), [10, 20, 90, 150, 20]);
    assert.equal(it.draw(1), false, 'arrived');
    step(10, 20, 90, 150, 20);
    assert.equal(it.draw(0.5), false, 'at rest');
    step(200, 20, 90, 150, 20);
    assert.equal(it.draw(0.5), false, 'a jump is drawn by the step that asks for it');
    step(204, 20, 90, 150, 20);
    it.draw(0.5);
    seen.length = 0;
    step(204, 20, 90, 150, 20);
    assert.equal(it.draw(0.1), true, 'the end of a movement that was cut short');
    assert.deepEqual(seen.pop(), [204, 20, 90, 150, 20]);
    step(208, 20, 90, 150, 20);
    f64[at(0)] = -50;
    it.draw(0.5);
    assert.equal(f64[at(0)], -50, 'moved by somebody else between steps');
    step(-46, 20, 90, 150, 20);
    renderer.late = true;
    assert.equal(it.draw(0.5), false, 'the GPU is late');
    renderer.late = false;
    assert.equal(it.draw(1), true);
    console.log('ok - interpolation');
}

// The list limit option reaches the engine and follows live option changes.
{
    const {runtime} = makeRuntime({scriptSpecs: [], behaviors: {}});
    const word = () => new Uint32Array(runtime.memory.buffer)[(runtime.ioPtr + 104) >> 2];
    assert.equal(runtime.listLimit, false, 'web engine starts without the list limit');
    assert.equal(word(), 0xffffffff, 'no limit by default');
    runtime.listLimit = true;
    runtime.updateFrameIO();
    assert.equal(word(), 200000, 'enabling the list limit reaches the engine');
    runtime.miscLimits = false;
    runtime.updateFrameIO();
    assert.equal(word(), 200000, 'miscLimits is independent of the list limit');
    runtime.miscLimits = true;
    runtime.updateFrameIO();
    assert.equal(word(), 200000, 'turning the other limits back on keeps it');
    runtime.listLimit = false;
    runtime.updateFrameIO();
    assert.equal(word(), 0xffffffff, 'turning the list limit off removes it live');
    runtime.listLimit = true;
    runtime.updateFrameIO();
    runtime.miscLimits = false;
    runtime.updateFrameIO();
    assert.equal(word(), 200000, 'the list limit stays on with miscLimits false');
    console.log('ok - list limit option');
}

// Host import and clone regressions.
{
    const {runtime} = makeRuntime({scriptSpecs: [], behaviors: {}, targetCount: 2});
    const h = createHostImports(runtime);
    assert.equal(1 / h.tan(360), Infinity, 'tan reduces the angle modulo 360 before calling Math.tan');
    assert.ok(Object.is(h.tan(-360), -0));
    assert.equal(h.tan(90), Infinity);
    assert.equal(h.tan(-90), -Infinity);
    assert.ok(Number.isNaN(h.tan(-Infinity)));

    const sprite = runtime.getSpriteTargetByName('Sprite1');
    sprite.setVolume(37);
    const clone = sprite.makeClone();
    assert.equal(clone.volume, 100, 'clones start at volume 100');
    clone.setVolume(90);
    assert.equal(sprite.volume, 37, 'a clone volume change does not affect the parent');

    // Sound names compare with === before parseInt, so the number 2 skips the name "2".
    sprite.getSounds = () => [{name: 'a'}, {name: 'b'}, {name: '2'}];
    const played = [];
    runtime.audio = {
        play (target, spriteIndex, index) { played.push(index); return {finished: () => true}; },
        updateTarget () {}, stopTarget () {}, stopAll () {}, clearEffects () {}
    };
    const hSound = createHostImports(runtime);
    hSound.sound(sprite.ptr, runtime.values.jsToBits(2), 0);
    hSound.sound(sprite.ptr, runtime.values.allocateString('2'), 0);
    hSound.sound(sprite.ptr, runtime.values.allocateString(' 2'), 0);
    hSound.sound(sprite.ptr, runtime.values.allocateString('0x3'), 0);
    assert.deepEqual(played, [1, 2, 1, 2], 'sound menu lookup keeps the value type for ===');

    // Extensions: counter, undefined reporter, dynamic pen params, legacy pen shade.
    const ext = runtime.extensions;
    ext.run(sprite.ptr, 12, 0n, 0n);
    ext.run(sprite.ptr, 12, 0n, 0n);
    ext.run(sprite.ptr, 12, 0n, 0n);
    assert.equal(runtime.values.bitsToJS(ext.value(sprite.ptr, 40, 0n, 0n)), 3);
    ext.run(sprite.ptr, 13, 0n, 0n);
    assert.equal(runtime.values.bitsToJS(ext.value(sprite.ptr, 40, 0n, 0n)), 0);

    const paramCalls = [];
    runtime.rt.rt_pen_param = (...args) => paramCalls.push(['set', ...args]);
    runtime.rt.rt_pen_param_change = (...args) => paramCalls.push(['change', ...args]);
    ext.run(sprite.ptr, 14, runtime.values.allocateString('brightness'), runtime.values.jsToBits(40));
    ext.run(sprite.ptr, 15, runtime.values.allocateString('COLOR'), runtime.values.jsToBits(5));
    ext.run(sprite.ptr, 15, runtime.values.allocateString('color'), runtime.values.jsToBits(5));
    assert.deepEqual(paramCalls, [
        ['set', sprite.ptr, 2, 40],
        ['change', sprite.ptr, 0, 5]
    ]);
    // A pending "set pen color to" RGB is consumed as shade = max(r,g,b)/255*100/2.
    runtime.values.writeU32(sprite.ptr + TargetOffset.penSet, (LEGACY_PEN_MARK << 24) | 0x800000);
    ext.run(sprite.ptr, 7, 0n, runtime.values.jsToBits(0));
    assert.ok(Math.abs(ext.state(sprite).shade - (128 / 255 * 100 / 2)) < 1e-12);
    assert.equal(runtime.values.readU32(sprite.ptr + TargetOffset.penSet), 0, 'consuming clears the mark');

    // The debugger's blocks: to the console, which a loop cannot flood, or to env.log.
    const lines = [], real = {log: console.log, warn: console.warn, error: console.error};
    for (const level of Object.keys(real)) console[level] = (...args) => lines.push([level, ...args]);
    try {
        ext.run(sprite.ptr, 48, runtime.values.allocateString('%c hi'), 0n);
        ext.run(sprite.ptr, 49, runtime.values.jsToBits(1.5), 0n);
        ext.run(sprite.ptr, 50, runtime.values.jsToBits(true), 0n);
        runtime.step();
        assert.deepEqual(lines, [['log', '%c hi'], ['warn', '1.5'], ['error', 'true']]);
        for (let frame = 0; frame < 2; frame++) {
            lines.length = 0;
            for (let i = 0; i < 1000; i++) ext.run(sprite.ptr, 48, runtime.values.jsToBits(i), 0n);
            runtime.step();
            assert.equal(lines.length, 101, 'a frame prints 100 lines and a note');
            assert.deepEqual(lines[99], ['log', '99']);
            assert.deepEqual(lines[100], ['warn', '[FastWarp] 900 more lines in this frame']);
        }
        lines.length = 0;
        const taken = [];
        runtime.env.log = (level, value, target) => taken.push([level, value, target.name]);
        for (let i = 0; i < 1000; i++) ext.run(sprite.ptr, 49, runtime.values.jsToBits(i), 0n);
        runtime.step();
        assert.equal(lines.length, 0);
        assert.equal(taken.length, 1000);
        assert.deepEqual(taken[999], ['warn', 999, 'Sprite1']);
    } finally {
        Object.assign(console, real);
    }
}

// Small compiled projects exercising the fixed compiler/runtime behaviours.
const compiledWasm = name => readFileSync(new URL(`../../dist/${name}.wasm`, import.meta.url));
async function compileBuilt (builder, {renderer = null, audio = null, edit = null, clock = null, env = {}, spell = text => text, rtImportsExtra = {}} = {}) {
    const json = builder.json();
    if (edit) edit(json);
    let t = 1000000;
    return (await compileProject({
        projectBytes: Buffer.from(spell(JSON.stringify(json))),
        rtBytes: compiledWasm('rt'),
        bwcBytes: compiledWasm('bwc'),
        renderer,
        audio,
        env: {now: clock || (() => ++t), random: () => 0.5, ...env},
        rtImportsExtra
    })).runtime;
}
function readBuiltVar (runtime, name) {
    for (const target of runtime.targets) {
        if (target.isStage || target.name !== 'tester') continue;
        for (const entry of target.info.variables || []) {
            if (entry.name === name) return runtime.values.readValue(target.variableAddress(entry));
        }
    }
    throw new Error(`missing variable ${name}`);
}
function readBuiltList (runtime, name) {
    return builtList(builtTarget(runtime), name);
}
function builtList (target, name) {
    const entry = (target.info.lists || []).find(list => list.name === name);
    if (!entry) throw new Error(`missing list ${name}`);
    return target.readListItems(entry);
}
function builtTarget (runtime, name = 'tester') {
    return runtime.targets.find(target => !target.isStage && target.name === name);
}
function stepBuilt (runtime, count = 1) {
    for (let i = 0; i < count; i++) runtime.step();
}
function topHat (builder, opcode, {inputs = {}, fields = {}, x = 300, y = 40} = {}) {
    const id = builder.block(opcode, {topLevel: true, x, y, fields});
    for (const [key, value] of Object.entries(inputs)) builder.blocks[id].inputs[key] = builder.input(value);
    return id;
}
function attachBody (builder, hat, body) {
    const first = builder.chain(body);
    if (first) {
        builder.blocks[hat].next = first;
        builder.blocks[first].parent = hat;
    }
}
// Calls of the debugger's blocks print without a pause, unless the sprite defines them. The lines of each frame are TurboWarp's.
function debuggerProject (own = false) {
    const b = new ProjectBuilder('debugger');
    const code = name => ({proccode: `\u200b\u200b${name}\u200b\u200b${name === 'breakpoint' ? '' : ' %s'}`, argumentids: name === 'breakpoint' ? [] : ['arg0'], warp: false});
    const print = (name, value) => b.callProc(code(name), [value]);
    const n = () => b.variableExpr('n'), text = (...parts) => parts.reduce((x, y) => b.expr('operator_join', {STRING1: x, STRING2: y}));
    if (own) {
        const mine = b.procedure('\u200b\u200blog\u200b\u200b', [['content', 's']], [b.setVar('mine', b.argExpr('content'))]);
        b.flag([b.callProc(mine, [S('own')]), print('warn', S('w'))]);
        return b;
    }
    // Variables are kept in locals here; what is printed and what is left afterwards must not depend on it.
    const warp = b.procedure('count', [['by', 's']], [
        b.setVar('n', 0),
        b.stmt('control_repeat', {TIMES: 3, SUBSTACK: b.chain([b.changeVar('n', b.argExpr('by')), print('log', text(S('n '), n()))])}),
        b.stmt('control_if', {CONDITION: b.expr('operator_gt', {OPERAND1: n(), OPERAND2: 5}), SUBSTACK: b.chain([print('error', n()), b.changeVar('n', 1)])}),
        print('log', b.argExpr('by'))
    ], {warp: true});
    const bare = print('log', S('nothing'));
    b.blocks[bare].inputs = {};
    b.flag([print('log', S('a')), print('warn', b.expr('operator_add', {NUM1: 1, NUM2: 1})), print('breakpoint'), b.callProc(warp, [2]), b.setVar('after', n()),
        bare, print('log', S('1.0')), print('error', b.expr('operator_equals', {OPERAND1: 1, OPERAND2: 1})), print('gone', S('x')), b.stmt('control_wait', {DURATION: 0}), print('log', S('next'))]);
    b.flag([b.stmt('control_repeat', {TIMES: 2, SUBSTACK: print('log', S('turn'))}), print('log', S('done'))]);
    return b;
}
await (async () => {
    const spellings = [text => text, text => text.replace(/\u200b/g, '\\u200B')];
    for (const spell of spellings) {
        const seen = [], frames = [];
        const runtime = await compileBuilt(debuggerProject(), {spell, env: {log: (level, value) => seen.push(`${level} ${value}`)}});
        assert.equal(runtime.info.logs, true);
        assert.deepEqual(runtime.info.unsupported, []);
        runtime.greenFlag();
        for (let i = 0; i < 2; i++) { runtime.step(); frames.push(seen.splice(0)); }
        assert.deepEqual(frames, [
            ['log a', 'warn 2', 'log n 2', 'log n 4', 'log n 6', 'error 6', 'log 2', 'log ', 'log 1.0', 'error true', 'log turn'],
            ['log next', 'log turn', 'log done']
        ]);
        assert.equal(readBuiltVar(runtime, 'after'), 7);
    }
    const seen = [], runtime = await compileBuilt(debuggerProject(true), {env: {log: (level, value) => seen.push(`${level} ${value}`)}});
    runtime.greenFlag();
    runtime.step();
    assert.equal(readBuiltVar(runtime, 'mine'), 'own');
    assert.deepEqual(seen, ['warn w']);
    const quiet = await compileBuilt((() => { const b = new ProjectBuilder('quiet'); b.flag([b.setVar('n', 1)]); return b; })());
    assert.equal(quiet.info.logs, undefined);
})();
console.log('ok - the debugger\'s blocks print');

// Threads that wait for variables are left alone until one is written. Random projects have to go the
// same way as when every thread runs in every pass.
await (async () => {
    let seed = Number(process.env.WAIT_SEED || 991);
    const random = n => (seed = Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x9e3779b9 | 0, ((seed ^ (seed >>> 13)) >>> 0) % n);
    const rounds = Number(process.env.WAIT_ROUNDS || 150);
    let skipped = 0;
    for (let round = 0; round < rounds; round++) {
        const b = new ProjectBuilder(`waits${round}`);
        const names = ['a', 'b', 'c', 'own'], messages = ['m0', 'm1', 'm2'];
        const V = name => b.variableExpr(name);
        const condition = depth => {
            const kind = random(depth ? 7 : 5), name = names[random(4)];
            if (kind < 3) return b.expr('operator_equals', {OPERAND1: V(name), OPERAND2: random(3)});
            if (kind === 3) return b.expr('operator_lt', {OPERAND1: V(name), OPERAND2: V(names[random(4)])});
            if (kind === 4) return b.expr('operator_gt', {OPERAND1: b.expr('operator_add', {NUM1: V(name), NUM2: 1}), OPERAND2: random(4)});
            if (kind === 5) return b.expr('operator_not', {OPERAND: condition(0)});
            return b.expr(random(2) ? 'operator_and' : 'operator_or', {OPERAND1: condition(0), OPERAND2: condition(0)});
        };
        let mark = 0;
        const log = () => b.addList('log', b.expr('operator_join', {STRING1: S(`${mark++}:`), STRING2: b.expr('operator_join', {STRING1: V('a'), STRING2: V('own')})}));
        const body = (depth, level) => {
            const out = [];
            for (let k = 1 + random(3); k > 0; k--) out.push(...statement(depth, level));
            return b.chain(out);
        };
        const statement = (depth, level) => {
            const kind = random(depth ? 18 : 10), name = names[random(4)];
            if (kind < 2) return [log()];
            if (kind < 4) return [b.setVar(name, random(3))];
            if (kind === 4) return [b.setVar(name, b.expr('operator_mod', {NUM1: b.expr('operator_add', {NUM1: V(names[random(4)]), NUM2: 1}), NUM2: 3}))];
            if (kind === 5) return [b.stmt('control_wait', {DURATION: random(2) ? 0 : 0.05})];
            if (kind === 6 && level < 2) return [b.stmt(random(2) ? 'event_broadcast' : 'event_broadcastandwait', {BROADCAST_INPUT: b.broadcast(messages[level + 1 + random(2 - level)])})];
            if (kind === 7) return [random(3) ? log() : b.stmt('control_create_clone_of', {CLONE_OPTION: S('_myself_')})];
            if (kind < 10) return [b.stmt('control_wait_until', {CONDITION: condition(1)}), log()];
            if (kind < 13) return [b.stmt('control_repeat_until', {CONDITION: condition(1), SUBSTACK: body(depth - 1, level)}), log()];
            if (kind < 16) return [b.stmt('control_if', {CONDITION: condition(1), SUBSTACK: body(depth - 1, level)})];
            return [b.stmt('control_repeat', {TIMES: 3, SUBSTACK: body(depth - 1, level)})];
        };
        const start = (hat, level, forever) => {
            const loop = forever ? [b.stmt('control_forever', {SUBSTACK: b.stmt('control_if', {CONDITION: condition(1), SUBSTACK: body(1, level)})})] : [];
            attachBody(b, hat, [...Array.from({length: 1 + random(3)}, () => statement(2, level)).flat(), ...loop]);
        };
        for (let k = 2 + random(4); k > 0; k--) start(topHat(b, 'event_whenflagclicked'), -1, random(2));
        messages.forEach((name, level) => {
            const [, , id] = b.broadcast(name);
            for (let k = 1 + random(2); k > 0; k--) start(topHat(b, 'event_whenbroadcastreceived', {fields: {BROADCAST_OPTION: [name, id]}}), level, !random(4));
        });
        attachBody(b, topHat(b, 'control_start_as_clone'), [b.setVar('own', random(3)), ...statement(1, 1), ...(random(2) ? [b.stmt('control_delete_this_clone')] : [])]);
        for (const name of names) b.variable(name);
        b.list('log');
        // Everything but "own" is shared by the clones.
        const edit = json => {
            const [stage, sprite] = json.targets;
            sprite.variables = structuredClone(sprite.variables);
            for (const id of Object.keys(sprite.variables)) if (id !== 'v_own') { stage.variables[id] = sprite.variables[id]; delete sprite.variables[id]; }
            stage.lists = sprite.lists;
            sprite.lists = {};
            for (const variable of [...Object.values(stage.variables), ...Object.values(sprite.variables)]) variable[1] = 0;
        };
        const runs = [];
        for (const every of [true, false]) {
            let now = 0;
            const runtime = await compileBuilt(b, {edit, clock: () => (now += 2)});
            runtime.config.maxClones = 12;
            if (every) runtime.projectExports = {...runtime.projectExports, threads: undefined};
            const shots = [];
            runtime.greenFlag();
            for (let frame = 0; frame < 12; frame++) {
                if (frame === 4) runtime.targets[0].writeVariable(runtime.targets[0].info.variables.find(v => v.name === 'b'), 2);
                if (frame === 7) runtime.startHats('broadcast', 'm0');
                runtime.step();
                const list = runtime.targets[0].info.lists[0];
                shots.push(`${runtime.targets[0].readListItems(list, 0, runtime.targets[0].listLength(list)).join(' ')} | ${runtime.threads.length}`);
                runtime.rt.rt_list_clear(runtime.targets[0].variableAddress(list));
            }
            assert.deepEqual(runtime.errors, []);
            runs.push(shots);
            if (!every) for (const thread of runtime.threads) if (runtime.values.readI32(thread.descPtr + 24)) skipped++;
        }
        assert.deepEqual(runs[1], runs[0], `random waits ${round}`);
    }
    assert.ok(skipped > rounds / 10, `only ${skipped} threads were left waiting`);
    console.log(`ok - ${rounds} random projects with waiting threads (${skipped} left waiting)`);
})();

await (async () => {
    // tan(360) is +0 and loud? is loudness > 10 (false without a microphone).
    {
        const b = new ProjectBuilder('tan_loud');
        const tan = b.expr('operator_mathop', {NUM: 360}, {OPERATOR: ['tan', null]});
        b.flag([
            b.setVar('out:tan_inverse', b.expr('operator_divide', {NUM1: 1, NUM2: tan})),
            b.setVar('out:loud', b.expr('sensing_loud'))
        ]);
        const runtime = await compileBuilt(b);
        runtime.greenFlag();
        stepBuilt(runtime, 1);
        assert.equal(readBuiltVar(runtime, 'out:tan_inverse'), Infinity);
        assert.equal(readBuiltVar(runtime, 'out:loud'), false);
    }

    // Legacy no-op reporters report undefined: joins, compares and arithmetic as in scratch-vm.
    {
        const b = new ProjectBuilder('legacy_reports');
        b.flag([
            b.setVar('out:join_x', b.expr('operator_join', {STRING1: b.expr('motion_xscroll'), STRING2: S('')})),
            b.setVar('out:join_y', b.expr('operator_join', {STRING1: b.expr('motion_yscroll'), STRING2: S('')})),
            b.setVar('out:join_user', b.expr('operator_join', {STRING1: b.expr('sensing_userid'), STRING2: S('')})),
            b.setVar('out:user_add', b.expr('operator_add', {NUM1: b.expr('sensing_userid'), NUM2: 1})),
            b.setVar('out:xscroll_eq', b.expr('operator_equals', {OPERAND1: b.expr('motion_xscroll'), OPERAND2: S('UNDEFINED')})),
            b.setVar('out:not_user', b.expr('operator_not', {OPERAND: b.expr('sensing_userid')})),
            b.setVar('out:not_literal', b.expr('operator_not', {OPERAND: S('undefined')})),
            b.setVar('out:literal_join', b.expr('operator_join', {STRING1: S('undefined'), STRING2: S('')}))
        ]);
        const runtime = await compileBuilt(b);
        runtime.greenFlag();
        stepBuilt(runtime, 1);
        assert.equal(readBuiltVar(runtime, 'out:join_x'), 'undefined');
        assert.equal(readBuiltVar(runtime, 'out:join_y'), 'undefined');
        assert.equal(readBuiltVar(runtime, 'out:join_user'), 'undefined');
        assert.equal(readBuiltVar(runtime, 'out:user_add'), 1);
        assert.equal(readBuiltVar(runtime, 'out:xscroll_eq'), true);
        assert.equal(readBuiltVar(runtime, 'out:not_user'), true);
        assert.equal(readBuiltVar(runtime, 'out:not_literal'), false, 'project text "undefined" is truthy');
        assert.equal(readBuiltVar(runtime, 'out:literal_join'), 'undefined');
    }

    // Counter blocks share one global value.
    {
        const b = new ProjectBuilder('counter');
        b.flag([
            b.stmt('control_clear_counter'),
            b.stmt('control_incr_counter'),
            b.stmt('control_incr_counter'),
            b.stmt('control_incr_counter'),
            b.setVar('out:counter', b.expr('control_get_counter')),
            b.stmt('control_clear_counter'),
            b.setVar('out:counter_cleared', b.expr('control_get_counter'))
        ]);
        const runtime = await compileBuilt(b);
        runtime.greenFlag();
        stepBuilt(runtime, 1);
        assert.equal(readBuiltVar(runtime, 'out:counter'), 3);
        assert.equal(readBuiltVar(runtime, 'out:counter_cleared'), 0);
    }

    // Unknown "when greater than" menus never fire; timer hats still do.
    {
        const b = new ProjectBuilder('greater_hats');
        const bogus = topHat(b, 'event_whengreaterthan', {
            inputs: {VALUE: -1000000000},
            fields: {WHENGREATERTHANMENU: ['evt_bogus', null]}
        });
        attachBody(b, bogus, [b.changeVar('out:bogus', 1)]);
        const timer = topHat(b, 'event_whengreaterthan', {
            inputs: {VALUE: -1},
            fields: {WHENGREATERTHANMENU: ['TIMER', null]}
        });
        attachBody(b, timer, [b.changeVar('out:timer', 1)]);
        const runtime = await compileBuilt(b);
        runtime.greenFlag();
        stepBuilt(runtime, 3);
        assert.equal(readBuiltVar(runtime, 'out:bogus'), 0);
        assert.equal(readBuiltVar(runtime, 'out:timer'), 1);
    }

    // "when touching edge" is an edge-activated hat per target.
    {
        const b = new ProjectBuilder('touching_edge_hat');
        const menu = b.block('sensing_touchingobjectmenu', {
            fields: {TOUCHINGOBJECTMENU: ['_edge_', null]},
            shadow: true
        });
        const hat = topHat(b, 'event_whentouchingobject', {inputs: {TOUCHINGOBJECTMENU: menu}});
        attachBody(b, hat, [b.changeVar('out:edge', 1)]);
        const renderer = createFallbackRenderer(null, {});
        renderer.touchingEdge = (memory, ptr) => new DataView(memory.buffer).getFloat64(ptr, true) > 200;
        const runtime = await compileBuilt(b, {renderer});
        const target = builtTarget(runtime);
        const setX = x => {
            runtime.values.writeF64(target.ptr, x);
            runtime.values.writeI32(target.ptr + 196, 1);
        };
        runtime.greenFlag();
        stepBuilt(runtime, 1);
        assert.equal(readBuiltVar(runtime, 'out:edge'), 0);
        setX(230); stepBuilt(runtime, 1);
        assert.equal(readBuiltVar(runtime, 'out:edge'), 1);
        stepBuilt(runtime, 1);
        assert.equal(readBuiltVar(runtime, 'out:edge'), 1);
        setX(0); stepBuilt(runtime, 1);
        assert.equal(readBuiltVar(runtime, 'out:edge'), 1);
        setX(230); stepBuilt(runtime, 1);
        assert.equal(readBuiltVar(runtime, 'out:edge'), 2);
    }

    // A glide in a warp custom block busy-waits for real time without running other scripts.
    {
        const b = new ProjectBuilder('warp_glide');
        const go = b.broadcast('go');
        const receiver = topHat(b, 'event_whenbroadcastreceived', {
            fields: {BROADCAST_OPTION: [go[1], go[2]]}
        });
        attachBody(b, receiver, [b.setVar('ran', 1)]);
        b.variable('out:t0', 0);
        b.variable('out:t1', 0);
        b.variable('out:saw', -1);
        b.variable('out:elapsed', 0);
        const warp = b.procedure('warpGlide', [], [
            b.stmt('event_broadcast', {BROADCAST_INPUT: go}),
            b.setVar('out:t0', b.expr('sensing_dayssince2000')),
            b.stmt('motion_glidesecstoxy', {SECS: 0.1, X: 40, Y: 0}),
            b.setVar('out:t1', b.expr('sensing_dayssince2000')),
            b.setVar('out:saw', b.variableExpr('ran'))
        ], {warp: true, y: 200});
        b.flag([
            b.setVar('ran', 0),
            b.callProc(warp, []),
            b.setVar('out:elapsed', b.expr('operator_multiply', {
                NUM1: b.expr('operator_subtract', {NUM1: b.variableExpr('out:t1'), NUM2: b.variableExpr('out:t0')}),
                NUM2: 86400
            }))
        ]);
        const runtime = await compileBuilt(b);
        runtime.greenFlag();
        stepBuilt(runtime, 1);
        assert.equal(readBuiltVar(runtime, 'out:saw'), 0);
        assert.ok(readBuiltVar(runtime, 'out:elapsed') >= 0.09, `elapsed ${readBuiltVar(runtime, 'out:elapsed')}`);
        const target = builtTarget(runtime);
        assert.equal(target.x, 40);
        assert.equal(target.y, 0);
    }

    // A warp block that cannot end by its own work is left after 500 ms, once per step, and goes on in the next one.
    {
        const n = b => b.variableExpr('n');
        const is = (b, name, value) => b.expr('operator_equals', {OPERAND1: b.variableExpr(name), OPERAND2: value});
        const loops = {
            forever: b => b.stmt('control_forever', {SUBSTACK: b.changeVar('n', 1)}),
            'forever with a way out that nobody opens': b => b.stmt('control_forever', {SUBSTACK: b.chain([
                b.stmt('control_if', {CONDITION: is(b, 'go', 2), SUBSTACK: b.stmt('control_stop', {}, {STOP_OPTION: ['this script', null]})}), b.changeVar('n', 1)])}),
            'repeat until another script answers': b => b.stmt('control_repeat_until', {CONDITION: is(b, 'go', 1), SUBSTACK: b.changeVar('n', 1)}),
            'while another script does not answer': b => b.stmt('control_while', {CONDITION: b.expr('operator_not', {OPERAND: is(b, 'go', 1)}), SUBSTACK: b.changeVar('n', 1)})
        };
        for (const [name, loop] of Object.entries(loops)) {
            const b = new ProjectBuilder('warp_leaves');
            for (const v of ['n', 'go', 'done', 'turns']) b.variable(v, 0);
            const inner = b.procedure('inner', [], [loop(b)], {warp: true});
            const outer = b.procedure('outer', [], [b.callProc(inner, []), b.setVar('done', n(b))], {warp: true, y: 300});
            b.flag([b.callProc(outer, [])]);
            b.flag([b.stmt('control_forever', {SUBSTACK: b.chain([b.changeVar('turns', 1), b.stmt('motion_movesteps', {STEPS: 1})])})]);
            let t = 1000000, asked = 0;
            const runtime = await compileBuilt(b, {clock: () => { asked++; return ++t; }});
            runtime.greenFlag();
            stepBuilt(runtime);
            const first = readBuiltVar(runtime, 'n'), took = t - 1000000;
            assert.equal(readBuiltVar(runtime, 'turns'), 1, `${name}: the other script runs in the same pass`);
            assert.equal(readBuiltVar(runtime, 'done'), 0, name);
            assert.ok(took > 500 && took < 540, `${name}: left after ${took} ms`);
            assert.ok(first > 128 * 400, `${name}: the clock is not read in every round (${first})`);
            stepBuilt(runtime);
            assert.equal(readBuiltVar(runtime, 'turns'), 2, name);
            assert.ok(readBuiltVar(runtime, 'n') > first * 1.9, `${name}: goes on with a fresh 500 ms`);
            if (/another/.test(name)) {
                const go = builtTarget(runtime).info.variables.find(v => v.name === 'go');
                const last = readBuiltVar(runtime, 'n');
                runtime.values.refresh();
                runtime.values.writeF64(builtTarget(runtime).variableAddress(go), 1);
                stepBuilt(runtime);
                assert.equal(readBuiltVar(runtime, 'done'), last, `${name}: goes on after the loop`);
            }
        }
    }

    // Such a loop keeps its variables to itself while it goes round. Whoever comes in between finds them as they are, and what he
    // leaves counts; and it goes on in the loop, and with the variables, that it was left in.
    {
        const add = (b, x, y) => b.expr('operator_add', {NUM1: x, NUM2: y});
        const times = (b, x, y) => b.expr('operator_multiply', {NUM1: x, NUM2: y});
        const until = (b, condition, ...body) => b.stmt('control_repeat_until', {CONDITION: condition, SUBSTACK: b.chain(body)});
        const is = (b, x, y) => b.expr('operator_equals', {OPERAND1: x, OPERAND2: y});
        const start = async (names, make) => {
            const b = new ProjectBuilder('warp_goes_on');
            for (const v of [...names, 'go', 'done']) b.variable(v, 0);
            const v = name => b.variableExpr(name);
            b.flag([b.callProc(b.procedure('all', [], [...make(b, v), b.setVar('done', 1)], {warp: true, y: 300}), [])]);
            let t = 1000000;
            const runtime = await compileBuilt(b, {clock: () => ++t});
            runtime.greenFlag();
            const step = () => { stepBuilt(runtime); return Object.fromEntries([...names, 'done'].map(name => [name, readBuiltVar(runtime, name)])); };
            const set = (name, value) => {
                runtime.values.refresh();
                runtime.values.writeF64(builtTarget(runtime).variableAddress(builtTarget(runtime).info.variables.find(x => x.name === name)), value);
            };
            return {runtime, step, set};
        };

        const other = await start(['n', 'rounds', 'seen', 'seenItem', 'seenRounds'], (b, v) => {
            b.list('l', [0]);
            b.flag([b.stmt('control_forever', {SUBSTACK: b.chain([
                b.setVar('seen', v('n')), b.setVar('seenItem', b.itemExpr('l', 1)), b.setVar('seenRounds', v('rounds')), b.setVar('n', 5), b.replaceList('l', 1, 7)])})]);
            return [until(b, is(b, v('go'), 1), b.changeVar('n', 1), b.changeVar('rounds', 1), b.replaceList('l', 1, add(b, b.itemExpr('l', 1), 2)))];
        });
        for (let k = 0, last = {n: 0, rounds: 0}, item = 0; k < 3; k++) {
            const now = other.step(), rounds = now.rounds - last.rounds;
            assert.ok(rounds > 1000);
            assert.deepEqual([now.seen, now.seenItem, now.seenRounds], [last.n, item, last.rounds], 'another script sees what the loop has done');
            assert.equal(now.n, 5 + rounds, 'the loop goes on with what another script has written');
            [last, item] = [now, 7 + rounds * 2];
        }

        const calls = await start(['n', 'm', 'a', 'bad', 'rounds'], (b, v) => {
            const bump = b.procedure('bump', [['by', 's']], [b.changeVar('n', b.argExpr('by')), b.setVar('m', times(b, v('n'), 2))], {warp: true, y: 600});
            const not = (x, y) => b.stmt('control_if', {CONDITION: b.expr('operator_not', {OPERAND: is(b, x, y)}), SUBSTACK: b.changeVar('bad', 1)});
            return [until(b, is(b, v('go'), 1), b.setVar('a', v('n')), b.callProc(bump, [3]), not(v('n'), add(b, v('a'), 3)), b.changeVar('n', 1),
                not(v('m'), add(b, times(b, v('a'), 2), 6)), b.changeVar('rounds', 1))];
        });
        for (let k = 0, last = 0; k < 3; k++) {
            const now = calls.step();
            assert.ok(now.rounds > last + 1000);
            assert.deepEqual([now.bad, now.n, now.m], [0, now.rounds * 4, now.rounds * 8 - 2], 'a block that the loop calls writes its variable');
            last = now.rounds;
        }

        // Neither of these can end by its own work.
        const nested = await start(['inner', 'outer', 'after', 'open'], (b, v) => [
            until(b, is(b, v('go'), 1), b.changeVar('outer', 1), until(b, is(b, v('open'), 1), b.changeVar('inner', 1)), b.changeVar('after', 1))]);
        const first = nested.step(), second = nested.step();
        assert.ok(first.inner > 1000 && second.inner > first.inner + 1000);
        assert.deepEqual([second.outer, second.after], [1, 0], 'goes on in the inner loop');
        nested.set('open', 1);
        const third = nested.step();
        assert.ok(third.outer > 1000);
        assert.deepEqual([third.inner, third.after], [second.inner, third.outer], 'then in the outer one');
        nested.set('open', 0);
        const fourth = nested.step();
        assert.ok(fourth.inner > third.inner + 1000);
        assert.deepEqual([fourth.outer, fourth.after, fourth.done], [third.outer + 1, third.after, 0], 'and in the inner one again');
        nested.set('open', 1);
        nested.set('go', 1);
        const end = nested.step();
        assert.deepEqual([end.outer, end.after, end.inner, end.done], [fourth.outer, fourth.outer, fourth.inner, 1], 'and comes to its end');
    }

    // So is one that waits for the time of day. The 500 ms are those of the whole turn, not of each block.
    for (const [name, holds, turns] of [['one of 700 ms', [700], 1], ['two of 300 ms', [300, 300], 1], ['one of 300 ms', [300], 0]]) {
        const b = new ProjectBuilder('warp_clock');
        for (const v of ['from', 'turns', 'saw']) b.variable(v, v === 'saw' ? -1 : 0);
        const days = () => b.expr('sensing_dayssince2000');
        const passed = () => b.expr('operator_multiply', {NUM1: b.expr('operator_subtract', {NUM1: days(), NUM2: b.variableExpr('from')}), NUM2: 86400000});
        const hold = b.procedure('hold', [['ms', 's']], [
            b.setVar('from', days()),
            b.stmt('control_repeat_until', {CONDITION: b.expr('operator_gt', {OPERAND1: passed(), OPERAND2: b.argExpr('ms')})})
        ], {warp: true});
        b.flag([...holds.map(ms => b.callProc(hold, [ms])), b.setVar('saw', b.variableExpr('turns'))]);
        b.flag([b.stmt('control_forever', {SUBSTACK: b.changeVar('turns', 1)})]);
        let t = 1000000;
        const runtime = await compileBuilt(b, {clock: () => ++t});
        runtime.greenFlag();
        stepBuilt(runtime, 3);
        assert.equal(readBuiltVar(runtime, 'saw'), turns, `a warp block that waits by the clock, ${name}`);
    }

    // The 500 ms of a warp block start again every time its thread runs, also when the last
    // warp block finished before the guard. The parked second script keeps the one-thread budget
    // away without running between the warp thread's turns and clearing the clock state itself.
    {
        const b = new ProjectBuilder('warp_reset_between_turns');
        for (const v of ['n', 'done', 'other', 'from']) b.variable(v, 0);
        const days = () => b.expr('sensing_dayssince2000');
        const passed = () => b.expr('operator_multiply', {NUM1: b.expr('operator_subtract', {NUM1: days(), NUM2: b.variableExpr('from')}), NUM2: 86400000});
        const hold = b.procedure('hold', [], [
            b.setVar('from', days()),
            b.stmt('control_repeat_until', {CONDITION: b.expr('operator_gt', {OPERAND1: passed(), OPERAND2: 20}), SUBSTACK: b.changeVar('n', 1)})
        ], {warp: true});
        b.flag([b.stmt('control_forever', {SUBSTACK: b.chain([b.callProc(hold, []), b.changeVar('done', 1)])})]);
        b.flag([b.stmt('control_wait_until', {CONDITION: b.expr('operator_gt', {OPERAND1: b.variableExpr('other'), OPERAND2: 0})})]);
        let t = 1000000;
        const runtime = await compileBuilt(b, {clock: () => ++t});
        runtime.scheduler.passLimit = 30;
        runtime.greenFlag();
        stepBuilt(runtime);
        assert.equal(readBuiltVar(runtime, 'done'), 30);
    }

    // Deleting at "random" moves the items, unlike "last": what is added next goes behind what is left.
    {
        const b = new ProjectBuilder('delete_random');
        b.list('seen');
        const fill = b.procedure('fill', [], [b.stmt('control_repeat', {TIMES: 30, SUBSTACK: b.chain([
            b.clearList('l'), ...['a', 'b', 'c'].map(x => b.addList('l', x)), b.deleteList('l', S('random')), b.addList('l', 'd'),
            b.addList('seen', b.expr('data_listcontents', {}, {LIST: b.list('l')}))])})], {warp: true});
        b.flag([b.callProc(fill, [])]);
        let n = 0;
        const runtime = await compileBuilt(b, {env: {random: () => (n += 0.37) % 1}});
        runtime.greenFlag();
        stepBuilt(runtime);
        assert.deepEqual([...new Set(readBuiltList(runtime, 'seen'))].sort(), ['abd', 'acd', 'bcd']);
    }

    // "broadcast and wait" in a warp block looks again and again without letting the receiver run, until 500 ms are over.
    {
        const b = new ProjectBuilder('warp_broadcast');
        const go = b.broadcast('go');
        for (const v of ['ran', 'after', 't0', 't1']) b.variable(v, 0);
        attachBody(b, topHat(b, 'event_whenbroadcastreceived', {fields: {BROADCAST_OPTION: [go[1], go[2]]}}), [b.setVar('ran', 1)]);
        const warp = b.procedure('ask', [], [
            b.setVar('t0', b.expr('sensing_dayssince2000')),
            b.stmt('event_broadcastandwait', {BROADCAST_INPUT: go}),
            b.setVar('t1', b.expr('sensing_dayssince2000')),
            b.setVar('after', b.variableExpr('ran'))
        ], {warp: true});
        b.flag([b.callProc(warp, [])]);
        const runtime = await compileBuilt(b);
        runtime.greenFlag();
        stepBuilt(runtime);
        assert.deepEqual(['ran', 'after'].map(v => readBuiltVar(runtime, v)), [1, 0]);
        stepBuilt(runtime);
        assert.equal(readBuiltVar(runtime, 'after'), 1);
        const ms = (readBuiltVar(runtime, 't1') - readBuiltVar(runtime, 't0')) * 86400000;
        assert.ok(ms > 499 && ms < 540, `took ${ms} ms`);
    }

    // "wait" reads the time the frame began at, as in Scratch, so inside a warp block it holds until the 500 ms guard.
    {
        const b = new ProjectBuilder('warp_wait');
        b.variable('after', 0);
        b.flag([b.callProc(b.procedure('nap', [], [b.stmt('control_wait', {DURATION: 0.05}), b.setVar('after', 1)], {warp: true}), [])]);
        let t = 1000000;
        const runtime = await compileBuilt(b, {clock: () => ++t});
        runtime.greenFlag();
        stepBuilt(runtime);
        assert.equal(readBuiltVar(runtime, 'after'), 0);
        assert.ok(t > 1000500 && t < 1000540, `held ${t - 1000000} ms`);
        stepBuilt(runtime);
        assert.equal(readBuiltVar(runtime, 'after'), 1);
    }

    // Where the clock stands still, waiting inside a warp block gives way at once and does not keep asking.
    {
        const b = new ProjectBuilder('warp_wait_frozen');
        b.variable('after', 0);
        b.flag([b.callProc(b.procedure('nap', [], [b.stmt('control_wait', {DURATION: 0.1}), b.setVar('after', 1)], {warp: true}), [])]);
        let t = 1000000, asked = 0;
        const runtime = await compileBuilt(b, {clock: () => (asked++, t)});
        runtime.scheduler.passLimit = 200;
        runtime.greenFlag();
        stepBuilt(runtime);
        asked = 0;
        t += 33;
        stepBuilt(runtime);
        assert.equal(readBuiltVar(runtime, 'after'), 0);
        assert.ok(asked < 1000, `asked ${asked} times`);
        t += 100;
        stepBuilt(runtime);
        assert.equal(readBuiltVar(runtime, 'after'), 1);
    }

    // A host whose clock stands still during a step (replays) gets out of the same blocks as well.
    {
        const b = new ProjectBuilder('warp_frozen_clock');
        const go = b.broadcast('go');
        for (const v of ['ran', 'after', 'n']) b.variable(v, 0);
        attachBody(b, topHat(b, 'event_whenbroadcastreceived', {fields: {BROADCAST_OPTION: [go[1], go[2]]}}), [b.setVar('ran', 1)]);
        const ask = b.procedure('ask', [], [b.stmt('event_broadcastandwait', {BROADCAST_INPUT: go}), b.setVar('after', 1),
            b.stmt('control_forever', {SUBSTACK: b.changeVar('n', 1)})], {warp: true});
        b.flag([b.callProc(ask, [])]);
        let t = 1000000, looks = 0;
        const runtime = await compileBuilt(b, {clock: () => t});
        runtime.scheduler.timer = {start() { looks = 0; }, time: () => 0, timeElapsed: () => (looks++ ? Infinity : 0)}; // one pass per step
        runtime.greenFlag();
        stepBuilt(runtime);
        assert.deepEqual(['ran', 'after'].map(v => readBuiltVar(runtime, v)), [1, 0]);
        t += 33;
        stepBuilt(runtime);
        assert.equal(readBuiltVar(runtime, 'after'), 1);
        assert.ok(readBuiltVar(runtime, 'n') > 0);
    }

    // A replay says how many passes a frame takes, whether one script runs or two, and whether or not it draws.
    for (const scripts of [1, 2]) for (const draws of [false, true]) {
        const b = new ProjectBuilder('counted_passes');
        const names = ['n', 'm'].slice(0, scripts);
        for (const v of names) b.variable(v, 0);
        for (const v of names) b.flag([b.stmt('control_forever', {SUBSTACK: b.chain([b.changeVar(v, 1), ...(draws ? [b.stmt('motion_changexby', {DX: 1}), b.stmt('pen_clear')] : [])])})]);
        const runtime = await compileBuilt(b);
        runtime.greenFlag();
        let want = 0;
        for (const passes of [1, 2, 5, 1000]) {
            runtime.scheduler.passLimit = passes;
            stepBuilt(runtime);
            assert.equal(runtime.scheduler.passes, passes);
            for (const v of names) assert.equal(readBuiltVar(runtime, v), want += v === 'n' ? passes : 0, `${v} after ${passes} more passes`);
        }
    }

    // A script yields when a block calls itself, unless the call is more than five blocks deep.
    for (const depth of [0, 5, 6]) {
        const b = new ProjectBuilder('deep_recursion');
        for (const v of ['turns', 'seen']) b.variable(v, 0);
        const count = b.procedure('count', [['n', 's']], [], {warp: false});
        let call = b.callProc(count, [b.expr('operator_subtract', {NUM1: b.argExpr('n'), NUM2: 1})]);
        const more = () => b.expr('operator_gt', {OPERAND1: b.argExpr('n'), OPERAND2: 0});
        if (!depth) call = b.stmt('control_if', {CONDITION: more(), SUBSTACK: call});
        for (let i = 0; i < depth; i++) call = b.stmt('control_if', {CONDITION: more(), SUBSTACK: call});
        const definition = Object.keys(b.blocks).find(id => b.blocks[id].opcode === 'procedures_definition');
        b.blocks[definition].next = call;
        b.blocks[call].parent = definition;
        b.flag([b.callProc(count, [3]), b.setVar('seen', b.variableExpr('turns'))]);
        b.flag([b.stmt('control_forever', {SUBSTACK: b.changeVar('turns', 1)})]);
        const runtime = await compileBuilt(b);
        runtime.greenFlag();
        stepBuilt(runtime);
        assert.equal(readBuiltVar(runtime, 'seen'), depth > 5 ? 0 : 3, `recursion inside ${depth} blocks`);
    }

    // Unknown rotation styles, unknown sound effects and dynamic pen parameters.
    {
        const b = new ProjectBuilder('effects_and_params');
        b.flag([
            b.stmt('motion_setrotationstyle', {}, {STYLE: ["don't rotate", null]}),
            b.stmt('motion_setrotationstyle', {}, {STYLE: ['bogus', null]}),
            b.stmt('looks_switchcostumeto', {COSTUME: 2}),
            b.stmt('looks_switchcostumeto', {COSTUME: b.expr('operator_divide', {NUM1: 1, NUM2: 0})}),
            b.stmt('pen_setPenColorToColor', {COLOR: S('#ff0000')}),
            b.stmt('pen_setPenColorParamTo', {
                COLOR_PARAM: b.expr('operator_join', {STRING1: S('bright'), STRING2: S('ness')}),
                VALUE: 40
            }),
            b.stmt('pen_setPenColorParamTo', {COLOR_PARAM: S('COLOR'), VALUE: 66})
        ]);
        const runtime = await compileBuilt(b);
        runtime.greenFlag();
        stepBuilt(runtime, 1);
        const target = builtTarget(runtime);
        assert.equal(target.i32(108), 2, 'unknown rotation style is ignored');
        assert.equal(target.costumeIndex, 0, 'costume number Infinity becomes index 0');
        assert.equal(runtime.values.readF64(target.ptr + 152), 40, 'reporter pen color param');
        assert.equal(runtime.values.readF64(target.ptr + 136), 0, 'unknown pen param is ignored');
        assert.equal(runtime.values.readF64(target.ptr + 144), 100);
    }

    // Legacy pen shade after setting a colour and changing brightness.
    {
        const b = new ProjectBuilder('pen_shade_brightness');
        b.flag([
            b.stmt('pen_setPenShadeToNumber', {SHADE: 70}),
            b.stmt('pen_changePenShadeBy', {SHADE: 100}),
            b.stmt('pen_setPenColorToColor', {COLOR: S('#ff0000')}),
            b.stmt('pen_setPenColorParamTo', {COLOR_PARAM: S('brightness'), VALUE: 40}),
            b.stmt('pen_changePenShadeBy', {SHADE: 0})
        ]);
        const runtime = await compileBuilt(b);
        runtime.greenFlag();
        stepBuilt(runtime, 1);
        const target = builtTarget(runtime);
        assert.equal(runtime.values.readF64(target.ptr + 152), 100, 'change shade by 0 returns to the shade stored by set pen color');
        assert.equal(runtime.values.readU32(target.ptr + TargetOffset.penSet), 0, 'change shade consumes the colour mark');
    }

    // A clone copies the pending pen colour and consumes its own copy when changing shade.
    {
        const b = new ProjectBuilder('pen_shade_clone');
        b.flag([
            b.stmt('pen_setPenColorToColor', {COLOR: S('#800000')}),
            b.stmt('control_create_clone_of', {CLONE_OPTION: S('_myself_')})
        ]);
        const cloneHat = topHat(b, 'control_start_as_clone', {});
        attachBody(b, cloneHat, [b.stmt('pen_changePenShadeBy', {SHADE: 0})]);
        const runtime = await compileBuilt(b);
        runtime.greenFlag();
        stepBuilt(runtime, 2);
        const target = builtTarget(runtime);
        const clone = runtime.targets.find(t => !t.isOriginal && !t.isStage);
        assert.ok(clone, 'clone created');
        const brightness = runtime.values.readF64(clone.ptr + 152);
        assert.ok(brightness > 50 && brightness < 80, `clone uses copied shade mark: brightness ${brightness}`);
        assert.equal(runtime.values.readU32(clone.ptr + TargetOffset.penSet), 0);
        assert.equal(runtime.values.readU32(target.ptr + TargetOffset.penSet) >>> 24, LEGACY_PEN_MARK, 'parent mark stays pending');
    }

    // Constant clone menus go straight to the original sprite; "_myself_" still means the running target.
    {
        const b = new ProjectBuilder('clone_fast_paths');
        const menu = name => b.block('control_create_clone_of_menu', {fields: {CLONE_OPTION: [name, null]}, shadow: true});
        b.flag([
            b.stmt('control_create_clone_of', {CLONE_OPTION: menu('other')}),
            b.stmt('control_create_clone_of', {CLONE_OPTION: menu('_myself_')})
        ]);
        attachBody(b, topHat(b, 'control_start_as_clone'), [b.stmt('motion_changexby', {DX: 10})]);
        const runtime = await compileBuilt(b, {
            edit: json => {
                const sprite = json.targets.find(target => !target.isStage);
                json.targets.push({...sprite, name: 'other', blocks: {}, variables: {}, lists: {}, layerOrder: 2});
            }
        });
        const byName = runtime.getSpriteTargetByName.bind(runtime);
        let lookups = 0;
        runtime.getSpriteTargetByName = name => (lookups++, byName(name));
        runtime.greenFlag();
        stepBuilt(runtime, 2);
        const clones = runtime.targets.filter(target => !target.isStage && !target.isOriginal);
        assert.deepEqual(clones.map(target => target.name).sort(), ['other', 'tester']);
        assert.equal(clones.find(target => target.name === 'tester').x, 10);
        assert.equal(builtTarget(runtime).x, 0);
        assert.equal(lookups, 0, 'constant clone menus need no name lookup while running');
    }

    // Clones start at volume 100 even when the parent has another volume.
    {
        const b = new ProjectBuilder('clone_volume');
        b.flag([
            b.stmt('sound_setvolumeto', {VOLUME: 37}),
            b.stmt('control_create_clone_of', {CLONE_OPTION: S('_myself_')})
        ]);
        const runtime = await compileBuilt(b);
        runtime.greenFlag();
        // Setting the volume waits one frame before the clone is made.
        stepBuilt(runtime, 2);
        const target = builtTarget(runtime);
        assert.equal(target.volume, 37);
        const clone = runtime.targets.find(t => !t.isOriginal && !t.isStage);
        assert.ok(clone, 'clone created');
        assert.ok(Math.abs(clone.volume - 100) < 1e-9, `clone volume ${clone.volume}`);
    }

    // Unknown sound effects do not yield; known effects still wait a frame.
    {
        const b = new ProjectBuilder('sound_yields');
        const tick = b.broadcast('tick');
        const receiver = topHat(b, 'event_whenbroadcastreceived', {
            fields: {BROADCAST_OPTION: [tick[1], tick[2]]}
        });
        attachBody(b, receiver, [b.setVar('flag', 1)]);
        b.variable('out:saw_unknown', -1);
        b.variable('out:saw_pan', -1);
        b.flag([
            b.setVar('flag', 0),
            b.stmt('event_broadcast', {BROADCAST_INPUT: tick}),
            b.stmt('sound_seteffectto', {VALUE: 5}, {EFFECT: ['volume', null]}),
            b.setVar('out:saw_unknown', b.variableExpr('flag')),
            b.setVar('flag', 0),
            b.stmt('event_broadcast', {BROADCAST_INPUT: tick}),
            b.stmt('sound_changeeffectby', {VALUE: 5}, {EFFECT: ['pan', null]}),
            b.setVar('out:saw_pan', b.variableExpr('flag'))
        ]);
        const runtime = await compileBuilt(b);
        runtime.greenFlag();
        stepBuilt(runtime, 1);
        assert.equal(readBuiltVar(runtime, 'out:saw_unknown'), 0, 'unknown sound effect does not yield');
        assert.equal(readBuiltVar(runtime, 'out:saw_pan'), -1, 'pan effect yields');
        stepBuilt(runtime, 1);
        assert.equal(readBuiltVar(runtime, 'out:saw_pan'), 1);
    }

    // step() returns the scripts that finished, even when their thread is reused at once.
    {
        const b = new ProjectBuilder('finished_scripts');
        const tick = b.broadcast('tick');
        const receiver = topHat(b, 'event_whenbroadcastreceived', {
            fields: {BROADCAST_OPTION: [tick[1], tick[2]]}
        });
        attachBody(b, receiver, [b.setVar('seen', 1)]);
        b.flag([b.stmt('event_broadcast', {BROADCAST_INPUT: tick})]);
        const runtime = await compileBuilt(b);
        runtime.greenFlag();
        const done = [...runtime.step(), ...runtime.step()];
        assert.deepEqual(done.map(script => script.hat).sort(), ['broadcast', 'flag']);
        assert.deepEqual(runtime.step(), []);
    }

    // Compiled sound menu lookup receives the raw typed value (number 2 is not the name "2").
    {
        const b = new ProjectBuilder('sound_menu');
        b.flag([
            b.stmt('sound_play', {SOUND_MENU: b.expr('operator_add', {NUM1: 1, NUM2: 1})}),
            b.stmt('sound_play', {SOUND_MENU: S('2')})
        ]);
        const played = [];
        const audio = {
            play (target, spriteIndex, index) { played.push(index); return {finished: () => true}; },
            updateTarget () {}, stopTarget () {}, stopAll () {}, clearEffects () {}
        };
        const runtime = await compileBuilt(b, {
            audio,
            edit: json => {
                const sprite = json.targets.find(target => !target.isStage);
                sprite.sounds = ['a', 'b', '2'].map(name => ({
                    name, dataFormat: 'wav', rate: 8000, sampleCount: 800,
                    assetId: '0'.repeat(32), md5ext: `${'0'.repeat(32)}.wav`
                }));
            }
        });
        runtime.greenFlag();
        stepBuilt(runtime, 1);
        assert.deepEqual(played, [1, 2]);
        assert.equal(runtime.errors.length, 0);
    }

    // Only values that can reach a list whose contents are read keep their string type; the
    // other lists and variables of the same project hold plain numbers.
    {
        const b = new ProjectBuilder('value_types');
        b.list('observed', []);
        b.list('plain', []);
        b.variable('v', 0);
        b.variable('w', 0);
        b.variable('out:contents', '');
        const pushArg = b.procedure('pushArg', [['x', 's']], [
            b.addList('observed', b.argExpr('x'))
        ]);
        b.flag([
            b.addList('observed', S('a')),
            b.setVar('v', S('5')),
            b.setVar('w', b.variableExpr('v')),
            b.addList('observed', b.variableExpr('w')),
            b.callProc(pushArg, [S('6')]),
            b.setVar('out:contents', b.expr('data_listcontents', {}, {LIST: b.list('observed')})),
            b.addList('plain', S('5'))
        ]);
        const runtime = await compileBuilt(b);
        runtime.greenFlag();
        stepBuilt(runtime, 1);
        assert.equal(readBuiltVar(runtime, 'out:contents'), 'a56');
        assert.deepEqual(readBuiltList(runtime, 'observed'), ['a', '5', '6']);
        assert.deepEqual(readBuiltList(runtime, 'plain'), [5]);
    }

    // A project that never reads list contents has no type-visible path, so canonical strings are numbers as on main.
    {
        const b = new ProjectBuilder('value_types_plain');
        b.list('plain', []);
        b.flag([
            b.setVar('v', S('5')),
            b.addList('plain', S('5'))
        ]);
        const runtime = await compileBuilt(b);
        runtime.greenFlag();
        stepBuilt(runtime, 1);
        assert.strictEqual(readBuiltVar(runtime, 'v'), 5);
        assert.deepEqual(readBuiltList(runtime, 'plain'), [5]);
    }

    // A say bubble and a sound name distinguish a canonical string from a number.
    {
        const b = new ProjectBuilder('value_type_say');
        b.list('trigger', []);
        b.variable('text', '');
        b.variable('snd', '');
        b.variable('out:contents', '');
        b.flag([
            b.setVar('text', S('1.5')),
            b.stmt('looks_say', {MESSAGE: b.variableExpr('text')}),
            b.setVar('snd', S('2')),
            b.stmt('sound_play', {SOUND_MENU: b.variableExpr('snd')}),
            b.stmt('sound_play', {SOUND_MENU: b.expr('operator_add', {NUM1: 1, NUM2: 1})}),
            b.setVar('out:contents', b.expr('data_listcontents', {}, {LIST: b.list('trigger')}))
        ]);
        const played = [];
        const audio = {
            play (target, spriteIndex, index) { played.push(index); return {finished: () => true}; },
            updateTarget () {}, stopTarget () {}, stopAll () {}, clearEffects () {}
        };
        const renderer = createFallbackRenderer(null, {});
        let bubble = null;
        renderer.setBubble = (ptr, text) => { bubble = text; };
        const runtime = await compileBuilt(b, {
            renderer,
            audio,
            edit: json => {
                const sprite = json.targets.find(target => !target.isStage);
                sprite.sounds = ['a', 'b', '2'].map(name => ({
                    name, dataFormat: 'wav', rate: 8000, sampleCount: 800,
                    assetId: '0'.repeat(32), md5ext: `${'0'.repeat(32)}.wav`
                }));
            }
        });
        runtime.greenFlag();
        stepBuilt(runtime, 1);
        assert.equal(bubble, '1.5');
        assert.deepEqual(played, [2, 1]);
    }

    // sensing "of" returns the stored variable type; a variable on another target flows to list contents.
    {
        const b = new ProjectBuilder('value_type_of');
        b.list('L', []);
        b.list('trigger', []);
        b.variable('out', '');
        const menu = b.block('sensing_of_object_menu', {fields: {OBJECT: ['_stage_', null]}, shadow: true});
        const sensed = b.expr('sensing_of', {OBJECT: menu}, {PROPERTY: ['stage_num', null]});
        b.flag([
            b.addList('L', S('a')),
            b.addList('L', sensed),
            b.setVar('out', b.expr('data_listcontents', {}, {LIST: b.list('L')})),
            b.setVar('unused', b.expr('data_listcontents', {}, {LIST: b.list('trigger')}))
        ]);
        const runtime = await compileBuilt(b, {
            edit: json => {
                json.targets[0].variables = { v_stage_num: ['stage_num', '7'] };
            }
        });
        runtime.greenFlag();
        stepBuilt(runtime, 1);
        assert.equal(readBuiltVar(runtime, 'out'), 'a7');
        assert.deepEqual(readBuiltList(runtime, 'L'), ['a', '7']);
    }

    // "Of" with constant names reads the variable itself, always the one of the original sprite, unless a
    // property has that name. A sprite with clones may name itself.
    {
        const b = new ProjectBuilder('of_constant_names');
        b.list('seen', []);
        b.variable('mine', 1);
        const of = (object, property) => b.expr('sensing_of', {
            OBJECT: b.block('sensing_of_object_menu', {fields: {OBJECT: [object, null]}, shadow: true})
        }, {PROPERTY: [property, null]});
        const see = () => [of('_stage_', 'score'), of('_stage_', 'volume'), of('_stage_', 'x position'), of('other', 'score'),
            of('other', 'size'), of('other', 'volume'), of('other', 'none'), of('nobody', 'score'), of('tester', 'mine')].map(x => b.addList('seen', x));
        b.flag([
            ...see(),
            b.setVar('mine', 2),
            b.stmt('control_create_clone_of', {CLONE_OPTION: S('_myself_')})
        ]);
        attachBody(b, topHat(b, 'control_start_as_clone'), [b.setVar('mine', 3), ...see()]);
        const runtime = await compileBuilt(b, {
            edit: json => {
                const [stage, sprite] = json.targets;
                Object.assign(stage.variables, {s1: ['score', 'on stage'], s2: ['volume', 'no'], s3: ['x position', 'variable']});
                Object.assign(stage, {lists: sprite.lists});
                sprite.lists = {};
                json.targets.push({...sprite, name: 'other', blocks: {}, lists: {}, volume: 40, size: 50,
                    variables: {o1: ['score', '007'], o2: ['size', 'no'], o3: ['volume', 'no']}});
            }
        });
        runtime.greenFlag();
        stepBuilt(runtime, 3);
        const first = ['on stage', 100, 'variable', '007', 50, 40, 0, 0];
        assert.deepEqual(builtList(runtime.getTargetForStage(), 'seen'), [...first, 1, ...first, 2]);
    }

    // Real projects store a list dropped into an input as the short form [13, name, id], not as
    // a data_listcontents block. Initial items, pushed items and joined text all keep their type.
    {
        const b = new ProjectBuilder('value_type_primitive');
        const id = b.list('digits', ['1', '2']);
        b.variable('out', '');
        b.flag([
            b.addList('digits', S('3')),
            b.setVar('out', b.expr('operator_join', {STRING1: S('LIST'), STRING2: S('!')}))
        ]);
        const runtime = await compileBuilt(b, {
            edit: json => {
                const sprite = json.targets.find(target => !target.isStage);
                const join = Object.values(sprite.blocks).find(block => block.opcode === 'operator_join');
                join.inputs.STRING1 = [3, [13, 'digits', Array.isArray(id) ? id[1] : id], [10, '']];
            }
        });
        runtime.greenFlag();
        stepBuilt(runtime, 1);
        assert.equal(readBuiltVar(runtime, 'out'), '123!');
    }

    // A bubble rounds numbers to two decimals but shows text as it is, also in a project that
    // never reads list contents. Whole numbers look the same either way and stay numbers.
    {
        const b = new ProjectBuilder('value_type_bubble');
        b.variable('typed', '');
        b.variable('whole', '');
        b.variable('sum', 0);
        const says = [];
        b.flag([
            b.setVar('typed', S('1.5')),
            b.stmt('looks_say', {MESSAGE: b.variableExpr('typed')}),
            b.setVar('sum', b.expr('operator_add', {NUM1: b.variableExpr('typed'), NUM2: 1})),
            b.stmt('looks_say', {MESSAGE: b.variableExpr('sum')}),
            b.setVar('whole', S('7')),
            b.stmt('looks_say', {MESSAGE: b.variableExpr('whole')})
        ]);
        const renderer = createFallbackRenderer(null, {});
        renderer.setBubble = (ptr, text) => { says.push(text); };
        const runtime = await compileBuilt(b, {renderer});
        runtime.greenFlag();
        stepBuilt(runtime, 1);
        assert.deepEqual(says.filter(Boolean), ['1.5', '2.50', '7']);
        assert.strictEqual(readBuiltVar(runtime, 'whole'), 7);
    }
})();
console.log('ok - parity gap regressions');


// A receiver waiting on a frame promise (volume/sound effect with misc limits) enters the next
// frame RUNNING, like scratch-vm's settled Promise.resolve(): a broadcastAndWait polling before
// its position in the pass sees active work and does not sink into a tick wait. Before the fix
// the waiter stayed tick until its own position and 'init-done' slipped a whole frame.
{
    const log = [];
    const host = createHost({
        targets: T,
        scripts: [
            {target: 'A', hat: 'flag', id: 'main', actions: [
                {op: 'broadcastWait', message: 'init'},
                {op: 'log', text: 'init-done'}
            ]},
            {target: 'B', hat: 'broadcast', arg: 'init', id: 'vol', actions: [
                {op: 'step'},
                {op: 'volumeWait'},
                {op: 'log', text: 'vol-done'}
            ]}
        ]
    }, log);
    host.runtime.greenFlag();
    host.runtime.step();
    host.runtime.step();
    assert.deepEqual(log, ['B:vol', 'vol-done', 'init-done'],
        `frame promise must settle before the next frame's pass: ${JSON.stringify(log)}`);
    // The thread is stopped while it waits and its object starts another script, whose own wait
    // must not end early.
    const {runtime} = host, [thread] = runtime.startHats('broadcast', 'init');
    const waitNow = () => {
        runtime.scheduler.activeThread = thread;
        assert.equal(runtime.handleBusy(runtime.allocateHandle({sleepUntil: -Infinity})), 2);
        runtime.scheduler.activeThread = null;
        thread.status = STATUS_YIELD_TICK;
    };
    const seen = [], stepThreads = runtime.scheduler.stepThreads, open = () => runtime.handles.filter(Boolean).length;
    runtime.scheduler.stepThreads = () => { seen.push(thread.status); return []; };
    waitNow();
    thread.waitsFor = null;
    const before = open();
    runtime.step();
    assert.equal(open(), before - 1, 'what a stopped thread waited for is let go');
    waitNow();
    runtime.step();
    runtime.scheduler.stepThreads = stepThreads;
    assert.deepEqual(seen, [STATUS_YIELD_TICK, STATUS_RUNNING]);
    console.log('ok - frame promise settles before the next pass');
}

console.log('scheduler comparison tests passed');

// What scratch-vm's interpreter does with these scripts, frame by frame. A frame lasts 34 ms and every pass 1 ms.
await (async () => {
    const play = async (scripts, frames, {act = {}, edit = null, turbo = false, messages = ['m', 'n']} = {}) => {
        const traces = [];
        for (const every of [true, false]) {
            const b = new ProjectBuilder('order'), shown = [];
            b.variable('a', 0);
            b.list('log');
            for (const name of messages) b.broadcast(name);
            const receive = name => ['event_whenbroadcastreceived', {fields: {BROADCAST_OPTION: [name, b.broadcast(name)[2]]}}];
            for (const [hat, ...body] of scripts(b, text => b.addList('log', typeof text === 'string' && !b.blocks[text] ? S(text) : text))) {
                attachBody(b, topHat(b, ...(hat === 'flag' ? ['event_whenflagclicked'] : hat === 'backdrop' ? ['event_whenbackdropswitchesto', {fields: {BACKDROP: ['backdrop1', null]}}] : receive(hat))), body);
            }
            const renderer = createFallbackRenderer(null, {});
            renderer.setBubble = (ptr, text) => shown.push(text);
            let now = 1000000;
            const runtime = await compileBuilt(b, {renderer, clock: () => now, edit: json => {
                const [stage, sprite] = json.targets;
                // Clones write to it too.
                [stage.lists, sprite.lists] = [sprite.lists, {}];
                if (edit) edit(json);
            }});
            if (every) runtime.projectExports = {...runtime.projectExports, threads: undefined};
            const {timer} = runtime.scheduler;
            timer.timeElapsed = () => ++now - timer.startTime;
            runtime.turboMode = turbo;
            const lengths = [], stage = runtime.getTargetForStage(), [list] = stage.info.lists;
            const items = () => stage.readListItems(list, 0, stage.listLength(list));
            runtime.greenFlag();
            for (let frame = 0; frame < frames; frame++) {
                now = 1000000 + (frame * 34);
                if (act[frame]) act[frame](runtime);
                runtime.step();
                lengths.push(items().length);
            }
            assert.deepEqual(runtime.errors, []);
            traces.push({lengths, log: items(), shown, runtime});
        }
        assert.deepEqual(traces[1].lengths, traces[0].lengths);
        assert.deepEqual(traces[1].log, traces[0].log);
        return traces[1];
    };
    const repeat = (b, times, ...body) => b.stmt('control_repeat', {TIMES: times, SUBSTACK: b.chain(body)});
    const send = (b, name, wait) => b.stmt(wait ? 'event_broadcastandwait' : 'event_broadcast', {BROADCAST_INPUT: b.broadcast(name)});
    const cloneSelf = b => b.stmt('control_create_clone_of', {CLONE_OPTION: S('_myself_')});
    const wait = (b, seconds) => b.stmt('control_wait', {DURATION: seconds});
    const say = (b, text) => b.stmt('looks_say', {MESSAGE: S(text)});
    const ask = b => b.stmt('sensing_askandwait', {QUESTION: S('?')});
    const stop = (b, which) => b.stmt('control_stop', {}, {STOP_OPTION: [which, null]});
    const volume = b => b.stmt('sound_setvolumeto', {VOLUME: 50});
    const less = (b, name, than) => b.expr('operator_lt', {OPERAND1: b.variableExpr(name), OPERAND2: S(than)});
    const hide = json => { json.targets[1].visible = false; };

    // What asks for a redraw.
    assert.deepEqual((await play((b, log) => [['flag', repeat(b, 3, cloneSelf(b), log('x'))]], 4)).lengths, [1, 2, 3, 3], 'a clone is seen');
    assert.deepEqual((await play((b, log) => [['flag', repeat(b, 3, cloneSelf(b), log('x'))]], 1, {edit: hide})).lengths, [3], 'a hidden one is not');
    assert.deepEqual((await play((b, log) => [['flag', repeat(b, 3, say(b, 'x'), log('x'))]], 4)).lengths, [1, 2, 3, 3], 'a bubble is seen');
    assert.deepEqual((await play((b, log) => [['flag', repeat(b, 3, say(b, 'x'), log('x'))]], 1, {edit: hide})).lengths, [3], 'that of a hidden sprite is not');
    assert.deepEqual((await play((b, log) => [['flag', repeat(b, 3, say(b, ''), log('x'))]], 1)).lengths, [3], 'nor is an empty one');
    assert.deepEqual((await play((b, log) => [['flag', repeat(b, 3, log('x'))], ['flag', ask(b)]], 2)).lengths, [1, 3], 'a question is seen');
    assert.deepEqual((await play((b, log) => [['flag', say(b, 'x'), wait(b, 0), b.stmt('looks_hide'), repeat(b, 3, log('x'))]], 3)).lengths, [0, 1, 3], 'a bubble goes with its sprite');

    // "Say for" takes back what it said though its script was stopped, but not what was said since.
    const sayFor = b => b.stmt('looks_sayforsecs', {MESSAGE: S('x'), SECS: 0.1});
    let shown = async (...rest) => (await play(b => [['flag', sayFor(b)], ['flag', wait(b, 0.01), stop(b, 'other scripts in sprite'), ...rest.map(text => say(b, text))]], 6)).shown;
    assert.deepEqual(await shown(), ['x', null]);
    assert.deepEqual(await shown('y'), ['x', 'y']);
    assert.deepEqual(await shown('x'), ['x', 'x']);

    // A script that waits for its own message starts over in the same frame.
    {
        const {lengths, log} = await play((b, log) => [['flag', send(b, 'm')], ['m', b.changeVar('a', 1), log(b.variableExpr('a')),
            b.stmt('control_if', {CONDITION: less(b, 'a', 5), SUBSTACK: send(b, 'm', true)}), log('done')]], 2);
        assert.deepEqual(log, [1, 2, 3, 4, 5, 'done']);
        assert.deepEqual(lengths, [6, 6]);
    }

    // A script that starts itself over without yielding leaves its replacement in the table.
    {
        const {lengths, log} = await play((b, log) => [['flag', send(b, 'm')], ['m', b.changeVar('a', 1),
            b.stmt('control_if', {CONDITION: less(b, 'a', 3), SUBSTACK: send(b, 'm')}), log(b.variableExpr('a'))]], 4);
        assert.deepEqual(log, [1, 2, 3]);
        assert.deepEqual(lengths, [1, 2, 3, 3]);
    }

    // The last script of a pass ends after what it did ended another one's wait, which goes on in the same frame.
    {
        const until = b => b.stmt('control_wait_until', {CONDITION: b.expr('operator_equals', {OPERAND1: b.variableExpr('a'), OPERAND2: S(1)})});
        const {lengths} = await play((b, log) => [['flag', until(b), log('x')], ['m', b.setVar('a', 1)]], 4,
            {act: {2: runtime => runtime.startHats('broadcast', 'm')}});
        assert.deepEqual(lengths, [0, 0, 1, 1]);
    }

    // Whoever waits for a script goes on in the frame in which that script's promise is kept.
    assert.deepEqual((await play((b, log) => [['flag', send(b, 'm', true), log('x')], ['m', volume(b)]], 3)).lengths, [0, 1, 1]);
    assert.deepEqual((await play((b, log) => [['flag', send(b, 'm', true), log('x')], ['m', ask(b)]], 4, {act: {2: runtime => runtime.submitAnswer('')}})).lengths, [0, 0, 1, 1]);
    assert.deepEqual((await play((b, log) => [['flag', send(b, 'm', true), log('x')], ['m', sayFor(b)]], 5)).lengths, [0, 0, 0, 1, 1]);

    // A script that begins anew is over for whoever waited for it, also when nobody waited for its first run.
    for (const [opcode, hat] of [['event_broadcastandwait', 'm'], ['looks_switchbackdroptoandwait', 'backdrop']]) {
        const start = (b, how = opcode) => b.stmt(how, hat === 'm' ? {BROADCAST_INPUT: b.broadcast('m')} : {BACKDROP: S('backdrop1')});
        const {lengths} = await play((b, log) => [
            ['flag', start(b, opcode.replace(/andwait$/, ''))], [hat, wait(b, 1)],
            ['flag', wait(b, 0), start(b), log('x')], ['flag', wait(b, 0.05), start(b), log('y')]
        ], 5);
        assert.deepEqual(lengths, [0, 0, 0, 1, 1], opcode);
    }

    // "Stop all" ends questions, but whoever asked does not get to go on in what is left of the pass.
    for (const turbo of [false, true]) {
        const {log} = await play((b, log) => [['flag', wait(b, 0.05), log('stop'), stop(b, 'all')], ['flag', ask(b), log('no')]], 5, {turbo});
        assert.deepEqual(log, ['stop']);
    }

    // A frame does not end while something is left to do: for a script that begins anew behind the pass, and
    // where the last block before a wait was what another script waited for.
    assert.deepEqual((await play((b, log) => [['m', wait(b, 0), send(b, 'n'), ask(b)], ['n', log('n'), b.stmt('control_forever')]], 3, {edit: hide, act: {
        0: runtime => { runtime.startHats('broadcast', 'n'); runtime.startHats('broadcast', 'm'); }
    }})).lengths, [1, 2, 2]);
    assert.deepEqual((await play((b, log) => [
        ['flag', b.stmt('control_wait_until', {CONDITION: b.expr('operator_equals', {OPERAND1: b.variableExpr('a'), OPERAND2: 1})}), log('x')],
        ['flag', wait(b, 0), b.changeVar('a', 1), volume(b)]
    ], 3)).lengths, [0, 1, 1]);

    // The special names of costumes mean nothing to the stage, unlike those of backdrops.
    {
        const edit = json => { json.targets[0].costumes.push({...json.targets[0].costumes[0], name: 'backdrop2'}); };
        const switchTo = (b, a, c) => b.stmt('looks_switchbackdropto', {BACKDROP: b.expr('operator_join', {STRING1: S(a), STRING2: S(c)})});
        const costume = async (...name) => {
            const {runtime, lengths} = await play((b, log) => [['flag', repeat(b, 3, switchTo(b, ...name), log('x'))]], 1, {edit});
            return [runtime.getTargetForStage().costumeIndex, ...lengths];
        };
        assert.deepEqual(await costume('next ', 'costume'), [0, 3]);
        assert.deepEqual(await costume('previous ', 'costume'), [0, 3]);
        assert.deepEqual(await costume('no', 'body'), [0, 3]);
        assert.deepEqual(await costume('next ', 'backdrop'), [1, 1]);
    }

    // A script that has begun anew goes on after it deleted its clone.
    {
        const goesOn = await play((b, log) => [['flag', cloneSelf(b), wait(b, 0), send(b, 'm')], ['m', b.changeVar('a', 1),
            b.stmt('control_if', {CONDITION: less(b, 'a', 9), SUBSTACK: b.chain([send(b, 'm'), b.stmt('control_delete_this_clone'), log('x')])})]], 3);
        assert.deepEqual(goesOn.lengths, [0, 2, 3]);
        const ends = await play((b, log) => [['flag', cloneSelf(b), wait(b, 0), send(b, 'm')], ['m', b.stmt('control_delete_this_clone'), log('x')]], 3);
        assert.deepEqual(ends.lengths, [0, 1, 1]);
    }
    console.log('ok - scripts take turns as in Scratch');

    // The pictures are looked at only down to the lowest visible target that could answer the click.
    for (const [hats, sprite, looks] of [
        [[], {}, null], [[], {draggable: true}, 1], [[1], {}, 1], [[1], {visible: false}, null],
        [[1], {visible: false, draggable: true}, null], [[0], {}, 0], [[0, 1], {}, 0]
    ]) {
        let looked = null;
        const plan = [];
        for (const target of hats) plan[target] = [];
        const stage = {ptr: 1, isStage: true, infoIndex: 0}, top = {ptr: 2, visible: true, draggable: false, infoIndex: 1, ...sprite};
        const input = Object.assign(Object.create(Input.prototype), {pointerX: 0, pointerY: 0, runtime: {
            renderer: {pick: (memory, x, y, ptrs, lowest) => { looked = lowest; return 1; }}, targetPointersBackToFront: () => [1, 2],
            targetByPtr: new Map([[1, stage], [2, top]]), scriptsByHat: new Map(hats.length ? [['click', plan]] : []), getTargetForStage: () => stage
        }});
        assert.equal(input.pick(0, 0), looks === null ? stage : top);
        assert.equal(looked, looks);
    }
    console.log('ok - clicks');

    const started = [], input = Object.assign(Object.create(Input.prototype), {runtime: {startHats: (...hat) => started.push(hat)}});
    for (const deltaY of [-3, 0, 1]) input.wheel(deltaY);
    assert.deepEqual(started, [['key', 'up arrow'], ['key', 'down arrow']]);
    console.log('ok - the wheel');

    // Wasm broadcast and pass fast paths: the ordinary one-receiver broadcast stays in the project module,
    // while several receivers and counted replay passes must still cross to rt.
    {
        const make = name => {
            const b = new ProjectBuilder(name);
            b.variable('hits', 0);
            const go = b.broadcast('go');
            const send = b.stmt('event_broadcastandwait', {BROADCAST_INPUT: go});
            b.flag([b.stmt('control_repeat', {TIMES: 20, SUBSTACK: send})]);
            attachBody(b, topHat(b, 'event_whenbroadcastreceived', {fields: {BROADCAST_OPTION: [go[1], go[2]]}}), [b.changeVar('hits', 1)]);
            return b;
        };
        let runtime, sendCalls = 0, passCalls = 0, injectBudget = false, injected = false, sendsAtInject = -1;
        const rtImportsExtra = {
            rt_send: (...args) => (sendCalls++, runtime.rt.rt_send(...args)),
            rt_pass: (...args) => (passCalls++, runtime.rt.rt_pass(...args)),
            rt_tick: (...args) => {
                const r = runtime.rt.rt_tick(...args);
                if (injectBudget && !injected) {
                    const {i32, io} = runtime.scheduler;
                    i32[io + 104] = i32[io + 105] = 3;
                    injected = true;
                    sendsAtInject = sendCalls;
                }
                return r;
            }
        };
        let clockCalls = 0;
        const clock = () => 1000000 + Math.floor(clockCalls++ / 200) * 30;
        runtime = await compileBuilt(make('wasm_send_pass_hit'), {clock, rtImportsExtra});
        runtime.greenFlag();
        runtime.scheduler.i32[runtime.scheduler.s + 15] = 256;
        stepBuilt(runtime, 1);
        assert.equal(readBuiltVar(runtime, 'hits'), 20);
        const passes = runtime.scheduler.i32[runtime.scheduler.s + 14];
        assert.ok(passes > 20, `passes ${passes}`);
        assert.ok(passCalls <= 2, `rt_pass calls ${passCalls} in ${passes} passes`);
        assert.ok(sendCalls <= 2, `rt_send calls ${sendCalls}`);

        const b = new ProjectBuilder('wasm_send_pass_miss');
        b.variable('hits', 0);
        const go = b.broadcast('go');
        b.flag([b.stmt('event_broadcastandwait', {BROADCAST_INPUT: go})]);
        for (const y of [40, 120]) attachBody(b, topHat(b, 'event_whenbroadcastreceived', {
            fields: {BROADCAST_OPTION: [go[1], go[2]]}, y
        }), [b.changeVar('hits', 1)]);
        runtime = await compileBuilt(b, {rtImportsExtra});
        runtime.greenFlag();
        stepBuilt(runtime, 2);
        assert.equal(readBuiltVar(runtime, 'hits'), 2);
        assert.ok(sendCalls >= 1, 'two receivers miss the one-receiver fast path');

        runtime = await compileBuilt(make('wasm_send_pass_budget'), {clock, rtImportsExtra});
        runtime.greenFlag();
        runtime.scheduler.i32[runtime.scheduler.s + 15] = 256;
        injectBudget = true;
        stepBuilt(runtime, 1);
        assert.equal(readBuiltVar(runtime, 'hits'), 20);
        assert.ok(injected, 'budget injection did not run');
        assert.equal(sendCalls, sendsAtInject, 'a broadcast with loop budget still uses the send fast path');

        runtime = await compileBuilt(make('wasm_send_pass_counted'), {rtImportsExtra});
        runtime.greenFlag();
        runtime.scheduler.passLimit = 8;
        const before = passCalls;
        stepBuilt(runtime, 1);
        assert.equal(runtime.scheduler.i32[runtime.scheduler.s + 14], 8);
        assert.ok(passCalls > before, 'counted replay passes miss the inline pass fast path');

        const pen = new ProjectBuilder('wasm_pass_pen_miss');
        pen.flag([pen.stmt('control_forever', {SUBSTACK: pen.stmt('pen_clear')})]);
        runtime = await compileBuilt(pen, {rtImportsExtra});
        runtime.greenFlag();
        stepBuilt(runtime, 1);
        const beforePen = passCalls;
        stepBuilt(runtime, 1);
        assert.equal(passCalls, beforePen + 1, 'a pending pen command misses the inline pass fast path');
    }
    console.log('ok - wasm broadcast and pass fast paths');

    // Wasm clone fast path: creation, hat start, deletion, pool reuse, layer order, limits, touching,
    // stop-others, deletion while waiting, local vars/lists, monitors, and fallback paths.
    {
        // 1. Same-frame clone churn stays 100% in wasm with zero JS makeClone/disposeTarget calls.
        const b = new ProjectBuilder('wasm_clone_churn');
        b.variable('hits', 0);
        const menu = name => b.block('control_create_clone_of_menu', {fields: {CLONE_OPTION: [name, null]}, shadow: true});
        b.flag([
            b.stmt('control_repeat', {
                TIMES: 200,
                SUBSTACK: b.stmt('control_create_clone_of', {CLONE_OPTION: menu('tester')})
            })
        ]);
        attachBody(b, topHat(b, 'control_start_as_clone'), [
            b.changeVar('hits', 1),
            b.stmt('control_delete_this_clone')
        ]);
        const runtime = await compileBuilt(b, {
            edit: json => {
                const [stage, sprite] = json.targets;
                stage.variables.v_hits = sprite.variables.v_hits;
                delete sprite.variables.v_hits;
                sprite.visible = false;
            }
        });
        let makeCalls = 0, delCalls = 0;
        const orig = runtime.originalTargets[1];
        const origMake = orig.makeClone.bind(orig);
        orig.makeClone = () => (makeCalls++, origMake());
        const origDel = runtime.disposeTarget.bind(runtime);
        runtime.disposeTarget = (...a) => (delCalls++, origDel(...a));
        runtime.greenFlag();
        stepBuilt(runtime, 12);
        const hitsVar = runtime.targets[0].variableByName('hits');
        assert.equal(runtime.targets[0].readVariable(hitsVar), 200, 'all 200 clones ran');
        assert.equal(runtime.cloneCounter, 0, 'all clones deleted');
        assert.equal(makeCalls, 0, 'wasm fast path avoided JS makeClone');
        assert.equal(delCalls, 0, 'wasm fast path avoided JS disposeTarget');
        const sp = (runtime.scheduler.i32[runtime.scheduler.s + 22] >>> 2) + 12;
        assert.equal(runtime.scheduler.i32[sp + 10], 1, 'pool reused one body');
    }

    {
        // 2. Clones of clones, exact layer order after mid-chain deletion, and touching sees live clones.
        const b = new ProjectBuilder('wasm_clone_layers_touching');
        b.variable('gen', 0);
        b.variable('touched', 0);
        b.flag([
            b.setVar('gen', 1),
            b.stmt('control_create_clone_of', {CLONE_OPTION: S('_myself_')}),
            b.stmt('control_wait', {DURATION: 0}),
            b.stmt('control_wait', {DURATION: 0}),
            b.stmt('control_wait', {DURATION: 0}),
            b.stmt('control_if', {
                CONDITION: b.expr('sensing_touchingobject', {TOUCHINGOBJECTMENU: S('tester')}),
                SUBSTACK: b.setVar('touched', 1)
            })
        ]);
        attachBody(b, topHat(b, 'control_start_as_clone'), [
            b.stmt('motion_setx', {X: b.variableExpr('gen')}),
            b.stmt('control_if', {
                CONDITION: b.expr('operator_lt', {OPERAND1: b.variableExpr('gen'), OPERAND2: 3}),
                SUBSTACK: b.chain([
                    b.changeVar('gen', 1),
                    b.stmt('control_create_clone_of', {CLONE_OPTION: S('_myself_')})
                ])
            }),
            b.stmt('control_wait', {DURATION: 0}),
            b.stmt('control_if', {
                CONDITION: b.expr('operator_equals', {OPERAND1: b.expr('motion_xposition'), OPERAND2: 1}),
                SUBSTACK: b.stmt('control_delete_this_clone')
            })
        ]);
        let seenCandidates = null;
        const renderer = {
            touchingTargets (memory, selfPtr, candidates) {
                seenCandidates = candidates.slice();
                return candidates.length > 0;
            }
        };
        const runtime = await compileBuilt(b, {
            renderer,
            edit: json => { json.targets[1].visible = false; }
        });
        runtime.greenFlag();
        stepBuilt(runtime, 6);
        // Original (x=0) -> clone1 (x=1, deleted) -> clone2 (x=2) -> clone3 (x=3).
        // Layer order back-to-front: Stage, clone3 (x=3), clone2 (x=2), original (x=0).
        assert.deepEqual(runtime.executableTargets.map(t => t.isStage ? 'stage' : t.x), ['stage', 3, 2, 0]);
        assert.equal(runtime.cloneCounter, 2);
        assert.equal(builtTarget(runtime).readVariable(builtTarget(runtime).variableByName('touched')), 1);
        assert.equal(seenCandidates.length, 3, 'touching sees original + 2 surviving clones');
    }

    {
        // 3. 300 clone limit holds on wasm fast path, and deleting frees slots for new clones.
        const b = new ProjectBuilder('wasm_clone_limit');
        b.variable('ran', 0);
        b.variable('drop', 0);
        b.flag([
            b.stmt('control_repeat', {TIMES: 310, SUBSTACK: b.stmt('control_create_clone_of', {CLONE_OPTION: S('_myself_')})}),
            b.setVar('drop', 1),
            b.stmt('control_wait', {DURATION: 0}),
            b.setVar('drop', 0),
            b.stmt('control_repeat', {TIMES: 5, SUBSTACK: b.stmt('control_create_clone_of', {CLONE_OPTION: S('_myself_')})})
        ]);
        attachBody(b, topHat(b, 'control_start_as_clone'), [
            b.changeVar('ran', 1),
            b.stmt('control_wait_until', {CONDITION: b.expr('operator_equals', {OPERAND1: b.variableExpr('drop'), OPERAND2: 1})}),
            b.stmt('control_delete_this_clone')
        ]);
        const runtime = await compileBuilt(b, {
            edit: json => {
                const [stage, sprite] = json.targets;
                for (const id of ['v_ran', 'v_drop']) { stage.variables[id] = sprite.variables[id]; delete sprite.variables[id]; }
                sprite.visible = false;
            }
        });
        runtime.greenFlag();
        stepBuilt(runtime, 20);
        const ranVar = runtime.targets[0].variableByName('ran');
        assert.equal(runtime.targets[0].readVariable(ranVar), 305, '300 before limit + 5 after clearing');
        assert.equal(runtime.cloneCounter, 5);
    }

    {
        // 4. Local scalar + list copying on wasm fast path, monitor isolation, and frame-end pool flush.
        const b = new ProjectBuilder('wasm_clone_vars_lists');
        b.variable('local_v', 'orig');
        b.list('local_l', [10, 'hi']);
        b.list('out');
        b.flag([
            b.stmt('control_create_clone_of', {CLONE_OPTION: S('_myself_')}),
            b.stmt('control_wait', {DURATION: 0}),
            b.stmt('control_create_clone_of', {CLONE_OPTION: S('_myself_')})
        ]);
        attachBody(b, topHat(b, 'control_start_as_clone'), [
            b.addList('out', b.variableExpr('local_v')),
            b.addList('out', b.expr('data_lengthoflist', {}, {LIST: ['local_l', 'l_local_l']})),
            b.setVar('local_v', 'mutated'),
            b.addList('local_l', 'extra'),
            b.stmt('control_delete_this_clone')
        ]);
        const runtime = await compileBuilt(b, {
            edit: json => {
                const [stage, sprite] = json.targets;
                stage.lists.l_out = sprite.lists.l_out;
                delete sprite.lists.l_out;
                sprite.visible = false;
            }
        });
        runtime.greenFlag();
        stepBuilt(runtime, 4);
        const stage = runtime.targets[0], orig = runtime.originalTargets[1];
        const out = stage.readListItems(stage.listById('l_out'), 0, 10);
        assert.deepEqual(out, ['orig', 2, 'orig', 2], 'second clone sees original vars/lists, not first clone mutations');
        assert.equal(orig.readVariable(orig.variableByName('local_v')), 'orig', 'original scalar untouched for monitors');
        assert.deepEqual(orig.readListItems(orig.listById('l_local_l'), 0, 10), [10, 'hi'], 'original list untouched');
        assert.equal(runtime.scheduler.i32[runtime.scheduler.s + 31], 0, 'dirty pool flushed at frame end');
    }

    {
        // 5. Two clone hats: deletion while another thread waits, stop other scripts, and delete inside a custom block.
        const b = new ProjectBuilder('wasm_clone_multi_hat');
        b.variable('gate', 0);
        b.variable('mode', 0);
        b.list('log');
        const delProc = b.procedure('kill_now', [], [b.stmt('control_delete_this_clone'), b.addList('log', S('bad-after-proc-del'))]);
        b.flag([
            b.setVar('mode', 1),
            b.stmt('control_create_clone_of', {CLONE_OPTION: S('_myself_')}),
            b.stmt('control_wait', {DURATION: 0}),
            b.setVar('mode', 2),
            b.stmt('control_create_clone_of', {CLONE_OPTION: S('_myself_')}),
            b.stmt('control_wait', {DURATION: 0}),
            b.setVar('mode', 3),
            b.stmt('control_create_clone_of', {CLONE_OPTION: S('_myself_')}),
            b.stmt('control_wait', {DURATION: 0}),
            b.setVar('gate', 1),
            b.stmt('control_wait', {DURATION: 0}),
            // Deleting the original does nothing and keeps running.
            b.stmt('control_delete_this_clone'),
            b.addList('log', S('orig-alive'))
        ]);
        attachBody(b, topHat(b, 'control_start_as_clone'), [
            b.stmt('control_wait_until', {CONDITION: b.expr('operator_equals', {OPERAND1: b.variableExpr('gate'), OPERAND2: 1})}),
            b.addList('log', S('leaked-wait'))
        ]);
        attachBody(b, topHat(b, 'control_start_as_clone'), [
            b.stmt('control_if', {
                CONDITION: b.expr('operator_equals', {OPERAND1: b.variableExpr('mode'), OPERAND2: 1}),
                SUBSTACK: b.chain([b.stmt('control_delete_this_clone'), b.addList('log', S('bad-after-del'))])
            }),
            b.stmt('control_if', {
                CONDITION: b.expr('operator_equals', {OPERAND1: b.variableExpr('mode'), OPERAND2: 2}),
                SUBSTACK: b.chain([b.stmt('control_stop', {}, {STOP_OPTION: ['other scripts in sprite', null]}), b.addList('log', S('stop-others-ok')), b.stmt('control_delete_this_clone')])
            }),
            b.stmt('control_if', {
                CONDITION: b.expr('operator_equals', {OPERAND1: b.variableExpr('mode'), OPERAND2: 3}),
                SUBSTACK: b.chain([b.callProc(delProc, []), b.addList('log', S('bad-after-call'))])
            })
        ]);
        const runtime = await compileBuilt(b, {
            edit: json => {
                const [stage, sprite] = json.targets;
                for (const id of ['v_gate', 'v_mode']) { stage.variables[id] = sprite.variables[id]; delete sprite.variables[id]; }
                stage.lists.l_log = sprite.lists.l_log;
                delete sprite.lists.l_log;
                sprite.visible = false;
            }
        });
        runtime.greenFlag();
        stepBuilt(runtime, 8);
        const stage = runtime.targets[0];
        assert.deepEqual(stage.readListItems(stage.listById('l_log'), 0, 20), ['stop-others-ok', 'orig-alive']);
        assert.equal(runtime.cloneCounter, 0);
    }

    {
        // 6. Fallback inputs that must miss the wasm fast path: sound effects, extension state,
        //    and deleting a materialized clone across frames (then returning its body to the wasm pool).
        const b = new ProjectBuilder('wasm_clone_fallbacks');
        b.variable('kill', 0);
        b.flag([
            b.stmt('sound_seteffectto', {VALUE: 42}, {EFFECT: ['PITCH', null]}),
            b.stmt('control_create_clone_of', {CLONE_OPTION: S('_myself_')}),
            b.stmt('control_wait', {DURATION: 0}),
            b.setVar('kill', 1)
        ]);
        attachBody(b, topHat(b, 'control_start_as_clone'), [
            b.stmt('control_wait_until', {CONDITION: b.expr('operator_equals', {OPERAND1: b.variableExpr('kill'), OPERAND2: 1})}),
            b.stmt('control_delete_this_clone')
        ]);
        const runtime = await compileBuilt(b, {
            edit: json => {
                const [stage, sprite] = json.targets;
                stage.variables.v_kill = sprite.variables.v_kill;
                delete sprite.variables.v_kill;
                sprite.visible = false;
            }
        });
        let makeCalls = 0, delCalls = 0;
        const orig = runtime.originalTargets[1];
        const origMake = orig.makeClone.bind(orig);
        orig.makeClone = () => (makeCalls++, origMake());
        const origDel = runtime.disposeTarget.bind(runtime);
        runtime.disposeTarget = (...a) => (delCalls++, origDel(...a));
        runtime.greenFlag();
        stepBuilt(runtime, 2);
        const clone = runtime.targets.find(t => !t.isOriginal && !t.isStage);
        assert.ok(clone, 'fallback created clone with sound effects');
        assert.equal(clone.soundEffects.pitch, 42, 'sound effect pitch copied via JS fallback');
        assert.equal(makeCalls, 1, 'B_SLOW forced JS makeClone fallback');
        stepBuilt(runtime, 3);
        assert.equal(runtime.cloneCounter, 0, 'materialized clone deleted via JS fallback');
        assert.equal(delCalls, 1, 'materialized clone used JS disposeTarget fallback');
    }
    console.log('ok - wasm clone fast paths and fallbacks');
})();

// Warming makes V8 compile the wasm functions while a project loads. Its guard returns at once,
// so no script runs, no variable or list changes, and the real runtime is not touched.
{
    // Export signatures come from the runtime's bytes, for the throwaway instance to call.
    const rtBytes = compiledWasm('rt');
    const exports = wasmExports(new Uint8Array(rtBytes));
    assert.deepEqual(exports.find(x => x.name === 'rt_join'), {name: 'rt_join', params: ['i64', 'i64']});
    assert.deepEqual(exports.find(x => x.name === 'rt_goto'), {name: 'rt_goto', params: ['i32', 'f64', 'f64']});
    assert.ok(exports.some(x => x.name === 'rt_list_get' && x.params[0] === 'i32' && x.params[1] === 'i64'));
    // Warming the runtime's exports leaves another instance's memory alone.
    const real = ((await WebAssembly.instantiate(rtBytes)).instance).exports;
    real.rt_init();
    const before = new Uint8Array(real.memory.buffer).slice(0, 64);
    const warmed = await warmRuntimeExports(rtBytes, new Uint8Array(rtBytes), 100, () => performance.now());
    assert.ok(warmed.calls > 100, `called runtime exports (${warmed.calls})`);
    assert.deepEqual(new Uint8Array(real.memory.buffer).slice(0, 64), before, 'throwaway instance left the real one alone');

    const b = new ProjectBuilder('warm');
    b.variable('n', 0);
    b.flag([
        b.setVar('n', 1),
        b.stmt('control_repeat', {TIMES: 3, SUBSTACK: b.chain([b.stmt('data_changevariableby', {VALUE: 2}, {VARIABLE: ['n', 'v_n']})])}),
        b.addList('log', S('done'))
    ]);
    const make = async () => compileProject({
        projectBytes: Buffer.from(JSON.stringify(b.json())),
        rtBytes, bwcBytes: compiledWasm('bwc'),
        renderer: createFallbackRenderer(null), audio: null, env: {now: () => 1000, random: () => 0.5}
    });
    const warmResult = await make();
    assert.equal(typeof warmResult.runtime.projectExports.warm, 'function', 'generated module exports warm');
    assert.equal(warmResult.runtime.threads.length, 0);
    const readState = runtime => {
        const target = runtime.targets.find(t => !t.isStage && t.name === 'tester');
        const vars = (target.info.variables || []).map(v => [v.name, target.readVariable(v)]);
        const lists = (target.info.lists || []).map(l => [l.name, target.readListItems(l, 0, 10)]);
        return JSON.stringify({threads: runtime.threads.length, vars, lists});
    };
    const beforeWarm = readState(warmResult.runtime);
    await warmProject(warmResult, rtBytes, 1000, () => performance.now());
    assert.equal(readState(warmResult.runtime), beforeWarm, 'warming ran no script');
    // Twice, and the guard is down again afterwards: scripts still run the same as without warming.
    await warmProject(warmResult, rtBytes, 1000, () => performance.now());
    const control = (await make()).runtime;
    for (const runtime of [warmResult.runtime, control]) {
        runtime.greenFlag();
        stepBuilt(runtime, 4);
    }
    assert.equal(readState(warmResult.runtime), readState(control), 'warmed and unwarmed runs agree');
    assert.match(readState(warmResult.runtime), /"n",7.*"log",\["done"\]/);
    console.log('ok - warming wasm during load runs nothing and leaves behaviour unchanged');
}
