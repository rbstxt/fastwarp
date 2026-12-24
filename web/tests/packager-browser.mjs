// Packages a tiny project through the real browser bridge, then opens the single exported HTML
// from file: and verifies that the FastWarp engine runs it without any HTTP(S) request.
// usage: node web/tests/packager-browser.mjs   (RUSTWARP_URL: where web/dist is served)
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const require = createRequire(import.meta.url);
const {chromium} = require(process.env.PLAYWRIGHT_MODULE ?? '../../tools/pixeldiff/node_modules/playwright');
const jszipModule = require('@turbowarp/jszip');
const JSZip = jszipModule.default || jszipModule;
const site = process.env.RUSTWARP_URL ?? 'http://127.0.0.1:5174/';

const RED = '22222222222222222222222222222222';
const WHITE = '11111111111111111111111111111111';
const redSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="#f00"/></svg>';
const whiteSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360"><rect width="480" height="360" fill="white"/></svg>';
const block = (opcode, more = {}) => ({opcode, next: null, parent: null, inputs: {}, fields: {}, shadow: false, topLevel: false, ...more});
const costume = (id, name, cx, cy) => ({name, bitmapResolution: 1, dataFormat: 'svg', assetId: id, md5ext: `${id}.svg`, rotationCenterX: cx, rotationCenterY: cy});
const project = {
    targets: [
        {isStage: true, name: 'Stage', variables: {}, lists: {}, broadcasts: {}, blocks: {}, comments: {}, currentCostume: 0, costumes: [costume(WHITE, 'white', 240, 180)], sounds: [], volume: 100, layerOrder: 0, tempo: 60},
        {isStage: false, name: 'Red', variables: {}, lists: {}, broadcasts: {}, blocks: {
            flag: block('event_whenflagclicked', {next: 'go', topLevel: true, x: 0, y: 0}),
            go: block('motion_gotoxy', {parent: 'flag', next: 'move', inputs: {X: [1, [4, '0']], Y: [1, [4, '0']]}, fields: {}}),
            move: block('motion_changexby', {parent: 'go', inputs: {DX: [1, [4, '20']]}, fields: {}}),
        }, comments: {}, currentCostume: 0, costumes: [costume(RED, 'red', 20, 20)], sounds: [], volume: 100, layerOrder: 1, visible: true, x: 0, y: 0, size: 100, direction: 90, draggable: false, rotationStyle: 'all around'},
    ],
    monitors: [],
    extensions: [],
    meta: {semver: '3.0.0', vm: '0.2.0', agent: ''},
};

const distProject = path.resolve('web/dist/packager-test-project.sb3');
const zip = new JSZip();
zip.file('project.json', JSON.stringify(project));
zip.file(`${RED}.svg`, redSvg);
zip.file(`${WHITE}.svg`, whiteSvg);
fs.writeFileSync(distProject, await zip.generateAsync({type: 'uint8array', compression: 'DEFLATE'}));

const browser = await chromium.launch({
    ...(process.env.CHROMIUM_PATH ? {executablePath: process.env.CHROMIUM_PATH} : {channel: 'chromium'}),
    headless: true,
    args: process.env.SMOKE_GPU_ARGS?.split(/\s+/).filter(Boolean) ?? [],
});
try {
    const page = await browser.newPage({viewport: {width: 900, height: 600}, locale: 'en-US'});
    page.setDefaultTimeout(Number(process.env.SMOKE_TIMEOUT_MS ?? 20000));
    const errors = [];
    page.on('pageerror', error => errors.push(error.stack ?? error.message));
    await page.goto(new URL('editor.html', site).href);
    await page.waitForFunction(() => typeof window.loadFastWarpPackager === 'function');
    await page.evaluate(() => {
        window.packagerEvents = [];
        window.packagerDownloads = [];
        const click = HTMLAnchorElement.prototype.click;
        HTMLAnchorElement.prototype.click = function () {
            if (this.download && this.href) {
                window.packagerDownloads.push({filename: this.download, href: this.href});
                return;
            }
            return click.call(this);
        };
    });
    await page.evaluate(async () => {
        const connectPackager = await window.loadFastWarpPackager();
        connectPackager({event: json => window.packagerEvents.push(JSON.parse(json))});
    });
    const projectURL = new URL('packager-test-project.sb3', site).href;
    await page.evaluate(url => window.fastwarpPackager.load('url', url), projectURL);
    await page.waitForFunction(() => window.packagerEvents.some(event => event.type === 'project'));
    const eventErrors = async () => page.evaluate(() => window.packagerEvents.filter(event => event.type === 'error').map(event => event.message));
    assert.deepEqual(await eventErrors(), []);

    await page.evaluate(() => {
        const projectEvent = window.packagerEvents.find(event => event.type === 'project');
        const options = projectEvent.options;
        options.target = 'html';
        options.autoplay = false;
        options.app.windowTitle = 'FastWarp packager browser test';
        options.app.packageName = 'fastwarp-packager-browser-test';
        window.fastwarpPackager.pack(JSON.stringify(options));
    });
    await page.waitForFunction(() => window.packagerEvents.some(event => event.type === 'result') && window.packagerDownloads.length > 0);
    assert.deepEqual(await eventErrors(), []);
    const html = await page.evaluate(async () => {
        const download = window.packagerDownloads.at(-1);
        const response = await fetch(download.href);
        return response.text();
    });
    assert.equal(html.includes('FastWarp packager browser test'), true);

    const outDir = path.resolve('web/tests/out');
    fs.mkdirSync(outDir, {recursive: true});
    const exportedFile = path.join(outDir, 'packaged-project.html');
    fs.writeFileSync(exportedFile, html);

    const exported = await browser.newPage({viewport: {width: 640, height: 480}, locale: 'en-US'});
    exported.setDefaultTimeout(Number(process.env.SMOKE_TIMEOUT_MS ?? 20000));
    const exportedErrors = [];
    const httpRequests = [];
    exported.on('pageerror', error => exportedErrors.push(error.stack ?? error.message));
    exported.on('console', message => console.log(`[exported:${message.type()}] ${message.text()}`));
    exported.on('request', request => {
        if (/^https?:/i.test(request.url())) httpRequests.push(request.url());
    });
    await exported.goto(pathToFileURL(exportedFile).href);
    await exported.waitForSelector('#launch:not([hidden])');
    await exported.click('#launch');
    try {
        await exported.waitForFunction(() => window.vm?.blood?.running === true);
    } catch (error) {
        console.error('exported engine state', await exported.evaluate(() => ({
            status: window.vm?.blood?.status,
            willRun: window.vm?.blood?.willRun,
            errorVisible: !document.getElementById('error')?.hidden,
            error: document.getElementById('error-message')?.textContent,
            stack: document.getElementById('error-stack')?.textContent,
        })).catch(evaluationError => String(evaluationError)));
        throw error;
    }
    const redPixels = await exported.evaluate(async () => {
        const url = await new Promise(resolve => window.vm.renderer.requestSnapshot(resolve));
        const image = new Image();
        await new Promise((resolve, reject) => {
            image.onload = resolve;
            image.onerror = () => reject(new Error('snapshot cannot be decoded'));
            image.src = url;
        });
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
    assert.ok(redPixels > 100, `red sprite pixels visible, got ${redPixels}`);
    assert.deepEqual(exportedErrors, []);
    assert.deepEqual(httpRequests, []);
    assert.deepEqual(errors, []);
    console.log('ok - exported html runs on the FastWarp engine offline');
} finally {
    await browser.close();
}
