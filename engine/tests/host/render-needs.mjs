// Which shaders the renderer compiles for a project: a project without graphic effects never gets the
// program with all of them, one without the pen never gets the line program, and both are made again
// when asked for, or when a line or an effect turns up without having been announced.
// usage: node tests/host/render-needs.mjs
import assert from 'node:assert/strict';
import {createRenderer} from '../../web/render/index.js';
import {projectNeeds} from '../../web/host/loader.js';

// A WebGL2 context that remembers the sources of the programs it links and every object it makes.
function createGL () {
    const constants = new Map(), live = new Map(), shaders = new Map(), programs = new Map(), sources = [];
    let nextId = 0;
    const make = kind => {
        const object = {kind, id: ++nextId};
        if (!live.has(kind)) live.set(kind, new Set());
        live.get(kind).add(object);
        return object;
    };
    const kill = (kind, object) => {
        assert.ok(object && live.get(kind)?.delete(object), `deleted a ${kind} that was not alive`);
    };
    const methods = {
        getExtension: () => null,
        getShaderParameter: () => true,
        getProgramParameter: (program, pname) => pname === gl.LINK_STATUS,
        getUniformLocation: (program, name) => ({program, name}),
        getAttachedShaders: program => programs.get(program)?.shaders || [],
        getProgramInfoLog: () => '',
        getShaderInfoLog: () => '',
        getParameter: () => 4096,
        checkFramebufferStatus: () => gl.FRAMEBUFFER_COMPLETE,
        isContextLost: () => false,
        clientWaitSync: () => gl.TIMEOUT_EXPIRED,
        getQueryParameter: () => false,
        createProgram: () => { const p = make('program'); programs.set(p, {shaders: [], fragment: ''}); return p; },
        deleteProgram: p => { kill('program', p); programs.delete(p); },
        createShader: type => { const s = make('shader'); shaders.set(s, {type, source: ''}); return s; },
        deleteShader: s => { kill('shader', s); shaders.delete(s); },
        shaderSource: (s, source) => { shaders.get(s).source = source; },
        attachShader: (p, s) => { const entry = programs.get(p); entry.shaders.push(s); if (shaders.get(s).type === gl.FRAGMENT_SHADER) entry.fragment = shaders.get(s).source; },
        linkProgram: p => { sources.push(programs.get(p).fragment); },
        createTexture: () => make('texture'), deleteTexture: o => kill('texture', o),
        createBuffer: () => make('buffer'), deleteBuffer: o => kill('buffer', o),
        createVertexArray: () => make('vertexarray'), deleteVertexArray: o => kill('vertexarray', o),
        createSampler: () => make('sampler'), deleteSampler: o => kill('sampler', o),
        createFramebuffer: () => make('framebuffer'), deleteFramebuffer: o => kill('framebuffer', o),
        createRenderbuffer: () => make('renderbuffer'), deleteRenderbuffer: o => kill('renderbuffer', o),
        createQuery: () => make('query'), deleteQuery: o => kill('query', o),
        fenceSync: () => make('sync'), deleteSync: o => kill('sync', o)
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
    return {gl, methods, sources, live};
}

const context = () => ({
    clearRect () {}, setTransform () {}, drawImage () {}, fillText () {}, beginPath () {}, arc () {}, fill () {}, stroke () {},
    measureText: () => ({width: 10}), getImageData: (x, y, w, h) => ({data: new Uint8ClampedArray(w * h * 4)})
});
globalThis.window ??= {devicePixelRatio: 1};
globalThis.document ??= {createElement: () => ({width: 0, height: 0, style: {}, getContext: context}), fonts: {load: async () => []}, getElementById: () => null, head: {appendChild () {}}};

const canvasWith = gl => ({
    width: 480, height: 360,
    getContext: () => gl,
    addEventListener () {}, removeEventListener () {}
});

const hasAllEffects = source => /#define COLOR\b/.test(source) && /#define FISHEYE\b/.test(source) && /#define MOSAIC\b/.test(source);
const hasEffectsNone = source => /#define COLOR\b/.test(source) === false;
const hasLine = source => /\bin vec4 v_lineColor/.test(source);
const hasSprite = source => /u_skins|u_skin\b/.test(source);
const hasSingle = source => /#define SINGLE\b/.test(source);

// 1. What the blocks of a project ask for.
{
    const json = text => new TextEncoder().encode(text);
    const plain = projectNeeds(json('{"targets":[{"blocks":{"a":{"opcode":"motion_movesteps"}}}]}'));
    assert.deepEqual(plain, {looks: false, effects: false, pen: false});
    assert.equal(projectNeeds(json('{"opcode":"looks_seteffectto"}')).effects, true);
    assert.equal(projectNeeds(json('{"opcode": "looks_changeeffectby"}')).effects, true);
    assert.equal(projectNeeds(json('{"opcode":"looks_cleargraphiceffects"}')).effects, false, 'clearing effects leaves them all zero');
    assert.equal(projectNeeds(json('{"opcode":"pen_penDown"}')).pen, true);
    assert.equal(projectNeeds(json('{"opcode": "pen_stamp"}')).pen, true);
    assert.equal(projectNeeds(json('{"opcode":"looks_sayforsecs","inputs":{"MESSAGE":[1,[10,"pen_clear"]]}}')).pen, false, 'a word in a message is not a block');
    assert.equal(projectNeeds(json('{"opcode":"sensing_touchingcolor"}')).looks, true);
    console.log('needs: effects, pen and pictures read from the blocks');
}

// 2. A renderer told the project has neither effects nor pen compiles neither shader.
{
    const fake = createGL(), gl = fake.gl, m = fake.methods;
    // Keep the programs the renderer links by hand (createProgram in gl.js links them too).
    const links = [], shaderSources = new Map(), types = new Map();
    const createProgram = m.createProgram, createShader = m.createShader, source = m.shaderSource, attach = m.attachShader, link = m.linkProgram;
    m.createProgram = () => { const p = createProgram(); p._frag = ''; return p; };
    m.createShader = type => { const s = createShader(type); types.set(s, type); return s; };
    m.shaderSource = (s, text) => { shaderSources.set(s, text); source(s, text); };
    m.attachShader = (p, s) => { if (types.get(s) === gl.FRAGMENT_SHADER) p._frag = shaderSources.get(s); attach(p, s); };
    m.linkProgram = p => { links.push(p); link(p); };
    const renderer = createRenderer(canvasWith(gl), {width: 480, height: 360});
    const compiled = () => {
        const out = {all: 0, none: 0, line: 0, single: 0, sprite: 0};
        for (const p of links) {
            const frag = p._frag || '';
            if (hasAllEffects(frag)) out.all++;
            if (hasSprite(frag)) { out.sprite++; if (hasEffectsNone(frag) && !hasSingle(frag)) out.none++; if (hasSingle(frag) && hasEffectsNone(frag)) out.single++; }
            if (hasLine(frag)) out.line++;
        }
        return out;
    };
    assert.equal(compiled().all, 0, 'no all-effects program before a project says it needs one');
    assert.equal(compiled().line, 0, 'no line program before a project says it needs one');
    assert.ok(compiled().none >= 1 && compiled().single >= 1, 'the plain sprite programs are there');
    renderer.setNeeds({effects: false, pen: false});
    assert.equal(compiled().all, 0);
    assert.equal(compiled().line, 0);
    renderer.setNeeds({effects: true, pen: true});
    assert.equal(compiled().all, 1, 'the all-effects program is made for a project with effects');
    assert.equal(compiled().line, 1, 'the line program is made for a project with the pen');
    // The next project starts over without them, and they are made again when it asks.
    renderer.reset();
    assert.equal(renderer.effectsUsed, false);
    assert.equal(renderer.penUsed, false);
    assert.equal(renderer.instancePrograms[31], null, 'the all-effects program is dropped with the project');
    assert.equal(renderer.lineProgram, null, 'the line program is dropped with the project');
    renderer.setNeeds({effects: true, pen: false});
    assert.ok(renderer.instancePrograms[31] && renderer.instancePrograms[31].ready, 'made again for the next project');
    assert.equal(renderer.lineProgram, null, 'not made for a project without the pen');
    renderer.dispose();
    for (const [, set] of fake.live) assert.equal(set.size, 0, 'everything the renderer made is deleted');
    console.log('needs: the shaders a project does not use are not compiled, and are dropped with it');
}

// 3. Told nothing, a line still makes its program and an effect mix still makes the fallback.
{
    const fake = createGL(), gl = fake.gl, m = fake.methods;
    const links = [], shaderSources = new Map(), types = new Map();
    const createProgram = m.createProgram, createShader = m.createShader, source = m.shaderSource, attach = m.attachShader, link = m.linkProgram;
    m.createProgram = () => { const p = createProgram(); p._frag = ''; return p; };
    m.createShader = type => { const s = createShader(type); types.set(s, type); return s; };
    m.shaderSource = (s, text) => { shaderSources.set(s, text); source(s, text); };
    m.attachShader = (p, s) => { if (types.get(s) === gl.FRAGMENT_SHADER) p._frag = shaderSources.get(s); attach(p, s); };
    m.linkProgram = p => { links.push(p); link(p); };
    const renderer = createRenderer(canvasWith(gl), {width: 480, height: 360});
    assert.equal(renderer.lineProgram, null);
    // A pen upload before the first draw makes the line buffers and program too.
    renderer._uploadLines({buffer: new Float32Array(10).buffer, byteOffset: 0, length: 10}, 0, 1);
    assert.ok(renderer.lineProgram && renderer.lineDataBuffer, 'uploading lines makes the line program and buffer');
    renderer._drawLines(1);
    assert.ok(renderer.lineProgram && links.some(p => hasLine(p._frag || '')), 'a line makes the line program');
    assert.equal(renderer.instancePrograms[31], null, 'no all-effects program yet');
    assert.equal(renderer._programFor(1), 31, 'an effect mix falls back to the all-effects program');
    assert.ok(renderer.instancePrograms[31] && renderer.instancePrograms[31].ready, 'the fallback program was compiled');
    renderer.dispose();
    console.log('needs: a line and an effect without notice still compile what they need');
}
