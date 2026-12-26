// A lost WebGL context comes back: after WEBGL_lose_context the renderer rebuilds everything and the
// next frame is the picture it was before the loss, with an atlas page, a costume texture of its own,
// a bubble, effects and pen marks. While the context is gone nothing may throw or hang.
// usage: node tests/render/context.mjs
import assert from 'node:assert/strict';
import { launch } from '../../tools/conform/common.mjs';
import { serve } from '../../tools/ref/server.mjs';

const server = await serve(), browser = await launch();
try {
    const page = await browser.newPage(), errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    await page.goto(`http://127.0.0.1:${server.address().port}/tests/render/index.html`);
    await page.waitForFunction(() => window.renderTestInternals, null, {timeout: 15000});
    const result = await page.evaluate(async () => {
        const stage = {at: 'start'};
        const within = (promise, what, ms = 10000) => Promise.race([
            promise, new Promise((resolve, reject) => setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms))
        ]);
        const task = () => new Promise(done => setTimeout(done, 0));
        try {
            const {createRenderer} = await import('/web/render/index.js');
            const {fillCommandBuffer, writeTarget, inRuntime, TARGETS} = window.renderTestInternals;
            const W = 480, H = 360;
            const canvas = document.createElement('canvas');
            document.body.appendChild(canvas);
            const renderer = createRenderer(canvas, {width: W, height: H, hq: false});
            const gl = renderer.gl;
            const svg = (w, h, body) => `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${body}</svg>`;
            const costumes = [
                // Small: packed into a shared atlas page.
                svg(40, 30, '<rect width="40" height="30" fill="#3a7"/><circle cx="12" cy="12" r="8" fill="#fd3"/>'),
                // Large: a texture of its own.
                svg(600, 500, '<rect width="600" height="500" fill="#c53"/><rect x="80" y="60" width="200" height="140" fill="#38f"/>')
            ];
            stage.at = 'costumes';
            for (let id = 0; id < costumes.length; id++) {
                const bytes = new TextEncoder().encode(costumes[id]);
                await renderer.addCostume(id, {bytes, dataFormat: 'svg', cx: 20, cy: 15});
                const costume = renderer.costumes.costumes[id];
                for (let i = 0; i < 400 && !costume.imageLoaded; i++) await new Promise(done => setTimeout(done, 10));
                if (!costume.imageLoaded) throw new Error(`costume ${id} did not load`);
            }
            const written = new WebAssembly.Memory({initial: 48});
            const ops = [
                {type: 'line', color: [1, 0.2, 0.3, 0.9], diameter: 6, x0: -200, y0: -120, x1: 180, y1: 110},
                {type: 'line', color: [0.1, 0.4, 1, 0.7], diameter: 12, x0: 150, y0: -130, x1: -160, y1: 100},
                {type: 'stamp', costume: 0, x: -120, y: 80, direction: 30, size: 160, rotationStyle: 0, effects: [0, 0, 0, 0, 0, 0, 0]}
            ];
            fillCommandBuffer(written, ops);
            const f64 = new Float64Array(written.buffer), i32 = new Int32Array(written.buffer);
            const targets = [
                {costume: 0, x: -90, y: 40, direction: 20, size: 150, rotationStyle: 0, effects: [0, 0, 0, 0, 0, 0, 0], visible: true, isStage: true},
                {costume: 1, x: 80, y: -30, direction: 90, size: 70, rotationStyle: 0, effects: [55, 0, 0, 0, 0, 0, 0], visible: true},
                {costume: 0, x: 120, y: 90, direction: -30, size: 180, rotationStyle: 0, effects: [0, 35, 0, 0, 0, 0, 0], visible: true}
            ];
            const {memory, cmd, ptrs} = await inRuntime(renderer, written, targets.map((spec, index) => {
                const ptr = TARGETS + index * 256;
                writeTarget(f64, i32, ptr, spec);
                return ptr;
            }));
            renderer.setBubble(ptrs[2], 'Hello!', false);
            const read = () => {
                const pixels = new Uint8Array(W * H * 4);
                gl.finish();
                gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
                return pixels;
            };
            const picture = () => ({
                drawn: renderer.drawFrame(memory, cmd, ptrs),
                atlas: renderer.costumes.atlas.pages.length,
                bubble: !!renderer.bubbles.bubbles.get(ptrs[2])?.texture,
                calls: renderer.drawStats.drawCalls,
                texelBits: renderer.texelBits
            });
            stage.at = 'first draw';
            const before = picture();
            const pixelsBefore = read();
            const ext = gl.getExtension('WEBGL_lose_context');
            if (!ext) throw new Error('WEBGL_lose_context is not available');
            const lost = new Promise(resolve => canvas.addEventListener('webglcontextlost', resolve, {once: true}));
            const restored = new Promise(resolve => canvas.addEventListener('webglcontextrestored', resolve, {once: true}));
            stage.at = 'lose';
            ext.loseContext();
            await within(lost, 'webglcontextlost');
            // The browser allows restoration only once the lost event has been handled; let it finish.
            await task();
            const lostState = {lost: gl.isContextLost(), rendererLost: renderer._lost};
            stage.at = 'frame while lost';
            let during = null;
            try {
                const bounds = renderer.touchBounds(memory, ptrs[2]);
                during = {
                    drawn: renderer.drawFrame(memory, cmd, ptrs),
                    bounds: bounds && {left: bounds.left, right: bounds.right, bottom: bounds.bottom, top: bounds.top}
                };
            } catch (error) {
                during = {error: String(error)};
            }
            stage.at = 'restore';
            ext.restoreContext();
            await within(restored, 'webglcontextrestored');
            const restoredState = {lost: gl.isContextLost(), rendererLost: renderer._lost};
            stage.at = 'second draw';
            const after = picture();
            const pixelsAfter = read();
            let different = 0, max = 0, painted = 0;
            for (let i = 0; i < pixelsBefore.length; i += 4) {
                if (pixelsBefore[i] !== 255 || pixelsBefore[i + 1] !== 255 || pixelsBefore[i + 2] !== 255) painted++;
                for (let c = 0; c < 4; c++) {
                    const d = Math.abs(pixelsBefore[i + c] - pixelsAfter[i + c]);
                    if (d) different++;
                    if (d > max) max = d;
                }
            }
            stage.at = 'dispose';
            renderer.dispose();
            canvas.remove();
            return {stage: 'done', before, during, lostState, restoredState, after, different, max, painted};
        } catch (error) {
            return {stage: stage.at, error: String(error && error.stack || error)};
        }
    });
    console.log('context restore', JSON.stringify(result));
    assert.equal(result.error, undefined, `failed at ${result.stage}: ${result.error}`);
    assert.deepEqual(errors, []);
    assert.equal(result.before.drawn, true);
    assert.ok(result.before.atlas > 0, 'an atlas page is in use');
    assert.equal(result.before.bubble, true, 'a bubble is drawn');
    assert.ok(result.before.calls > 2);
    assert.equal(result.lostState.lost, true);
    assert.equal(result.lostState.rendererLost, true);
    assert.equal(result.during.error, undefined, 'no error while the context is lost');
    assert.equal(result.during.drawn, true);
    assert.ok(result.during.bounds && Number.isFinite(result.during.bounds.left), 'bounds answered while lost');
    assert.equal(result.restoredState.lost, false);
    assert.equal(result.restoredState.rendererLost, false);
    assert.equal(result.after.drawn, true);
    assert.ok(result.after.atlas > 0, 'atlas page made again');
    assert.equal(result.after.bubble, true, 'bubble texture made again');
    assert.ok(result.after.calls > 2);
    assert.equal(result.after.texelBits, result.before.texelBits, 'texel answer asked again');
    assert.ok(result.painted > 5000, 'the picture is not blank');
    assert.equal(result.different, 0, `pixels differ after the restore (max ${result.max})`);
} finally {
    await browser.close();
    server.close();
}
