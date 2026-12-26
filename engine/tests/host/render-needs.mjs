// Which shaders the renderer compiles for a project: a project without graphic effects never gets the
// program with all of them, one without the pen never gets the line program, and both are made again
// when asked for, or when a line or an effect turns up without having been announced.
// usage: node tests/host/render-needs.mjs
import assert from 'node:assert/strict';
import {createRenderer} from '../../web/render/index.js';
import {CostumeStore} from '../../web/render/costumes.js';
import {readFileSync} from 'node:fs';
import {projectNeeds, pictureAccess, loadProjectData, PICTURE_SIZE, PICTURE_OUTLINE, PICTURE_COLORS} from '../../web/host/loader.js';
import HostAudio from '../../web/host/audio.js';
import createFallbackRenderer from '../../web/host/fallback-renderer.js';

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


// 1b. Which sprites' pictures the same blocks can read. A closed menu names its target; a reporter in
// the menu can produce any sprite name and keeps the conservative all-sprites answer.
{
    const json = project => new TextEncoder().encode(JSON.stringify(project));
    const costume = name => ({name, dataFormat: 'svg', assetId: name, md5ext: `${name}.svg`, rotationCenterX: 0, rotationCenterY: 0, bitmapResolution: 1});
    const target = (name, blocks = {}, isStage = name === 'Stage', visible = isStage) => ({
        isStage, name, variables: {}, lists: {}, broadcasts: {}, blocks, comments: {}, currentCostume: 0,
        costumes: [costume(name)], sounds: [], volume: 100, layerOrder: 0, visible
    });
    const analyze = (ownerBlocks, extraTargets = []) => pictureAccess(json({
        targets: [target('Stage'), target('One', ownerBlocks), target('Two'), target('Three'), ...extraTargets]
    }));
    const closed = object => ({a: {opcode: 'sensing_touchingobject', inputs: {TOUCHINGOBJECTMENU: [1, [10, object]]}, fields: {}}});
    const shadowed = object => ({
        m: {opcode: 'sensing_touchingobjectmenu', inputs: {}, fields: {TOUCHINGOBJECTMENU: [object, null]}, shadow: true},
        a: {opcode: 'sensing_touchingobject', inputs: {TOUCHINGOBJECTMENU: [2, 'm']}, fields: {}}
    });
    const size = PICTURE_SIZE, outline = PICTURE_SIZE | PICTURE_OUTLINE, colors = PICTURE_SIZE | PICTURE_COLORS | PICTURE_OUTLINE;

    assert.equal(pictureAccess(json({targets: [target('Stage'), target('One', {a: {opcode: 'motion_movesteps', inputs: {}, fields: {}}})]})).looks, false, 'a project that never asks keeps its pictures shut');

    let access = analyze(closed('_mouse_'));
    assert.deepEqual(access.targets, [size, outline, size, size], 'touching mouse reads only the asking sprite');
    access = analyze(closed('_edge_'));
    assert.deepEqual(access.targets, [size, outline, size, size], 'touching edge reads only the asking sprite');
    access = analyze(shadowed('Two'));
    assert.deepEqual(access.targets, [size, outline, outline, size], 'touching a named sprite reads asker and target');
    access = analyze(closed('missing'));
    assert.deepEqual(access.targets, [size, size, size, size], 'a constant missing sprite answers false without reading a picture');
    assert.equal(access.looks, false, 'no target means the start does not wait for pictures');

    access = analyze({v: {opcode: 'data_variable', inputs: {}, fields: {VAR: ['choice', 'v_choice']}}, a: {opcode: 'sensing_touchingobject', inputs: {TOUCHINGOBJECTMENU: [2, 'v']}, fields: {}}});
    assert.deepEqual(access.targets, [size, outline, outline, outline], 'a reporter in the touching menu can name every sprite, but not the stage');
    access = analyze({a: {opcode: 'sensing_touchingobject', inputs: {TOUCHINGOBJECTMENU: [1, [12, 'choice', 'v_choice']]}, fields: {}}});
    assert.deepEqual(access.targets, [size, outline, outline, outline], 'a variable primitive in the touching menu is dynamic too');
    access = analyze({a: {opcode: 'sensing_touchingobject', inputs: {TOUCHINGOBJECTMENU: [1, [13, 'choices', 'l_choices']]}, fields: {}}});
    assert.deepEqual(access.targets, [size, outline, outline, outline], 'a list primitive in the touching menu is dynamic too');
    access = analyze({r: {opcode: 'argument_reporter_string_number', inputs: {}, fields: {VALUE: ['choice', null]}}, a: {opcode: 'sensing_touchingobject', inputs: {TOUCHINGOBJECTMENU: [2, 'r']}, fields: {}}});
    assert.deepEqual(access.targets, [size, outline, outline, outline], 'a custom-block argument in the touching menu is dynamic too');
    access = analyze({m: {opcode: 'sensing_touchingobjectmenu', inputs: {}, fields: {TOUCHINGOBJECTMENU: ['Two', null]}, shadow: true}, a: {opcode: 'event_whentouchingobject', inputs: {TOUCHINGOBJECTMENU: [2, 'm']}, fields: {}, topLevel: true}});
    assert.deepEqual(access.targets, [size, outline, outline, size], 'the touching-event hat reads the same sprites as the reporter');

    access = analyze({a: {opcode: 'sensing_touchingcolor', inputs: {COLOR: [1, [9, '#000000']]}, fields: {}}});
    assert.deepEqual(access.targets, [colors, colors, colors, colors], 'touching color can read the stage and every sprite');
    access = analyze({a: {opcode: 'sensing_coloristouchingcolor', inputs: {COLOR: [1, [9, '#000000']], COLOR2: [1, [9, '#ffffff']]}, fields: {}}});
    assert.deepEqual(access.targets, [colors, colors, colors, colors], 'color touching color can read the stage and every sprite');
    access = analyze({a: {opcode: 'motion_ifonedgebounce', inputs: {}, fields: {}}});
    assert.deepEqual(access.targets, [size, outline, size, size], 'if on edge bounce reads only its own outline');
    access = analyze({a: {opcode: 'videoSensing_whenMotionGreaterThan', inputs: {REFERENCE: [1, [4, '10']]}, fields: {}}});
    assert.deepEqual(access.targets, [size, outline, size, size], 'local video motion reads only its own sprite');
    access = analyze({a: {opcode: 'videoSensing_videoOn', inputs: {ATTRIBUTE: [1, [10, 'motion']], SUBJECT: [1, [10, 'this sprite']]}, fields: {}}});
    assert.deepEqual(access.targets, [size, outline, size, size], 'video motion of this sprite reads only its own sprite');
    access = analyze({a: {opcode: 'videoSensing_videoOn', inputs: {ATTRIBUTE: [1, [10, 'motion']], SUBJECT: [1, [10, 'Stage']]}, fields: {}}});
    assert.deepEqual(access.targets, [size, size, size, size], 'video motion of the stage reads no costume');
    assert.equal(access.looks, false, 'stage-wide video motion does not wait for pictures');
    access = analyze({m: {opcode: 'videoSensing_menu_SUBJECT', inputs: {}, fields: {SUBJECT: ['Stage', null]}, shadow: true}, a: {opcode: 'videoSensing_videoOn', inputs: {ATTRIBUTE: [1, [10, 'motion']], SUBJECT: [2, 'm']}, fields: {}}});
    assert.deepEqual(access.targets, [size, size, size, size], 'the video subject shadow menu is constant even though its opcode does not end in menu');
    access = analyze({r: {opcode: 'data_variable', inputs: {}, fields: {VAR: ['choice', 'v_choice']}}, a: {opcode: 'videoSensing_videoOn', inputs: {ATTRIBUTE: [1, [10, 'motion']], SUBJECT: [2, 'r']}, fields: {}}});
    assert.deepEqual(access.targets, [size, outline, size, size], 'a dynamic video subject can be this sprite');

    console.log('needs: the sprites whose pictures a script can read');
}


// 1d. The loader follows project target order when it marks costumes, not names or layer order.
{
    const costume = name => ({name, dataFormat: 'svg', assetId: name, md5ext: `${name}.svg`, rotationCenterX: 0, rotationCenterY: 0, bitmapResolution: 1});
    const target = (name, blocks = {}, isStage = name === 'Stage', visible = isStage) => ({
        isStage, name, variables: {}, lists: {}, broadcasts: {}, blocks, comments: {}, currentCostume: 0,
        costumes: [costume(name)], sounds: [], volume: 100, layerOrder: 0, visible
    });
    const project = {
        targets: [
            target('Stage'),
            target('One', {
                m: {opcode: 'sensing_touchingobjectmenu', inputs: {}, fields: {TOUCHINGOBJECTMENU: ['Two', null]}, shadow: true},
                a: {opcode: 'sensing_touchingobject', inputs: {TOUCHINGOBJECTMENU: [2, 'm']}, fields: {}, topLevel: true}
            }),
            target('Two'),
            target('Three'),
            target('Four', {}, false, true)
        ],
        monitors: [], extensions: [], meta: {semver: '3.0.0'}
    };
    const renderer = createFallbackRenderer(null), specs = [];
    const addCostume = renderer.addCostume.bind(renderer);
    renderer.addCostume = async (id, spec) => (specs[id] = spec.script, addCostume(id, spec));
    const wasm = name => new Uint8Array(readFileSync(new URL(`../../dist/${name}.wasm`, import.meta.url)));
    const result = await loadProjectData({
        projectBytes: new TextEncoder().encode(JSON.stringify(project)), assetBytes: async () => null,
        rtBytes: wasm('rt'), bwcBytes: wasm('bwc'), renderer, audio: new HostAudio({headless: true}), env: {}
    });
    assert.deepEqual(specs, [true, true, true, false, true], 'script costumes and the first visible costumes open, a hidden unread costume does not');
    assert.deepEqual(result.pictureAccess.targets, [PICTURE_SIZE, PICTURE_SIZE | PICTURE_OUTLINE, PICTURE_SIZE | PICTURE_OUTLINE, PICTURE_SIZE, PICTURE_SIZE]);
    result.runtime.dispose();

    // Visibility opening is only for projects the project-wide check already treats as picture
    // readers. Even when the one constant touching question can never read a picture, the first
    // visible costume follows the old path; a project without those blocks stays fully lazy.
    const loadSpecs = async project => {
        const renderer = createFallbackRenderer(null), specs = [];
        const addCostume = renderer.addCostume.bind(renderer);
        renderer.addCostume = async (id, spec) => (specs[id] = spec.script, addCostume(id, spec));
        const result = await loadProjectData({
            projectBytes: new TextEncoder().encode(JSON.stringify(project)), assetBytes: async () => null,
            rtBytes: wasm('rt'), bwcBytes: wasm('bwc'), renderer, audio: new HostAudio({headless: true}), env: {}
        });
        result.runtime.dispose();
        return {specs, result};
    };
    const plainProject = {targets: [target('Stage'), target('One', {}, false, true)], monitors: [], extensions: [], meta: {semver: '3.0.0'}};
    const plain = await loadSpecs(plainProject);
    assert.deepEqual(plain.specs, [false, false], 'a project with no picture-reading block opens no costume ahead');
    const missingProject = {
        targets: [target('Stage'), target('One', {a: {opcode: 'sensing_touchingobject', inputs: {TOUCHINGOBJECTMENU: [1, [10, 'missing']]}, fields: {}}}, false, true)],
        monitors: [], extensions: [], meta: {semver: '3.0.0'}
    };
    const missing = await loadSpecs(missingProject);
    assert.equal(missing.result.pictureAccess.looks, false, 'the constant missing object itself reads no picture');
    assert.deepEqual(missing.specs, [true, true], 'the first visible pictures still open where the project-wide path used to open everything');
    console.log('needs: the loader marks costumes by project target order');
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


// 2b. Only the costumes marked readable by scripts are parsed and opened before the start; the rest
// stay closed for the idle loader or the frame that first shows them.
{
    const fake = createGL();
    globalThis.Image ??= class {
        constructor () { this.naturalWidth = 0; this.naturalHeight = 0; }
        removeAttribute () {}
    };
    const store = new CostumeStore(fake.gl);
    store.lazy = true;
    const opened = [];
    store.open = costume => {
        store.closed.delete(costume);
        costume.imageLoaded = true;
        store.unready.delete(costume);
        opened.push(costume.id);
        return Promise.resolve();
    };
    let normalized = 0;
    const normalize = store._normalizeSvg.bind(store);
    store._normalizeSvg = text => (normalized++, normalize(text));
    const bytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>');
    const spec = script => ({bytes, dataFormat: 'svg', cx: 5, cy: 5, res: 1, worn: false, script});
    await store.addCostume(0, spec(false));
    await store.addCostume(1, spec(true));
    assert.equal(store.costumes[0].script, false);
    assert.equal(store.costumes[1].script, true);
    assert.equal(store.closed.has(store.costumes[0]), true, 'an unread costume is left closed');
    assert.equal(store.closed.has(store.costumes[1]), true, 'a script-readable costume is still opened by the loader, not inside addCostume');
    assert.equal(normalized, 1, 'only the script-readable SVG was normalized while it was added');
    await store.openScript();
    assert.deepEqual(opened, [1], 'the start waits only for the costume scripts can read');
    store.dispose();
    console.log('needs: costume opening follows the per-sprite analysis');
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
