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
