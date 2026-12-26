// Packages a tiny project on the packager page, then runs what came out: the single HTML file from
// file: without any request, and the unpacked zip from a server. Also hands a project over from
// another window, as the editor does.
// usage: node web/tests/packager-browser.mjs   (RUSTWARP_URL: where web/dist is served)
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {JSZip, cloudProjectName, fixtureProject, projectName} from './packager-fixture.mjs';

const require = createRequire(import.meta.url);
const {chromium} = require(process.env.PLAYWRIGHT_MODULE ?? '../../tools/pixeldiff/node_modules/playwright');
const site = process.env.RUSTWARP_URL ?? 'http://127.0.0.1:5174/';
const timeout = Number(process.env.SMOKE_TIMEOUT_MS ?? 20000);
const outDir = path.resolve('web/tests/out');
fs.mkdirSync(outDir, {recursive: true});

const browser = await chromium.launch({
    ...(process.env.CHROMIUM_PATH ? {executablePath: process.env.CHROMIUM_PATH} : {channel: 'chromium'}),
    headless: true,
    args: process.env.SMOKE_GPU_ARGS?.split(/\s+/).filter(Boolean) ?? [],
});

const watch = (page, name, errors) => {
    page.setDefaultTimeout(timeout);
    page.on('pageerror', error => {
        console.log(`[${name}:pageerror] ${error.stack ?? error.message}`);
        errors.push(`${name}: ${error.stack ?? error.message}`);
    });
    page.on('console', message => {
        console.log(`[${name}:${message.type()}] ${message.text()}`);
        if (message.type() === 'error') errors.push(`${name}: ${message.text()}`);
    });
};
const projectLoaded = page => page.waitForFunction(() => window.fastwarpPackagerDebug?.().includes('project=true'));
// The red pixels on whichever stage is showing: the engine's canvas, or scratch-vm's.
const redPixels = page => page.evaluate(async () => {
    window.vm.runtime.requestRedraw?.();
    const image = new Image();
    image.src = await new Promise(resolve => window.vm.renderer.requestSnapshot(resolve));
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext('2d');
    context.drawImage(image, 0, 0);
    const {data} = context.getImageData(0, 0, canvas.width, canvas.height);
    let count = 0;
    for (let at = 0; at < data.length; at += 4) {
        if (data[at] > 200 && data[at + 1] < 80 && data[at + 2] < 80) count++;
    }
    return count;
});

// Presses the green flag of an exported page and counts the pixels of its red sprite.
const runExported = async (url, name, localOnly) => {
    const errors = [], requests = [];
    const page = await browser.newPage({viewport: {width: 640, height: 480}, locale: 'en-US'});
    watch(page, name, errors);
    page.on('request', request => {
        if (/^https?:/i.test(request.url())) requests.push(request.url());
    });
    // Drawings take a while to open, so the snapshot below is asked for before the sprite's is there.
    await page.addInitScript(() => {
        const {get, set} = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
        Object.defineProperty(HTMLImageElement.prototype, 'src', {
            configurable: true,
            get,
            set(url) {
                if (String(url).startsWith('data:image/svg+xml;utf8,')) setTimeout(() => set.call(this, url), 300);
                else set.call(this, url);
            },
        });
    });
    await page.goto(url);
    await page.waitForSelector('#launch:not([hidden])');
    assert.equal(await page.evaluate(() => Boolean(window.FASTWARP_PRECOMPILED_PROJECT?.wasm)), true, `${name}: precompiled project embedded`);
    const restored = await page.evaluate(() => ({
        score: window.scaffolding.getVariable('score'),
        items: window.scaffolding.getList('items'),
        hp: window.vm.runtime.getSpriteTargetByName('Red').variables.hp.value,
    }));
    assert.equal(restored.score, 7, `${name}: initial variable restored from the image`);
    assert.deepEqual(restored.items, ['alpha', 'beta'], `${name}: initial list restored from the image`);
    assert.equal(restored.hp, 3, `${name}: initial sprite variable restored from the image`);
    await page.click('#launch');
    try {
        await page.waitForFunction(() => window.vm?.blood?.running === true);
    } catch (error) {
        console.error('exported engine state', await page.evaluate(() => ({
            status: window.vm?.blood?.status,
            willRun: window.vm?.blood?.willRun,
            error: document.getElementById('error-message')?.textContent,
            stack: document.getElementById('error-stack')?.textContent,
        })).catch(String));
        throw error;
    }
    const red = await redPixels(page);
    assert.ok(red > 100, `${name}: red sprite pixels visible, got ${red}`);
    // A lost context keeps the exported project running, and the restore draws it again.
    const kept = await page.evaluate(() => new Promise((resolve, reject) => {
        const canvas = window.vm.blood.canvas;
        const gl = canvas.getContext('webgl2');
        const ext = gl && gl.getExtension('WEBGL_lose_context');
        if (!ext) return reject(new Error('WEBGL_lose_context is not available'));
        const restored = new Promise(done => canvas.addEventListener('webglcontextrestored', () => setTimeout(done, 0), {once: true}));
        canvas.addEventListener('webglcontextlost', async () => {
            await new Promise(done => setTimeout(done, 1000));
            const running = window.vm.blood.running === true && window.vm.blood.status === 'bloodwarp';
            ext.restoreContext();
            await restored;
            resolve(running);
        }, {once: true});
        ext.loseContext();
    }));
    assert.equal(kept, true, `${name}: keeps running while its context is lost`);
    await page.waitForTimeout(200);
    const redAgain = await redPixels(page);
    assert.ok(redAgain > 100, `${name}: red sprite pixels visible after the restore, got ${redAgain}`);
    assert.deepEqual(errors, []);
    const elsewhere = requests.filter(request => localOnly || !request.startsWith(site));
    assert.deepEqual(elsewhere, [], `${name}: requests`);
    await page.close();
};

// Runs an exported page with the engine switched off, so scratch-vm is the fallback path.
const runFallback = async (url, name) => {
    const errors = [];
    const page = await browser.newPage({viewport: {width: 640, height: 480}, locale: 'en-US'});
    watch(page, name, errors);
    await page.goto(url);
    await page.waitForSelector('#launch:not([hidden])');
    assert.equal(await page.evaluate(() => window.scaffolding.getVariable('score')), 7, `${name}: variable restored`);
    assert.deepEqual(await page.evaluate(() => window.scaffolding.getList('items')), ['alpha', 'beta'], `${name}: list restored`);
    await page.click('#launch');
    await page.waitForFunction(() => window.vm.runtime.getSpriteTargetByName('Red')?.x === 20);
    assert.equal(await page.evaluate(() => window.vm.blood?.status), 'switched off', `${name}: scratch-vm ran`);
    assert.deepEqual(errors, []);
    await page.close();
};

// A project whose scratch-vm state changes before the green flag must start the engine with that state.
const runPreStartState = async (url, name) => {
    const errors = [];
    const page = await browser.newPage({viewport: {width: 640, height: 480}, locale: 'en-US'});
    watch(page, name, errors);
    await page.goto(url);
    await page.waitForSelector('#launch:not([hidden])');
    await page.evaluate(() => {
        const runtime = window.vm.runtime;
        const stage = runtime.getTargetForStage();
        const red = runtime.getSpriteTargetByName('Red');
        const blue = runtime.getSpriteTargetByName('Blue');
        const set = (target, id, value) => { target.lookupVariableById(id).value = value; };
        set(stage, 'score', 99.5);
        set(stage, 'label', 'changed');
        set(stage, 'flag', true);
        set(stage, 'blank', 'not blank');
        set(stage, 'items', ['x']);
        set(stage, 'empty', ['a', 'b', 'c']);
        set(red, 'hp', 'many');
        set(red, 'path', ['down', 'left', 'right']);
        stage.tempo = 123;
        stage.volume = 55;
        red.direction = 45; red.size = 150; red.visible = false;
        red.draggable = true; red.rotationStyle = 'left-right'; red.currentCostume = 1; red.volume = 35;
        red.setEffect('ghost', 25);
        blue.x = -80; blue.y = 60; blue.direction = -90; blue.size = 50; blue.visible = true;
        blue.draggable = true; blue.rotationStyle = "don't rotate"; blue.volume = 20;
        red.goToFront();
    });
    await page.click('#launch');
    await page.waitForFunction(() => window.vm?.blood?.running === true);
    const state = await page.evaluate(() => {
        const session = window.vm.blood.session();
        const runtime = window.vm.runtime;
        const read = (target, twin) => {
            const variables = {};
            for (const entry of twin.info.variables) variables[entry.id] = twin.readVariable(entry);
            const lists = {};
            for (const entry of twin.info.lists) lists[entry.id] = twin.readListItems(entry, 0, twin.listLength(entry));
            return {
                name: twin.name, variables, lists,
                x: twin.x, y: twin.y, direction: twin.direction, size: twin.size, volume: twin.volume,
                visible: twin.visible, draggable: twin.draggable, rotationStyle: twin.rotationStyle,
                costume: twin.costumeIndex,
            };
        };
        const pairs = {};
        for (const pair of session.pairs) pairs[pair.twin.name] = read(pair.target, pair.twin);
        return {
            pairs,
            order: session.twin.executableTargets.map(target => target.name),
            scratchOrder: runtime.executableTargets.filter(target => target.isOriginal).map(target => target.getName()),
            tempo: session.twin.extensions.tempo,
            stageTempo: session.twin.info.targets[0].tempo,
        };
    });
    assert.deepEqual(state.pairs.Stage.variables, {score: 99.5, label: 'changed', flag: true, blank: 'not blank'});
    assert.deepEqual(state.pairs.Stage.lists, {items: ['x'], empty: ['a', 'b', 'c']});
    assert.deepEqual(state.pairs.Red.variables, {hp: 'many'});
    assert.deepEqual(state.pairs.Red.lists, {path: ['down', 'left', 'right']});
    assert.deepEqual(
        [state.pairs.Red.direction, state.pairs.Red.size, state.pairs.Red.volume,
            state.pairs.Red.visible, state.pairs.Red.draggable, state.pairs.Red.rotationStyle, state.pairs.Red.costume],
        [45, 150, 35, false, true, 1, 1],
        `${name}: Red look and costume`,
    );
    assert.deepEqual(
        [state.pairs.Blue.x, state.pairs.Blue.y, state.pairs.Blue.direction, state.pairs.Blue.size, state.pairs.Blue.volume,
            state.pairs.Blue.visible, state.pairs.Blue.draggable, state.pairs.Blue.rotationStyle],
        [-80, 60, -90, 50, 20, true, true, 2],
        `${name}: Blue look`,
    );
    assert.deepEqual(state.scratchOrder, ['Stage', 'Blue', 'Red'], `${name}: scratch-vm layer order`);
    assert.deepEqual(state.order, state.scratchOrder, `${name}: engine layer order`);
    assert.equal(state.tempo, 123, `${name}: tempo`);
    assert.equal(state.stageTempo, 123, `${name}: stage tempo info`);
    assert.deepEqual(errors, []);
    await page.close();
};

// Values received from a cloud server before the green flag must win over the packaged initial value.
const runCloudUpdate = async (url, name) => {
    const errors = [];
    const page = await browser.newPage({viewport: {width: 640, height: 480}, locale: 'en-US'});
    watch(page, name, errors);
    await page.goto(url);
    await page.waitForSelector('#launch:not([hidden])');
    await page.evaluate(() => {
        window.__cloudUpdates = [];
        const manager = window.scaffolding.cloudManager;
        const updateVariable = manager.updateVariable.bind(manager);
        manager.updateVariable = (name, value) => {
            window.__cloudUpdates.push([name, value]);
            return updateVariable(name, value);
        };
        window.vm.postIOData('cloud', {varUpdate: {name: 'cloud', value: 42}});
    });
    await page.click('#launch');
    await page.waitForFunction(() => window.vm?.blood?.running === true);
    await page.waitForTimeout(200);
    const state = await page.evaluate(() => {
        const session = window.vm.blood.session();
        const stage = session.pairs.find(pair => pair.target.isStage);
        const entry = stage.twin.info.variables.find(variable => variable.id === 'cloud');
        return {
            engine: stage.twin.readVariable(entry),
            scratch: window.vm.runtime.getTargetForStage().variables.cloud.value,
            updates: window.__cloudUpdates,
        };
    });
    assert.equal(state.engine, 42, `${name}: engine starts with the value received before the green flag`);
    assert.equal(state.scratch, 42, `${name}: scratch-vm keeps the received value`);
    assert.deepEqual(state.updates, [], `${name}: the old initial value is not sent back`);
    assert.deepEqual(errors, []);
    await page.close();
};

// After the engine detaches, scratch-vm keeps the values and the next green flag must not reset them.
const runRestartAfterDetach = async (url, name) => {
    const errors = [];
    const page = await browser.newPage({viewport: {width: 640, height: 480}, locale: 'en-US'});
    watch(page, name, errors);
    await page.goto(url);
    await page.waitForSelector('#launch:not([hidden])');
    await page.click('#launch');
    await page.waitForFunction(() => window.vm?.blood?.running === true);
    await page.evaluate(() => {
        const runtime = window.vm.runtime;
        const stage = runtime.getTargetForStage();
        const red = runtime.getSpriteTargetByName('Red');
        window.vm.setVariableValue(stage.id, 'score', 321);
        window.vm.setVariableValue(stage.id, 'items', ['persisted']);
        window.vm.setVariableValue(red.id, 'hp', 'kept');
        const canvas = window.vm.blood.canvas;
        window.__engineCanvas = canvas;
        canvas.dispatchEvent(new Event('webglcontextlost', {cancelable: true}));
    });
    await page.waitForFunction(() => window.vm.blood.running === false && window.vm.blood.status === 'graphics lost');
    await page.evaluate(() => {
        window.__engineCanvas.dispatchEvent(new Event('webglcontextrestored'));
    });
    await page.waitForTimeout(50);
    await page.evaluate(() => window.scaffolding.greenFlag());
    try {
        await page.waitForFunction(() => window.vm?.blood?.running === true);
    } catch (error) {
        console.error('restart engine state', JSON.stringify(await page.evaluate(() => ({
            debug: window.vm?.blood?.debug?.(),
            deferred: window.scaffolding?._deferredCostumes ? {
                deferring: window.scaffolding._deferredCostumes.deferring,
                tasks: window.scaffolding._deferredCostumes.tasks.size,
                materializing: Boolean(window.scaffolding._deferredCostumes.materializing),
                materialized: window.scaffolding._deferredCostumes.materialized,
            } : null,
            error: document.getElementById('error-message')?.textContent,
            stack: document.getElementById('error-stack')?.textContent,
        })).catch(String)));
        throw error;
    }
    const state = await page.evaluate(() => {
        const session = window.vm.blood.session();
        const read = name => {
            const pair = session.pairs.find(item => item.twin.name === name);
            const variables = {};
            for (const entry of pair.twin.info.variables) variables[entry.id] = pair.twin.readVariable(entry);
            const lists = {};
            for (const entry of pair.twin.info.lists) lists[entry.id] = pair.twin.readListItems(entry, 0, pair.twin.listLength(entry));
            return {variables, lists};
        };
        return {stage: read('Stage'), red: read('Red')};
    });
    assert.equal(state.stage.variables.score, 321, `${name}: variable kept across the detach`);
    assert.deepEqual(state.stage.lists.items, ['persisted'], `${name}: list kept across the detach`);
    assert.equal(state.red.variables.hp, 'kept', `${name}: sprite variable kept across the detach`);
    assert.deepEqual(errors, []);
    await page.close();
};

// A different project loaded with vm.loadProject must not run the old precompiled artifact.
const runOtherProject = async (url, name) => {
    const errors = [];
    const page = await browser.newPage({viewport: {width: 640, height: 480}, locale: 'en-US'});
    watch(page, name, errors);
    await page.goto(url);
    await page.waitForSelector('#launch:not([hidden])');
    const other = structuredClone(fixtureProject);
    other.targets[1].blocks.move.inputs.DX = [1, [4, '50']];
    await page.evaluate(async project => {
        await window.vm.loadProject(JSON.stringify(project));
    }, other);
    await page.click('#launch');
    await page.waitForFunction(() => window.vm.runtime.getSpriteTargetByName('Red')?.x === 50);
    const state = await page.evaluate(() => ({running: window.vm.blood.running, status: window.vm.blood.status}));
    assert.equal(state.running, false, `${name}: engine does not run another project`);
    assert.equal(state.status, 'compiler not available', `${name}: scratch-vm runs it instead`);
    assert.deepEqual(errors, []);
    await page.close();
};

// A broken precompiled image must fail the load visibly instead of starting with blank initial values.
const runCorruptImage = async (url, name) => {
    const page = await browser.newPage({viewport: {width: 640, height: 480}, locale: 'en-US'});
    watch(page, name, []);
    await page.addInitScript(() => {
        let stored;
        Object.defineProperty(globalThis, 'FASTWARP_PRECOMPILED_PROJECT', {
            configurable: true,
            get() { return stored; },
            set(value) {
                stored = new Proxy(value, {
                    get(target, property, receiver) {
                        if (property === 'image') throw new Error('broken image');
                        return Reflect.get(target, property, receiver);
                    },
                });
            },
        });
    });
    await page.goto(url);
    await page.waitForSelector('#error:not([hidden])');
    const message = await page.evaluate(() => document.getElementById('error-message')?.textContent || '');
    assert.match(message, /restore initial values/i, `${name}: error message`);
    assert.equal(await page.evaluate(() => document.getElementById('launch')?.hidden), true, `${name}: launch stays hidden`);
    await page.close();
};

const packProject = async (packagerPage, target, file, extra = {}) => {
    const [download] = await Promise.all([
        packagerPage.waitForEvent('download'),
        packagerPage.evaluate(({target, extra}) => window.fastwarpPackager.pack(JSON.stringify({
            target, app: {windowTitle: 'FastWarp packager browser test', packageName: 'fastwarp-packager-browser-test'}, ...extra,
        })), {target, extra}),
    ]);
    await download.saveAs(file);
    return download.suggestedFilename();
};

try {
    const errors = [];
    const page = await browser.newPage({viewport: {width: 900, height: 600}, locale: 'en-US'});
    watch(page, 'packager', errors);
    await page.goto(new URL('packager.html', site).href);
    await page.waitForFunction(() => window.__fastwarpPackagerReady);
    await page.evaluate(url => window.fastwarpPackager.load('url', url), new URL(`${projectName}.sb3`, site).href);
    await projectLoaded(page);

    const pack = (target, file, extra) => packProject(page, target, file, extra);

    const html = path.join(outDir, 'packaged-project.html');
    assert.match(await pack('html', html), /\.html$/);
    assert.ok(fs.readFileSync(html, 'utf8').includes('FastWarp packager browser test'));
    await runExported(pathToFileURL(html).href, 'html', true);
    await runFallback(`${pathToFileURL(html).href}?engine=vm`, 'html-vm');
    await runPreStartState(pathToFileURL(html).href, 'state');
    await runRestartAfterDetach(pathToFileURL(html).href, 'restart');
    await runOtherProject(pathToFileURL(html).href, 'other-project');
    await runCorruptImage(pathToFileURL(html).href, 'corrupt-image');

    const cloudPage = await browser.newPage({viewport: {width: 900, height: 600}, locale: 'en-US'});
    watch(cloudPage, 'packager-cloud', errors);
    await cloudPage.goto(new URL('packager.html', site).href);
    await cloudPage.waitForFunction(() => window.__fastwarpPackagerReady);
    await cloudPage.evaluate(url => window.fastwarpPackager.load('url', url), new URL(`${cloudProjectName}.sb3`, site).href);
    await projectLoaded(cloudPage);
    const cloudHtml = path.join(outDir, 'packaged-cloud.html');
    assert.match(await packProject(cloudPage, 'html', cloudHtml, {cloudVariables: {mode: 'none'}}), /\.html$/);
    await runCloudUpdate(pathToFileURL(cloudHtml).href, 'cloud');
    await cloudPage.close();

    const zipFile = path.join(outDir, 'packaged-project.zip');
    assert.match(await pack('zip', zipFile), /\.zip$/);
    const unpacked = path.resolve('web/dist/packaged-zip');
    const exportedProject = JSON.parse(await (await JSZip.loadAsync(fs.readFileSync(zipFile))).file('assets/project.json').async('text'));
    assert.deepEqual(exportedProject.targets[0].variables.score, ['score', ''], 'zip export strips initial values');
    assert.deepEqual(exportedProject.targets[0].lists.items, ['items', []], 'zip export strips initial lists');
    assert.equal(exportedProject.targets[1].variables.hp[1], '', 'zip export strips sprite initial values');
    const zip = await JSZip.loadAsync(fs.readFileSync(zipFile));
    for (const entry of Object.values(zip.files)) {
        if (entry.dir) continue;
        const to = path.join(unpacked, entry.name);
        assert.ok(to.startsWith(unpacked + path.sep), entry.name);
        fs.mkdirSync(path.dirname(to), {recursive: true});
        fs.writeFileSync(to, await entry.async('uint8array'));
    }
    await runExported(new URL('packaged-zip/index.html', site).href, 'zip', false);

    // The editor opens the page with ?import_from and answers when it says that it is ready.
    const [imported] = await Promise.all([
        page.waitForEvent('popup'),
        page.evaluate(async name => {
            const data = await (await fetch(`/${name}.sb3`)).arrayBuffer();
            const child = window.open(`/packager.html?import_from=${encodeURIComponent(location.origin)}`);
            window.addEventListener('message', event => {
                if (event.source !== child || event.data?.p4?.type !== 'ready-for-import') return;
                child.postMessage({p4: {type: 'start-import'}}, location.origin);
                child.postMessage({p4: {type: 'finish-import', name: `${name}.sb3`, data}}, location.origin, [data]);
            });
        }, projectName),
    ]);
    watch(imported, 'imported', errors);
    await projectLoaded(imported);

    assert.deepEqual(errors, []);
    console.log('ok - exported html and zip run on the FastWarp engine; a project can be handed over');
} finally {
    await browser.close();
}
