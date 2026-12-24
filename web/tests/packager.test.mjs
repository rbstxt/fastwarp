// SPDX-License-Identifier: GPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import {hasJszip, makeAdapter, makePackagerModuleCopy, makeProject} from './packager-module-utils.mjs';

const decode = bytes => new TextDecoder().decode(bytes);

const loadPackager = async t => {
    const modules = await makePackagerModuleCopy(t);
    const [{setAdapter}, {default: Packager}] = await Promise.all([
        modules.import('packager/adapter.js'),
        modules.import('packager/packager.js'),
    ]);
    return {Packager, setAdapter};
};

const setup = async (t, scaffolding) => {
    const {Packager, setAdapter} = await loadPackager(t);
    setAdapter(makeAdapter(scaffolding));
    const packager = new Packager();
    packager.project = makeProject();
    packager.options = {
        ...Packager.DEFAULT_OPTIONS(),
        custom: {
            css: 'a::before { content: "</style>"; }',
            js: 'window.customString = "</script>";',
        },
    };
    packager.options.app.windowTitle = 'A </title><script>alert(1)</script> project';
    packager.options.app.packageName = 'a-project';
    return {Packager, packager};
};

test('packager default options match the contract shape', async t => {
    const {Packager} = await loadPackager(t);
    assert.deepEqual(Packager.DEFAULT_OPTIONS(), {
        turbo: false,
        interpolation: false,
        framerate: 30,
        highQualityPen: false,
        maxClones: 300,
        fencing: true,
        miscLimits: true,
        stageWidth: 480,
        stageHeight: 360,
        resizeMode: 'preserve-ratio',
        autoplay: false,
        username: 'player####',
        closeWhenStopped: false,
        projectId: '',
        custom: {css: '', js: ''},
        appearance: {background: '#000000', foreground: '#ffffff', accent: '#ff4c4c'},
        loadingScreen: {progressBar: true, text: '', imageMode: 'normal', image: null},
        controls: {
            greenFlag: {enabled: false},
            stopAll: {enabled: false},
            fullscreen: {enabled: false},
            pause: {enabled: false},
        },
        monitors: {editableLists: false, variableColor: '#ff8c1a', listColor: '#fc662c'},
        compiler: {enabled: true, warpTimer: false},
        packagedRuntime: true,
        target: 'html',
        app: {
            icon: null,
            packageName: 'packaged-project',
            windowTitle: 'Packaged Project',
            windowMode: 'window',
            version: '1.0.0',
            escapeBehavior: 'unfullscreen-only',
            windowControls: 'default',
            backgroundThrottling: false,
        },
        chunks: {gamepad: false, pointerlock: false},
        cloudVariables: {
            mode: 'ws',
            cloudHost: 'wss://clouddata.turbowarp.org',
            custom: {},
            specialCloudBehaviors: false,
            unsafeCloudBehaviors: false,
        },
        cursor: {type: 'auto', custom: null, center: {x: 0, y: 0}},
        steamworks: {appId: '480', onError: 'warning'},
        bakeExtensions: true,
        maxTextureDimension: 2048,
    });
});

test('html packaging embeds scaffolding and escapes embedded source end tags', async t => {
    const fakeScaffolding = 'window.Scaffolding = "</script><script>alert(1)</script>";';
    const {packager} = await setup(t, fakeScaffolding);
    const result = await packager.package();
    assert.equal(result.type, 'text/html');
    assert.equal(result.filename.endsWith('.html'), true);
    const html = decode(result.data);
    assert.equal(html.includes('window.Scaffolding = "<\\/script><script>alert(1)<\\/script>";'), true);
    assert.equal(html.includes('</script><script>alert(1)</script>'), false);
    assert.equal(html.includes('<title>A &lt;/title&gt;&lt;script&gt;alert(1)&lt;/script&gt; project</title>'), true);
    assert.equal(html.includes('content: "<\\/style>"'), true);
    assert.equal(html.includes('window.customString = "<\\/script>";'), true);
    assert.equal(html.includes('decodeChunk'), true);
    assert.equal(html.includes('storage.loadEmbeddedAsset'), true);
});

test('zip packaging contains project data, index and script', {skip: !hasJszip()}, async t => {
    const fakeScaffolding = 'window.Scaffolding = "</script>";';
    const {packager} = await setup(t, fakeScaffolding);
    packager.options.target = 'zip';
    const result = await packager.package();
    assert.equal(result.type, 'application/zip');
    const {default: JSZip} = await import('@turbowarp/jszip');
    const zip = await JSZip.loadAsync(result.data);
    for (const name of ['project.zip', 'index.html', 'script.js']) {
        assert.ok(zip.file(name), `${name} exists`);
    }
    assert.deepEqual([...await zip.file('project.zip').async('uint8array')], [1, 2, 3, 4, 5]);
    const script = await zip.file('script.js').async('string');
    assert.equal(script.endsWith('window.Scaffolding = "<\\/script>";'), true);
    const index = await zip.file('index.html').async('string');
    assert.equal(index.includes('storage.loadEmbeddedAsset'), true);
    assert.equal(index.includes('<script src="script.js"></script>'), true);
});


test('zip-one-asset keeps an sb3 as one project zip while zip expands its assets', {skip: !hasJszip()}, async t => {
    const {default: JSZip} = await import('@turbowarp/jszip');
    const input = new JSZip();
    input.file('project.json', '{"targets":[],"meta":{"semver":"3.0.0"}}');
    input.file('0123456789abcdef0123456789abcdef.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>');
    const inputBytes = await input.generateAsync({type: 'uint8array'});

    const fakeScaffolding = 'window.Scaffolding = {};';
    const {packager} = await setup(t, fakeScaffolding);
    packager.project = {
        ...makeProject(),
        arrayBuffer: inputBytes.buffer.slice(inputBytes.byteOffset, inputBytes.byteOffset + inputBytes.byteLength),
        type: 'sb3',
    };

    packager.options.target = 'zip';
    const expandedResult = await packager.package();
    const expanded = await JSZip.loadAsync(expandedResult.data);
    assert.ok(expanded.file('assets/project.json'), 'zip target expands project.json');
    assert.ok(expanded.file('assets/0123456789abcdef0123456789abcdef.svg'), 'zip target expands assets');
    assert.equal(expanded.file('project.zip'), null);

    const {packager: oneAssetPackager} = await setup(t, fakeScaffolding);
    oneAssetPackager.project = packager.project;
    oneAssetPackager.options.target = 'zip-one-asset';
    const oneAssetResult = await oneAssetPackager.package();
    const oneAsset = await JSZip.loadAsync(oneAssetResult.data);
    assert.ok(oneAsset.file('project.zip'), 'zip-one-asset keeps project.zip');
    assert.equal(oneAsset.file('assets/project.json'), null);
    assert.deepEqual(
        [...await oneAsset.file('project.zip').async('uint8array')],
        [...inputBytes],
    );
    const index = await oneAsset.file('index.html').async('string');
    assert.equal(index.includes('./project.zip'), true);
});
