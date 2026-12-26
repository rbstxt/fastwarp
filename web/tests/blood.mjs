// BloodWarp running inside the editor: the flag, monitors, input, stopping, editing and handing back.
// usage: node web/tests/blood.mjs   (RUSTWARP_URL: where web/dist is served)
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';

const require = createRequire(import.meta.url);
const {chromium} = require(process.env.PLAYWRIGHT_MODULE ?? '../../tools/pixeldiff/node_modules/playwright');
const site = process.env.RUSTWARP_URL ?? 'http://127.0.0.1:5174/';

const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="#f00"/></svg>';
const FONT_ID = '35f896164d1f0840b8409d4d92501cda';
const WHITE_ID = '11111111111111111111111111111111';
const TEXT_ID = '22222222222222222222222222222222';
const whiteSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360"><rect width="480" height="360" fill="white"/></svg>';
const fontSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="220" height="96" viewBox="0 0 220 96"><g font-family="&quot;FontTest Pixel&quot;, serif"><text transform="translate(5,4)" font-size="24" fill="#000" font-family="FontTest Pixel">HAMBURG 123</text><text transform="translate(5,48)" font-size="24" font-weight="bold" fill="#000" font-family="FontTest Pixel">HAMBURG 123</text></g></svg>';
const fontBytes = readFileSync(new URL('../../engine/web/render/fonts/pixel.woff2', import.meta.url));
const block = (opcode, more = {}) => ({opcode, next: null, parent: null, inputs: {}, fields: {}, shadow: false, topLevel: false, ...more});
const number = value => [1, [4, String(value)]];
const text = value => [1, [10, String(value)]];
const key = option => ({fields: {KEY_OPTION: [option, null]}});

function project({unsupported = false} = {}) {
    const costume = {name: 'red', bitmapResolution: 1, dataFormat: 'svg', assetId: 'ID', md5ext: 'ID.svg', rotationCenterX: 20, rotationCenterY: 20};
    const blocks = {
        flag: block('event_whenflagclicked', {next: 'zero', topLevel: true, x: 0, y: 0}),
        zero: block('data_setvariableto', {parent: 'flag', next: 'clear', inputs: {VALUE: text(0)}, fields: {VARIABLE: ['count', 'count']}}),
        clear: block('data_deletealloflist', {parent: 'zero', next: 'go', fields: {LIST: ['items', 'items']}}),
        go: block('motion_gotoxy', {parent: 'clear', next: 'loop', inputs: {X: number(0), Y: number(0)}}),
        loop: block('control_forever', {parent: 'go', inputs: {SUBSTACK: [2, 'up']}}),
        up: block('data_changevariableby', {parent: 'loop', next: 'add', inputs: {VALUE: number(1)}, fields: {VARIABLE: ['count', 'count']}}),
        add: block('data_addtolist', {parent: 'up', next: 'move', inputs: {ITEM: text('x')}, fields: {LIST: ['items', 'items']}}),
        move: block('motion_changexby', {parent: 'add', inputs: {DX: number(1)}}),
        space: block('event_whenkeypressed', {next: 'pressed', topLevel: true, x: 0, y: 400, ...key('space')}),
        pressed: block('data_setvariableto', {parent: 'space', next: 'stamp', inputs: {VALUE: text('space')}, fields: {VARIABLE: ['last', 'last']}}),
        stamp: block('pen_stamp', {parent: 'pressed'}),
        a: block('event_whenkeypressed', {next: 'ask', topLevel: true, x: 300, y: 400, ...key('a')}),
        ask: block('sensing_askandwait', {parent: 'a', next: 'answered', inputs: {QUESTION: text('Name?')}}),
        answered: block('data_setvariableto', {parent: 'ask', inputs: {VALUE: [3, 'answer', [10, '']]}, fields: {VARIABLE: ['last', 'last']}}),
        answer: block('sensing_answer', {parent: 'answered'}),
        b: block('event_whenkeypressed', {next: 'send', topLevel: true, x: 600, y: 400, ...key('b')}),
        send: block('event_broadcast', {parent: 'b', inputs: {BROADCAST_INPUT: [1, [11, 'ping', 'ping']]}}),
        receive: block('event_whenbroadcastreceived', {next: 'received', topLevel: true, x: 600, y: 600, fields: {BROADCAST_OPTION: ['ping', 'ping']}}),
        received: block('data_setvariableto', {parent: 'receive', inputs: {VALUE: text('ping')}, fields: {VARIABLE: ['last', 'last']}}),
        click: block('event_whenthisspriteclicked', {next: 'clicked', topLevel: true, x: 0, y: 600}),
        clicked: block('data_setvariableto', {parent: 'click', inputs: {VALUE: text('click')}, fields: {VARIABLE: ['last', 'last']}}),
        loose: block('data_setvariableto', {topLevel: true, x: 300, y: 0, inputs: {VALUE: text('loose')}, fields: {VARIABLE: ['last', 'last']}}),
    };
    if (unsupported) {
        // translate_getTranslate is still reported as unsupported by the compiler; the custom
        // block is kept behind an unpressed key so scratch-vm never sends a translation request.
        blocks.translateKey = block('event_whenkeypressed', {next: 'translateSet', topLevel: true, x: 600, y: 0, ...key('z')});
        blocks.translateSet = block('data_setvariableto', {parent: 'translateKey', inputs: {VALUE: [2, 'translate']}, fields: {VARIABLE: ['last', 'last']}});
        blocks.translate = block('translate_getTranslate', {parent: 'translateSet', inputs: {WORDS: text('hello')}});
    }
    return {
        targets: [
            {isStage: true, name: 'Stage', variables: {count: ['count', 0], last: ['last', '']}, lists: {items: ['items', []]}, broadcasts: {ping: 'ping'}, blocks: {}, comments: {}, currentCostume: 0, costumes: [costume], sounds: [], volume: 100, layerOrder: 0, tempo: 60},
            {isStage: false, name: 'Red', variables: {}, lists: {}, broadcasts: {}, blocks, comments: {}, currentCostume: 0, costumes: [costume], sounds: [], volume: 100, layerOrder: 1, visible: true, x: 0, y: 0, size: 100, direction: 90, draggable: false, rotationStyle: 'all around'},
        ],
        monitors: [{id: 'count', mode: 'default', opcode: 'data_variable', params: {VARIABLE: 'count'}, spriteName: null, value: 0, width: 0, height: 0, x: 5, y: 5, visible: true, sliderMin: 0, sliderMax: 100, isDiscrete: true}],
        extensions: unsupported ? ['pen', 'translate'] : ['pen'],
        meta: {semver: '3.0.0', vm: '0.2.0', agent: ''},
    };
}

function fontProject() {
    const stageCostume = {name: 'white', bitmapResolution: 1, dataFormat: 'svg', assetId: WHITE_ID, md5ext: `${WHITE_ID}.svg`, rotationCenterX: 240, rotationCenterY: 180};
    const textCostume = {name: 'text', bitmapResolution: 1, dataFormat: 'svg', assetId: TEXT_ID, md5ext: `${TEXT_ID}.svg`, rotationCenterX: 110, rotationCenterY: 48};
    return {
        targets: [
            {isStage: true, name: 'Stage', variables: {count: ['count', 0], last: ['last', '']}, lists: {items: ['items', []]}, broadcasts: {}, blocks: {}, comments: {}, currentCostume: 0, costumes: [stageCostume], sounds: [], volume: 100, layerOrder: 0, tempo: 60},
            {isStage: false, name: 'Text', variables: {}, lists: {}, broadcasts: {}, blocks: {}, comments: {}, currentCostume: 0, costumes: [textCostume], sounds: [], volume: 100, layerOrder: 1, visible: true, x: 0, y: 0, size: 100, direction: 90, draggable: false, rotationStyle: 'all around'},
        ],
        monitors: [{id: 'count', mode: 'default', opcode: 'data_variable', params: {VARIABLE: 'count'}, spriteName: null, value: 0, width: 0, height: 0, x: 5, y: 5, visible: true, sliderMin: 0, sliderMax: 100, isDiscrete: true}],
        extensions: [],
        customFonts: [{system: false, family: 'FontTest Pixel', fallback: 'serif', md5ext: `${FONT_ID}.woff2`}],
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
    page.setDefaultTimeout(Number(process.env.SMOKE_TIMEOUT_MS ?? 20000));
    const errors = [];
    page.on('pageerror', error => errors.push(error.stack ?? error.message));
    page.on('console', message => { if (/FastWarp/.test(message.text())) console.log(`[page] ${message.text()}`); });
    await page.route('https://assets.scratch.mit.edu/**', route => {
        const url = route.request().url();
        const headers = {'access-control-allow-origin': '*'};
        if (url.includes(`${FONT_ID}.woff2`)) return route.fulfill({contentType: 'font/woff2', body: fontBytes, headers});
        if (url.includes(`${WHITE_ID}.svg`)) return route.fulfill({contentType: 'image/svg+xml', body: whiteSvg, headers});
        if (url.includes(`${TEXT_ID}.svg`)) return route.fulfill({contentType: 'image/svg+xml', body: fontSvg, headers});
        return route.fulfill({contentType: 'image/svg+xml', body: svg, headers});
    });
    await page.goto(new URL('editor.html', site).href);
    await page.waitForFunction(() => window.vm?.runtime?.targets?.length > 1 && window.rustwarpHost && !document.getElementById('stage').hidden);

    const openJson = json => page.evaluate(async json => {
        const {vm} = window;
        vm.quit();
        await vm.loadProject(JSON.stringify(json).replaceAll('ID', '0123456789abcdef0123456789abcdef'));
        vm.setEditingTarget(vm.runtime.targets[1].id);
        vm.start();
    }, json);
    const open = options => openJson(project(options));
    const state = () => page.evaluate(() => {
        const {vm} = window, [stage, sprite] = vm.runtime.targets;
        vm.blood.pull(true);
        return {
            status: vm.blood.status, shown: !document.getElementById('blood-canvas').hidden,
            count: Number(stage.variables.count.value), last: stage.variables.last.value, items: stage.variables.items.value.length,
            x: sprite.x, y: sprite.y, visible: sprite.visible, monitor: vm.runtime._monitorState.get('count').value,
            running: vm.runtime._nonMonitorThreadCount, glow: vm.blood.session()?.twin.threads.length,
        };
    });
    const until = (what, check) => page.waitForFunction(check).catch(async error => {
        throw new Error(`${what}: ${error.message}\n${JSON.stringify(await state())}\n${errors.join('\n')}`);
    });
    // That long, and the steps that belong to it: BloodWarp holds steps back while the GPU is behind.
    const wait = ms => page.evaluate(time => new Promise(resolve => {
        const {vm} = window, end = performance.now() + time;
        const session = vm.blood.session(), last = session?.frame + Math.ceil(time / 50);
        requestAnimationFrame(function next() {
            const held = session && vm.blood.session() === session && !vm.runtime.ioDevices.clock._paused && session.frame < last;
            if (held || performance.now() < end) requestAnimationFrame(next); else resolve();
        });
    }), ms);
    const vm = (action, ...args) => page.evaluate(action, ...args);
    // The colour of the stage at a place in Scratch coordinates.
    const colour = (x, y) => page.evaluate(([left, top]) => {
        const {canvas} = window.vm.renderer;
        const {r, g, b} = window.vm.renderer.extractColor(((left / 480) + 0.5) * canvas.clientWidth, (0.5 - (top / 360)) * canvas.clientHeight, 20).color;
        return [r, g, b];
    }, [x, y]);
    const section = async (name, run) => { await run(); console.log(`ok - ${name}`); };
    const picture = () => page.evaluate(async () => {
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
        const bits = [];
        for (let gy = 0; gy < 180; gy++) {
            const y = Math.floor((gy + 0.5) * canvas.height / 180);
            for (let gx = 0; gx < 240; gx++) {
                const x = Math.floor((gx + 0.5) * canvas.width / 240);
                const at = (y * canvas.width + x) * 4;
                bits.push(data[at + 3] > 128 && data[at] < 128 && data[at + 1] < 128 && data[at + 2] < 128 ? '1' : '0');
            }
        }
        return bits.join('');
    });
    const inkCount = bits => (bits.match(/1/g) || []).length;
    const bitDiff = (a, b) => {
        let different = 0;
        for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) different++;
        return different;
    };
    const fontPicture = async () => {
        let bits = '';
        for (let tries = 0; tries < 15; tries++) {
            bits = await picture();
            if (inkCount(bits) > 100) return bits;
            await wait(100);
        }
        throw new Error('the font test costume never appeared');
    };

    await open();
    await section('the green flag starts BloodWarp', async () => {
        await vm(() => {
            window.seen = [];
            for (const name of ['PROJECT_START', 'PROJECT_RUN_START', 'PROJECT_RUN_STOP', 'PROJECT_STOP_ALL']) window.vm.runtime.on(name, () => window.seen.push(name));
            window.glows = [];
            window.vm.runtime.on('SCRIPT_GLOW_ON', ({id}) => window.glows.push(id));
            window.vm.greenFlag();
        });
        await until('count rises', () => Number(window.vm.runtime._monitorState.get('count').value) > 10);
        const now = await state();
        assert.equal(now.status, 'bloodwarp');
        assert.equal(now.shown, true);
        assert.equal(now.items, now.count);
        assert.equal(now.x, now.count);
        assert.ok(now.running > 0);
        assert.deepEqual(await vm(() => window.glows), ['flag']);
        assert.deepEqual(await vm(() => window.seen.filter(name => /START/.test(name))), ['PROJECT_START', 'PROJECT_RUN_START']);
    });
    await section('the sprite is drawn, and picked, where it is', async () => {
        const {x} = await state();
        assert.deepEqual(await colour(x, 0), [255, 0, 0]);
        await vm(() => {
            const {canvas, runtime} = {canvas: window.vm.renderer.canvas, runtime: window.vm.runtime};
            window.vm.blood.pull();
            const at = {x: ((runtime.targets[1].x / 480) + 0.5) * canvas.clientWidth, y: canvas.clientHeight / 2, canvasWidth: canvas.clientWidth, canvasHeight: canvas.clientHeight};
            window.vm.postIOData('mouse', {...at, isDown: true});
            window.vm.postIOData('mouse', {...at, isDown: false});
        });
        await wait(150);
        assert.equal((await state()).last, 'click');
    });
    await section('keys', async () => {
        await vm(() => {
            window.vm.postIOData('keyboard', {key: ' ', isDown: true});
            window.vm.postIOData('keyboard', {key: ' ', isDown: false});
        });
        await wait(150);
        assert.equal((await state()).last, 'space');
    });
    await section('a receiver that ends at once leaves the editor running', async () => {
        await vm(() => {
            window.vm.postIOData('keyboard', {key: 'b', isDown: true});
            window.vm.postIOData('keyboard', {key: 'b', isDown: false});
        });
        await wait(150);
        const before = await state();
        assert.equal(before.last, 'ping');
        await wait(150);
        assert.ok((await state()).count > before.count);
        assert.deepEqual(errors, []);
    });
    await section('a sprite dragged on the stage follows the pointer while its script moves it', async () => {
        const at = await vm(() => {
            const {vm} = window, id = vm.runtime.targets[1].id;
            vm.startDrag(id);
            vm.postSpriteInfo({x: 77, y: -33, force: true});
            return id;
        });
        await wait(150);
        const dragged = await state();
        await vm(id => window.vm.stopDrag(id), at);
        assert.deepEqual([dragged.x, dragged.y], [77, -33]);
        await wait(150);
        assert.notEqual((await state()).x, 77);
    });
    await section('a loose block clicked meanwhile works on the running project', async () => {
        await vm(() => {
            window.vm.runtime.requestRedraw();
            window.vm.runtime.toggleScript('loose', {stackClick: true});
        });
        await wait(200);
        const now = await state();
        assert.equal(now.last, 'loose');
        assert.equal(now.status, 'bloodwarp');
        assert.equal(await vm(() => window.vm.blood.session().twin.getTargetForStage().readVariable(window.vm.blood.session().info.targets[0].variables.find(v => v.id === 'last'))), 'loose');
    });
    await section('the sprite pane and variables change the running project', async () => {
        await vm(() => {
            window.vm.postSpriteInfo({x: -100, y: 50});
            window.vm.setVariableValue(window.vm.runtime.targets[0].id, 'count', 5000);
        });
        await wait(200);
        const now = await state();
        assert.ok(now.x > -101 && now.x < 0 && now.y === 50, JSON.stringify(now));
        assert.ok(now.count >= 5000);
    });
    await section('the question box', async () => {
        await vm(() => window.vm.postIOData('keyboard', {key: 'a', isDown: true}));
        await page.locator('#answer').waitFor();
        assert.equal(await page.locator('#question').isVisible(), true);
        await page.locator('#answer').fill('Bob');
        await page.locator('#answer').press('Enter');
        await until('the answer arrives', () => {
            window.vm.blood.pull(true);
            return window.vm.runtime.targets[0].variables.last.value === 'Bob';
        });
        assert.equal(await page.locator('#question').isVisible(), false);
        await vm(() => window.vm.postIOData('keyboard', {key: 'a', isDown: false}));
    });
    await section('pausing', async () => {
        await vm(() => window.vm.runtime.ioDevices.clock.pause());
        await wait(100);
        const paused = await state();
        await wait(200);
        assert.equal((await state()).count, paused.count);
        await vm(() => window.vm.runtime.ioDevices.clock.resume());
        await wait(200);
        assert.ok((await state()).count > paused.count);
    });
    await section('turbo and stop', async () => {
        await vm(() => window.vm.setTurboMode(true));
        const before = await state();
        await wait(300);
        const after = await state();
        assert.ok(after.count - before.count > 200, `${after.count - before.count} in turbo`);
        await vm(() => { window.vm.setTurboMode(false); window.vm.stopAll(); });
        await wait(150);
        const stopped = await state();
        await wait(150);
        assert.equal((await state()).count, stopped.count);
        assert.equal(stopped.running, 0);
        assert.equal(stopped.status, 'bloodwarp');
        assert.deepEqual(await vm(() => window.seen.slice(-1)), ['PROJECT_RUN_STOP']);
    });
    await section('saving holds what the scripts did', async () => {
        const saved = JSON.parse(await vm(() => window.vm.toJSON(undefined, {allowOptimization: false})));
        const now = await state();
        assert.equal(Number(saved.targets[0].variables.count[1]), now.count);
        assert.equal(saved.targets[0].lists.items[1].length, now.items);
        assert.equal(saved.targets[1].x, now.x);
    });
    await section('an edit hands the stage back, and the next flag runs the edit', async () => {
        await vm(() => window.vm.postSpriteInfo({x: -60, y: 40}));
        await wait(150);
        assert.equal((await state()).status, 'bloodwarp');
        await vm(() => {
            window.vm.postIOData('keyboard', {key: ' ', isDown: true});
            window.vm.postIOData('keyboard', {key: ' ', isDown: false});
        });
        await wait(150);
        await vm(() => window.vm.postSpriteInfo({x: 100, y: -40}));
        await wait(100);
        const before = await state();
        const old = await colour(before.x, before.y);
        assert.deepEqual(old, [255, 0, 0]);
        assert.deepEqual(await colour(-60, 40), [255, 0, 0], 'the stamp');
        await vm(() => {
            const {blocks} = window.vm.runtime.targets[1];
            const input = blocks.getBlock('up').inputs.VALUE.block;
            blocks.changeBlock({id: input, element: 'field', name: 'NUM', value: '1000'});
        });
        await until('handed back', () => !window.vm.blood.running);
        const now = await state();
        assert.equal(now.shown, false);
        assert.equal(now.count, before.count);
        assert.equal(now.x, before.x);
        assert.deepEqual(await colour(before.x, before.y), old);
        assert.deepEqual(await colour(-60, 40), [255, 0, 0], 'the stamp, handed back');
        assert.deepEqual(await colour(-60, -40), [255, 255, 255], 'nothing where it was not stamped');
        await vm(() => window.vm.greenFlag());
        await until('counts in thousands', () => Number(window.vm.runtime._monitorState.get('count').value) >= 3000 &&
            Number(window.vm.runtime._monitorState.get('count').value) % 1000 === 0);
        assert.equal((await state()).status, 'bloodwarp');
    });
    await section('interpolation', async () => {
        await vm(() => window.vm.setInterpolation(true));
        await wait(300);
        assert.equal((await state()).status, 'bloodwarp');
        assert.ok(await vm(() => Boolean(window.vm.blood.session().interpolator)));
        await vm(() => window.vm.setInterpolation(false));
    });
    await section('custom fonts run in BloodWarp and font edits reach the next flag', async () => {
        await openJson(fontProject());
        await vm(() => window.vm.greenFlag());
        await until('BloodWarp with a custom font', () => window.vm.blood.running);
        assert.equal((await state()).status, 'bloodwarp');
        const first = await fontPicture();

        await vm(() => window.vm.runtime.fontManager.deleteFont(0));
        await vm(() => window.vm.greenFlag());
        await until('BloodWarp after the font is deleted', () => window.vm.blood.running);
        const removed = await fontPicture();
        assert.ok(bitDiff(first, removed) > 100, `deleting the font changed only ${bitDiff(first, removed)} samples`);

        await vm(async data => {
            const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
            const storage = window.vm.runtime.storage;
            const asset = storage.createAsset(storage.AssetType.Font, 'woff2', bytes, null, true);
            await window.vm.runtime.fontManager.addCustomFont('FontTest Pixel', 'serif', asset);
        }, fontBytes.toString('base64'));
        await vm(() => window.vm.greenFlag());
        await until('BloodWarp after the font is added again', () => window.vm.blood.running);
        const restored = await fontPicture();
        assert.ok(bitDiff(first, restored) < 20, `the same font came back with ${bitDiff(first, restored)} changed samples`);
        assert.ok(bitDiff(restored, removed) > 100, `adding the font changed only ${bitDiff(restored, removed)} samples`);
    });
    await section('scratch-vm runs what BloodWarp cannot', async () => {
        await open({unsupported: true});
        assert.equal((await state()).shown, false);
        await vm(() => window.vm.greenFlag());
        await until('count rises', () => Number(window.vm.runtime._monitorState.get('count').value) > 5);
        const now = await state();
        assert.match(now.status, /unsupported blocks: translate_getTranslate/);
        assert.equal(now.shown, false);
        await vm(() => window.vm.stopAll());
        await wait(100);
        await vm(() => window.vm.greenFlag());
        await until('runs again', () => window.vm.runtime._nonMonitorThreadCount > 0);
    });
    await section('a timer hat that keeps firing does not hold the green flag back', async () => {
        const json = project();
        // True again two frames after each reset, whether or not the flag has been clicked.
        Object.assign(json.targets[1].blocks, {
            timer: block('event_whengreaterthan', {next: 'reset', topLevel: true, x: 0, y: 800, inputs: {VALUE: number(0)}, fields: {WHENGREATERTHANMENU: ['TIMER', null]}}),
            reset: block('sensing_resettimer', {parent: 'timer', next: 'fired'}),
            fired: block('data_changevariableby', {parent: 'reset', inputs: {VALUE: number(1)}, fields: {VARIABLE: ['last', 'last']}}),
        });
        json.targets[0].variables.last[1] = 0;
        await openJson(json);
        await until('the hat fires', () => Number(window.vm.runtime.targets[0].variables.last.value) > 2);
        await vm(() => {
            // An engine that takes several frames to get ready, as on a slow computer.
            const {instantiate} = WebAssembly;
            WebAssembly.instantiate = async (...args) => {
                await new Promise(resolve => setTimeout(resolve, 300));
                return instantiate.apply(WebAssembly, args);
            };
            window.instantiateAgain = () => { WebAssembly.instantiate = instantiate; };
            window.vm.greenFlag();
        });
        try {
            await until('BloodWarp starts', () => window.vm.blood.running);
        } finally {
            await vm(() => window.instantiateAgain());
        }
        await until('count rises', () => Number(window.vm.runtime._monitorState.get('count').value) > 5);
        assert.equal((await state()).status, 'bloodwarp');
        // An engine made before the hat ran takes over what the hat has changed; nothing is compiled again.
        json.targets[1].blocks.fired.next = 'grow';
        json.targets[1].blocks.grow = block('looks_changesizeby', {parent: 'fired', next: 'keep', inputs: {CHANGE: number(1)}});
        json.targets[1].blocks.keep = block('data_addtolist', {parent: 'grow', inputs: {ITEM: text('y')}, fields: {LIST: ['seen', 'seen']}});
        json.targets[0].lists.seen = ['seen', []];
        await openJson(json);
        await vm(() => window.vm.runtime.precompile()); // as the page does after loading a project
        await until('the hat fires often', () => Number(window.vm.runtime.targets[0].variables.last.value) > 60);
        const [before, after, made] = await vm(async () => {
            const {instantiate} = WebAssembly, numbers = () => {
                const [stage, sprite] = JSON.parse(window.vm.toJSON()).targets;
                return [Number(stage.variables.last[1]), stage.lists.seen[1].length, sprite.size];
            };
            let made = 0;
            WebAssembly.instantiate = (...args) => { made++; return instantiate.apply(WebAssembly, args); };
            const before = numbers();
            window.vm.greenFlag();
            while (!window.vm.blood.running) await new Promise(resolve => setTimeout(resolve, 0));
            WebAssembly.instantiate = instantiate;
            return [before, numbers(), made];
        });
        assert.equal(made, 0, 'compiled again');
        before.forEach((value, at) => assert.ok(after[at] >= value && after[at] < value + 10, `${before} became ${after}`));
        // A stop while the engine gets ready lets scratch-vm go on.
        await openJson(json);
        await vm(() => { window.vm.greenFlag(); window.vm.stopAll(); });
        const fired = (await state()).last;
        await until('the hat fires again', () => Number(window.vm.runtime.targets[0].variables.last.value) > 2);
        assert.ok(Number((await state()).last) > Number(fired));
        assert.equal(await vm(() => window.vm.blood.running), false);
    });
    await section('switching the compiler off switches BloodWarp off', async () => {
        await open();
        await vm(() => { window.vm.setCompilerOptions({enabled: false}); window.vm.greenFlag(); });
        await until('count rises', () => Number(window.vm.runtime._monitorState.get('count').value) > 5);
        assert.equal((await state()).status, 'compiler disabled');
        await vm(() => { window.vm.setCompilerOptions({enabled: true}); window.vm.greenFlag(); });
        await until('BloodWarp again', () => window.vm.blood.running);
    });
    assert.deepEqual(errors, []);
} finally {
    if (process.env.SHOT) await browser.contexts()[0]?.pages()[0]?.screenshot({path: process.env.SHOT}).catch(() => {});
    await browser.close();
}
