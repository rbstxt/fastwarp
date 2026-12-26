// Loading-time costume preparation stops once the project has started, and starts again only for a new project.
// usage: node tests/host/variant-start-guard.mjs
import assert from 'node:assert/strict';
import Player from '../../web/host/player.js';

function element () {
    return {
        hidden: false,
        textContent: '',
        width: 0,
        height: 0,
        style: {setProperty () {}},
        classList: {add () {}, toggle () {}},
        addEventListener () {},
        setPointerCapture () {},
        getBoundingClientRect: () => ({left: 0, top: 0, width: 480, height: 360}),
        focus () {}
    };
}

function makePlayer () {
    const nodes = new Map();
    const root = {querySelector: selector => {
        if (!nodes.has(selector)) nodes.set(selector, element());
        return nodes.get(selector);
    }};
    const player = new Player(root, {headless: false});
    player.fitStage = () => {};
    player.setInterpolation = () => {};
    player.startLoop = () => {};
    player.prepareCostumes = () => {};
    return player;
}

function makeRuntime () {
    return {
        stageWidth: 480,
        stageHeight: 360,
        config: {framerate: 30, hq: false},
        flags: 0,
        stops: 0,
        threads: [],
        greenFlag () { this.flags++; },
        stopAll () { this.stops++; }
    };
}

function makeResult (runtime) {
    return {
        runtime,
        info: {monitors: []},
        pictureAccess: {},
        warmupSource: null
    };
}

const flush = async () => {
    for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve));
};

globalThis.window = {devicePixelRatio: 1, addEventListener () {}};
globalThis.requestAnimationFrame = () => 1;
globalThis.cancelAnimationFrame = () => {};

// Direct green-flag calls, including the reference API's path, count as starting the project.
// Stopping and restarting the same project keeps it started; loading a project again resets that state.
{
    const player = makePlayer();
    player.openCostumes = () => {};
    const runtime = makeRuntime();
    const costumes = {prepare: () => 0};
    player.renderer = {costumes, setHQ () {}};
    player.installRuntime(makeResult(runtime));
    assert.equal(player.started, false, 'a newly installed project has not started');
    runtime.greenFlag();
    assert.equal(player.started, true, 'a direct green-flag call marks the project started');
    assert.equal(runtime.flags, 1);
    runtime.stopAll();
    runtime.greenFlag();
    assert.equal(player.started, true, 'restarting the same project keeps the started state');
    assert.equal(runtime.flags, 2);
    const nextRuntime = makeRuntime();
    player.installRuntime(makeResult(nextRuntime));
    assert.equal(player.started, false, 'a newly loaded project may prepare before its first start');
    console.log('green-flag lifecycle: ok');
}

function openCostumesPlayer (costumes) {
    const player = Object.create(Player.prototype);
    player.runtime = {};
    player.renderer = {costumes};
    player.started = false;
    player.picturesReady = null;
    return player;
}

function controlledCostumes () {
    let release, prepareCount = 0, openAllCount = 0;
    const gate = new Promise(resolve => { release = resolve; });
    return {
        costumes: {
            closed: new Set(),
            openScript: () => Promise.resolve(),
            openSome: () => null,
            openAll: () => { openAllCount++; return gate; },
            prepare: () => { prepareCount++; }
        },
        release,
        counts: () => ({prepareCount, openAllCount})
    };
}

// Before the first start, finishing the lazy loader still prepares the small pictures.
{
    const c = controlledCostumes();
    const player = openCostumesPlayer(c.costumes);
    player.openCostumes({});
    await flush();
    assert.equal(c.counts().openAllCount, 1);
    c.release();
    await flush();
    assert.equal(c.counts().prepareCount, 1, 'prepare runs when loading finishes before the start');
    console.log('prepare before start: ok');
}

// If the flag is pressed while pictures are still opening, the large synchronous preparation is skipped.
// Any picture needed after that is still made by the draw path's existing variantFor call.
{
    const c = controlledCostumes();
    const player = openCostumesPlayer(c.costumes);
    player.openCostumes({});
    await flush();
    assert.equal(c.counts().openAllCount, 1);
    player.started = true;
    c.release();
    await flush();
    assert.equal(c.counts().prepareCount, 0, 'prepare does not run after the project started');
    console.log('start while loading: ok');
}

// A stop followed by another green flag is still the same started project: the guard stays on.
{
    const player = makePlayer();
    player.openCostumes = () => {};
    const runtime = makeRuntime();
    const costumes = {prepare: () => 0};
    player.renderer = {costumes, setHQ () {}};
    player.installRuntime(makeResult(runtime));
    runtime.greenFlag();
    runtime.stopAll();
    runtime.greenFlag();
    assert.equal(player.started, true);
    const c = controlledCostumes();
    player.renderer = {costumes: c.costumes};
    player.openCostumes = Player.prototype.openCostumes;
    player.openCostumes({});
    await flush();
    c.release();
    await flush();
    assert.equal(c.counts().prepareCount, 0, 'a restarted project does not resume speculative preparation');
    console.log('restart keeps guard: ok');
}

console.log('variant-start-guard: all tests passed');
