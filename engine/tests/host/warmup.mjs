//# allFunctionsCalledOnLoad
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {Worker} from 'node:worker_threads';
import {compileProject} from '../../web/host/loader.js';
import {
    startWarmup, warmupEligible,
    WARMUP_MAX_RT_MEMORY_BYTES, WARMUP_MAX_STATIC_BYTES, WARMUP_MAX_WASM_BYTES
} from '../../web/host/warmup.js';
import {ProjectBuilder, S} from '../projects/builder.mjs';

const EMPTY_MODULE = new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0));
const workerURL = new URL('./warmup-node-worker.mjs', import.meta.url);

class BrowserishWorker {
    constructor (url, options) {
        this.worker = new Worker(url, options);
        this.worker.on('message', data => this.onmessage && this.onmessage({data}));
        this.worker.on('error', error => this.onerror && this.onerror({message: error.message}));
        this.worker.on('messageerror', error => this.onmessageerror && this.onmessageerror({message: error.message}));
    }
    postMessage (message, transfer) { this.worker.postMessage(message, transfer); }
    terminate () { return this.worker.terminate(); }
}

function memoryHash(memory) {
    const bytes = new Uint8Array(memory.buffer);
    let hash = 0;
    for (let i = 0; i < bytes.length; i++) hash = ((hash * 33) + bytes[i]) | 0;
    return hash;
}

const compiledWasm = name => readFileSync(new URL(`../../dist/${name}.wasm`, import.meta.url));
async function compileBuilt(builder, env = {}) {
    return await compileProject({
        projectBytes: Buffer.from(JSON.stringify(builder.json())),
        rtBytes: compiledWasm('rt'),
        bwcBytes: compiledWasm('bwc'),
        renderer: null,
        audio: null,
        env: {random: () => 0.5, ...env}
    });
}

function smallSource() {
    return {
        rtModule: EMPTY_MODULE,
        projectModule: EMPTY_MODULE,
        base: 16,
        staticSize: 16,
        imageLength: 0,
        wasmLength: 1,
        metricCount: 0,
        metrics: null,
        info: {}
    };
}

{
    const runtime = {memory: new WebAssembly.Memory({initial: 1})};
    assert.equal(warmupEligible(smallSource(), runtime, {deviceMemory: 8}), true);
    assert.equal(warmupEligible(smallSource(), runtime, {deviceMemory: 2}), false);
    assert.equal(warmupEligible(smallSource(), runtime, {deviceMemory: 1}), false);
    for (const patch of [
        {info: {unsupported: ['translate_getTranslate']}},
        {info: {videoSensing: true}},
        {wasmLength: WARMUP_MAX_WASM_BYTES + 1},
        {staticSize: WARMUP_MAX_STATIC_BYTES + 1}
    ]) assert.equal(warmupEligible({...smallSource(), ...patch}, runtime, {deviceMemory: 8}), false, JSON.stringify(patch));
    assert.equal(warmupEligible(smallSource(), {memory: {buffer: {byteLength: WARMUP_MAX_RT_MEMORY_BYTES + 1}}}, {deviceMemory: 8}), false);
    assert.equal(warmupEligible({...smallSource(), rtModule: null}, runtime, {deviceMemory: 8}), false);
    console.log('ok - warmup eligibility');
}

class FakeWorker {
    constructor () {
        this.posts = [];
        this.terminated = false;
        FakeWorker.last = this;
    }
    postMessage (...args) { this.posts.push(args); }
    terminate () { this.terminated = true; }
}

function fakeStart(options = {}) {
    const runtime = {memory: new WebAssembly.Memory({initial: 1})};
    return startWarmup(smallSource(), runtime, {
        WorkerImpl: FakeWorker,
        watchVisibility: false,
        budget: 10000,
        timeoutSlack: 10000,
        ...options
    });
}

{
    const warmup = fakeStart();
    assert.ok(warmup);
    const worker = FakeWorker.last;
    assert.equal(worker.posts.length, 1);
    const [message, transfer] = worker.posts[0];
    assert.equal(message.type, 'run');
    assert.equal(message.rtModule, EMPTY_MODULE);
    assert.equal(message.projectModule, EMPTY_MODULE);
    assert.equal(transfer.length, 2);
    warmup.cancel('flag');
    assert.deepEqual(await warmup.outcome, {reason: 'flag', terminated: true});
    assert.equal(worker.terminated, true);
    // A second cancel is a no-op.
    warmup.cancel('project changed');
    console.log('ok - warmup cancel terminates worker');
}

{
    const warmup = fakeStart({budget: 1, timeoutSlack: 5});
    const outcome = await warmup.outcome;
    assert.equal(outcome.reason, 'timeout');
    assert.equal(outcome.terminated, true);
    assert.equal(FakeWorker.last.terminated, true);
    console.log('ok - silent worker is terminated from outside');
}

{
    const listeners = new Map();
    const oldDocument = globalThis.document;
    globalThis.document = {
        visibilityState: 'visible',
        addEventListener: (type, listener) => listeners.set(type, listener),
        removeEventListener: type => listeners.delete(type)
    };
    try {
        const runtime = {memory: new WebAssembly.Memory({initial: 1})};
        const warmup = startWarmup(smallSource(), runtime, {
            WorkerImpl: FakeWorker,
            budget: 10000,
            timeoutSlack: 10000
        });
        assert.ok(warmup);
        assert.equal(typeof listeners.get('visibilitychange'), 'function');
        globalThis.document.visibilityState = 'hidden';
        listeners.get('visibilitychange')();
        assert.deepEqual(await warmup.outcome, {reason: 'hidden', terminated: true});
        assert.equal(FakeWorker.last.terminated, true);
        assert.equal(listeners.has('visibilitychange'), false);
    } finally {
        if (oldDocument === undefined) delete globalThis.document;
        else globalThis.document = oldDocument;
    }
    console.log('ok - hidden tab terminates worker');
}

{
    // Blocks that would reach a person, sound, an extension service or the renderer are cheap no-ops
    // in the rehearsal. It still finishes, and the page's memory and thread state are bit-for-bit alone.
    const b = new ProjectBuilder('warmup_forbidden');
    b.flag([
        b.stmt('sensing_askandwait', {QUESTION: S('?')}),
        b.stmt('sound_play', {SOUND_MENU: S('1')}),
        b.stmt('music_setTempo', {TEMPO: 80}),
        b.stmt('text2speech_speakAndWait', {WORDS: S('hello')}),
        b.setVar('touch', b.expr('sensing_touchingobject', {TOUCHINGOBJECTMENU: S('_edge_')})),
        b.changeVar('x', 1)
    ]);
    const result = await compileBuilt(b);
    assert.deepEqual(result.info.unsupported || [], []);
    const before = memoryHash(result.runtime.memory);
    const warmup = startWarmup(result.warmupSource, result.runtime, {
        WorkerImpl: BrowserishWorker,
        workerURL,
        watchVisibility: false,
        budget: 500,
        timeoutSlack: 2000
    });
    assert.ok(warmup);
    const outcome = await warmup.outcome;
    assert.equal(outcome.reason, 'done', outcome.reason);
    assert.equal(memoryHash(result.runtime.memory), before);
    assert.equal(result.runtime.threads.length, 0);
    console.log('ok - rehearsal is isolated');
}

{
    // An ordinary small project runs in the worker, then the real page starts it normally.
    const b = new ProjectBuilder('warmup_small');
    b.flag([
        b.setVar('x', 1),
        b.stmt('control_repeat', {TIMES: 5, SUBSTACK: b.changeVar('x', 2)}),
        b.stmt('control_wait', {DURATION: 0}),
        b.addList('log', b.variableExpr('x'))
    ]);
    const result = await compileBuilt(b);
    const warmup = startWarmup(result.warmupSource, result.runtime, {
        WorkerImpl: BrowserishWorker,
        workerURL,
        watchVisibility: false,
        budget: 500,
        timeoutSlack: 2000
    });
    assert.ok(warmup);
    assert.equal((await warmup.outcome).reason, 'done');
    result.runtime.greenFlag();
    for (let i = 0; i < 4; i++) result.runtime.step();
    const target = result.runtime.targets.find(each => !each.isStage);
    assert.deepEqual(target.readListItems(target.info.lists[0]), [11]);
    console.log('ok - real start after rehearsal');
}

{
    // The worker's own memory ceiling stops the rehearsal instead of letting a runaway project
    // duplicate a large heap beside the real one.
    const b = new ProjectBuilder('warmup_memory_bound');
    b.flag([b.stmt('control_forever', {SUBSTACK: b.changeVar('x', 1)})]);
    const result = await compileBuilt(b);
    const warmup = startWarmup(result.warmupSource, result.runtime, {
        WorkerImpl: BrowserishWorker,
        workerURL,
        watchVisibility: false,
        budget: 500,
        timeoutSlack: 2000,
        maxMemoryBytes: 1
    });
    assert.ok(warmup);
    const outcome = await warmup.outcome;
    assert.equal(outcome.reason, 'done', outcome.reason);
    assert.ok(outcome.steps <= 2, `memory bound stopped after ${outcome.steps} steps`);
    console.log('ok - rehearsal memory growth is bounded');
}

{
    // A warp loop holds its first step for Scratch's half-second watchdog. The outside timer ends the
    // rehearsal long before that; the real runtime can still press the flag and step the same project.
    const b = new ProjectBuilder('warmup_stuck');
    b.variable('x', 0);
    const spin = b.procedure('spin', [], [b.stmt('control_forever', {SUBSTACK: b.changeVar('x', 1)})], {warp: true});
    b.flag([b.callProc(spin)]);
    const result = await compileBuilt(b);
    const warmup = startWarmup(result.warmupSource, result.runtime, {
        WorkerImpl: BrowserishWorker,
        workerURL,
        watchVisibility: false,
        budget: 20,
        timeoutSlack: 50
    });
    assert.ok(warmup);
    assert.equal((await warmup.outcome).reason, 'timeout');
    result.runtime.greenFlag();
    const started = Date.now();
    result.runtime.step();
    assert.ok(Date.now() - started < 1200, 'the real first step still ends');
    assert.equal(result.runtime.errors.length, 0);
    assert.ok(result.runtime.threads.length > 0, 'the endless loop itself is still there');
    console.log('ok - stuck first frame is cut off');
}
