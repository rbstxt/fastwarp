// The engine's stage when its WebGL context is lost and comes back, or does not:
// the project keeps running and is drawn again after a restore, and without a restore scratch-vm
// takes over after the wait and runs the next green flag; the engine is usable again afterwards.
// usage: node web/tests/context-loss.mjs   (RUSTWARP_URL: where web/dist is served)
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';

const require = createRequire(import.meta.url);
const {chromium} = require(process.env.PLAYWRIGHT_MODULE ?? '../../tools/pixeldiff/node_modules/playwright');
const site = process.env.RUSTWARP_URL ?? 'http://127.0.0.1:5174/';

const WHITE_ID = '11111111111111111111111111111111';
const RED_ID = '0123456789abcdef0123456789abcdef';
const whiteSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360"><rect width="480" height="360" fill="white"/></svg>';
const redSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="#f00"/></svg>';
const block = (opcode, more = {}) => ({opcode, next: null, parent: null, inputs: {}, fields: {}, shadow: false, topLevel: false, ...more});
const number = value => [1, [4, String(value)]];
const text = value => [1, [10, String(value)]];

// A red sprite that moves across the middle of a white stage forever, counting the steps.
function project() {
    const stageCostume = {name: 'white', bitmapResolution: 1, dataFormat: 'svg', assetId: WHITE_ID, md5ext: `${WHITE_ID}.svg`, rotationCenterX: 240, rotationCenterY: 180};
    const spriteCostume = {name: 'red', bitmapResolution: 1, dataFormat: 'svg', assetId: RED_ID, md5ext: `${RED_ID}.svg`, rotationCenterX: 20, rotationCenterY: 20};
    const blocks = {
        flag: block('event_whenflagclicked', {next: 'zero', topLevel: true, x: 0, y: 0}),
        zero: block('data_setvariableto', {parent: 'flag', next: 'loop', inputs: {VALUE: text(0)}, fields: {VARIABLE: ['count', 'count']}}),
        loop: block('control_forever', {parent: 'zero', inputs: {SUBSTACK: [2, 'up']}}),
        up: block('data_changevariableby', {parent: 'loop', next: 'move', inputs: {VALUE: number(1)}, fields: {VARIABLE: ['count', 'count']}}),
        move: block('motion_changexby', {parent: 'up', next: 'wrap', inputs: {DX: number(1)}}),
        wrap: block('control_if', {parent: 'move', inputs: {CONDITION: [2, 'gt'], SUBSTACK: [2, 'reset']}}),
        gt: block('operator_gt', {parent: 'wrap', inputs: {OPERAND1: [3, 'xpos', [4, '0']], OPERAND2: number(100)}}),
        xpos: block('motion_xposition', {parent: 'gt'}),
        reset: block('motion_setx', {parent: 'wrap', inputs: {X: number(-100)}}),
    };
    return {
        targets: [
            {isStage: true, name: 'Stage', variables: {count: ['count', 0]}, lists: {}, broadcasts: {}, blocks: {}, comments: {}, currentCostume: 0, costumes: [stageCostume], sounds: [], volume: 100, layerOrder: 0, tempo: 60},
            {isStage: false, name: 'Red', variables: {}, lists: {}, broadcasts: {}, blocks, comments: {}, currentCostume: 0, costumes: [spriteCostume], sounds: [], volume: 100, layerOrder: 1, visible: true, x: 0, y: 0, size: 100, direction: 90, draggable: false, rotationStyle: 'all around'},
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
    const page = await browser.newPage({viewport: {width: 1100, height: 700}, locale: 'en-US'});
    page.setDefaultTimeout(Number(process.env.SMOKE_TIMEOUT_MS ?? 30000));
    const errors = [];
    page.on('pageerror', error => errors.push(error.stack ?? error.message));
    page.on('console', message => { if (/FastWarp/.test(message.text())) console.log(`[page] ${message.text()}`); });
    await page.route('https://assets.scratch.mit.edu/**', route => {
        const url = route.request().url();
        const headers = {'access-control-allow-origin': '*'};
        return route.fulfill({contentType: 'image/svg+xml', body: url.includes(`${WHITE_ID}.svg`) ? whiteSvg : redSvg, headers});
    });
    await page.goto(new URL('editor.html', site).href);
    await page.waitForFunction(() => window.vm?.runtime?.targets?.length > 1 && window.rustwarpHost && !document.getElementById('stage').hidden);
    await page.bringToFront();
    assert.equal(await page.evaluate(() => document.visibilityState), 'visible', 'the page is visible for the wait');

    const vm = (action, ...args) => page.evaluate(action, ...args);
    const wait = ms => page.evaluate(time => new Promise(resolve => setTimeout(resolve, time)), ms);
    const open = async () => {
        await vm(async json => {
            const {vm} = window;
            window.__session = null;
            vm.quit();
            await vm.loadProject(JSON.stringify(json));
            vm.setEditingTarget(vm.runtime.targets[1].id);
            vm.start();
        }, project());
    };
    const state = () => page.evaluate(() => {
        const {vm} = window, [stage, sprite] = vm.runtime.targets;
        vm.blood.pull(true);
        const canvas = document.getElementById('blood-canvas');
        return {
            status: vm.blood.status, willRun: vm.blood.willRun, shown: !canvas.hidden,
            count: Number(stage.variables.count.value), x: sprite.x,
            running: vm.runtime._nonMonitorThreadCount, blood: vm.blood.running,
            sameSession: Boolean(window.__session) && vm.blood.session() === window.__session,
            lost: canvas.getContext('webgl2')?.isContextLost() ?? false,
        };
    });
    const until = (what, check, arg = null) => page.waitForFunction(check, arg).catch(async error => {
        throw new Error(`${what}: ${error.message}\n${JSON.stringify(await state())}\n${errors.join('\n')}`);
    });
    const section = async (name, run) => { await run(); console.log(`ok - ${name}`); };
    // The number of red pixels on whichever stage is showing: the engine's canvas, or scratch-vm's.
    const redPixels = () => page.evaluate(async () => {
        window.vm.runtime.requestRedraw?.();
        const url = await new Promise(resolve => window.vm.renderer.requestSnapshot(resolve));
        const image = new Image();
        await new Promise((resolve, reject) => {
            image.onload = resolve;
            image.onerror = () => reject(new Error('stage snapshot cannot be read'));
            image.src = url;
        });
        const canvas = document.createElement('canvas');
        canvas.width = image.naturalWidth;
        canvas.height = image.naturalHeight;
        const context = canvas.getContext('2d');
        context.drawImage(image, 0, 0);
        const {data} = context.getImageData(0, 0, canvas.width, canvas.height);
        let red = 0;
        for (let at = 0; at < data.length; at += 4) {
            if (data[at] > 200 && data[at + 1] < 80 && data[at + 2] < 80) red++;
        }
        return red;
    });
    const loseContext = () => page.evaluate(() => new Promise((resolve, reject) => {
        const canvas = document.getElementById('blood-canvas');
        const gl = canvas.getContext('webgl2');
        if (!gl) return reject(new Error('the engine canvas has no WebGL2 context'));
        const ext = window.__loseExt || (window.__loseExt = gl.getExtension('WEBGL_lose_context'));
        if (!ext) return reject(new Error('WEBGL_lose_context is not available'));
        if (gl.isContextLost()) return resolve('already lost');
        canvas.addEventListener('webglcontextlost', () => setTimeout(() => resolve('lost'), 0), {once: true});
        ext.loseContext();
    }));
    const restoreContext = () => page.evaluate(() => new Promise((resolve, reject) => {
        const canvas = document.getElementById('blood-canvas');
        const gl = canvas.getContext('webgl2');
        const ext = window.__loseExt;
        if (!ext) return reject(new Error('WEBGL_lose_context was not used yet'));
        if (!gl.isContextLost()) return resolve('not lost');
        canvas.addEventListener('webglcontextrestored', () => setTimeout(() => resolve('restored'), 0), {once: true});
        ext.restoreContext();
    }));

    await open();
    await section('a lost context keeps the project running and a restore draws it again', async () => {
        await vm(() => window.vm.greenFlag());
        await until('BloodWarp runs', () => window.vm.blood.running && window.vm.blood.status === 'bloodwarp');
        await until('count rises', () => {
            window.vm.blood.pull(true);
            return Number(window.vm.runtime.targets[0].variables.count.value) > 10;
        });
        await vm(() => { window.__session = window.vm.blood.session(); });
        const before = await state();
        assert.equal(before.status, 'bloodwarp');
        assert.equal(before.shown, true);
        assert.ok(await redPixels() > 500, 'the red sprite is drawn before the loss');
        assert.equal(await loseContext(), 'lost');
        const lostAt = Date.now();
        await wait(1000);
        const during = await state();
        assert.equal(during.lost, true);
        assert.equal(during.status, 'bloodwarp', 'still on the engine while the context is lost');
        assert.equal(during.blood, true);
        assert.equal(during.shown, true);
        assert.equal(during.sameSession, true, 'the same session kept running');
        assert.ok(during.count > before.count + 5, `variables went on during the loss (${before.count} -> ${during.count})`);
        assert.equal(await restoreContext(), 'restored');
        assert.ok(Date.now() - lostAt < 4000, 'restored before the fallback');
        await wait(300);
        const after = await state();
        assert.equal(after.lost, false);
        assert.equal(after.status, 'bloodwarp');
        assert.equal(after.blood, true);
        assert.equal(after.shown, true);
        assert.equal(after.sameSession, true, 'the same session carried on after the restore');
        assert.ok(after.count > during.count, `variables went on after the restore (${during.count} -> ${after.count})`);
        assert.ok(await redPixels() > 500, 'the red sprite is drawn again after the restore');
        assert.deepEqual(errors, []);
    });
    await section('several losses in a row still end drawn', async () => {
        for (let i = 0; i < 2; i++) {
            assert.equal(await loseContext(), 'lost');
            await wait(120);
            assert.equal(await restoreContext(), 'restored');
            await wait(120);
        }
        await wait(250);
        const now = await state();
        assert.equal(now.lost, false);
        assert.equal(now.status, 'bloodwarp');
        assert.equal(now.blood, true);
        assert.equal(now.sameSession, true);
        // A software renderer may need longer than a fixed wait for its first frames after a restore.
        const since = Date.now();
        while ((await state()).count <= now.count) {
            assert.ok(Date.now() - since < 5000, 'still running after the losses');
            await wait(50);
        }
        console.log(`  the count went on ${Date.now() - since} ms after the last restore was checked`);
        assert.ok(await redPixels() > 500, 'still drawn after the losses');
        assert.deepEqual(errors, []);
    });
    await section('without a restore scratch-vm takes the stage and the next green flag runs', async () => {
        const before = await state();
        assert.equal(before.status, 'bloodwarp');
        const lostAt = Date.now();
        assert.equal(await loseContext(), 'lost');
        await wait(1000);
        const during = await state();
        assert.equal(during.blood, true, 'still running one second after the loss');
        assert.ok(during.count > before.count + 5, 'variables went on during the loss');
        await until('handed to scratch-vm', () => !window.vm.blood.running);
        const waited = Date.now() - lostAt;
        assert.ok(waited >= 4500, `waited about 5 s before handing over (${waited} ms)`);
        const handed = await state();
        assert.equal(handed.blood, false);
        assert.equal(handed.shown, false);
        assert.equal(handed.status, 'graphics lost');
        assert.ok(handed.count >= during.count, 'the state was pulled back');
        assert.ok(await redPixels() > 500, 'scratch-vm draws the stage');
        // The next green flag runs on scratch-vm.
        await vm(() => window.vm.greenFlag());
        await until('scratch-vm runs', () => window.vm.runtime._nonMonitorThreadCount > 0);
        await wait(150);
        const onVm1 = await state();
        await wait(250);
        const onVm2 = await state();
        assert.equal(onVm2.blood, false);
        assert.equal(onVm2.shown, false);
        assert.equal(onVm2.status, 'graphics lost');
        assert.ok(onVm2.count > onVm1.count, `scratch-vm runs the project (${onVm1.count} -> ${onVm2.count})`);
        assert.ok(await redPixels() > 500, 'scratch-vm draws the stage while it runs');
        // The context comes back: the engine may be used again, and the next green flag runs there.
        assert.equal(await restoreContext(), 'restored');
        await wait(150);
        const restored = await state();
        assert.equal(restored.lost, false);
        assert.equal(restored.willRun, true, 'the engine is usable again');
        assert.equal(restored.status, 'idle');
        await vm(() => window.vm.greenFlag());
        await until('BloodWarp runs again', () => window.vm.blood.running && window.vm.blood.status === 'bloodwarp');
        await wait(150);
        const again1 = await state();
        await wait(250);
        const again2 = await state();
        assert.equal(again2.blood, true);
        assert.equal(again2.shown, true);
        assert.equal(again2.status, 'bloodwarp');
        assert.ok(again2.count > again1.count, `the engine runs the project again (${again1.count} -> ${again2.count})`);
        assert.ok(await redPixels() > 500, 'the engine draws the stage again');
        assert.deepEqual(errors, []);
    });
    await section('time in the background does not count towards the wait', async () => {
        const before = await state();
        assert.equal(before.status, 'bloodwarp');
        await vm(() => {
            window.__visibility = 'visible';
            Object.defineProperty(document, 'visibilityState', {configurable: true, get: () => window.__visibility});
            Object.defineProperty(document, 'hidden', {configurable: true, get: () => window.__visibility === 'hidden'});
        });
        const setVisible = value => vm(value => {
            window.__visibility = value;
            document.dispatchEvent(new Event('visibilitychange'));
        }, value);
        assert.equal(await loseContext(), 'lost');
        await wait(1000);
        await setVisible('hidden');
        await wait(5500);
        const hidden = await state();
        assert.equal(hidden.blood, true, 'no hand-over while the page is hidden');
        assert.equal(hidden.status, 'bloodwarp');
        assert.ok(hidden.count > before.count + 5, 'still running while hidden');
        await setVisible('visible');
        const shownAt = Date.now();
        await until('handed to scratch-vm once the page is shown again', () => !window.vm.blood.running);
        const waited = Date.now() - shownAt;
        assert.ok(waited > 2500 && waited < 6000, `handed over after the remaining visible time (${waited} ms)`);
        assert.equal(await restoreContext(), 'restored');
        await wait(150);
        assert.equal((await state()).willRun, true);
        assert.deepEqual(errors, []);
    });
    await section('a loss while a project loads ends in a drawn stage', async () => {
        await open();
        await vm(() => {
            const canvas = document.getElementById('blood-canvas');
            const gl = canvas.getContext('webgl2');
            window.__loseExt ||= gl.getExtension('WEBGL_lose_context');
            window.__flag = window.vm.greenFlag();
            window.__loseExt.loseContext();
        });
        await page.evaluate(() => window.__flag);
        await until('the load settles', () => !window.vm.blood.running &&
            (window.vm.runtime._nonMonitorThreadCount > 0 || window.vm.blood.status === 'graphics lost'));
        const first = await state();
        assert.equal(first.lost, true);
        assert.equal(first.blood, false);
        assert.equal(first.shown, false);
        assert.equal(first.status, 'graphics lost');
        assert.equal(first.willRun, false);
        assert.ok(await redPixels() > 500, 'a stage is drawn');
        await vm(() => window.vm.greenFlag());
        await until('scratch-vm runs', () => window.vm.runtime._nonMonitorThreadCount > 0);
        assert.ok(await redPixels() > 500, 'scratch-vm draws the stage');
        assert.equal(await restoreContext(), 'restored');
        await wait(150);
        assert.equal((await state()).willRun, true);
        await vm(() => window.vm.greenFlag());
        await until('BloodWarp runs once the context is back', () => window.vm.blood.running && window.vm.blood.status === 'bloodwarp');
        await wait(150);
        const a1 = await state();
        await wait(250);
        const a2 = await state();
        assert.equal(a2.status, 'bloodwarp');
        assert.ok(a2.count > a1.count, `the engine runs the project (${a1.count} -> ${a2.count})`);
        assert.ok(await redPixels() > 500, 'the engine draws the stage');
        assert.deepEqual(errors, []);
    });
    await section('a loss with no session running leaves the engine usable after the restore', async () => {
        await open();
        assert.equal((await state()).blood, false);
        assert.equal(await loseContext(), 'lost');
        await wait(100);
        const lost = await state();
        assert.equal(lost.willRun, false);
        assert.equal(lost.status, 'graphics lost');
        assert.equal(await restoreContext(), 'restored');
        await wait(150);
        const back = await state();
        assert.equal(back.lost, false);
        assert.equal(back.willRun, true, 'broken does not stay true after the restore');
        assert.equal(back.status, 'idle');
        await vm(() => window.vm.greenFlag());
        await until('BloodWarp runs', () => window.vm.blood.running && window.vm.blood.status === 'bloodwarp');
        await wait(150);
        assert.ok(await redPixels() > 500, 'the engine draws the stage');
        assert.deepEqual(errors, []);
    });
} finally {
    await browser.close();
}
