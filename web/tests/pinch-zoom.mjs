// SPDX-License-Identifier: GPL-3.0-only
//
// A trackpad pinch arrives as a wheel event with ctrlKey. Over the block workspace it zooms the
// blocks (the editor cancels the browser's own zoom); over the menu bar and the category rail it
// stays with the browser. The same goes for Ctrl+wheel and for two fingers on a touch screen.
//
// usage: node web/tests/pinch-zoom.mjs   (RUSTWARP_URL: where web/dist is served)

import assert from 'node:assert/strict';
import {createRequire} from 'node:module';

const require = createRequire(import.meta.url);
const {chromium} = require(process.env.PLAYWRIGHT_MODULE ?? '../../tools/pixeldiff/node_modules/playwright');
const site = process.env.RUSTWARP_URL ?? 'http://127.0.0.1:5187/';
const browser = await chromium.launch({
    channel: 'chromium',
    headless: true,
    args: process.env.SMOKE_GPU_ARGS?.split(/\s+/).filter(Boolean) ??
        ['--enable-unsafe-swiftshader', '--enable-unsafe-webgpu'],
});
try {
    const page = await browser.newPage({viewport: {width: 1280, height: 720}, hasTouch: true});
    page.setDefaultTimeout(Number(process.env.SMOKE_TIMEOUT_MS ?? 60000));
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(new URL('editor.html', site).href);
    await page.waitForFunction(() => window.vm?.runtime?.targets?.length > 1 && window.__rustwarpPinchAreas?.length === 4);
    await page.waitForTimeout(800);
    const [left, top, right, bottom] = await page.evaluate(() => [...window.__rustwarpPinchAreas]);
    assert.ok(right - left > 200 && bottom - top > 200, `workspace ${[left, top, right, bottom]}`);
    const middle = {x: (left + right) / 2, y: (top + bottom) / 2};
    // The dots of the workspace grid move when the blocks zoom.
    const clip = {x: left + 40, y: top + 40, width: 160, height: 160};
    const pinch = async (x, y) => {
        await page.mouse.move(x, y);
        await page.waitForTimeout(200);
        const cancelled = await page.evaluate(([x, y]) => {
            const event = new WheelEvent('wheel', {bubbles: true, cancelable: true, ctrlKey: true, clientX: x, clientY: y, deltaY: -40});
            document.elementFromPoint(x, y).dispatchEvent(event);
            return event.defaultPrevented;
        }, [x, y]);
        await page.waitForTimeout(400);
        return cancelled;
    };
    const before = await page.screenshot({clip});
    assert.equal(await pinch(640, 20), false, 'the menu bar leaves the pinch to the browser');
    assert.equal(await pinch(30, middle.y), false, 'the category rail leaves the pinch to the browser');
    assert.equal(await pinch(middle.x, middle.y), true, 'the blocks take the pinch');
    const zoomed = await page.screenshot({clip});
    assert.ok(!before.equals(zoomed), 'the pinch zooms the blocks');

    const cdp = await page.context().newCDPSession(page);
    const touch = (type, spread) => cdp.send('Input.dispatchTouchEvent', {type, touchPoints: spread === null ? [] :
        [{x: middle.x - spread, y: middle.y, id: 0}, {x: middle.x + spread, y: middle.y, id: 1}]});
    await touch('touchStart', 40);
    for (const spread of [50, 60, 70, 80]) {
        await touch('touchMove', spread);
        await page.waitForTimeout(50);
    }
    await touch('touchEnd', null);
    await page.waitForTimeout(400);
    assert.ok(!zoomed.equals(await page.screenshot({clip})), 'two fingers zoom the blocks');
    assert.equal(await page.evaluate(() => visualViewport.scale), 1, 'the page itself is not zoomed');
    assert.deepEqual(errors, []);
    console.log('ok - a pinch over the blocks zooms the blocks, elsewhere the page');
} finally {
    await browser.close();
}
