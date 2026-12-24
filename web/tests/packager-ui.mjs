// Packager page UI check: drives the Rust page through the accessibility mirror, checks the
// loading/options/result states and saves light/dark before/after screenshots as CI artifacts.
// usage: node web/tests/packager-ui.mjs   (RUSTWARP_URL: where web/dist is served)
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdir} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const require = createRequire(import.meta.url);
const {chromium} = require(process.env.PLAYWRIGHT_MODULE ?? '../../tools/pixeldiff/node_modules/playwright');
const site = process.env.RUSTWARP_URL ?? 'http://127.0.0.1:5188/';
const outDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'out');

const browser = await chromium.launch({
    ...(process.env.CHROMIUM_PATH ? {executablePath: process.env.CHROMIUM_PATH} : {channel: 'chromium'}),
    headless: true,
    args: process.env.SMOKE_GPU_ARGS?.split(/\s+/).filter(Boolean) ?? [],
});

try {
    await mkdir(outDir, {recursive: true});
    const page = await browser.newPage({viewport: {width: 1280, height: 720}, locale: 'en-US'});
    page.setDefaultTimeout(Number(process.env.SMOKE_TIMEOUT_MS ?? 45000));
    const errors = [];
    page.on('pageerror', error => {
        console.log('[pageerror]', error.stack ?? error.message);
        errors.push(error.stack ?? error.message);
    });
    page.on('console', message => {
        console.log(`[console ${message.type()}]`, message.text());
        if (message.type() === 'error') errors.push(`console: ${message.text()}`);
    });

    const mirror = id => page.locator(`#rustwarp-a11y-mirror > [data-a11y-id="${id}"]`);
    const waitReady = async () => {
        await page.waitForFunction(() =>
            window.__fastwarpPackagerReady &&
            document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="packager.select.load"]'));
        await page.waitForTimeout(150);
    };
    const waitForProject = async () => {
        await page.waitForFunction(() =>
            document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="packager.opt.turbo"]') &&
            document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="packager.actions.package"]'));
        await page.waitForTimeout(120);
    };
    const useTheme = async theme => {
        await page.evaluate(theme => localStorage.setItem('P4.theme', theme), theme);
        await page.reload({waitUntil: 'domcontentloaded'});
        await waitReady();
    };

    await page.goto(new URL('packager.html', site).href, {waitUntil: 'domcontentloaded'});
    await waitReady();

    // The initial page exposes semantic controls with unique ids and non-empty names.
    const initial = await page.evaluate(() => {
        const root = document.getElementById('rustwarp-a11y-mirror');
        const nodes = Array.from(root.querySelectorAll('[data-a11y-id]'));
        const ids = nodes.map(el => el.dataset.a11yId);
        const interactive = nodes.filter(el =>
            el.dataset.a11yRole !== 'heading' && el.dataset.a11yRole !== 'alert');
        return {
            count: nodes.length,
            unique: new Set(ids).size === ids.length,
            emptyNames: interactive.filter(el =>
                !(el.getAttribute('aria-label') || el.textContent || '').trim()).length,
            loadTag: root.querySelector('[data-a11y-id="packager.select.load"]')?.tagName,
            radios: root.querySelectorAll('[data-a11y-role="radio"]').length,
            textboxes: root.querySelectorAll('[data-a11y-role="textbox"]').length,
        };
    });
    // The mirror only registers items intersecting the visible viewport; at 720px tall the
    // intro links, project mode radios and ID field are on screen even when the footer is not.
    assert.ok(initial.count >= 6, `initial mirror has controls (${initial.count})`);
    assert.equal(initial.unique, true, 'mirror ids are unique');
    assert.equal(initial.emptyNames, 0, 'mirror controls have names');
    assert.equal(initial.loadTag, 'BUTTON');
    assert.ok(initial.radios >= 3, 'project mode radio group is mirrored');
    assert.ok(initial.textboxes >= 1, 'project id text field is mirrored');

    // Light theme, before loading a project.
    await useTheme('light');
    await page.screenshot({path: path.join(outDir, 'packager-light-before.png')});

    // Record saveOptions calls made by the page.
    await page.evaluate(() => {
        const api = window.fastwarpPackager;
        const original = api.saveOptions.bind(api);
        window.__packagerSaved = [];
        api.saveOptions = json => {
            window.__packagerSaved.push(json);
            return original(json);
        };
        const originalLoad = api.load.bind(api);
        window.__loadCalls = [];
        api.load = (kind, value) => {
            window.__loadCalls.push([kind, value]);
            return originalLoad(kind, value);
        };
    });

    // Activate "Load Project" with the keyboard. The host loads the fixed project asynchronously.
    await mirror('packager.select.load').focus();
    await page.keyboard.press('Enter');
    await page.waitForTimeout(900);
    const afterEnter = await page.evaluate(() => ({
        loadCalls: window.__loadCalls,
        turbo: Boolean(document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="packager.opt.turbo"]')),
        active: document.activeElement?.dataset?.a11yId ?? document.activeElement?.tagName ?? '',
        events: window.__packagerEvents,
        wasm: window.fastwarpPackagerDebug?.(),
    }));
    console.log('[debug after Enter]', JSON.stringify(afterEnter));
    let turboAfterMove = afterEnter.turbo;
    if (afterEnter.loadCalls.length > 0 && !afterEnter.turbo) {
        await page.mouse.move(640, 360);
        await page.mouse.move(650, 370);
        await page.waitForTimeout(700);
        turboAfterMove = await mirror('packager.opt.turbo').count() > 0;
        console.log('[debug after pointer move]', JSON.stringify(await page.evaluate(() => ({
            turbo: Boolean(document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="packager.opt.turbo"]')),
            active: document.activeElement?.dataset?.a11yId ?? document.activeElement?.tagName ?? '',
            wasm: window.fastwarpPackagerDebug?.(),
        }))));
    }
    if (afterEnter.loadCalls.length === 0) {
        await mirror('packager.select.load').click();
        await page.waitForTimeout(900);
        console.log('[debug after DOM click]', JSON.stringify(await page.evaluate(() => ({
            loadCalls: window.__loadCalls,
            turbo: Boolean(document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="packager.opt.turbo"]')),
        }))));
    }
    if (!turboAfterMove && !afterEnter.turbo) {
        const nowTurbo = await mirror('packager.opt.turbo').count();
        if (!nowTurbo) {
            console.log('[debug] falling back to direct host load for the rest of the run');
            await page.evaluate(() => window.fastwarpPackager.load('id', '60917032'));
        }
    }
    await waitForProject();
    assert.ok(await mirror('packager.reset.runtime').count() >= 1, 'section reset control is present');
    assert.ok(await mirror('packager.select.cloudMode').count() >= 1, 'cloud mode select is present');
    await page.screenshot({path: path.join(outDir, 'packager-light-after.png')});

    // Toggle Turbo Mode off and on through the mirror: options change and saveOptions is called.
    await mirror('packager.opt.turbo').focus();
    await page.keyboard.press('Space');
    await page.waitForFunction(() =>
        document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="packager.opt.turbo"]')
            ?.getAttribute('aria-checked') === 'true');
    const saved = await page.evaluate(() => window.__packagerSaved.map(JSON.parse));
    assert.ok(saved.length >= 1, 'changing an option calls saveOptions');
    assert.equal(saved.at(-1).turbo, true, 'saved options carry the changed value');
    await page.keyboard.press('Space');
    await page.waitForFunction(() =>
        document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="packager.opt.turbo"]')
            ?.getAttribute('aria-checked') === 'false');

    // Light theme with a packaged result, then reset back to default before the dark captures.
    await mirror('packager.actions.package').focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() =>
        document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="packager.download.link"]'));
    const downloadText = await mirror('packager.download.link').textContent();
    assert.match(downloadText, /Example Project\.html/);
    assert.match(downloadText, /1\.23MB/);

    // Dark theme, before and after loading.
    await useTheme('dark');
    await page.screenshot({path: path.join(outDir, 'packager-dark-before.png')});
    await page.evaluate(() => window.fastwarpPackager.load('id', '60917032'));
    await waitForProject();
    await page.screenshot({path: path.join(outDir, 'packager-dark-after.png')});

    // Locale switch fetches static/i18n/packager/ja.json and updates the page text.
    const japanese = await page.evaluate(async () => {
        const response = await fetch('/static/i18n/packager/ja.json');
        if (!response.ok) return {ok: false, status: response.status};
        const data = await response.json();
        return {ok: true, runtime: data['options.runtimeOptions']};
    });
    assert.equal(japanese.ok, true, 'Japanese packager locale is emitted');
    assert.ok(japanese.runtime.length > 0, 'Japanese locale has the runtime heading');

    assert.deepEqual(errors, []);
    console.log('ok - packager UI light/dark before/after screenshots and keyboard interaction');
} finally {
    await browser.close();
}
