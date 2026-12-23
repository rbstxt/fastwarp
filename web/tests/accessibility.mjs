// Accessibility mirror: Tab reaches the controls, Enter/Space activate them, names and rects match
// the drawn UI, modals make the background inert, and an unchanged UI sends no mirror updates.
// usage: node web/tests/accessibility.mjs   (RUSTWARP_URL: where web/dist is served)
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';

const require = createRequire(import.meta.url);
const {chromium} = require(process.env.PLAYWRIGHT_MODULE ?? '../../tools/pixeldiff/node_modules/playwright');
const site = process.env.RUSTWARP_URL ?? 'http://127.0.0.1:5184/';

const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="#f00"/></svg>';
const block = (opcode, more = {}) => ({opcode, next: null, parent: null, inputs: {}, fields: {}, shadow: false, topLevel: false, ...more});
const number = value => [1, [4, String(value)]];

function project() {
    const costume = {name: 'red', bitmapResolution: 1, dataFormat: 'svg', assetId: 'ID', md5ext: 'ID.svg', rotationCenterX: 20, rotationCenterY: 20};
    const blocks = {
        flag: block('event_whenflagclicked', {next: 'loop', topLevel: true, x: 0, y: 0}),
        loop: block('control_forever', {parent: 'flag', inputs: {SUBSTACK: [2, 'up']}}),
        up: block('data_changevariableby', {parent: 'loop', inputs: {VALUE: number(1)}, fields: {VARIABLE: ['count', 'count']}}),
    };
    return {
        targets: [
            {isStage: true, name: 'Stage', variables: {count: ['count', 0]}, lists: {}, broadcasts: {}, blocks: {}, comments: {}, currentCostume: 0, costumes: [costume], sounds: [], volume: 100, layerOrder: 0, tempo: 60},
            {isStage: false, name: 'Red', variables: {}, lists: {}, broadcasts: {}, blocks, comments: {}, currentCostume: 0, costumes: [costume], sounds: [], volume: 100, layerOrder: 1, visible: true, x: 0, y: 0, size: 100, direction: 90, draggable: false, rotationStyle: 'all around'},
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
    page.setDefaultTimeout(Number(process.env.SMOKE_TIMEOUT_MS ?? 30000));
    const errors = [];
    page.on('pageerror', error => errors.push(error.stack ?? error.message));
    page.on('console', message => { if (/FastWarp/.test(message.text())) console.log(`[page] ${message.text()}`); });
    await page.route('https://assets.scratch.mit.edu/**', route => route.fulfill({
        contentType: 'image/svg+xml', body: svg, headers: {'access-control-allow-origin': '*'},
    }));
    await page.goto(new URL('editor.html', site).href);
    await page.waitForFunction(() => window.vm?.runtime?.targets?.length > 1 && window.rustwarpHost && !document.getElementById('stage').hidden);
    await page.waitForFunction(() => window.__rustwarpA11yDebug && document.querySelectorAll('#rustwarp-a11y-mirror > *').length > 8);

    const open = () => page.evaluate(async json => {
        const {vm} = window;
        vm.quit();
        await vm.loadProject(JSON.stringify(json).replaceAll('ID', '0123456789abcdef0123456789abcdef'));
        vm.setEditingTarget(vm.runtime.targets[1].id);
        vm.start();
    }, project());
    const state = () => page.evaluate(() => {
        window.vm.blood.pull(true);
        return {count: Number(window.vm.runtime.targets[0].variables.count.value), running: window.vm.runtime._nonMonitorThreadCount};
    });
    const node = id => page.locator(`#rustwarp-a11y-mirror > [data-a11y-id="${id}"]`);
    const debug = () => page.evaluate(() => ({
        syncs: window.__rustwarpA11yDebug.syncs,
        applies: window.__rustwarpA11yDebug.applies,
        mutations: window.__rustwarpA11yDebug.mutations,
    }));
    const clickMirror = async id => {
        const box = await node(id).boundingBox();
        assert.ok(box && box.width > 0 && box.height > 0, `mirror rect for ${id}`);
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    };
    const section = async (name, run) => { await run(); console.log(`ok - ${name}`); };

    await section('project load is announced through the persistent live region', async () => {
        // Load through the host (not vm.loadProject directly) so the Rust runtime receives the
        // normal projectLoaded event, and clear the history first to observe this announcement.
        await page.evaluate(() => {
            window.__rustwarpA11yDebug.live.polite.length = 0;
            document.getElementById('rustwarp-a11y-live-polite').textContent = '';
            window.rustwarpHost.send(JSON.stringify({type: 'raw', method: 'loadDefaultProject', args_json: '[]'}));
        });
        await page.waitForFunction(() => window.__rustwarpA11yDebug.live.polite.some(text => /project/i.test(text)));
        await page.waitForFunction(() => /project/i.test(document.getElementById('rustwarp-a11y-live-polite')?.textContent ?? ''));
        const live = await page.evaluate(() => ({
            polite: document.getElementById('rustwarp-a11y-live-polite')?.getAttribute('aria-live'),
            assertive: document.getElementById('rustwarp-a11y-live-assertive')?.getAttribute('aria-live'),
        }));
        assert.equal(live.polite, 'polite');
        assert.equal(live.assertive, 'assertive');
    });

    await open();
    await page.waitForFunction(() => document.querySelector('#rustwarp-a11y-mirror [data-a11y-id="stage.greenFlag"]'));
    await page.waitForTimeout(400);

    await section('Tab reaches the major editor controls in screen order', async () => {
        await page.evaluate(() => document.activeElement?.blur?.());
        const seen = [];
        for (let i = 0; i < 90; i++) {
            await page.keyboard.press('Tab');
            const active = await page.evaluate(() => {
                const el = document.activeElement;
                if (!el || !el.closest('#rustwarp-a11y-mirror')) return null;
                return {
                    id: el.dataset.a11yId,
                    name: (el.getAttribute('aria-label') || el.textContent || '').trim(),
                    role: el.getAttribute('role') || el.tagName.toLowerCase(),
                };
            });
            if (!active) continue;
            assert.ok(active.name.length > 0, `focused mirror node ${active.id} has a name`);
            if (!seen.some(item => item.id === active.id)) seen.push(active);
        }
        const has = id => seen.some(item => item.id === id);
        assert.ok(has('menubar.file'), `menubar.file in ${JSON.stringify(seen.map(s => s.id))}`);
        assert.ok(has('menubar.settings'));
        assert.ok(has('tab.code'));
        assert.ok(has('tab.costumes'));
        assert.ok(has('tab.sounds'));
        assert.ok(has('stage.greenFlag'));
        assert.ok(has('stage.stopAll'));
        assert.ok(has('stage.size.small'));
        assert.ok(has('stage.size.full'));
        assert.ok(has('toolbox.zoomIn'));
        assert.ok(has('toolbox.zoomOut'));
        assert.ok(has('toolbox.zoomReset'));
        assert.ok(has('toolbox.category.motion'));
        assert.ok(has('toolbox.category.looks'));
        assert.ok(seen.some(item => item.name === 'Red'), 'sprite list item "Red" is exposed');
        assert.equal(seen.find(item => item.id === 'tab.code')?.role, 'tab');
    });

    await section('every interactive mirror node has an accessible name and a unique id', async () => {
        const result = await page.evaluate(() => {
            const root = document.getElementById('rustwarp-a11y-mirror');
            const elements = Array.from(root.children);
            const ids = elements.map(el => el.dataset.a11yId);
            const interactive = elements.filter(el => el.dataset.a11yRole !== 'heading');
            const empty = interactive.filter(el => !(el.getAttribute('aria-label') || el.textContent || '').trim().length)
                .map(el => ({id: el.dataset.a11yId, role: el.dataset.a11yRole}));
            return {empty, ids, total: elements.length};
        });
        assert.deepEqual(result.empty, []);
        assert.equal(new Set(result.ids).size, result.ids.length);
        assert.ok(result.total > 8, `mirror nodes: ${result.total}`);
    });

    const resetCount = () => page.evaluate(() => {
        const {vm} = window;
        vm.stopAll();
        vm.setVariableValue(vm.runtime.getTargetForStage().id, 'count', 0);
    });

    await section('Enter on the green flag runs the project, and no mirror updates happen while it runs', async () => {
        await resetCount();
        await page.waitForTimeout(200);
        await node('stage.greenFlag').focus();
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => {
            window.vm.blood.pull(true);
            return Number(window.vm.runtime.targets[0].variables.count.value) > 0;
        });
        await page.waitForTimeout(200);
        const before = await debug();
        const countBefore = (await state()).count;
        await page.waitForTimeout(600);
        const after = await debug();
        const countAfter = (await state()).count;
        assert.ok(countAfter > countBefore, `script ran while idle (${countBefore} -> ${countAfter})`);
        assert.equal(after.syncs, before.syncs, 'no a11y sync while the running project does not change controls');
        assert.equal(after.applies, before.applies);
        assert.equal(after.mutations, before.mutations);
    });

    await section('clicking at the mirror rect clicks the drawn control', async () => {
        await resetCount();
        await page.waitForTimeout(200);
        await clickMirror('stage.greenFlag');
        await page.waitForFunction(() => {
            window.vm.blood.pull(true);
            return Number(window.vm.runtime.targets[0].variables.count.value) > 0;
        });
        await resetCount();
        await page.waitForTimeout(200);

        await clickMirror('tab.costumes');
        await page.waitForFunction(() => document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="tab.costumes"]')?.getAttribute('aria-selected') === 'true');
        await clickMirror('tab.code');
        await page.waitForFunction(() => document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="tab.code"]')?.getAttribute('aria-selected') === 'true');
    });

    await section('Space activates a focused button', async () => {
        await page.waitForTimeout(150);
        await node('tab.costumes').focus();
        await page.keyboard.press('Space');
        await page.waitForFunction(() => document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="tab.costumes"]')?.getAttribute('aria-selected') === 'true');
        await node('tab.code').focus();
        await page.keyboard.press('Space');
        await page.waitForFunction(() => document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="tab.code"]')?.getAttribute('aria-selected') === 'true');
    });

    await section('an unchanged UI sends no mirror update', async () => {
        await page.waitForTimeout(900);
        const before = await debug();
        await page.waitForTimeout(700);
        const after = await debug();
        assert.deepEqual(after, before);
    });

    await section('an open modal exposes its heading and buttons and makes the background inert', async () => {
        await node('menubar.advanced').focus();
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => document.getElementById('rustwarp-a11y-mirror')?.getAttribute('role') === 'dialog');
        await page.waitForFunction(() => document.querySelector('#rustwarp-a11y-mirror > [data-a11y-role="heading"]')?.textContent?.trim().length > 0);
        const modal = await page.evaluate(() => {
            const root = document.getElementById('rustwarp-a11y-mirror');
            const heading = root.querySelector('[data-a11y-role="heading"]');
            const close = Array.from(root.children).find(el => el.dataset.a11yId?.startsWith('modal.close.'));
            const background = root.querySelector('[data-a11y-id="tab.code"]');
            return {
                title: root.getAttribute('aria-label'),
                heading: heading?.textContent,
                hasClose: Boolean(close && (close.textContent || '').trim().length > 0),
                backgroundInert: Boolean(background?.inert),
                backgroundHidden: background?.getAttribute('aria-hidden'),
            };
        });
        assert.ok(modal.title && modal.title.length > 0);
        assert.ok(modal.heading && modal.heading.length > 0);
        assert.equal(modal.hasClose, true);
        assert.equal(modal.backgroundInert, true);
        assert.equal(modal.backgroundHidden, 'true');

        // Close it from the mirrored close button.
        await page.locator('#rustwarp-a11y-mirror > [data-a11y-id^="modal.close."]').first().focus();
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => !document.getElementById('rustwarp-a11y-mirror')?.hasAttribute('role'));
        await page.waitForFunction(() => !document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="tab.code"]')?.inert);
    });

    await section('Tab leaves the canvas, with a visible focus ring', async () => {
        await page.evaluate(() => document.getElementById('rustwarp-canvas').focus());
        let outline = null;
        for (let i = 0; i < 6 && !outline; i++) {
            await page.keyboard.press('Tab');
            outline = await page.evaluate(() => {
                const el = document.activeElement;
                if (!el || !el.closest('#rustwarp-a11y-mirror')) return null;
                const style = getComputedStyle(el);
                return {
                    inMirror: true,
                    width: style.outlineWidth,
                    style: style.outlineStyle,
                    tabIndex: el.tabIndex,
                };
            });
        }
        assert.ok(outline && outline.inMirror, 'Tab reached a mirror control');
        assert.notEqual(outline.style, 'none');
        assert.notEqual(outline.width, '0px');
        assert.equal(outline.tabIndex, 0);
    });

    assert.deepEqual(errors, []);
} finally {
    if (process.env.SHOT) await browser.contexts()[0]?.pages()[0]?.screenshot({path: process.env.SHOT}).catch(() => {});
    await browser.close();
}
