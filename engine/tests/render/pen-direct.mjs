// Pen lines drawn straight to the canvas must match the ordinary pen-texture path closely, keep
// their order behind sprites, and become part of the texture again when later lines accumulate.
// usage: node tests/render/pen-direct.mjs
import assert from 'node:assert/strict';
import {launch} from '../../tools/conform/common.mjs';
import {serve} from '../../tools/ref/server.mjs';

const server = await serve();
const browser = await launch();
try {
    const page = await browser.newPage({viewport: {width: 960, height: 720}});
    const errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    await page.goto(`http://127.0.0.1:${server.address().port}/tests/render/pen-direct.html`);
    await page.waitForFunction(() => window.penDirectTest, null, {timeout: 10000});
    const result = await page.evaluate(() => window.penDirectTest());
    console.log('pen-direct', JSON.stringify({
        frames: result.frames,
        direct: {max: result.directDiff.max, mean: result.directDiff.mean, over2: result.directDiff.over2, worst: result.directDiff.worst},
        readback: {max: result.readbackDiff.max, over2: result.readbackDiff.over2},
        restarted: {max: result.restartedDiff.max, over2: result.restartedDiff.over2},
        translucent: {max: result.translucentDiff.max, over2: result.translucentDiff.over2},
        accumulated: {max: result.accumulatedDiff.max, mean: result.accumulatedDiff.mean, over2: result.accumulatedDiff.over2, worst: result.accumulatedDiff.worst},
        repeat: {max: result.repeatDiff.max, over2: result.repeatDiff.over2},
        resized: {max: result.resizedDiff.max, over2: result.resizedDiff.over2},
        zoomed: {max: result.zoomedDiff.max, mean: result.zoomedDiff.mean, over2: result.zoomedDiff.over2, worst: result.zoomedDiff.worst},
        erased: {max: result.erasedDiff.max, over2: result.erasedDiff.over2},
        overlay: {max: result.overlayDiff.max, mean: result.overlayDiff.mean, over2: result.overlayDiff.over2, worst: result.overlayDiff.worst},
        overlayMore: {max: result.overlayMoreDiff.max, mean: result.overlayMoreDiff.mean, over2: result.overlayMoreDiff.over2, worst: result.overlayMoreDiff.worst},
        overlayQuiet: {max: result.overlayQuietDiff.max, over2: result.overlayQuietDiff.over2},
        mixed: {max: result.mixedDiff.max, mean: result.mixedDiff.mean, over2: result.mixedDiff.over2, worst: result.mixedDiff.worst},
        mixedMore: {max: result.mixedMoreDiff.max, mean: result.mixedMoreDiff.mean, over2: result.mixedMoreDiff.over2, worst: result.mixedMoreDiff.worst},
        mixedQuiet: {max: result.mixedQuietDiff.max, over2: result.mixedQuietDiff.over2},
        deferred: {
            clear: result.deferredAfterClear,
            colorRead: result.deferredAfterColorRead,
            restart: result.deferredAfterRestart,
            translucent: result.deferredAfterTranslucent,
            accumulate: result.deferredAfterAccumulate,
            zoomed: result.deferredAfterZoomed,
            erase: result.deferredAfterErase,
            overlayStart: result.overlayAfterStart,
            overlayAppend: result.overlayAfterAppend,
            overlayStill: result.overlayAfterStill,
            overlayQuiet: result.overlayAfterQuiet,
            mixedStart: result.mixedAfterStart,
            mixedAppend: result.mixedAfterAppend,
            mixedStill: result.mixedAfterStill,
            mixedQuiet: result.mixedAfterQuiet
        }
    }));
    assert.deepEqual(errors, []);
    assert.ok(result.deferredAfterClear > 0, 'clear-and-redraw lines were deferred');
    assert.equal(result.deferredAfterColorRead, null, 'color readback materializes the deferred lines');
    assert.ok(result.deferredAfterRestart > 0, 'direct drawing restarts after readback');
    assert.equal(result.deferredAfterTranslucent, null, 'translucent lines stay on the texture path');
    assert.equal(result.deferredAfterAccumulate, null, 'accumulated drawing materializes the deferred lines');
    assert.ok(result.deferredAfterZoomed > 0, 'integer-zoom lines were deferred');
    assert.equal(result.deferredAfterErase, null, 'erase discards the deferred lines');
    assert.equal(result.overlayAfterStart, 6, 'small accumulated lines were deferred');
    assert.equal(result.overlayAfterAppend, 12, 'small accumulated lines append while deferred');
    assert.equal(result.overlayAfterStill, 12, 'an unchanged frame does not materialize accumulated lines');
    assert.equal(result.overlayAfterQuiet, null, 'a drawn quiet frame materializes accumulated lines');
    assert.equal(result.mixedAfterStart, 1, 'mixed lines and stamps were deferred');
    assert.equal(result.mixedAfterAppend, 2, 'a small non-clearing mixed accumulation appends while deferred');
    assert.equal(result.mixedAfterStill, 2, 'an unchanged frame does not materialize mixed pen drawing');
    assert.equal(result.mixedAfterQuiet, null, 'a drawn quiet frame materializes mixed pen drawing');
    for (const key of ['directDiff', 'readbackDiff', 'restartedDiff', 'translucentDiff', 'accumulatedDiff', 'repeatDiff', 'resizedDiff', 'zoomedDiff', 'erasedDiff', 'overlayDiff', 'overlayMoreDiff', 'overlayQuietDiff', 'mixedDiff', 'mixedMoreDiff', 'mixedQuietDiff']) {
        assert.ok(result[key].max <= 2, `${key} differs by ${result[key].max}`);
        assert.equal(result[key].over2, 0, `${key} has differences over 2`);
    }
} finally {
    await browser.close();
    server.close();
}
