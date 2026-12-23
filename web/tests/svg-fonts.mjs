// SPDX-License-Identifier: GPL-3.0-only
// Built-in SVGSkin fonts load on demand: a project without SVG text must not
// fetch the render-fonts chunk, and the first SVG with a font-family attribute
// must wait for it and embed the @font-face rules before rasterizing.
// usage: node web/tests/svg-fonts.mjs   (RUSTWARP_URL: where web/dist is served)
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';

const require = createRequire(import.meta.url);
const {chromium} = require(process.env.PLAYWRIGHT_MODULE ?? '../../tools/pixeldiff/node_modules/playwright');
const site = process.env.RUSTWARP_URL ?? 'http://127.0.0.1:5185/';

const TEXT_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40" viewBox="0 0 120 40">' +
    '<text x="6" y="28" font-family="Sans Serif" font-size="24" fill="#000000">FastWarp</text></svg>';
const ASSET_ID = '0123456789abcdef0123456789abcdef';
const MD5EXT = `${ASSET_ID}.svg`;

function project() {
    const costume = {
        name: 'text', bitmapResolution: 1, dataFormat: 'svg', assetId: ASSET_ID, md5ext: MD5EXT,
        rotationCenterX: 60, rotationCenterY: 20,
    };
    return {
        targets: [
            {
                isStage: true, name: 'Stage', variables: {}, lists: {}, broadcasts: {}, blocks: {},
                comments: {}, currentCostume: 0, costumes: [{...costume, name: 'backdrop'}], sounds: [],
                volume: 100, layerOrder: 0, tempo: 60, videoTransparency: 50, videoState: 'on',
                textToSpeechLanguage: null,
            },
            {
                isStage: false, name: 'Text', variables: {}, lists: {}, broadcasts: {}, blocks: {},
                comments: {}, currentCostume: 0, costumes: [costume], sounds: [], volume: 100,
                layerOrder: 1, visible: true, x: 0, y: 0, size: 100, direction: 90, draggable: false,
                rotationStyle: 'all around',
            },
        ],
        monitors: [],
        extensions: [],
        meta: {semver: '3.0.0', vm: '0.2.0', agent: ''},
    };
}

const browser = await chromium.launch({
    ...(process.env.CHROMIUM_PATH ? {executablePath: process.env.CHROMIUM_PATH} : {channel: 'chromium'}),
    headless: true,
    args: process.env.SMOKE_GPU_ARGS?.split(/\s+/).filter(Boolean) ?? [],
});
try {
    const page = await browser.newPage({viewport: {width: 1280, height: 720}, locale: 'en-US'});
    page.setDefaultTimeout(Number(process.env.SMOKE_TIMEOUT_MS ?? 60000));
    const errors = [];
    const fontRequests = [];
    page.on('pageerror', error => errors.push(error.stack ?? error.message));
    page.on('console', message => {
        if (message.type() === 'error') errors.push(`console: ${message.text()}`);
    });
    page.on('request', request => {
        if (/\/render-fonts\.[0-9a-f]+\.js$/.test(new URL(request.url()).pathname)) {
            fontRequests.push(request.url());
        }
    });
    await page.route('https://assets.scratch.mit.edu/**', route => route.fulfill({
        contentType: 'image/svg+xml', body: TEXT_SVG, headers: {'access-control-allow-origin': '*'},
    }));
    // Hold the font chunk back so the state while waiting for it can be checked.
    let releaseFonts;
    const fontsHeld = new Promise(resolve => {
        releaseFonts = resolve;
    });
    await page.route(/\/render-fonts\.[0-9a-f]+\.js$/, async route => {
        await fontsHeld;
        await route.continue();
    });
    // Capture the SVG documents the renderer turns into image blobs so the
    // embedded @font-face CSS can be asserted without private renderer fields.
    await page.addInitScript(() => {
        window.__svgBlobs = [];
        const create = URL.createObjectURL.bind(URL);
        URL.createObjectURL = blob => {
            const url = create(blob);
            if (blob && blob.type === 'image/svg+xml' && typeof blob.text === 'function') {
                blob.text().then(text => window.__svgBlobs.push({url, text})).catch(() => {});
            }
            return url;
        };
    });
    await page.goto(new URL('editor.html', site).href);
    await page.waitForFunction(() => window.vm?.runtime?.targets?.length > 1 &&
        window.rustwarpHost && window.vm?.blood && !document.getElementById('stage').hidden);
    await page.waitForTimeout(800);
    assert.equal(fontRequests.length, 0, 'the built-in SVG fonts must not load for a project without SVG text');

    await page.evaluate(async json => {
        window.vm.quit();
        await window.vm.loadProject(JSON.stringify(json));
        window.vm.start();
    }, project());
    // While the fonts download, the skin is a load in flight (the green flag waits for those) and is no
    // longer queued for the background drain.
    await page.waitForFunction(() => {
        const skin = window.vm.renderer._allSkins[window.vm.runtime.targets[1]?.sprite?.costumes[0]?.skinId];
        return Boolean(skin?._rwLoadPromise) && window.vm.renderer._rwHydrating.has(skin._rwLoadPromise);
    });
    const waiting = await page.evaluate(() => {
        const {renderer, runtime} = window.vm;
        const skin = renderer._allSkins[runtime.targets[1].sprite.costumes[0].skinId];
        window.__textLoad = skin._rwLoadPromise.then(() => Boolean(skin._svgImageLoaded));
        return {queued: renderer._rwPendingSkins.has(skin), loaded: Boolean(skin._svgImageLoaded)};
    });
    assert.deepEqual(waiting, {queued: false, loaded: false});
    releaseFonts();
    assert.equal(await page.evaluate(() => window.__textLoad), true, 'the load ends when the text image is ready');
    await page.waitForFunction(() => window.__svgBlobs.some(entry =>
        entry.text.includes('@font-face {font-family: "Sans Serif";src: url("data:font/woff2;base64,')));
    assert.ok(fontRequests.length >= 1, 'loading an SVG with a font-family attribute fetches the render-fonts chunk');
    const style = await page.evaluate(() => document.getElementById('scratch-font-styles')?.textContent ?? '');
    for (const name of ['Sans Serif', 'Serif', 'Handwriting', 'Marker', 'Curly', 'Pixel', 'Scratch']) {
        assert.ok(style.includes(`@font-face {font-family: "${name}";src: url("data:font/woff2;base64,`),
            `scratch-font-styles carries ${name}`);
    }
    const embedded = await page.evaluate(() => window.__svgBlobs.some(entry =>
        entry.text.includes('@font-face {font-family: "Sans Serif";src: url("data:font/woff2;base64,')));
    assert.equal(embedded, true, 'the serialized text SVG embeds the built-in @font-face rules');
    await page.waitForFunction(() => {
        const costumes = window.vm.runtime.targets[1]?.sprite?.costumes;
        const skin = costumes?.[0]?.skinId != null ? window.vm.renderer._allSkins[costumes[0].skinId] : null;
        return Boolean(skin?._svgImageLoaded && !skin._rwPendingSvg);
    });
    assert.deepEqual(errors, []);
    console.log('ok - SVG text fonts load on demand and embed into the serialized SVG');
} finally {
    await browser.close();
}
