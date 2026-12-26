// What the renderer gives back: every GL object it makes is deleted when it is disposed, a lost
// context drops the queries and fences still in flight, the wasm working memory is freed when a
// project is replaced, and a stamp whose picture is still loading is held until it can be drawn.
// usage: node tests/host/render-life.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createRenderer} from '../../web/render/index.js';
import {Bounds} from '../../web/render/math.js';
import {sparseCover} from '../../web/render/cover.js';
import {makeRuntime} from './fakes.js';

const rtBytes = fs.readFileSync(new URL('../../dist/rt.wasm', import.meta.url));

// A WebGL2 context that keeps count: each object is tracked from create to delete, and a delete of
// something not alive (or a second delete) fails.
function createGL () {
    const constants = new Map(), live = new Map(), state = new Map();
    const log = {draws: [], deletes: []};
    let nextId = 0, framebuffer = null, lost = false;
    const make = kind => {
        const object = {kind, id: ++nextId};
        if (!live.has(kind)) live.set(kind, new Set());
        live.get(kind).add(object);
        return object;
    };
    const kill = (kind, object) => {
        assert.ok(object && live.get(kind)?.delete(object), `deleted a ${kind} that was not alive`);
        log.deletes.push(`${kind}:${object.id}`);
    };
    const methods = {
        getExtension: () => null,
        getShaderParameter: () => true,
        getProgramParameter: (program, pname) => pname === gl.LINK_STATUS,
        getUniformLocation: (program, name) => ({program, name}),
        getAttachedShaders: () => [],
        getProgramInfoLog: () => '',
        getShaderInfoLog: () => '',
        getParameter: () => 4096,
        checkFramebufferStatus: () => gl.FRAMEBUFFER_COMPLETE,
        isContextLost: () => lost,
        clientWaitSync: () => gl.TIMEOUT_EXPIRED,
        getSyncParameter: (sync, pname) => pname === gl.SYNC_STATUS ? (state.get(sync)?.signaled ? gl.SIGNALED : gl.UNSIGNALED) : 0,
        getQueryParameter: (query, pname) => pname === gl.QUERY_RESULT_AVAILABLE ?
            state.get(query)?.available ?? false : state.get(query)?.result ?? 0,
        createProgram: () => make('program'), deleteProgram: object => kill('program', object),
        createShader: () => make('shader'), deleteShader: object => kill('shader', object),
        createTexture: () => make('texture'), deleteTexture: object => kill('texture', object),
        createBuffer: () => make('buffer'), deleteBuffer: object => kill('buffer', object),
        createVertexArray: () => make('vertexarray'), deleteVertexArray: object => kill('vertexarray', object),
        createSampler: () => make('sampler'), deleteSampler: object => kill('sampler', object),
        createFramebuffer: () => make('framebuffer'), deleteFramebuffer: object => kill('framebuffer', object),
        createRenderbuffer: () => make('renderbuffer'), deleteRenderbuffer: object => kill('renderbuffer', object),
        createQuery: () => {
            const query = make('query');
            state.set(query, {available: false, result: 0});
            return query;
        },
        deleteQuery: object => kill('query', object),
        fenceSync: () => {
            const sync = make('sync');
            state.set(sync, {signaled: false});
            return sync;
        },
        deleteSync: object => kill('sync', object),
        bindFramebuffer: (target, object) => { framebuffer = object || null; },
        drawArrays: (mode, first, count) => log.draws.push({instances: count, framebuffer}),
        drawArraysInstanced: (mode, first, count, instances) => log.draws.push({instances, framebuffer})
    };
    const gl = new Proxy({}, {
        get (target, key) {
            if (typeof key !== 'string') return undefined;
            if (key in methods) return methods[key];
            if (/^[A-Z0-9_]+$/.test(key)) {
                if (!constants.has(key)) constants.set(key, 0x1000 + constants.size);
                return constants.get(key);
            }
            return (methods[key] = () => undefined);
        }
    });
    return {
        gl, live, log,
        lose () { lost = true; },
        signal (sync) { state.get(sync).signaled = true; },
        alive () { return [...live].filter(([, set]) => set.size).map(([kind, set]) => `${kind}:${set.size}`); }
    };
}

function createCanvas (gl) {
    const listeners = new Map();
    return {
        width: 480, height: 360, listeners,
        getContext: () => gl,
        addEventListener (type, fn) { listeners.set(type, fn); },
        removeEventListener (type, fn) { if (listeners.get(type) === fn) listeners.delete(type); },
        dispatch (type) { listeners.get(type)?.({preventDefault () {}}); }
    };
}

function createDocument () {
    const context = () => ({
        clearRect () {}, setTransform () {}, drawImage () {}, getImageData: (x, y, w, h) => ({data: new Uint8ClampedArray(w * h * 4)}),
        measureText: () => ({width: 10}), fillText () {}, beginPath () {}, arc () {}, fill () {}, stroke () {}
    });
    return {
        createElement: () => ({width: 0, height: 0, style: {}, getContext: context}),
        fonts: {load: async () => []},
        getElementById: () => null,
        head: {appendChild () {}}
    };
}

globalThis.window ??= {devicePixelRatio: 1};
globalThis.document ??= createDocument();

function rendererWithGL (options = {width: 480, height: 360}) {
    const fake = createGL(), canvas = createCanvas(fake.gl);
    const renderer = createRenderer(canvas, options);
    return {renderer, fake, canvas};
}

function openRuntime () {
    const e = new WebAssembly.Instance(new WebAssembly.Module(rtBytes), {}).exports;
    e.rt_init();
    const freed = [];
    const rt = {memory: e.memory};
    for (const key of Object.keys(e)) if (typeof e[key] === 'function') rt[key] = (...args) => e[key](...args);
    const free = rt.rt_free;
    rt.rt_free = ptr => { freed.push(ptr >>> 0); return free(ptr); };
    return {rt, e, freed};
}

// The loader tells the runtime every costume's size.
function tellSizes (e, renderer) {
    const {costumes} = renderer.costumes, at = e.rt_metrics(costumes.length) >>> 3, d = new Float64Array(e.memory.buffer);
    costumes.forEach((c, i) => d.set([c.width, c.height, c.centerX, c.centerY], at + (i * 4)));
    // The store tells the batch about what it opens itself.
    costumes.forEach((c, id) => { c.id = id; if (renderer._batch) renderer._batch.costume(c); });
}

// A sprite as the compiler lays it out: at (x, y), facing 90, size 100, costume 0, visible.
function sprite (e, x = 0, y = 0) {
    const ptr = e.rt_alloc(272) >>> 0;
    new Uint8Array(e.memory.buffer).fill(0, ptr, ptr + 272);
    const d = new Float64Array(e.memory.buffer), n = new Int32Array(e.memory.buffer);
    d[(ptr >>> 3)] = x; d[(ptr >>> 3) + 1] = y; d[(ptr >>> 3) + 2] = 90; d[(ptr >>> 3) + 3] = 100;
    n[(ptr >>> 2) + 25] = 1; n[(ptr >>> 2) + 27] = 0; n[(ptr >>> 2) + 47] = 0; n[(ptr >>> 2) + 48] = 1;
    return ptr;
}

// A bitmap costume as CostumeStore.addCostume leaves it while its picture is still loading.
function loadingCostume (width = 100, height = 100) {
    const source = {width, height};
    const costume = {
        type: 'bitmap', width, height, centerX: width / 2, centerY: height / 2,
        pixelWidth: width, pixelHeight: height, source: null, imageLoaded: false,
        variants: new Map(), silhouette: {update () {}, unlazy () {}, _colorData: null}, maxTextureScale: 1,
        open: async () => { costume.source = source; }
    };
    return {costume, source};
}

// 1. Disposing deletes every GL object the renderer made, including the fences and queries in flight.
{
    const {renderer, fake, canvas} = rendererWithGL();
    const {rt, e} = openRuntime();
    renderer.bindRuntime(rt);
    const {costume} = loadingCostume();
    renderer.costumes.costumes[0] = costume;
    tellSizes(e, renderer);
    renderer.costumes.unready.add(costume);
    const target = sprite(e);
    e.rt_pen_stamp(target);
    assert.equal(renderer.drawFrame(e.memory, e.rt_cmd(), [target]), false, 'held until the stamp picture opens');
    await costume.opening;
    assert.equal(renderer.drawFrame(e.memory, e.rt_cmd(), [target]), true);
    e.rt_cmd_reset();
    // A fullscreen opaque sprite asks whether its texture is solid: a query stays in flight.
    const variant = renderer.costumes.variantFor(costume, 100, 100);
    assert.ok(variant && variant.holder, 'costume variant made');
    for (let i = 0; i < 3; i++) renderer._isFullSolid(variant);
    assert.ok(variant._solidQuery, 'solid query started');
    // Two frames submitted: two fences the GPU has not finished.
    renderer.drew = true; renderer.submit();
    renderer.drew = true; renderer.submit();
    assert.equal(renderer.fences.length, 2);
    // The repeated-pen check leaves a query in flight too.
    assert.equal(renderer._penAgain(2), 2);
    renderer._penSettle();
    assert.ok(renderer._calm.query, 'pen query started');
    assert.equal(canvas.listeners.size, 2, 'context loss and restore listeners installed');
    renderer.dispose();
    assert.deepEqual(fake.alive(), [], 'every GL object is deleted by dispose');
    assert.equal(renderer.fences.length, 0);
    assert.equal(canvas.listeners.size, 0, 'context loss listener removed by dispose');
    console.log('dispose: every GL object deleted');
}

// 2. A lost context deletes the queries and fences still in flight and drops them.
{
    const {renderer, fake, canvas} = rendererWithGL();
    const {costume} = loadingCostume();
    renderer.costumes.costumes[0] = costume;
    const variant = {width: 64, height: 64, u: 0, v: 0, textureWidth: 64, textureHeight: 64, texture: null, partial: false};
    const holder = {texture: fake.gl.createTexture(), bytes: 100, lastUse: 0, variants: [variant]};
    renderer.costumes.holders.add(holder);
    for (let i = 0; i < 3; i++) renderer._isFullSolid(variant);
    assert.ok(variant._solidQuery);
    assert.equal(renderer._penAgain(2), 2);
    renderer._penSettle();
    renderer.drew = true; renderer.submit();
    renderer.drew = true; renderer.submit();
    assert.equal(renderer.fences.length, 2);
    fake.lose();
    canvas.dispatch('webglcontextlost');
    assert.equal(renderer.fences.length, 0, 'fences dropped on context loss');
    assert.equal(renderer._calm, null, 'pen query dropped on context loss');
    assert.equal(variant._solidQuery, null, 'solid query dropped on context loss');
    assert.equal(fake.live.get('sync')?.size ?? 0, 0, 'sync objects deleted on context loss');
    assert.equal(fake.live.get('query')?.size ?? 0, 0, 'queries deleted on context loss');
    renderer.dispose();
    assert.equal(fake.live.get('sync')?.size ?? 0, 0);
    assert.equal(fake.live.get('query')?.size ?? 0, 0);
    console.log('context loss: queries and fences deleted');
}

// 3. A costume texture evicted for room takes its pending query with it.
{
    const {renderer, fake} = rendererWithGL();
    const {costume} = loadingCostume();
    renderer.costumes.costumes[0] = costume;
    const variant = {width: 64, height: 64, u: 0, v: 0, textureWidth: 64, textureHeight: 64, texture: null, partial: false, level: 0, costume};
    for (let i = 0; i < 3; i++) renderer._isFullSolid(variant);
    assert.ok(variant._solidQuery);
    const holder = {texture: fake.gl.createTexture(), bytes: 1e12, lastUse: 0, variants: [variant]};
    renderer.costumes.holders.add(holder);
    renderer.costumes.bytes = holder.bytes;
    renderer.costumes.time = 10;
    costume.variants.set(0, variant);
    renderer.costumes._evict();
    assert.equal(renderer.costumes.holders.has(holder), false, 'evicted');
    assert.equal(fake.live.get('query')?.size ?? 0, 0, 'evicted variant query deleted');
    renderer.dispose();
    assert.deepEqual(fake.alive(), []);
    console.log('eviction: pending query deleted with its texture');
}

// 3b. The sparse GPU cover stays whole while it waits, uses the 32x32 answer when the fence
// finishes, and drops the request cleanly when the context goes.
{
    // The packing used by the pixel-pack buffer: slot 1 starts after one 32-pixel picture in every row.
    const packed = new Uint8Array(32 * 32 * 16 * 4);
    packed[(((9 * 32 * 16) + (32 + 11)) * 4)] = 1;
    const converted = sparseCover(packed, 1);
    assert.equal(converted.filled[(4 * 16) + 5], 1, 'slot-local sparse cell converted');
    assert.equal(converted.filled[0], 0, 'other slots do not leak into the cover');
    assert.deepEqual(converted.box, [10 / 32, 8 / 32, 13 / 32, 11 / 32], 'box is one sparse cell outside the ink');
    assert.equal(sparseCover(packed, 2).box.length, 0, 'a slot with no ink stays empty');

    const {renderer, fake, canvas} = rendererWithGL();
    const batch = {coverings: [], cover (costume) { this.coverings.push(costume); }, release () {}, forgetGL () {}};
    renderer._batch = batch;
    const texture = fake.gl.createTexture();
    const costume = {type: 'bitmap', pixelWidth: 64, pixelHeight: 64, cover: null};
    const variant = {costume, texture, width: 64, height: 64, partial: false, level: 0, u: 0, v: 0, uw: 1, vh: 1, textureWidth: 64, textureHeight: 64};
    assert.equal(renderer._askSparseCover(costume, variant), true, 'cover inspection queued');
    renderer._pollSparseCovers();
    const look = renderer._coverLook;
    assert.ok(look && look.sync, 'GPU inspection is in flight');
    assert.equal(costume.cover, null, 'incomplete inspection leaves the costume whole');
    renderer._pollSparseCovers();
    assert.equal(costume.cover, null, 'an unsignaled fence still leaves it whole');
    // x=5, y=7 in the first 32x32 picture. The runtime cover grid folds this to x=2, y=3.
    look.data[(((7 * 32 * 16) + 5) * 4)] = 1;
    fake.signal(look.sync);
    renderer._pollSparseCovers();
    assert.ok(costume.cover, 'signaled inspection installs a cover');
    assert.equal(costume.cover.sparse, true);
    assert.equal(costume.cover.filled[(3 * 16) + 2], 1, '32x32 cell folded into the 16x16 cover');
    assert.equal(costume.cover.opaque, null, 'opacity is not guessed');
    assert.equal(batch.coverings[0], costume, 'the batch receives the finished cover');
    fake.gl.deleteTexture(texture);
    renderer.dispose();
    assert.deepEqual(fake.alive(), [], 'sparse cover GL objects deleted by dispose');

    const second = rendererWithGL();
    second.renderer._batch = {cover () {}, release () {}, forgetGL () {}};
    const texture2 = second.fake.gl.createTexture();
    const waiting = {type: 'bitmap', pixelWidth: 64, pixelHeight: 64, cover: null};
    const variant2 = {costume: waiting, texture: texture2, width: 64, height: 64, partial: false, level: 0, u: 0, v: 0, uw: 1, vh: 1, textureWidth: 64, textureHeight: 64};
    second.renderer._askSparseCover(waiting, variant2);
    second.renderer._pollSparseCovers();
    assert.ok(second.renderer._coverLook.sync, 'second inspection in flight');
    second.fake.lose();
    second.canvas.dispatch('webglcontextlost');
    assert.equal(waiting._gpuCover, null, 'context loss drops the pending request');
    assert.equal(waiting.cover, null, 'context loss never installs a partial answer');
    assert.equal(second.fake.live.get('sync')?.size ?? 0, 0, 'sparse cover sync deleted on context loss');
    const pendingSvg = {
        type: 'svg', width: 1200, height: 1200, cover: null, _gpuCover: {}, sourceSize: 1,
        source: {naturalWidth: 1200, naturalHeight: 1200}
    };
    assert.equal(second.renderer.costumes._visibleRegion(pendingSvg, 1), null, 'a pending GPU answer is not replaced by a CPU scan');
    second.renderer.dispose();
    console.log('sparse cover: waiting is whole, completion is conservative, context loss is clean');
}

// 3c. The batch hands the variant it just used to the sparse inspection. Evicting its texture
// before the GPU run drops only the queued request; a replacement variant can still finish.
{
    const BATCH_EXAMINED = 11, BATCH_ANSWER = 18;
    const {renderer, fake} = rendererWithGL();
    const {rt, e} = openRuntime();
    renderer.bindRuntime(rt);
    const {costume} = loadingCostume(1024, 1024);
    renderer.costumes.costumes[0] = costume;
    tellSizes(e, renderer);
    await renderer.costumes.open(costume);
    const batch = renderer._batch, u32 = renderer._memoryViews(e.memory).u32, h = batch.at >>> 2;
    let variant = renderer.costumes.variantFor(costume, 100, 100);
    assert.ok(variant && variant.id !== undefined, 'full bitmap variant registered with the batch');
    u32[h + BATCH_ANSWER] = variant.id + 1;
    assert.equal(batch._examine(costume), false, 'the cover is not ready yet');
    assert.ok(!costume.cover, 'no synchronous CPU cover was installed');
    assert.ok(costume._gpuCover, 'the batch queued the GPU inspection');

    renderer.costumes.time = 10;
    renderer.costumes.bytes = 1e12;
    renderer.costumes._evict();
    assert.equal(variant.dropped, true, 'eviction marks the variant');
    assert.equal(costume._gpuCover, null, 'eviction drops the queued inspection before the texture goes');
    assert.equal(renderer._coverAsks.length, 0, 'the dropped inspection leaves the queue');
    assert.equal(renderer._askSparseCover(costume, variant), false, 'a dropped texture cannot answer later');

    variant = renderer.costumes.variantFor(costume, 100, 100);
    assert.ok(variant && !variant.dropped, 'replacement variant made');
    u32[h + BATCH_EXAMINED] = 0;
    u32[h + BATCH_ANSWER] = variant.id + 1;
    assert.equal(batch._examine(costume), false);
    assert.ok(costume._gpuCover, 'replacement variant queued');
    renderer._pollSparseCovers();
    assert.ok(renderer._coverLook.sync, 'replacement inspection in flight');
    renderer._coverLook.data[((3 * 32 * 16) + 4) * 4] = 1;
    fake.signal(renderer._coverLook.sync);
    renderer._pollSparseCovers();
    assert.ok(costume.cover, 'replacement answer installed');
    assert.equal(costume.cover.filled[(1 * 16) + 2], 1, 'batch-driven answer folded into the cover');
    assert.notEqual(u32[batch._costumeAt(costume) + 3], 0, 'runtime cover allocated');
    renderer.dispose();
    assert.deepEqual(fake.alive(), []);
    console.log('sparse cover: batch variant, eviction, and replacement are clean');
}

// 4. Replacing the project gives the wasm working memory back and lets go of the old memory.
{
    const {renderer, fake} = rendererWithGL();
    const {rt, e, freed} = openRuntime();
    renderer.bindRuntime(rt);
    let v = renderer._memoryViews(e.memory);
    renderer._ensurePenPack(v, 1000);
    const pack = renderer._penPackPtr;
    assert.ok(pack > 0);
    const target = sprite(e);
    renderer._sceneFor(target, [target]);
    const {list, words} = renderer._look;
    assert.ok(list > 0 && words > 0);
    // The places looked at ahead are worked out after the sprite moved the same way three times.
    const state = renderer._newTargetState();
    state.costume = {type: 'bitmap'};
    state.snapped = new Bounds();
    const scene = renderer._scene;
    scene.same = true;
    for (const x of [1, 2, 3]) { state.x = x; state.y = 0; renderer._lookAhead(state, target, null, 0, scene); }
    const ahead = renderer._ahead.at;
    assert.ok(ahead > 0, 'places looked at ahead allocated');
    renderer._unchanged([target]);
    const sprites = renderer._sprites.at;
    assert.ok(sprites > 0, 'draw records allocated');
    renderer.stale = false;
    renderer.reset();
    for (const [name, ptr] of [['pen pack', pack], ['look list', list], ['look words', words], ['ahead places', ahead], ['draw records', sprites]]) {
        assert.ok(freed.includes(ptr), `${name} given back to the runtime`);
    }
    assert.equal(renderer.rt, null);
    assert.equal(renderer._penPackPtr, 0);
    assert.equal(renderer._ahead.at, 0);
    assert.equal(renderer._look.list, 0);
    assert.equal(renderer._look.words, 0);
    assert.equal(renderer._views, null, 'views of the old memory dropped');
    assert.equal(renderer._sprites, null, 'what the last frame looked like forgotten');
    assert.equal(renderer.stale, true, 'the new project is drawn');
    // Binding another runtime, or disposing, gives back what the new one lent too.
    const second = openRuntime();
    renderer.bindRuntime(second.rt);
    renderer._ensurePenPack(renderer._memoryViews(second.e.memory), 1000);
    const pack2 = renderer._penPackPtr;
    renderer.dispose();
    assert.ok(second.freed.includes(pack2), 'dispose gives the pen pack back');
    assert.equal(renderer.rt, null);
    assert.deepEqual(fake.alive(), []);
    console.log('reset: wasm working memory given back, views dropped');
}

// 5. A stamp whose picture is still loading waits for it instead of being left out for good.
{
    const {renderer, fake} = rendererWithGL();
    const {rt, e} = openRuntime();
    renderer.bindRuntime(rt);
    const {costume, source} = loadingCostume();
    renderer.costumes.costumes[0] = costume;
    tellSizes(e, renderer);
    renderer.costumes.unready.add(costume);
    const target = sprite(e);
    e.rt_pen_stamp(target);
    // The frame is held: the pen commands are not consumed and the host is told to keep them.
    assert.equal(renderer.drawFrame(e.memory, e.rt_cmd(), [target]), false, 'frame held for the stamp picture');
    assert.equal(renderer.penWaiting, true);
    assert.equal(renderer.drawStats.stamps, 0);
    // What the host does: reset the command buffer only when the renderer consumed it.
    if (!renderer.penWaiting) e.rt_cmd_reset();
    // The picture arrives.
    await costume.opening;
    assert.equal(costume.imageLoaded, true);
    assert.equal(costume.source, source);
    assert.equal(renderer.drawFrame(e.memory, e.rt_cmd(), [target]), true, 'frame drawn once the picture is there');
    assert.equal(renderer.penWaiting, false);
    assert.equal(renderer.drawStats.stamps, 1, 'the stamp was drawn');
    assert.ok(fake.log.draws.some(draw => draw.framebuffer === renderer.penFramebuffer && draw.instances === 1), 'stamp drawn on the pen layer');
    e.rt_cmd_reset();
    // Another costume still loading does not hold a frame whose own stamps are ready.
    const unused = loadingCostume();
    renderer.costumes.costumes[2] = unused.costume;
    tellSizes(e, renderer);
    renderer.costumes.unready.add(unused.costume);
    const target3 = sprite(e, -40, 0);
    e.rt_pen_stamp(target3);
    assert.equal(renderer.drawFrame(e.memory, e.rt_cmd(), [target3]), true, 'a ready stamp is not held for another costume');
    e.rt_cmd_reset();
    await renderer.costumes.open(unused.costume);
    // A picture that is still loading also holds the frame in a host that does not open lazily.
    const other = loadingCostume();
    renderer.costumes.costumes[1] = other.costume;
    tellSizes(e, renderer);
    renderer.costumes.unready.add(other.costume);
    renderer.costumes.lazy = false;
    const target2 = sprite(e, 40, 40);
    new Int32Array(e.memory.buffer)[(target2 >>> 2) + 24] = 1;
    e.rt_pen_stamp(target2);
    assert.ok(renderer.missingImages(e.memory, e.rt_cmd(), [target2]) instanceof Promise, 'missingImages waits for a worn or stamped picture');
    await other.costume.opening;
    renderer.dispose();
    assert.deepEqual(fake.alive(), []);
    console.log('stamp: held until its picture is open, then drawn');
}

// 6. The host keeps the pen commands when the renderer held them for a readback or a frame.
{
    const {runtime, rt} = makeRuntime({scriptSpecs: [], behaviors: {}, targetCount: 1});
    let resets = 0;
    rt.rt_cmd_reset = () => { resets++; };
    const dv = runtime.values.dv;
    const put = () => { dv.setInt32(runtime.cmdPtr + 4, 1, true); };
    runtime.renderer = {stale: false, flushPen: () => false};
    put();
    runtime.flushPenForReadback();
    assert.equal(resets, 0, 'pen commands kept when the renderer held them');
    assert.equal(runtime.renderer.stale, true, 'and the frame asks to be drawn again');
    runtime.renderer = {stale: false, flushPen: () => true};
    put();
    runtime.flushPenForReadback();
    assert.equal(resets, 1, 'pen commands cleared when the renderer consumed them');
    runtime.renderer = {stale: false, missingImages: () => null, drawFrame: () => false};
    put();
    runtime.drawFrame();
    assert.equal(resets, 1, 'frame keeps its pen commands when the renderer held them');
    assert.equal(runtime.pictureChanged, true);
    runtime.renderer = {stale: false, missingImages: () => null, drawFrame: () => true};
    put();
    runtime.drawFrame();
    assert.equal(resets, 2, 'frame clears them when drawn');

    // A visible costume outside the eager set does not get one missing frame: the host keeps the
    // whole frame until missingImages says it is open, then draws it.
    let open = null, draws = 0;
    let missing = new Promise(resolve => { open = resolve; });
    runtime.renderer = {
        stale: false,
        missingImages: () => { const answer = missing; missing = null; return answer; },
        drawFrame: () => (draws++, true)
    };
    put();
    runtime.drawFrame();
    assert.ok(runtime.held instanceof Promise, 'frame held for the missing costume');
    assert.equal(draws, 0, 'nothing is drawn without its picture');
    assert.equal(resets, 2, 'its pen commands are kept too');
    open();
    await runtime.held;
    assert.equal(runtime.held, null);
    assert.equal(draws, 1, 'the same frame is drawn once the costume is open');
    assert.equal(resets, 3, 'only then are its pen commands consumed');
    console.log('host: held pen commands are kept and the frame is asked for again');
}
console.log('render-life PASS');
