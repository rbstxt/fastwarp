// Vector paint editor Pathfinder check: opens a real project, selects both shapes, opens the
// toolbar More menu, presses Union (through the accessibility mirror's real button), verifies the
// VM received the combined path, and saves toolbar screenshots for CI artifacts.
// usage: node web/tests/paint-boolean.mjs   (RUSTWARP_URL: where web/dist is served)
import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {createRequire} from 'node:module';

const require = createRequire(import.meta.url);
const {chromium} = require(process.env.PLAYWRIGHT_MODULE ?? '../../tools/pixeldiff/node_modules/playwright');
const site = process.env.RUSTWARP_URL ?? 'http://127.0.0.1:5185/';
const out = new URL('./out/', import.meta.url);
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360">
  <rect x="100" y="80" width="140" height="120" fill="#ff7a00"/>
  <rect x="180" y="120" width="140" height="120" fill="#2a7fff"/>
</svg>`;
const costume = {
    name: 'Boolean shapes', bitmapResolution: 1, dataFormat: 'svg', assetId: 'ID', md5ext: 'ID.svg',
    rotationCenterX: 240, rotationCenterY: 180,
};
const project = {
    targets: [
        {isStage: true, name: 'Stage', variables: {}, lists: {}, broadcasts: {}, blocks: {}, comments: {},
            currentCostume: 0, costumes: [costume], sounds: [], volume: 100, layerOrder: 0, tempo: 60},
        {isStage: false, name: 'BooleanTest', variables: {}, lists: {}, broadcasts: {}, blocks: {}, comments: {},
            currentCostume: 0, costumes: [costume], sounds: [], volume: 100, layerOrder: 1, visible: true,
            x: 0, y: 0, size: 100, direction: 90, draggable: false, rotationStyle: 'all around'},
    ],
    monitors: [],
    extensions: [],
    meta: {semver: '3.0.0', vm: '0.2.0', agent: ''},
};
const projectJson = JSON.stringify(project).replaceAll('ID', '0123456789abcdef0123456789abcdef');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jMioAAAAASUVORK5CYII=', 'base64');

await mkdir(out, {recursive: true});
const browser = await chromium.launch({
    ...(process.env.CHROMIUM_PATH ? {executablePath: process.env.CHROMIUM_PATH} : {channel: 'chromium'}),
    headless: process.env.SMOKE_HEADLESS !== '0',
    args: process.env.SMOKE_GPU_ARGS?.split(/\s+/).filter(Boolean) ?? [],
});
try {
    const page = await browser.newPage({viewport: {width: 1280, height: 720}, locale: 'en-US'});
    page.setDefaultTimeout(Number(process.env.SMOKE_TIMEOUT_MS ?? 60000));
    const errors = [];
    page.on('pageerror', error => errors.push(error.stack ?? error.message));
    page.on('console', message => {
        if (process.env.SMOKE_LOG_CONSOLE === '1' || /FastWarp/.test(message.text())) {
            console.log(`[page:${message.type()}] ${message.text()}`);
        }
    });
    await page.route('https://assets.scratch.mit.edu/**', route => {
        const url = route.request().url();
        const svgAsset = url.includes('.svg/');
        return route.fulfill({
            contentType: svgAsset ? 'image/svg+xml' : url.includes('.wav/') || url.includes('.mp3/') ? 'audio/wav' : 'image/png',
            body: svgAsset ? Buffer.from(svg) : png,
            headers: {'access-control-allow-origin': '*'},
        });
    });
    await page.route('https://projects.scratch.mit.edu/**', route => route.fulfill({
        contentType: 'application/json', body: projectJson, headers: {'access-control-allow-origin': '*'},
    }));

    await page.goto(new URL('editor.html', site).href);
    await page.waitForFunction(() => window.vm?.runtime?.targets?.length > 1 && window.rustwarpHost && !document.getElementById('stage').hidden);
    await page.waitForFunction(() => window.__rustwarpA11yDebug && document.querySelectorAll('#rustwarp-a11y-mirror > *').length > 8);
    const send = (message) => page.evaluate(message => window.rustwarpHost.send(JSON.stringify(message)), message);
    const node = id => page.locator(`#rustwarp-a11y-mirror > [data-a11y-id="${id}"]`);
    const clickMirror = async id => {
        const target = node(id);
        await target.waitFor({state: 'visible'});
        const box = await target.boundingBox();
        assert.ok(box && box.width > 0 && box.height > 0, `mirror rect for ${id}`);
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    };
    const costumeText = () => page.evaluate(() => {
        const costume = window.vm.editingTarget.getCostumes()[0];
        return costume?.asset?.data ? new TextDecoder().decode(costume.asset.data) : '';
    });
    const openMore = async () => {
        await clickMirror('paint.fixed.more');
        await node('paint.boolean.union').waitFor({state: 'visible'});
    };
    const closeMore = async () => {
        // Clicking outside the popup (the middle of the paint canvas) dismisses it.
        await page.mouse.click(526, 434);
        await page.waitForFunction(() => !document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="paint.boolean.union"]'));
    };

    // Initial editor boot loads the default project; replace it through the host so the Rust UI
    // follows the normal project-loaded path rather than mutating the VM behind its back.
    // A token skips metadata trampoline lookups, like host-smoke.mjs's test load.
    const loadedCount = () => page.evaluate(() => window.__rustwarpA11yDebug.live.polite.filter(text => text === 'Project loaded').length);
    await page.waitForFunction(() => window.__rustwarpA11yDebug.live.polite.includes('Project loaded'));
    const loadedBefore = await loadedCount();
    await send({type: 'loadProjectId', id: '987654321?token=smoke'});
    await page.waitForFunction(() => window.vm.runtime.targets.some(target => target.getName() === 'BooleanTest'));
    const spriteId = await page.evaluate(() => window.vm.runtime.targets.find(target => target.getName() === 'BooleanTest').id);
    await send({type: 'setEditingTarget', id: spriteId});
    await page.waitForFunction(() => window.vm.editingTarget?.getName?.() === 'BooleanTest');
    await page.waitForFunction(() => {
        const data = window.vm.editingTarget.getCostumes()[0]?.asset?.data;
        return data ? new TextDecoder().decode(data).includes('ff7a00') : false;
    });

    // The VM has the project before the loading screen is gone, and that screen takes the clicks.
    await page.waitForFunction(before => window.__rustwarpA11yDebug.live.polite.filter(text => text === 'Project loaded').length > before &&
        !document.querySelector('.modal-blocked'), loadedBefore);

    await clickMirror('tab.costumes');
    await page.waitForFunction(() => document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="tab.costumes"]')?.getAttribute('aria-selected') === 'true');
    await node('paint.fixed.more').waitFor({state: 'visible'});
    await page.waitForTimeout(250);

    // With no selection all four Pathfinder buttons are disabled and explain why.
    await openMore();
    const disabled = await page.evaluate(() => {
        const ids = ['union', 'subtract', 'intersect', 'exclude'];
        return ids.map(id => {
            const el = document.querySelector(`#rustwarp-a11y-mirror > [data-a11y-id="paint.boolean.${id}"]`);
            return el ? {id, disabled: el.disabled, aria: el.getAttribute('aria-disabled'), name: el.textContent} : {id, missing: true};
        });
    });
    for (const item of disabled) {
        assert.ok(!item.missing, `missing disabled ${item.id} button`);
        assert.equal(item.disabled, true, `${item.id} should be disabled without a selection`);
        assert.equal(item.aria, 'true');
        assert.match(item.name, /Union:|Subtract:|Intersect:|Exclude:/);
        assert.match(item.name, /Select two or more shapes, a group, or a compound path/);
    }
    await closeMore();

    // Focus the canvas, select both shapes (Ctrl+A), then open More again. The costume asset may
    // still be loading into the paint editor right after the tab opens, so retry briefly.
    let selected = false;
    for (let attempt = 0; attempt < 20 && !selected; attempt++) {
        await page.mouse.click(526, 434);
        await page.keyboard.press('Control+A');
        await page.waitForTimeout(150);
        await openMore();
        selected = await node('paint.boolean.union').evaluate(el => !el.disabled);
        if (!selected) {
            await closeMore();
            await page.waitForTimeout(200);
        }
    }
    assert.ok(selected, 'selecting both shapes should enable the boolean buttons');
    const labels = await page.evaluate(() => {
        const ids = ['union', 'subtract', 'intersect', 'exclude'];
        return ids.map(id => {
            const el = document.querySelector(`#rustwarp-a11y-mirror > [data-a11y-id="paint.boolean.${id}"]`);
            return el ? {id, disabled: el.disabled, name: el.textContent} : {id, missing: true};
        });
    });
    const expected = {union: 'Union', subtract: 'Subtract', intersect: 'Intersect', exclude: 'Exclude'};
    for (const item of labels) {
        assert.ok(!item.missing, `missing enabled ${item.id} button`);
        assert.equal(item.disabled, false, `${item.id} should be enabled with two shapes selected`);
        assert.equal(item.name, expected[item.id]);
    }

    await page.screenshot({path: new URL('paint-boolean-toolbar.png', out).pathname, clip: {x: 420, y: 90, width: 400, height: 310}});
    await page.screenshot({path: new URL('paint-boolean-before.png', out).pathname});
    const before = await costumeText();
    assert.ok(before.includes('ff7a00') && before.includes('2a7fff'), 'initial costume should have both rectangles');

    // Press the visible Union menu button with a real pointer click.
    await clickMirror('paint.boolean.union');
    await page.waitForFunction(before => {
        const costume = window.vm.editingTarget.getCostumes()[0];
        const text = costume?.asset?.data ? new TextDecoder().decode(costume.asset.data) : '';
        return text !== before && text.includes('<path') && !text.includes('<rect');
    }, before);
    const after = await costumeText();
    assert.ok(after.includes('<path'), 'Union should produce a single path');
    assert.ok(!after.includes('<rect'), 'Union should replace both rectangle items');
    assert.ok(after.includes('fill="#2a7fff"'), 'Union should keep the front shape style');
    await page.waitForTimeout(300);
    await page.screenshot({path: new URL('paint-boolean-result.png', out).pathname});
    await page.screenshot({path: new URL('paint-boolean-result-toolbar.png', out).pathname, clip: {x: 140, y: 90, width: 640, height: 100}});
    assert.deepEqual(errors, [], 'no page errors');
    console.log('ok - paint boolean toolbar button');
} finally {
    await browser.close();
}
