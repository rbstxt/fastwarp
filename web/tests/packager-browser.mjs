// Packages a tiny project on the packager page, then runs what came out: the single HTML file from
// file: without any request, and the unpacked zip from a server. Also hands a project over from
// another window, as the editor does.
// usage: node web/tests/packager-browser.mjs   (RUSTWARP_URL: where web/dist is served)
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {JSZip, projectName} from './packager-fixture.mjs';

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
    page.on('pageerror', error => errors.push(`${name}: ${error.stack ?? error.message}`));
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
    await page.waitForFunction(() => window.vm.runtime.targets.find(target => target.name === 'Red')?.x === 20);
    assert.equal(await page.evaluate(() => window.vm.blood?.status), 'switched off', `${name}: scratch-vm ran`);
    assert.deepEqual(errors, []);
    await page.close();
};

try {
    const errors = [];
    const page = await browser.newPage({viewport: {width: 900, height: 600}, locale: 'en-US'});
    watch(page, 'packager', errors);
    await page.goto(new URL('packager.html', site).href);
    await page.waitForFunction(() => window.__fastwarpPackagerReady);
    await page.evaluate(url => window.fastwarpPackager.load('url', url), new URL(`${projectName}.sb3`, site).href);
    await projectLoaded(page);

    const pack = async (target, file) => {
        const [download] = await Promise.all([
            page.waitForEvent('download'),
            page.evaluate(target => window.fastwarpPackager.pack(JSON.stringify({
                target, app: {windowTitle: 'FastWarp packager browser test', packageName: 'fastwarp-packager-browser-test'},
            })), target),
        ]);
        await download.saveAs(file);
        return download.suggestedFilename();
    };

    const html = path.join(outDir, 'packaged-project.html');
    assert.match(await pack('html', html), /\.html$/);
    assert.ok(fs.readFileSync(html, 'utf8').includes('FastWarp packager browser test'));
    await runExported(pathToFileURL(html).href, 'html', true);
    await runFallback(`${pathToFileURL(html).href}?engine=vm`, 'html-vm');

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
