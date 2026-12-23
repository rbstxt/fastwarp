import Interpolator from '../../web/host/interpolate.js';
import {clearHoles, coverPixels, moveBox, boxPath} from '../../web/render/cover.js';
import assert from 'node:assert/strict';
import {makeRuntime} from './fakes.js';
import {createOracle} from './oracle.js';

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
        case 'stopOthers':
            runtime.stopForTarget(thread.target, thread);
            break;
        case 'stopAll':
            runtime.stopAll();
            return;
        case 'clone': {
            const source = action.name && action.name !== '_myself_' ? runtime.getSpriteTargetByName(action.name) : thread.target;
            if (source) source.makeClone();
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
        let generator = generations.get(context.framePtr);
        if (!generator) {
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

function createHost (scenario, log) {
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
        env: scenario.env || {}
    });
    return harness;
}

function compareScenario (name, scenario, commands) {
    const oracleLog = [], hostLog = [];
    const oracle = createOracle(scenario, oracleLog);
    const host = createHost(scenario, hostLog);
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
            assert.deepEqual(hostLog, oracleLog, `${name}: divergence after ${JSON.stringify(command)}`);
            assert.equal(host.runtime.threads.length, oracle.runtime.threads.length, `${name}: thread count after ${JSON.stringify(command)}`);
        }
    } finally {
        oracle.finish();
    }
    console.log(`ok - ${name}`);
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
    for (const box of [[], [0, 0, 1, 1], [0.1, 0.2, 0.9, 0.8], [0.4, 0.05, 0.6, 0.95], [0.25, 0.25, 0.7, 0.7]]) {
        if (!box.length) {
            for (const fisheye of [0.5, 1, 2]) for (const whirled of [false, true]) assert.deepEqual(moveBox(box, fisheye, whirled), []);
            continue;
        }
        const path = boxPath(box);
        for (const fisheye of [0.25, 0.5, 0.9, 1, 1.1, 2]) {
            for (const whirled of [false, true]) {
                const want = referenceMoveBox(box, fisheye, whirled);
                const got = moveBox(box, fisheye, whirled), cached = moveBox(box, fisheye, whirled, path);
                for (let i = 0; i < 4; i++) {
                    assert.ok(Math.abs(got[i] - want[i]) < 1e-12, `moveBox ${box} fisheye ${fisheye} whirled ${whirled}[${i}]`);
                    assert.equal(cached[i], got[i], `moveBox cached ${box} fisheye ${fisheye} whirled ${whirled}[${i}]`);
                }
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

console.log('scheduler comparison tests passed');
