// SPDX-License-Identifier: GPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {createRequire} from 'node:module';
import vm from 'node:vm';
import {hasJszip, makeAdapter, makePackagerModuleCopy, makeProject} from './packager-module-utils.mjs';

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hasEngineWasm = () => ['rt.wasm', 'bwc.wasm'].every(name =>
    fs.existsSync(path.join(webRoot, '..', 'engine', 'dist', name)));
const canRun = hasJszip() && hasEngineWasm();
const decode = bytes => new TextDecoder().decode(bytes);

const block = (opcode, more = {}) => ({opcode, next: null, parent: null, inputs: {}, fields: {}, shadow: false, topLevel: false, ...more});
const costume = (id, name, cx = 20, cy = 20) => ({
    name, bitmapResolution: 1, dataFormat: 'svg', assetId: id, md5ext: `${id}.svg`, rotationCenterX: cx, rotationCenterY: cy,
});
const RED = '22222222222222222222222222222222';
const WHITE = '11111111111111111111111111111111';

const makeSb3 = async (JSZip, {
    svg = '<rect width="40" height="40" fill="#f00"/>',
    blocks = {},
    extensions = [],
    stageVariables = {},
    stageLists = {},
    spriteVariables = {},
    spriteLists = {},
    monitors = [],
} = {}) => {
    const redSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40">${svg}</svg>`;
    const whiteSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360"><rect width="480" height="360" fill="white"/></svg>';
    const project = {
        targets: [
            {isStage: true, name: 'Stage', variables: stageVariables, lists: stageLists, broadcasts: {}, blocks: {}, comments: {}, currentCostume: 0, costumes: [costume(WHITE, 'white', 240, 180)], sounds: [], volume: 100, layerOrder: 0, tempo: 60, videoTransparency: 50, videoState: 'on', textToSpeechLanguage: null},
            {isStage: false, name: 'Sprite1', variables: spriteVariables, lists: spriteLists, broadcasts: {}, blocks, comments: {}, currentCostume: 0, costumes: [costume(RED, 'red')], sounds: [], volume: 100, layerOrder: 1, visible: true, x: 0, y: 0, size: 100, direction: 90, draggable: false, rotationStyle: 'all around'},
        ],
        monitors, extensions, meta: {semver: '3.0.0', vm: '0.2.0', agent: 'packager asset test'},
    };
    const zip = new JSZip();
    zip.file('project.json', JSON.stringify(project));
    zip.file(`${RED}.svg`, redSvg);
    zip.file(`${WHITE}.svg`, whiteSvg);
    const bytes = await zip.generateAsync({type: 'uint8array', compression: 'DEFLATE'});
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
};

const loadPackager = async t => {
    const modules = await makePackagerModuleCopy(t);
    const [{setAdapter}, {default: Packager}] = await Promise.all([
        modules.import('packager/adapter.js'),
        modules.import('packager/packager.js'),
    ]);
    return {modules, Packager, setAdapter};
};

const packageSb3Detailed = async (t, arrayBuffer, analysis = {}) => {
    const {Packager, setAdapter} = await loadPackager(t);
    const adapter = makeAdapter('window.Scaffolding={};');
    setAdapter(adapter);
    const packager = new Packager();
    packager.project = {
        ...makeProject(),
        arrayBuffer,
        type: 'sb3',
        analysis: {...makeProject().analysis, usesOmittedExtensions: false, ...analysis},
    };
    packager.options = Packager.DEFAULT_OPTIONS();
    const result = await packager.package();
    return {html: decode(result.data), adapter, packager};
};
const packageSb3 = async (t, arrayBuffer, usesMusic = false) =>
    (await packageSb3Detailed(t, arrayBuffer, {usesMusic})).html;

test('music sample use requires a music block, not just the extension entry', async t => {
    const modules = await makePackagerModuleCopy(t);
    const {analyzeScratch3} = await modules.import('packager/download-project.js');
    const stage = {isStage: true, variables: {}, comments: {}, blocks: {}};
    const sprite = blocks => ({isStage: false, variables: {}, comments: {}, blocks});
    assert.equal(analyzeScratch3({targets: [stage, sprite({})], extensions: ['music']}).usesMusic, false);
    assert.equal(analyzeScratch3({targets: [stage, sprite({note: block('music_playNoteForBeats')})], extensions: ['music']}).usesMusic, true);
    assert.equal(analyzeScratch3({targets: [stage, sprite({note: block('music_setTempo')})], extensions: []}).usesMusic, true);
    assert.equal(analyzeScratch3({targets: [stage, sprite({})], extensions: ['videoSensing']}).usesOmittedExtensions, true);
    assert.equal(analyzeScratch3({targets: [stage, sprite({})], extensions: ['pen']}).usesOmittedExtensions, false);
    assert.equal(analyzeScratch3({targets: [stage, sprite({camera: block('videoSensing_videoOn')})], extensions: []}).usesOmittedExtensions, true);
});

test('the shared music pack exposes every scratch-vm instrument sample once', async t => {
    const bytes = fs.readFileSync(path.join(webRoot, '..', 'engine', 'web', 'host', 'music.pack'));
    globalThis.BW_MUSIC = {
        bytes: () => bytes,
    };
    t.after(() => { delete globalThis.BW_MUSIC; });
    const manifestPath = path.join(webRoot, 'packager', 'scaffolding', 'music-manifest.js');
    const require = createRequire(pathToFileURL(manifestPath));
    delete require.cache[require.resolve(manifestPath)];
    // The module is evaluated before the export writes BW_MUSIC; lookups afterwards still work.
    delete globalThis.BW_MUSIC;
    const manifest = require(manifestPath);
    assert.equal(manifest['drums/1-snare.mp3'], undefined);
    globalThis.BW_MUSIC = {
        bytes: () => bytes,
    };
    assert.equal(Object.keys(manifest).length, 61);
    assert.ok(manifest['drums/1-snare.mp3']);
    assert.ok(manifest['instruments/1-piano/24.mp3']);
    assert.ok(manifest['instruments/21-synth-pad/60.mp3']);
    const snare = new Uint8Array(await (await fetch(manifest['drums/1-snare.mp3'])).arrayBuffer());
    assert.equal(snare.length, 5112);
    assert.deepEqual([...snare.subarray(0, 2)], [0xff, 0xfb]);
});

test('built-in font analysis named and rewritten fonts and closes open on doubt', {skip: !canRun}, async t => {
    const modules = await makePackagerModuleCopy(t);
    const {analyzePackagedFonts, BUILT_IN_FONTS} = await modules.import('packager/analyze-fonts.js');
    const {default: JSZip} = await import('@turbowarp/jszip');
    const analyze = async svg => analyzePackagedFonts({
        arrayBuffer: await makeSb3(JSZip, {svg}),
        type: 'sb3',
    }, async () => JSZip);

    assert.deepEqual(await analyze('<rect width="40" height="40"/>'), []);
    assert.deepEqual(await analyze('<text font-family="Pixel" font-size="20">px</text>'), ['Pixel']);
    assert.deepEqual(await analyze('<text font-family="&quot;Marker&quot;, serif" font-size="20">m</text>'), ['Marker']);
    assert.deepEqual(await analyze('<text font-size="20">default</text>'), ['Sans Serif']);
    assert.deepEqual(await analyze('<text font-family="Donegal" font-size="20">legacy</text>'), ['Serif']);
    const all = await analyze('<text font-family=\'Pixel\' font-size="20">single quotes</text>');
    assert.deepEqual(new Set(all), new Set(Object.keys(BUILT_IN_FONTS)));
});

test('a compilable project embeds its compiled engine artifact and omits unreachable samples and fonts', {skip: !canRun}, async t => {
    const {default: JSZip} = await import('@turbowarp/jszip');
    const html = await packageSb3(t, await makeSb3(JSZip, {
        blocks: {
            flag: block('event_whenflagclicked', {next: 'move', topLevel: true, x: 0, y: 0}),
            move: block('motion_changexby', {parent: 'flag', inputs: {DX: [1, [4, '10'] ]}}),
        },
    }));
    assert.equal(html.includes('FASTWARP_PRECOMPILED_PROJECT'), true);
    assert.equal(html.includes('globalThis.BW_MUSIC = {\n  url: null'), false);
    assert.equal(html.includes('FASTWARP_PACKAGED_FONT_CSS'), false);
});

test('a precompiled artifact starts the same project as a fresh compile', {skip: !canRun}, async t => {
    const modules = await makePackagerModuleCopy(t);
    const loader = await import(pathToFileURL(path.join(modules.root, 'engine', 'web', 'host', 'loader.js')).href);
    const {default: JSZip} = await import('@turbowarp/jszip');
    const arrayBuffer = await makeSb3(JSZip, {
        blocks: {
            flag: block('event_whenflagclicked', {next: 'move', topLevel: true, x: 0, y: 0}),
            move: block('motion_changexby', {parent: 'flag', inputs: {DX: [1, [4, '10'] ]}}),
        },
    });
    const zip = await JSZip.loadAsync(arrayBuffer);
    const projectBytes = await zip.file('project.json').async('uint8array');
    const readBinary = name => fs.readFileSync(path.join(webRoot, '..', 'engine', 'dist', name));
    const rtBytes = readBinary('rt.wasm');
    const bwcBytes = readBinary('bwc.wasm');
    const env = {now: () => 0, random: () => 0.5};
    const compiled = await loader.compileProjectArtifacts({projectBytes, rtBytes, bwcBytes, env, featureFlags: 0});
    const compile = precompiled => loader.compileProject({
        projectBytes, rtBytes, bwcBytes, renderer: null, audio: null, env, precompiled,
    });
    const fresh = await compile(null);
    const packaged = await compile({
        wasm: compiled.output.wasm,
        image: compiled.output.image,
        info: compiled.output.info,
        base: compiled.base,
        staticSize: compiled.staticSize,
    });
    for (const runtime of [fresh.runtime, packaged.runtime]) {
        runtime.greenFlag();
        runtime.step();
    }
    const x = runtime => runtime.targets.find(target => !target.isStage).x;
    assert.equal(x(packaged.runtime), 10);
    assert.equal(x(packaged.runtime), x(fresh.runtime));
});


test('stripInitialValues blanks only values the static image can restore', async t => {
    const modules = await makePackagerModuleCopy(t);
    const {stripInitialValues} = await modules.import('packager/precompile.js');
    const encode = value => new TextEncoder().encode(JSON.stringify(value));
    const project = {targets: [
        {isStage: true, variables: {a: ['alpha', 12], b: ['beta', 'kept']}, lists: {l: ['items', [1, 2]], empty: ['empty', []]}},
        {isStage: false, variables: {c: ['c', true]}, lists: {}},
    ]};
    const info = {targets: [
        {isStage: true, variables: [{id: 'a', name: 'alpha'}], lists: [{id: 'l', name: 'items'}]},
        {isStage: false, variables: [], lists: []},
    ]};
    const stripped = stripInitialValues(encode(project), JSON.stringify(info));
    assert.ok(stripped);
    const out = JSON.parse(stripped);
    assert.deepEqual(out.targets[0].variables.a, ['alpha', '']);
    assert.deepEqual(out.targets[0].variables.b, ['beta', 'kept']);
    assert.deepEqual(out.targets[0].lists.l, ['items', []]);
    assert.deepEqual(out.targets[0].lists.empty, ['empty', []]);
    assert.deepEqual(out.targets[1].variables.c, ['c', true]);
    assert.equal(stripInitialValues(encode(project), JSON.stringify({targets: [
        {isStage: false, variables: [], lists: []},
        {isStage: true, variables: [], lists: []},
    ]})), null);
    assert.equal(stripInitialValues(encode({targets: [{isStage: true, variables: {a: ['a', '']}, lists: {}}]}), JSON.stringify({targets: [
        {isStage: true, variables: [{id: 'a'}], lists: []},
    ]})), null);
});

test('precompiled exports strip initial values and their image restores them', {skip: !canRun}, async t => {
    const modules = await makePackagerModuleCopy(t);
    const {default: JSZip} = await import('@turbowarp/jszip');
    const monitors = [{id: 'score', mode: 'default', opcode: 'data_variable', params: {VARIABLE: 'score'}, spriteName: null, value: 12.5, width: 0, height: 0, x: 5, y: 5, visible: true}];
    const arrayBuffer = await makeSb3(JSZip, {
        blocks: {
            flag: block('event_whenflagclicked', {next: 'move', topLevel: true, x: 0, y: 0}),
            move: block('motion_changexby', {parent: 'flag', inputs: {DX: [1, [4, '10']]}}),
        },
        stageVariables: {
            score: ['score', 12.5],
            text: ['text', 'hello 🌍 "quoted"'],
            flag: ['flag', true],
            typed: ['typed', '007'],
        },
        stageLists: {
            words: ['words', ['a', 'b', 'c']],
            nums: ['nums', [1, 2, 3]],
            zeros: ['zeros', [0, 0, 0]],
            empty: ['empty', []],
        },
        spriteVariables: {hp: ['hp', 42]},
        spriteLists: {path: ['path', ['up', 'left']]},
        monitors,
    });
    const originalZip = await JSZip.loadAsync(arrayBuffer);
    const projectBytes = await originalZip.file('project.json').async('uint8array');
    const {html, packager} = await packageSb3Detailed(t, arrayBuffer);
    assert.equal(html.includes('FASTWARP_PRECOMPILED_PROJECT'), true);
    const exported = JSON.parse(await (await JSZip.loadAsync(packager.embeddedProject)).file('project.json').async('text'));
    assert.deepEqual(exported.targets[0].variables.score, ['score', '']);
    const source = JSON.parse(await (await JSZip.loadAsync(packager.project.arrayBuffer)).file('project.json').async('text'));
    assert.equal(source.targets[0].variables.score[1], 12.5, 'exporting does not alter the loaded project');
    assert.deepEqual(exported.targets[0].variables.text, ['text', '']);
    assert.deepEqual(exported.targets[0].lists.words, ['words', []]);
    assert.deepEqual(exported.targets[0].lists.empty, ['empty', []]);
    assert.deepEqual(exported.targets[1].variables.hp, ['hp', '']);
    assert.deepEqual(exported.monitors, monitors);

    const loader = await import(pathToFileURL(path.join(modules.root, 'engine', 'web', 'host', 'loader.js')).href);
    const readBinary = name => fs.readFileSync(path.join(webRoot, '..', 'engine', 'dist', name));
    const compiled = await loader.compileProjectArtifacts({
        projectBytes, rtBytes: readBinary('rt.wasm'), bwcBytes: readBinary('bwc.wasm'), env: {now: () => 0, random: () => 0.5}, featureFlags: 0,
    });
    const {readPrecompiledValues} = await modules.import('scaffolding/packaged-values.js');
    const restored = readPrecompiledValues({image: compiled.output.image, info: compiled.output.info, base: compiled.base});
    assert.equal(restored[0].variables.score, 12.5);
    assert.equal(restored[0].variables.text, 'hello 🌍 "quoted"');
    assert.equal(restored[0].variables.flag, true);
    assert.equal(restored[0].variables.typed, '007');
    assert.deepEqual(restored[0].lists.words, ['a', 'b', 'c']);
    assert.deepEqual(restored[0].lists.nums, [1, 2, 3]);
    assert.deepEqual(restored[0].lists.zeros, [0, 0, 0]);
    assert.deepEqual(restored[0].lists.empty, []);
    assert.equal(restored[1].variables.hp, 42);
    assert.deepEqual(restored[1].lists.path, ['up', 'left']);
});

test('deferred costumes keep scratch-vm skins off until materialized', async t => {
    const modules = await makePackagerModuleCopy(t);
    const {DeferredCostumes} = await modules.import('scaffolding/deferred-costumes.js');
    const listeners = {};
    const runtime = {targets: [], on(name, callback) { listeners[name] = callback; }};
    const calls = [];
    const renderer = {
        draw() { calls.push('draw'); },
        requestSnapshot(callback) { calls.push('snapshot'); callback(); },
        updateDrawableSkinId(drawable, skin) { calls.push(['skin', drawable, skin]); },
    };
    const deferred = new DeferredCostumes(runtime, renderer);
    deferred.begin();
    const costume = {name: 'c'};
    let loaded = 0;
    await runtime.deferCostumeLoading('abc.svg', costume, runtime, 0, async () => {
        loaded++;
        costume.skinId = 5;
    });
    assert.ok(costume.skinId < 0, 'placeholder skin while deferred');
    renderer.draw();
    assert.deepEqual(calls, [], 'draw is skipped while costumes are deferred');
    runtime.targets.push({drawableID: 3, currentCostume: 0, getCostumes: () => [costume]});
    await deferred.materialize();
    assert.equal(loaded, 1);
    assert.equal(costume.skinId, 5);
    assert.deepEqual(calls, [['skin', 3, 5], 'draw']);
    renderer.draw();
    assert.deepEqual(calls, [['skin', 3, 5], 'draw', 'draw']);
    runtime.targets[0].getCostumes = () => [{skinId: 7}];
    const snapshots = [];
    renderer.requestSnapshot(() => snapshots.push('done'));
    assert.deepEqual(snapshots, ['done']);
});

test('readPrecompiledValues rejects missing or broken image data', {skip: !canRun}, async t => {
    const modules = await makePackagerModuleCopy(t);
    const {readPrecompiledValues} = await modules.import('scaffolding/packaged-values.js');
    assert.throws(() => readPrecompiledValues({info: '{"targets":[]}', base: 0}), /image is missing/);
    assert.throws(() => readPrecompiledValues({image: new Uint8Array(0), info: '{"targets":[]}', base: 0}), /image is missing/);
    assert.throws(() => readPrecompiledValues({image: new Uint8Array(8), info: '{"targets":[]}', base: 0}), /targets/);
    assert.throws(() => readPrecompiledValues({
        image: new Uint8Array(16), info: JSON.stringify({targets: [{isStage: true, variables: [{id: 'x', addr: 100}], lists: []}]}), base: 1024,
    }));
});

test('copying scratch-vm state matches a fresh compile for the same operations', {skip: !canRun}, async t => {
    const modules = await makePackagerModuleCopy(t);
    const loader = await import(pathToFileURL(path.join(modules.root, 'engine', 'web', 'host', 'loader.js')).href);
    const {
        EFFECTS, copyRuntimeState, copyTargetState, projectSignature,
    } = await import(pathToFileURL(path.join(modules.root, 'web', 'blood', 'target-state.js')).href);
    const costume = (name, id) => ({
        name, bitmapResolution: 1, dataFormat: 'svg', assetId: id, md5ext: `${id}.svg`, rotationCenterX: 20, rotationCenterY: 20,
    });
    const project = () => ({
        targets: [
            {
                isStage: true, name: 'Stage',
                variables: {n: ['n', 7], s: ['s', 'hello'], b: ['b', false], e: ['e', ''], cloud: ['cloud', 5, true]},
                lists: {items: ['items', ['alpha', 'beta']], empty: ['empty', []]},
                broadcasts: {}, blocks: {
                    flag: block('event_whenflagclicked', {next: 'vid', topLevel: true, x: 0, y: 0}),
                    vid: block('videoSensing_videoToggle', {parent: 'flag', inputs: {VIDEO_STATE: [1, [10, 'off']]}}),
                }, comments: {}, currentCostume: 0, costumes: [costume('white', WHITE)], sounds: [],
                volume: 100, layerOrder: 0, tempo: 60, videoTransparency: 50, videoState: 'on',
            },
            {
                isStage: false, name: 'A', variables: {hp: ['hp', 3]}, lists: {path: ['path', ['up']]},
                broadcasts: {}, blocks: {}, comments: {}, currentCostume: 0,
                costumes: [costume('red', RED), costume('green', '33333333333333333333333333333333')], sounds: [],
                volume: 100, layerOrder: 1, visible: true, x: 0, y: 0, size: 100, direction: 90, draggable: false, rotationStyle: 'all around',
            },
            {
                isStage: false, name: 'B', variables: {}, lists: {}, broadcasts: {}, blocks: {}, comments: {},
                currentCostume: 0, costumes: [costume('blue', '44444444444444444444444444444444')], sounds: [],
                volume: 80, layerOrder: 2, visible: true, x: 50, y: -20, size: 80, direction: 180, draggable: true, rotationStyle: 'left-right',
            },
        ],
        monitors: [], extensions: [], meta: {semver: '3.0.0', vm: '0.2.0', agent: 'packager state test'},
    });
    const modified = project();
    const stage = modified.targets[0], a = modified.targets[1], b = modified.targets[2];
    stage.variables.n[1] = 99.5;
    stage.variables.s[1] = 'changed';
    stage.variables.b[1] = true;
    stage.variables.e[1] = 'no longer empty';
    stage.variables.cloud[1] = 42;
    stage.lists.items[1] = ['x'];
    stage.lists.empty[1] = ['a', 'b', 'c'];
    stage.tempo = 123;
    stage.volume = 55;
    stage.videoTransparency = 73;
    stage.videoState = 'on-flipped';
    a.variables.hp[1] = 'many';
    a.lists.path[1] = ['down', 'left', 'right'];
    a.x = 12.5; a.y = -34.25; a.direction = 45; a.size = 150; a.visible = false;
    a.draggable = true; a.rotationStyle = 'left-right'; a.currentCostume = 1; a.volume = 35;
    b.x = -80; b.y = 60; b.direction = -90; b.size = 50; b.visible = true;
    b.draggable = false; b.rotationStyle = "don't rotate"; b.volume = 20;
    // A moved in front of B: stage, B, A.
    stage.layerOrder = 0; b.layerOrder = 1; a.layerOrder = 2;

    const readBinary = name => fs.readFileSync(path.join(webRoot, '..', 'engine', 'dist', name));
    const rtBytes = readBinary('rt.wasm'), bwcBytes = readBinary('bwc.wasm');
    const videoProvider = {enableVideo() {}, disableVideo() {}, getFrame() { return null; }};
    const env = {now: () => 0, random: () => 0.5, videoProvider};
    const renderer = {
        reset() {}, bindRuntime() {}, costumes: {},
        addCostume: async () => ({width: 40, height: 40, centerX: 20, centerY: 20}),
    };
    const originalBytes = new TextEncoder().encode(JSON.stringify(project()));
    const compiled = await loader.compileProjectArtifacts({projectBytes: originalBytes, rtBytes, bwcBytes, env, featureFlags: 0});
    const load = options => loader.loadProjectData({
        rtBytes, bwcBytes, renderer, audio: null, env, config: null,
        assetBytes: async () => new Uint8Array(1), ...options,
    });
    const fresh = await load({projectBytes: new TextEncoder().encode(JSON.stringify(modified))});
    const packaged = await load({
        projectBytes: originalBytes,
        precompiled: {
            wasm: compiled.output.wasm, image: compiled.output.image, info: compiled.output.info,
            base: compiled.base, staticSize: compiled.staticSize,
        },
    });
    const variable = (id, name, type, value, isCloud = false) => ({id, name, type, value, isCloud});
    const fakeTarget = (name, isStage, fields) => ({
        isStage, name, isOriginal: true, getName: () => name,
        getCostumes: () => fields.costumes || [], getSounds: () => fields.sounds || [],
        blocks: {_blocks: fields.blocks || {}}, variables: fields.variables,
        x: fields.x, y: fields.y, direction: fields.direction, size: fields.size, volume: fields.volume,
        visible: fields.visible, draggable: fields.draggable, rotationStyle: fields.rotationStyle,
        currentCostume: fields.currentCostume, tempo: fields.tempo, videoTransparency: fields.videoTransparency,
        videoState: fields.videoState, effects: Object.fromEntries(EFFECTS.map(effect => [effect, 0])),
    });
    const fakeStage = fakeTarget('Stage', true, {
        costumes: [costume('white', WHITE)], variables: {
            n: variable('n', 'n', '', 99.5), s: variable('s', 's', '', 'changed'), b: variable('b', 'b', '', true),
            e: variable('e', 'e', '', 'no longer empty'), cloud: variable('cloud', 'cloud', '', 42, true),
            items: variable('items', 'items', 'list', ['x']), empty: variable('empty', 'empty', 'list', ['a', 'b', 'c']),
        },
        blocks: project().targets[0].blocks, x: 0, y: 0, direction: 90, size: 100, volume: 55,
        visible: true, draggable: false, rotationStyle: 'all around', currentCostume: 0, tempo: 123,
        videoTransparency: 73, videoState: 'on-flipped',
    });
    const fakeA = fakeTarget('A', false, {
        costumes: [costume('red', RED), costume('green', '33333333333333333333333333333333')], variables: {
            hp: variable('hp', 'hp', '', 'many'), path: variable('path', 'path', 'list', ['down', 'left', 'right']),
        }, x: 12.5, y: -34.25, direction: 45, size: 150, volume: 35, visible: false, draggable: true,
        rotationStyle: 'left-right', currentCostume: 1,
    });
    fakeA.effects.ghost = 25;
    const fakeB = fakeTarget('B', false, {
        costumes: [costume('blue', '44444444444444444444444444444444')], variables: {},
        x: -80, y: 60, direction: -90, size: 50, volume: 20, visible: true, draggable: false,
        rotationStyle: "don't rotate", currentCostume: 0,
    });
    const fakeRuntime = {
        targets: [fakeStage, fakeA, fakeB], executableTargets: [fakeStage, fakeB, fakeA],
        getTargetForStage: () => fakeStage,
    };
    const pairs = [{target: fakeStage, twin: packaged.runtime.targets[0]}, {target: fakeA, twin: packaged.runtime.targets[1]}, {target: fakeB, twin: packaged.runtime.targets[2]}];
    for (const pair of pairs) copyTargetState(pair.target, pair.twin);
    copyRuntimeState(fakeRuntime, packaged.runtime, pairs);
    assert.equal(packaged.runtime.targets[1].f64(40 + 6 * 8), 25, 'effects copied before the green flag');
    fresh.runtime.greenFlag();
    packaged.runtime.greenFlag();
    const read = runtime => ({
        order: runtime.executableTargets.map(target => target.name),
        targets: runtime.targets.map(target => ({
            name: target.name,
            variables: (target.info.variables || []).map(entry => [entry.id, target.readVariable(entry)]),
            lists: (target.info.lists || []).map(entry => [entry.id, target.readListItems(entry, 0, target.listLength(entry))]),
            x: target.x, y: target.y, direction: target.direction, size: target.size, volume: target.volume,
            visible: target.visible, draggable: target.draggable, rotationStyle: target.rotationStyle,
            costume: target.costumeIndex, effects: EFFECTS.map((_, index) => target.f64(40 + index * 8)),
        })),
        tempo: runtime.extensions.tempo,
        stageTempo: runtime.info.targets[0].tempo,
        videoTransparency: runtime.info.targets[0].videoTransparency,
        videoState: runtime.info.targets[0].videoState,
        video: runtime.videoSensing && {
            transparency: runtime.videoSensing.transparency,
            state: runtime.videoSensing.videoState,
            mirror: runtime.videoSensing.mirror,
        },
    });
    assert.deepEqual(read(packaged.runtime), read(fresh.runtime));
    // The project fingerprint ignores values and looks, but notices structural changes.
    const signature = projectSignature(fakeRuntime);
    fakeA.variables.hp.value = 'another value';
    assert.equal(projectSignature(fakeRuntime), signature);
    fakeA.blocks._blocks = {...fakeA.blocks._blocks, extra: {opcode: 'motion_movesteps'}};
    assert.notEqual(projectSignature(fakeRuntime), signature);
});

test('the generated precompiled artifact script inflates back to the exact compiled bytes', {skip: !canRun}, async t => {
    const modules = await makePackagerModuleCopy(t);
    const {decodeBase85ForEmbeddedAsset, generatePrecompiledScript} = await modules.import('packager/packager.js');
    const {default: pako} = await import('pako');
    const wasm = new Uint8Array(4096);
    const image = new Uint8Array(2048);
    for (let i = 0; i < wasm.length; i++) wasm[i] = i & 15;
    for (let i = 0; i < image.length; i++) image[i] = i & 3;
    const source = decodeBase85ForEmbeddedAsset + generatePrecompiledScript({
        wasm,
        image,
        info: '{"targets":[]}',
        base: 1024,
        staticSize: 4096,
    });
    const context = vm.createContext({
        FASTWARP_INFLATE: pako.inflate,
    });
    vm.runInContext(`${source}
this.result = {
        wasm: Array.from(globalThis.FASTWARP_PRECOMPILED_PROJECT.wasm),
        image: Array.from(globalThis.FASTWARP_PRECOMPILED_PROJECT.image),
        info: globalThis.FASTWARP_PRECOMPILED_PROJECT.info,
        base: globalThis.FASTWARP_PRECOMPILED_PROJECT.base,
        staticSize: globalThis.FASTWARP_PRECOMPILED_PROJECT.staticSize,
    };`, context);
    assert.equal(context.result.wasm.join(','), [...wasm].join(','));
    assert.equal(context.result.image.join(','), [...image].join(','));
    assert.equal(context.result.info, '{"targets":[]}');
    assert.equal(context.result.base, 1024);
    assert.equal(context.result.staticSize, 4096);
});

test('scaffolding selection keeps full extension support only for projects that can use it', {skip: !canRun}, async t => {
    const {default: JSZip} = await import('@turbowarp/jszip');
    const bytes = await makeSb3(JSZip);
    const plain = await packageSb3Detailed(t, bytes);
    assert.deepEqual(plain.adapter.scaffoldingFetches, ['scaffolding-min']);
    const hardware = await packageSb3Detailed(t, bytes, {usesOmittedExtensions: true});
    assert.deepEqual(hardware.adapter.scaffoldingFetches, ['scaffolding']);
    const custom = await packageSb3Detailed(t, bytes, {extensions: ['https://example.com/extension.js']});
    assert.deepEqual(custom.adapter.scaffoldingFetches, ['scaffolding']);
});

test('projects that need music or a built-in font keep them in the export', {skip: !canRun}, async t => {
    const {default: JSZip} = await import('@turbowarp/jszip');
    const musicHtml = await packageSb3(t, await makeSb3(JSZip, {
        extensions: ['music'],
        blocks: {
            flag: block('event_whenflagclicked', {next: 'note', topLevel: true, x: 0, y: 0}),
            note: block('music_playNoteForBeats', {parent: 'flag'}),
        },
    }), true);
    assert.equal(musicHtml.includes('globalThis.BW_MUSIC = {\n  url: null'), true);

    const fontHtml = await packageSb3(t, await makeSb3(JSZip, {
        svg: '<text font-family="Pixel" font-size="20">px</text>',
    }));
    assert.equal(fontHtml.includes('FASTWARP_PACKAGED_FONT_CSS'), true);
    assert.equal(fontHtml.includes('"Pixel": {text:'), true);
    assert.equal(fontHtml.includes('"Serif": {text:'), false);
});
