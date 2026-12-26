// What the renderer gives back: every GL object it makes is deleted when it is disposed, a lost
// context drops the queries and fences still in flight, the wasm working memory is freed when a
// project is replaced, and a stamp whose picture is still loading is held until it can be drawn.
// usage: node tests/host/render-life.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createRenderer} from '../../web/render/index.js';
import {Bounds} from '../../web/render/math.js';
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
        fenceSync: () => make('sync'),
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
    // A line upload leaves a view over the runtime's memory.
    v = renderer._memoryViews(e.memory);
    renderer._lineFloats(v, e.rt_alloc(40) >>> 0, 10);
    assert.ok(renderer._lineView);
    renderer._unchanged(renderer._memoryViews(e.memory), []);
    assert.ok(renderer._seen);
    renderer.stale = false;
    renderer.reset();
    for (const [name, ptr] of [['pen pack', pack], ['look list', list], ['look words', words], ['ahead places', ahead]]) {
        assert.ok(freed.includes(ptr), `${name} given back to the runtime`);
    }
    assert.equal(renderer.rt, null);
    assert.equal(renderer._penPackPtr, 0);
    assert.equal(renderer._ahead.at, 0);
    assert.equal(renderer._look.list, 0);
    assert.equal(renderer._look.words, 0);
    assert.equal(renderer._views, null, 'views of the old memory dropped');
    assert.equal(renderer._lineView, null, 'line view of the old memory dropped');
    assert.equal(renderer._seen, null, 'what the last frame looked like forgotten');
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
    renderer.costumes.unready.add(unused.costume);
    const target3 = sprite(e, -40, 0);
    e.rt_pen_stamp(target3);
    assert.equal(renderer.drawFrame(e.memory, e.rt_cmd(), [target3]), true, 'a ready stamp is not held for another costume');
    e.rt_cmd_reset();
    await renderer.costumes.open(unused.costume);
    // A picture that is still loading also holds the frame in a host that does not open lazily.
    const other = loadingCostume();
    renderer.costumes.costumes[1] = other.costume;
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

// 5b. The pictures the first frame shows are known before it is drawn, and can be made ready ahead.
{
    const {renderer, fake} = rendererWithGL();
    const {rt, e} = openRuntime();
    renderer.bindRuntime(rt);
    const shown = loadingCostume(), hiddenOne = loadingCostume();
    renderer.costumes.costumes[0] = shown.costume;
    renderer.costumes.costumes[1] = hiddenOne.costume;
    renderer.costumes.unready.add(shown.costume);
    renderer.costumes.unready.add(hiddenOne.costume);
    const target = sprite(e), hidden = sprite(e);
    const n = new Int32Array(e.memory.buffer);
    n[(hidden >>> 2) + 25] = 0;
    n[(hidden >>> 2) + 24] = 1;
    const wants = renderer.frameWants(e.memory, [target, hidden], 960, 720);
    assert.equal(wants.length, 1, 'a hidden sprite is not wanted');
    assert.equal(wants[0][0], shown.costume);
    assert.equal(wants[0][1], 200, 'wanted at the size of the canvas it is drawn in: 100 % of a 480 wide stage in 960 pixels');
    renderer.warmPicture(wants[0]);
    assert.equal(shown.costume.bitmapVariant, undefined, 'nothing is made while the picture is not open');
    await renderer.costumes.open(shown.costume);
    renderer.warmPicture(wants[0]);
    const variant = shown.costume.bitmapVariant;
    assert.ok(variant, 'the picture is on the GPU before the frame');
    assert.equal(hiddenOne.costume.bitmapVariant, undefined, 'a hidden picture is left alone');
    // The frame then uses it: no second one is made.
    assert.equal(renderer.drawFrame(e.memory, e.rt_cmd(), [target]), true);
    assert.equal(shown.costume.bitmapVariant, variant);
    renderer.dispose();
    assert.deepEqual(fake.alive(), []);
    console.log('warm: visible pictures known and made ahead, hidden ones left');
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
