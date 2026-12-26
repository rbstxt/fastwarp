// After a lost WebGL context the project goes on being drawn: the loss is cancelled so the browser
// restores the context, nothing is issued while it is gone, every GL object used after the restore
// was made after it, and the pen, costumes, bubbles and video come back.
// usage: node tests/host/render-context.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createRenderer} from '../../web/render/index.js';
import {Silhouette} from '../../web/render/silhouette.js';
import {VideoLayer} from '../../web/render/video.js';

const rtBytes = fs.readFileSync(new URL('../../dist/rt.wasm', import.meta.url));

// A WebGL2 context that knows generations. Objects made before a loss are invalid after the restore:
// using or deleting one then fails. While the context is lost only delete* calls are accepted.
function createGL () {
    const constants = new Map(), queryState = new Map(), objects = [];
    const log = {draws: [], calls: 0, whileLost: [], extensions: [], conventions: []};
    let nextId = 0, generation = 0, lost = false, framebuffer = null;
    const make = kind => {
        const object = {kind, id: ++nextId, generation, alive: true};
        objects.push(object);
        return object;
    };
    const isGL = value => !!value && typeof value === 'object' && typeof value.kind === 'string' && 'generation' in value;
    const check = (name, args) => {
        log.calls++;
        if (lost && !name.startsWith('delete')) {
            log.whileLost.push(name);
            throw new Error(`${name} called while the context is lost`);
        }
        for (const arg of args) {
            if (!isGL(arg)) continue;
            if (arg.generation !== generation) throw new Error(`${name} used a ${arg.kind} made before the restore`);
            if (!arg.alive) throw new Error(`${name} used a deleted ${arg.kind}`);
        }
    };
    const kill = (name, object) => {
        check(name, [object]);
        if (!object.alive) throw new Error(`${name} deleted a ${object.kind} twice`);
        object.alive = false;
    };
    const created = kind => () => { check(`create${kind}`, []); return make(kind); };
    const methods = {
        getExtension: name => {
            check('getExtension', []);
            log.extensions.push(name);
            if (name !== 'WEBGL_provoking_vertex') return null;
            const first = Symbol('first');
            return {
                FIRST_VERTEX_CONVENTION_WEBGL: first,
                provokingVertexWEBGL (mode) {
                    assert.equal(mode, first);
                    log.conventions.push(generation);
                }
            };
        },
        getShaderParameter: () => true,
        getProgramParameter: (program, pname) => { check('getProgramParameter', [program]); return pname === gl.LINK_STATUS; },
        getUniformLocation: (program, name) => { check('getUniformLocation', [program]); return {kind: 'location', generation, program, name, alive: true}; },
        getAttachedShaders: () => [],
        getProgramInfoLog: () => '',
        getShaderInfoLog: () => '',
        getParameter: () => { check('getParameter', []); return 4096; },
        checkFramebufferStatus: () => { check('checkFramebufferStatus', []); return gl.FRAMEBUFFER_COMPLETE; },
        isContextLost: () => lost,
        clientWaitSync: sync => { check('clientWaitSync', [sync]); return gl.TIMEOUT_EXPIRED; },
        getQueryParameter: (query, pname) => {
            check('getQueryParameter', [query]);
            return pname === gl.QUERY_RESULT_AVAILABLE ? false : 0;
        },
        createProgram: created('program'), createShader: created('shader'), createTexture: created('texture'),
        createBuffer: created('buffer'), createVertexArray: created('vertexarray'), createSampler: created('sampler'),
        createFramebuffer: created('framebuffer'), createRenderbuffer: created('renderbuffer'),
        createQuery: () => { check('createQuery', []); const query = make('query'); queryState.set(query, {available: false, result: 0}); return query; },
        fenceSync: () => { check('fenceSync', []); return make('sync'); },
        deleteProgram: object => kill('deleteProgram', object),
        deleteShader: object => kill('deleteShader', object),
        deleteTexture: object => kill('deleteTexture', object),
        deleteBuffer: object => kill('deleteBuffer', object),
        deleteVertexArray: object => kill('deleteVertexArray', object),
        deleteSampler: object => kill('deleteSampler', object),
        deleteFramebuffer: object => kill('deleteFramebuffer', object),
        deleteRenderbuffer: object => kill('deleteRenderbuffer', object),
        deleteQuery: object => kill('deleteQuery', object),
        deleteSync: object => kill('deleteSync', object),
        bindFramebuffer: (target, object) => { check('bindFramebuffer', [object]); framebuffer = object || null; },
        drawArrays: (mode, first, count) => { check('drawArrays', []); log.draws.push({generation, framebuffer, instances: count}); },
        drawArraysInstanced: (mode, first, count, instances) => {
            check('drawArraysInstanced', []);
            log.draws.push({generation, framebuffer, instances});
        }
    };
    const gl = new Proxy({}, {
        get (target, key) {
            if (typeof key !== 'string') return undefined;
            if (key in methods) return methods[key];
            if (/^[A-Z0-9_]+$/.test(key)) {
                if (!constants.has(key)) constants.set(key, 0x1000 + constants.size);
                return constants.get(key);
            }
            return (methods[key] = (...args) => { check(key, args); return undefined; });
        }
    });
    return {
        gl, log,
        get generation () { return generation; },
        lose () { lost = true; },
        restore () { lost = false; generation++; },
        // Objects made after the restore that were not deleted.
        aliveCurrent () { return objects.filter(object => object.generation === generation && object.alive); }
    };
}

function createCanvas (gl) {
    const listeners = new Map();
    let prevented = 0;
    return {
        width: 480, height: 360, listeners,
        getContext: () => gl,
        addEventListener (type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); },
        removeEventListener (type, fn) { listeners.get(type)?.delete(fn); },
        dispatch (type) { for (const fn of [...(listeners.get(type) || [])]) fn({preventDefault () { prevented++; }}); },
        get prevented () { return prevented; }
    };
}

function createDocument () {
    const context = () => ({
        clearRect () {}, setTransform () {}, drawImage () {}, getImageData: (x, y, w, h) => ({data: new Uint8ClampedArray(w * h * 4)}),
        measureText: () => ({width: 10}), fillText () {}, beginPath () {}, arc () {}, fill () {}, stroke () {},
        moveTo () {}, lineTo () {}, arcTo () {}, bezierCurveTo () {}, closePath () {}, save () {}, restore () {},
        translate () {}, scale () {}, fillRect () {}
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

function rendererWithGL () {
    const fake = createGL(), canvas = createCanvas(fake.gl);
    const renderer = createRenderer(canvas, {width: 480, height: 360});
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

// A sprite as the compiler lays it out: at (x, y), facing 90, size 100, visible, wearing costume `costume`.
function sprite (e, x, y, costume = 0, color = 0) {
    const ptr = e.rt_alloc(272) >>> 0;
    new Uint8Array(e.memory.buffer).fill(0, ptr, ptr + 272);
    const d = new Float64Array(e.memory.buffer), n = new Int32Array(e.memory.buffer);
    d[(ptr >>> 3)] = x; d[(ptr >>> 3) + 1] = y; d[(ptr >>> 3) + 2] = 90; d[(ptr >>> 3) + 3] = 100;
    d[(ptr >>> 3) + 5] = color;
    n[(ptr >>> 2) + 24] = costume; n[(ptr >>> 2) + 25] = 1; n[(ptr >>> 2) + 27] = 0; n[(ptr >>> 2) + 47] = 0; n[(ptr >>> 2) + 48] = 2;
    return ptr;
}

// A loaded bitmap costume with a real outline (for bubbles and the look block).
function bitmapCostume (width, height, color = [64, 160, 220, 255], open = null) {
    const source = {width, height};
    const data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < data.length; i += 4) { data[i] = color[0]; data[i + 1] = color[1]; data[i + 2] = color[2]; data[i + 3] = color[3]; }
    const silhouette = new Silhouette();
    silhouette.updatePixels(width, height, data, true);
    const costume = {
        type: 'bitmap', width, height, centerX: width / 2, centerY: height / 2,
        pixelWidth: width, pixelHeight: height, source, imageLoaded: true,
        variants: new Map(), silhouette, maxTextureScale: 1, largestMIPScale: 1,
        open: async () => {}
    };
    if (open) costume.open = open;
    return costume;
}

// 1. Loss while the project runs, scripts keep going without a GL call, then the restore rebuilds
//    everything and the frame is drawn again with objects made after the restore.
{
    const {renderer, fake, canvas} = rendererWithGL();
    const {rt, e} = openRuntime();
    renderer.bindRuntime(rt);
    renderer.setNeeds({effects: true, pen: true});
    const small = bitmapCostume(40, 30); // fits an atlas page
    const large = bitmapCostume(600, 500, [220, 90, 40, 255]); // a texture of its own
    renderer.costumes.costumes[0] = small;
    renderer.costumes.costumes[1] = large;
    tellSizes(e, renderer);
    const t0 = sprite(e, 0, 0, 0), t1 = sprite(e, 60, 20, 1, 80); // t1 has a color effect
    renderer.setBubble(t0, 'hello', false);
    const video = new VideoLayer(renderer);
    video.setVisible(true);
    video.updateFrame(new Uint8ClampedArray(480 * 360 * 4));
    video.setTransparency(0);
    e.rt_pen_clear();
    e.rt_pen_stamp(t0);
    assert.equal(renderer.drawFrame(e.memory, e.rt_cmd(), [t0, t1]), true);
    // Everything the audit names exists now.
    const page = small.bitmapVariant && small.bitmapVariant.holder;
    assert.ok(page && Array.isArray(page.free), 'small costume lives in an atlas page');
    assert.equal(large.bitmapVariant.inAtlas, false, 'large costume has a texture of its own');
    assert.equal(renderer.drawStats.stamps, 1);
    assert.ok(renderer.bubbles.bubbles.get(t0).texture, 'bubble texture made');
    assert.ok(video.texture && video.hasFrame);
    for (let i = 0; i < 3; i++) renderer._isFullSolid(large.bitmapVariant);
    assert.ok(large.bitmapVariant._solidQuery, 'solid check query in flight');
    assert.equal(renderer._penAgain(2), 2);
    renderer._penSettle();
    renderer.drew = true; renderer.submit();
    assert.ok(renderer._calm && renderer._clearQuery && renderer.fences.length === 1);
    const before = {
        quad: renderer.quadBuffer, solid: renderer.solidProgram, line: renderer.lineProgram, dummy: renderer._dummyTex,
        sampler: renderer.nearestSampler, vao: renderer.spriteVAO, pen: renderer.penTexture, penFb: renderer.penFramebuffer,
        bubble: renderer.bubbles.bubbles.get(t0).texture, video: video.texture,
        programs: renderer.instancePrograms.filter(Boolean).map(entry => entry.program)
    };

    // The context goes away.
    fake.lose();
    canvas.dispatch('webglcontextlost');
    assert.equal(canvas.prevented, 1, 'preventDefault on webglcontextlost');
    assert.equal(renderer._lost, true);
    assert.equal(renderer._calm, null);
    assert.equal(renderer._clearQuery, null);
    assert.equal(renderer.costumes.holders.size, 0);
    assert.equal(renderer.costumes.atlas.pages.length, 0);
    assert.equal(small.bitmapVariant, null);
    assert.equal(large.bitmapVariant, null);
    assert.equal(renderer.bubbles.bubbles.get(t0).texture, null);
    assert.equal(video.texture, null);
    assert.equal(renderer._programs.size, 0);
    assert.equal(renderer.instancePrograms.length, 0);
    assert.equal(renderer.penTexture, null);
    assert.equal(renderer.penLost, true);
    assert.equal(renderer.stale, true);
    assert.equal(renderer.fences.length, 0);

    // Scripts and the host go on while the context is gone: no GL call, no error, no hang.
    assert.equal(renderer.drawFrame(e.memory, e.rt_cmd(), [t0, t1]), true);
    assert.equal(renderer.flushPen(e.memory, e.rt_cmd()), true);
    assert.equal(renderer.missingImages(e.memory, e.rt_cmd(), [t0, t1]), null);
    renderer.drew = true; renderer.submit();
    assert.equal(renderer.isBehind(), false);
    renderer.finish();
    assert.equal(typeof renderer.touchingColor(e.memory, e.rt_cmd(), t0, [t0, t1]), 'boolean');
    const bounds = renderer.touchBounds(e.memory, t0);
    assert.ok(bounds && Number.isFinite(bounds.left) && bounds.right > bounds.left, 'bounds answered while lost');
    assert.equal(typeof renderer.touchingPoint(e.memory, t0, 0, 0), 'boolean');
    assert.equal(typeof renderer.touchingEdge(e.memory, t0), 'boolean');
    assert.equal(typeof renderer.touchingTargets(e.memory, t0, [t1]), 'boolean');
    assert.equal(typeof renderer.pick(e.memory, 0, 0, [t0, t1]), 'number');
    renderer.setBubble(t0, 'still here', false);
    renderer.setStageSize(320, 240);
    renderer.setStageSize(480, 360);
    renderer.resize(960, 720);
    renderer.resize(480, 360);
    assert.equal(renderer.costumes.prepareNext(), false);
    assert.equal(renderer.costumes.variantFor(small, 100, 100), null);
    video.updateFrame(new Uint8ClampedArray(480 * 360 * 4));
    assert.deepEqual(fake.log.whileLost, [], 'no GL call while the context is lost');

    // The context comes back.
    const drawsBefore = fake.log.draws.length;
    fake.restore();
    canvas.dispatch('webglcontextrestored');
    assert.equal(renderer._lost, false);
    assert.deepEqual(fake.log.conventions, [fake.generation - 1, fake.generation], 'first vertex selected on creation and restore');
    assert.equal(fake.log.extensions.filter(name => name === 'KHR_parallel_shader_compile').length, 2, 'extensions asked again');
    assert.notEqual(renderer.quadBuffer, before.quad);
    assert.notEqual(renderer.solidProgram, before.solid);
    assert.notEqual(renderer.lineProgram, before.line);
    assert.notEqual(renderer._dummyTex, before.dummy);
    assert.notEqual(renderer.nearestSampler, before.sampler);
    assert.notEqual(renderer.spriteVAO, before.vao);
    assert.ok(renderer.penTexture && renderer.penTexture !== before.pen, 'pen texture made again');
    assert.notEqual(renderer.penFramebuffer, before.penFb);
    assert.equal(renderer.penLost, true);
    assert.equal(renderer.stale, true);
    assert.equal(renderer.penEmpty, true);
    assert.equal(renderer.penSilDirty, true);
    assert.equal(renderer.texelBits, 16, 'texel answer asked again');
    assert.equal(renderer._calm, null);
    assert.ok(renderer._clearQuery && renderer._clearQuery.program.generation === fake.generation, 'solid-check program made again on restore');
    assert.equal(renderer.costumes.holders.size, 0, 'costume textures rebuilt on demand');
    assert.ok([...renderer._programs.values()].every(program => program.generation === fake.generation), 'no old sprite program kept');
    assert.equal(renderer.instancePrograms.length, 64);
    assert.ok(renderer.instancePrograms.filter(Boolean).length >= 3 && renderer.instancePrograms.filter(Boolean).every(entry => entry.ready && entry.program.generation === fake.generation));
    assert.ok(video.texture && video.texture.generation === fake.generation && video.program.generation === fake.generation && video.hasFrame === false);
    assert.ok(renderer.penTexture.generation === fake.generation && renderer.quadBuffer.generation === fake.generation);

    // Drawing again makes everything new and uses nothing from before the loss.
    assert.equal(renderer.drawFrame(e.memory, e.rt_cmd(), [t0, t1]), true);
    assert.equal(renderer.drawStats.stamps, 1, 'pen stamp drawn again');
    assert.ok(small.bitmapVariant && small.bitmapVariant.inAtlas && small.bitmapVariant.holder.texture.generation === fake.generation);
    assert.ok(renderer.costumes.atlas.pages.length > 0);
    assert.ok(large.bitmapVariant && large.bitmapVariant.texture.generation === fake.generation && !large.bitmapVariant.inAtlas);
    assert.ok(renderer.bubbles.bubbles.get(t0).texture && renderer.bubbles.bubbles.get(t0).texture.generation === fake.generation);
    assert.ok(renderer._programs.size > 0, 'sprite program for the bubble and video made again');
    assert.ok(renderer.instancePrograms.some(entry => entry && entry.program && entry.program.generation === fake.generation));
    const afterDraws = fake.log.draws.slice(drawsBefore);
    assert.ok(afterDraws.length > 0 && afterDraws.every(draw => draw.generation === fake.generation), 'every draw after the restore uses the new context');
    assert.ok(afterDraws.some(draw => draw.framebuffer === renderer.penFramebuffer && draw.instances === 1), 'stamp on the new pen layer');
    // Solid checks and the repeated-pen query start over on the new context.
    for (let i = 0; i < 3; i++) renderer._isFullSolid(large.bitmapVariant);
    assert.ok(large.bitmapVariant._solidQuery && large.bitmapVariant._solidQuery.generation === fake.generation);
    assert.equal(renderer._penAgain(2), 2);
    renderer._penSettle();
    assert.ok(renderer._calm && renderer._diffProgram.generation === fake.generation);
    renderer.drew = true; renderer.submit();
    assert.equal(renderer.fences.length, 1);
    renderer.dispose();
    assert.deepEqual(fake.aliveCurrent(), [], 'dispose deletes every object made after the restore');
    console.log('loss and restore: rebuilt, drawn again, nothing old used');
}

// 2. A picture that was let go (no source, or a closed one) is opened again from its bytes.
{
    const {renderer, fake, canvas} = rendererWithGL();
    const {rt, e} = openRuntime();
    renderer.bindRuntime(rt);
    let opened = 0;
    const gone = bitmapCostume(40, 30, [200, 40, 40, 255], async () => { opened++; gone.source = {width: 40, height: 30}; });
    gone.source = null;
    const closed = bitmapCostume(40, 30, [40, 200, 40, 255], async () => { opened++; closed.source = {width: 40, height: 30}; });
    closed.source = {width: 0, height: 0, close () {}};
    const kept = bitmapCostume(40, 30, [40, 40, 200, 255], async () => { opened += 100; });
    renderer.costumes.costumes[0] = gone;
    renderer.costumes.costumes[1] = closed;
    renderer.costumes.costumes[2] = kept;
    tellSizes(e, renderer);
    fake.lose();
    canvas.dispatch('webglcontextlost');
    fake.restore();
    canvas.dispatch('webglcontextrestored');
    assert.equal(kept.imageLoaded, true, 'a picture still in memory is kept');
    assert.equal(opened, 2, 'the two let-go pictures opened again, the kept one not');
    assert.ok(gone.opening && closed.opening, 'let-go pictures opened again');
    await Promise.all([gone.opening, closed.opening]);
    assert.equal(gone.imageLoaded, true);
    assert.equal(closed.imageLoaded, true);
    assert.ok(gone.source && gone.source.width === 40 && closed.source.width === 40);
    const t = sprite(e, 0, 0, 0);
    e.rt_pen_stamp(t);
    renderer.costumes.costumes[0] = gone;
    tellSizes(e, renderer);
    renderer.drawFrame(e.memory, e.rt_cmd(), [t]);
    assert.ok(gone.bitmapVariant && gone.bitmapVariant.texture.generation === fake.generation, 'drawn from the reopened picture');
    renderer.dispose();
    console.log('restore: let-go pictures opened again from their bytes');
}

// 3. A project replaced or a renderer disposed while the context is lost makes no GL call, and the
//    restore still brings the new state up.
{
    const {renderer, fake, canvas} = rendererWithGL();
    const {rt, e} = openRuntime();
    renderer.bindRuntime(rt);
    renderer.costumes.costumes[0] = bitmapCostume(40, 30);
    tellSizes(e, renderer);
    const t = sprite(e, 0, 0, 0);
    e.rt_pen_stamp(t);
    renderer.drawFrame(e.memory, e.rt_cmd(), [t]);
    fake.lose();
    canvas.dispatch('webglcontextlost');
    renderer.reset();
    assert.equal(renderer.costumes.lost, true);
    const video = new VideoLayer(renderer); // a project with video sensing loaded while lost
    assert.equal(video.texture, null);
    assert.equal(renderer.drawFrame(e.memory, e.rt_cmd(), [t]), true);
    assert.deepEqual(fake.log.whileLost, [], 'reset and a video layer while lost made no GL call');
    fake.restore();
    canvas.dispatch('webglcontextrestored');
    assert.equal(renderer._lost, false);
    assert.ok(renderer.penTexture && renderer.penTexture.generation === fake.generation);
    assert.ok(video.texture && video.texture.generation === fake.generation && video.program.generation === fake.generation, 'video layer made on restore');
    const blank = new WebAssembly.Memory({initial: 1});
    assert.equal(renderer.drawFrame(blank, 0, []), true);
    // Dispose while lost: no GL call either.
    fake.lose();
    canvas.dispatch('webglcontextlost');
    renderer.dispose();
    assert.deepEqual(fake.log.whileLost, [], 'dispose while lost made no GL call');
    // A restore after dispose is ignored.
    fake.restore();
    canvas.dispatch('webglcontextrestored');
    assert.equal(renderer._lost, true);
    assert.equal(renderer.penTexture, null);
    console.log('reset and dispose while lost: no GL call, restore ignored after dispose');
}

// 4. A renderer made while the context is already lost builds nothing until the restore.
{
    const fake = createGL();
    fake.lose();
    const canvas = createCanvas(fake.gl);
    const renderer = createRenderer(canvas, {width: 480, height: 360});
    assert.equal(renderer._lost, true);
    assert.equal(renderer.texelBits, 0);
    assert.equal(renderer.penTexture, null);
    assert.equal(renderer.costumes.lost, true);
    assert.deepEqual(fake.log.whileLost, [], 'construction while lost made no GL call');
    assert.equal(renderer.drawFrame(new WebAssembly.Memory({initial: 1}), 0, []), true);
    fake.restore();
    canvas.dispatch('webglcontextrestored');
    assert.equal(renderer._lost, false);
    assert.ok(renderer.texelBits >= 16 && renderer.texelBits <= 24, 'texel answer asked on the first restore');
    assert.ok(renderer.penTexture && renderer.penTexture.generation === fake.generation);
    assert.ok(renderer.quadBuffer.generation === fake.generation);
    assert.equal(renderer.costumes.lost, false);
    renderer.dispose();
    assert.deepEqual(fake.aliveCurrent(), [], 'dispose deletes every object made on the restore');
    console.log('made while lost: built on the first restore');
}

console.log('render-context PASS');
