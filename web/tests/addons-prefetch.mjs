// SPDX-License-Identifier: GPL-3.0-only
//
// The editor must not download the Addon Settings document, bundle or Wasm just by
// opening. Only explicit intent (hover/focus on the Addons button, or opening the menu
// that lists "Customize in Addon Settings") prefetches them, once, and never with
// Save-Data.
//
// usage: node web/tests/addons-prefetch.mjs   (RUSTWARP_URL: where web/dist is served)

import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';

const require = createRequire(import.meta.url);
const {chromium} = require(process.env.PLAYWRIGHT_MODULE ?? '../../tools/pixeldiff/node_modules/playwright');
const site = process.env.RUSTWARP_URL ?? 'http://127.0.0.1:5186/';
const origin = new URL(site).origin;
const timeout = Number(process.env.SMOKE_TIMEOUT_MS ?? 60000);
const addonsHtml = await readFile(new URL('../dist/addons.html', import.meta.url), 'utf8');

const browser = await chromium.launch({
    channel: 'chromium',
    headless: true,
    args: process.env.SMOKE_GPU_ARGS?.split(/\s+/).filter(Boolean) ??
        ['--enable-unsafe-swiftshader', '--enable-unsafe-webgpu'],
});

const empty = () => ({page: [], bundle: [], wasm: []});
function addonsRequests(requests) {
    return {
        page: requests.filter(path => path === '/addons'),
        bundle: requests.filter(path => /^\/addons-entry\.[0-9a-f]+\.js$/.test(path)),
        wasm: requests.filter(path => /^\/rw_addons_page_bg\.[0-9a-f]+\.wasm$/.test(path)),
    };
}

async function waitForWasm(requests) {
    const started = Date.now();
    while (Date.now() - started < timeout) {
        if (addonsRequests(requests).wasm.length > 0) return;
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('Addons prefetch did not request rw_addons_page_bg wasm');
}

try {
    async function openEditor({saveData = false} = {}) {
        const context = await browser.newContext({viewport: {width: 1280, height: 720}, locale: 'en-US'});
        if (saveData) {
            await context.addInitScript(() => {
                Object.defineProperty(navigator, 'connection', {configurable: true, value: {saveData: true}});
            });
        }
        const page = await context.newPage();
        page.setDefaultTimeout(timeout);
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        const requests = [];
        page.on('request', request => {
            const url = new URL(request.url());
            if (url.origin === origin) requests.push(url.pathname);
        });
        // The smoke server has no extensionless `/addons` document; serve the built one.
        await page.route(url => new URL(url).pathname === '/addons', route => route.fulfill({
            status: 200,
            contentType: 'text/html; charset=utf-8',
            body: addonsHtml,
        }));
        await page.goto(new URL('editor.html', site).href);
        await page.waitForFunction(() => Boolean(window.rustwarpHost &&
            document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="menubar.addons"]')));
        // Give an automatic/idle prefetch time to appear if one existed.
        await page.waitForTimeout(1200);
        return {context, page, errors, requests};
    }

    const addonsButton = page => page.locator('#rustwarp-a11y-mirror > [data-a11y-id="menubar.addons"]');
    const menuItem = (page, text) => page.locator('#rustwarp-a11y-mirror > [data-a11y-role="menuitem"]', {hasText: text}).first();
    async function moveTo(page, locator) {
        const box = await locator.boundingBox();
        assert.ok(box && box.width > 0 && box.height > 0, 'menu item must have a visible rect');
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    }
    const assertNoPrefetch = (requests, message) => {
        assert.deepEqual(addonsRequests(requests), empty(), message);
    };
    const assertPrefetchedOnce = (requests) => {
        const counts = addonsRequests(requests);
        assert.equal(counts.page.length, 1, 'one /addons document request');
        assert.equal(counts.bundle.length, 1, 'one addons-entry bundle request');
        assert.equal(counts.wasm.length, 1, 'one rw_addons_page_bg wasm request');
    };

    // 1. Opening the editor alone must not fetch any part of Addon Settings.
    {
        const {context, page, errors, requests} = await openEditor();
        try {
            assertNoPrefetch(requests, 'opening the editor alone must not prefetch /addons');
            assert.equal(await page.evaluate(() => typeof window.__rustwarpAddonsPrefetchIntent), 'function');

            // Pointer over the Addons button is intent: prefetch exactly once.
            await moveTo(page, addonsButton(page));
            await waitForWasm(requests);
            await page.waitForTimeout(800);
            assertPrefetchedOnce(requests);

            // Leaving, hovering again and focusing must not repeat the downloads.
            await page.mouse.move(700, 400);
            await moveTo(page, addonsButton(page));
            await addonsButton(page).focus();
            await page.waitForTimeout(500);
            assertPrefetchedOnce(requests);
            assert.deepEqual(errors, []);
            console.log('ok - opening the editor prefetches nothing; hovering Addons prefetches once');
        } finally {
            await context.close();
        }
    }

    // 2. Keyboard focus on the mirrored Addons button is intent too.
    {
        const {context, page, errors, requests} = await openEditor();
        try {
            assertNoPrefetch(requests, 'opening the editor alone must not prefetch /addons');
            await addonsButton(page).focus();
            await waitForWasm(requests);
            await page.waitForTimeout(400);
            assertPrefetchedOnce(requests);
            assert.deepEqual(errors, []);
            console.log('ok - focusing the Addons button prefetches once');
        } finally {
            await context.close();
        }
    }

    // 3. Opening the Block Colors submenu (it lists "Customize in Addon Settings") is intent.
    {
        const {context, page, errors, requests} = await openEditor();
        try {
            assertNoPrefetch(requests, 'opening the editor alone must not prefetch /addons');
            const settings = page.locator('#rustwarp-a11y-mirror > [data-a11y-id="menubar.settings"]');
            const settingsBox = await settings.boundingBox();
            assert.ok(settingsBox && settingsBox.width > 0, 'Settings menu button must have a rect');
            await page.mouse.click(settingsBox.x + settingsBox.width / 2, settingsBox.y + settingsBox.height / 2);
            const blockColors = menuItem(page, 'Block Colors');
            await blockColors.waitFor({state: 'attached'});
            await moveTo(page, blockColors);
            await waitForWasm(requests);
            await page.waitForTimeout(400);
            assertPrefetchedOnce(requests);
            assert.deepEqual(errors, []);
            console.log('ok - opening the menu with an add-on settings item prefetches once');
        } finally {
            await context.close();
        }
    }

    // 4. Save-Data disables the prefetch even when intent is shown.
    {
        const {context, page, errors, requests} = await openEditor({saveData: true});
        try {
            assert.equal(await page.evaluate(() => navigator.connection?.saveData), true);
            assertNoPrefetch(requests, 'opening the editor with Save-Data must not prefetch');
            await moveTo(page, addonsButton(page));
            await addonsButton(page).focus();
            await page.waitForTimeout(1200);
            assertNoPrefetch(requests, 'Save-Data keeps the prefetch idle');
            assert.deepEqual(errors, []);
            console.log('ok - Save-Data keeps the prefetch idle');
        } finally {
            await context.close();
        }
    }
} finally {
    await browser.close();
}
