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

function tallProject(count) {
    const blocks = {hat: block('event_whenflagclicked', {next: 's0', topLevel: true, x: 10, y: 10})};
    for (let i = 0; i < count; i++) {
        blocks[`s${i}`] = block('motion_movesteps', {
            parent: i === 0 ? 'hat' : `s${i - 1}`,
            next: i + 1 < count ? `s${i + 1}` : null,
            inputs: {STEPS: number(i + 1)},
        });
    }
    const json = project();
    json.targets[1].blocks = blocks;
    return json;
}

function projectWithMove(steps = 10) {
    const json = project();
    const blocks = json.targets[1].blocks;
    blocks.up.next = 'move';
    blocks.move = block('motion_movesteps', {parent: 'up', inputs: {STEPS: number(steps)}});
    return json;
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

    const open = (json = project()) => page.evaluate(async json => {
        const {vm} = window;
        vm.quit();
        await vm.loadProject(JSON.stringify(json).replaceAll('ID', '0123456789abcdef0123456789abcdef'));
        vm.setEditingTarget(vm.runtime.targets[1].id);
        vm.start();
    }, json);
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
    const treeitems = () => page.evaluate(() => Array.from(
        document.querySelectorAll('#rustwarp-a11y-mirror [data-a11y-role="treeitem"]'),
        el => ({
            id: el.dataset.a11yId,
            name: (el.textContent || '').trim(),
            level: el.getAttribute('aria-level'),
            posinset: el.getAttribute('aria-posinset'),
            setsize: el.getAttribute('aria-setsize'),
            expanded: el.getAttribute('aria-expanded'),
            selected: el.getAttribute('aria-selected'),
            tabindex: el.tabIndex,
        }),
    ));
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
            const elements = Array.from(root.querySelectorAll('[data-a11y-id]'));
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
                treeInert: Boolean(root.querySelector('[role="tree"]')?.inert),
            };
        });
        assert.ok(modal.title && modal.title.length > 0);
        assert.ok(modal.heading && modal.heading.length > 0);
        assert.equal(modal.hasClose, true);
        assert.equal(modal.backgroundInert, true);
        assert.equal(modal.backgroundHidden, 'true');
        assert.equal(modal.treeInert, true, 'the block tree container is inert under a modal');

        // Close it from the mirrored close button.
        await page.locator('#rustwarp-a11y-mirror > [data-a11y-id^="modal.close."]').first().focus();
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => !document.getElementById('rustwarp-a11y-mirror')?.hasAttribute('role'));
        await page.waitForFunction(() => !document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="tab.code"]')?.inert);
        await page.waitForFunction(() => {
            const tree = document.querySelector('#rustwarp-a11y-mirror [role="tree"]');
            return !tree || !tree.inert;
        });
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

    const activeBlock = () => page.evaluate(() => {
        const el = document.activeElement;
        if (!el) return null;
        const style = getComputedStyle(el);
        const box = el.getBoundingClientRect();
        return {
            id: el.dataset.a11yId || null,
            role: el.dataset.a11yRole || null,
            name: (el.textContent || '').trim(),
            outlineStyle: style.outlineStyle,
            outlineWidth: style.outlineWidth,
            tabindex: el.tabIndex,
            rect: {left: box.left, top: box.top, right: box.right, bottom: box.bottom},
        };
    });
    const enterTreeFromKeyboard = async () => {
        await node('toolbox.zoomReset').focus();
        for (let i = 0; i < 8; i++) {
            await page.keyboard.press('Tab');
            if (await page.evaluate(() => document.activeElement?.dataset?.a11yRole === 'treeitem')) return true;
        }
        return false;
    };
    const modKey = process.platform === 'darwin' ? 'Meta' : 'Control';
    const chord = (key, shift = false) => page.keyboard.press(`${modKey}+${shift ? 'Shift+' : ''}${key}`);

    await section('workspace blocks are exposed as a script-then-block tree with reading text', async () => {
        await open(projectWithMove(10));
        await page.waitForFunction(() =>
            document.querySelectorAll('#rustwarp-a11y-mirror [data-a11y-role="treeitem"]').length === 4 &&
            document.querySelector('#rustwarp-a11y-mirror [data-a11y-id="block.move"]')?.textContent.trim() === 'move 10 steps');
        const tree = await treeitems();
        assert.deepEqual(tree.map(item => item.id), ['script.flag', 'block.loop', 'block.up', 'block.move']);
        assert.deepEqual(tree.map(item => item.name), ['when flag clicked', 'forever', 'change count by 1', 'move 10 steps']);
        assert.deepEqual(tree.map(item => item.level), ['1', '2', '2', '2']);
        assert.equal(tree[0].expanded, 'true');
        assert.equal(tree[0].posinset, '1');
        assert.equal(tree[0].setsize, '1');
        assert.equal(tree[1].posinset, '1');
        assert.equal(tree[1].setsize, '3');
        assert.equal(tree[3].posinset, '3');
        assert.equal(tree[3].setsize, '3');
        assert.equal(tree.filter(item => item.tabindex === 0).length, 1, 'one roving tab stop in the tree');
        assert.equal(tree[0].tabindex, 0);
        assert.ok(!tree.some(item => /^block\.\d+$/.test(item.id)), 'shadow number inputs are not separate tree items');
        const structure = await page.evaluate(() => {
            const root = document.getElementById('rustwarp-a11y-mirror');
            const container = root.querySelector('[role="tree"]');
            const all = Array.from(root.querySelectorAll('[data-a11y-role="treeitem"]'));
            return {
                hasTree: Boolean(container),
                treeParentIsRoot: container?.parentElement === root,
                treeLabel: container?.getAttribute('aria-label') || '',
                allInTree: all.length > 0 && all.every(el => el.parentElement === container),
                orderedChildren: Array.from(container?.children || [], el => el.dataset.a11yId),
                orderedDocument: all.map(el => el.dataset.a11yId),
            };
        });
        assert.equal(structure.hasTree, true, 'a role=tree container exists');
        assert.equal(structure.treeParentIsRoot, true);
        assert.ok(structure.treeLabel.length > 0, 'the tree has an accessible name');
        assert.equal(structure.allInTree, true, 'every treeitem is a direct child of role=tree');
        assert.deepEqual(structure.orderedChildren, ['script.flag', 'block.loop', 'block.up', 'block.move']);
        assert.deepEqual(structure.orderedDocument, structure.orderedChildren);
    });

    await section('keyboard-only block navigation, input editing, delete, run and Tab out', async () => {
        await open(projectWithMove(11));
        await page.waitForFunction(() =>
            document.querySelectorAll('#rustwarp-a11y-mirror [data-a11y-role="treeitem"]').length === 4 &&
            document.querySelector('#rustwarp-a11y-mirror [data-a11y-id="block.move"]')?.textContent.trim() === 'move 11 steps');
        assert.ok(await enterTreeFromKeyboard(), 'Tab enters the block tree');
        await page.waitForFunction(() => document.activeElement?.dataset?.a11yId === 'script.flag');
        let current = await activeBlock();
        assert.equal(current.id, 'script.flag');
        assert.equal(current.role, 'treeitem');
        assert.equal(current.name, 'when flag clicked');
        assert.equal(current.tabindex, 0);
        assert.notEqual(current.outlineStyle, 'none', 'focused block tree item shows a visible frame');
        assert.notEqual(current.outlineWidth, '0px');

        await page.keyboard.press('ArrowDown');
        await page.waitForFunction(() => document.activeElement?.dataset?.a11yId === 'block.loop');
        const loop = await activeBlock();
        assert.equal(loop.name, 'forever');
        assert.notEqual(loop.outlineStyle, 'none');
        assert.ok(loop.rect.top > current.rect.top, 'the visible frame follows the selected block');
        assert.equal(await page.evaluate(() => document.querySelector('#rustwarp-a11y-mirror [data-a11y-id="block.loop"]').getAttribute('aria-selected')), 'true');

        await page.keyboard.press('ArrowDown');
        await page.waitForFunction(() => document.activeElement?.dataset?.a11yId === 'block.up');
        assert.equal((await activeBlock()).name, 'change count by 1');
        await page.keyboard.press('ArrowDown');
        await page.waitForFunction(() => document.activeElement?.dataset?.a11yId === 'block.move');
        assert.equal((await activeBlock()).name, 'move 11 steps');

        // Left goes to the script item, Right enters its first block, End/Home jump to the ends.
        await page.keyboard.press('ArrowLeft');
        await page.waitForFunction(() => document.activeElement?.dataset?.a11yId === 'script.flag');
        await page.keyboard.press('ArrowRight');
        await page.waitForFunction(() => document.activeElement?.dataset?.a11yId === 'block.loop');
        await page.keyboard.press('End');
        await page.waitForFunction(() => document.activeElement?.dataset?.a11yId === 'block.move');
        await page.keyboard.press('Home');
        await page.waitForFunction(() => document.activeElement?.dataset?.a11yId === 'script.flag');

        // Enter edits the first input field in screen order: the number pill of `move (10) steps`.
        await page.keyboard.press('End');
        await page.waitForFunction(() => document.activeElement?.dataset?.a11yId === 'block.move');
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => document.activeElement?.tagName === 'INPUT' && !document.activeElement.closest('#rustwarp-a11y-mirror'));
        await page.keyboard.type('42');
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => document.querySelector('#rustwarp-a11y-mirror [data-a11y-id="block.move"]')?.textContent.trim() === 'move 42 steps');
        await page.waitForFunction(() => document.activeElement?.dataset?.a11yId === 'block.move');
        assert.notEqual((await activeBlock()).outlineStyle, 'none');

        // Delete removes the focused block and moves focus to the healed neighbour.
        await page.keyboard.press('Delete');
        await page.waitForFunction(() => !document.querySelector('#rustwarp-a11y-mirror [data-a11y-id="block.move"]'));
        await page.waitForFunction(() => document.activeElement?.dataset?.a11yId === 'block.up');
        assert.equal((await activeBlock()).name, 'change count by 1');
        assert.deepEqual((await treeitems()).map(item => item.id), ['script.flag', 'block.loop', 'block.up']);

        // Space runs the script like clicking it.
        await page.keyboard.press('Home');
        await page.waitForFunction(() => document.activeElement?.dataset?.a11yId === 'script.flag');
        await resetCount();
        await page.keyboard.press('Space');
        await page.waitForFunction(() => {
            window.vm.blood.pull(true);
            return Number(window.vm.runtime.targets[0].variables.count.value) > 0;
        });
        await page.evaluate(() => window.vm.stopAll());

        // Tab leaves the tree instead of trapping focus in the canvas.
        await page.keyboard.press('Tab');
        const afterTab = await page.evaluate(() => ({
            role: document.activeElement?.dataset?.a11yRole ?? null,
            inMirror: Boolean(document.activeElement?.closest?.('#rustwarp-a11y-mirror')),
        }));
        assert.notEqual(afterTab.role, 'treeitem');
        assert.equal(afterTab.inMirror, false);
    });

    await section('clipboard and history shortcuts work from a focused block and return focus to the tree', async () => {
        await open(projectWithMove(12));
        await page.waitForFunction(() =>
            document.querySelectorAll('#rustwarp-a11y-mirror [data-a11y-role="treeitem"]').length === 4 &&
            document.querySelector('#rustwarp-a11y-mirror [data-a11y-id="block.move"]')?.textContent.trim() === 'move 12 steps');
        assert.ok(await enterTreeFromKeyboard(), 'Tab enters the block tree');
        await page.waitForFunction(() => document.activeElement?.dataset?.a11yId === 'script.flag');
        await page.keyboard.press('End');
        await page.waitForFunction(() => document.activeElement?.dataset?.a11yId === 'block.move');
        const treeCount = () => page.evaluate(() => document.querySelectorAll('#rustwarp-a11y-mirror [data-a11y-role="treeitem"]').length);
        const waitCount = count => page.waitForFunction(n => document.querySelectorAll('#rustwarp-a11y-mirror [data-a11y-role="treeitem"]').length === n, count);
        const waitTreeFocus = () => page.waitForFunction(() => document.activeElement?.dataset?.a11yRole === 'treeitem');

        // Copy then paste creates a new script from the block and focuses the new item.
        await chord('c');
        await page.waitForFunction(() => document.activeElement?.dataset?.a11yId === 'block.move');
        await chord('v');
        await waitCount(5);
        await page.waitForFunction(() => {
            const el = document.activeElement;
            return el?.dataset?.a11yRole === 'treeitem' && el.textContent.trim() === 'move 12 steps' &&
                el.dataset.a11yId?.startsWith('script.') && el.dataset.a11yId !== 'script.flag';
        });
        const pastedId = await page.evaluate(() => document.activeElement.dataset.a11yId);
        assert.ok(pastedId.startsWith('script.'));

        // Undo removes it and returns focus to the surviving neighbour.
        await chord('z');
        await waitCount(4);
        await page.waitForFunction(() => document.activeElement?.dataset?.a11yId === 'block.move');
        assert.deepEqual((await treeitems()).map(item => item.id), ['script.flag', 'block.loop', 'block.up', 'block.move']);

        // Redo (Shift+Z and Y) brings it back and keeps focus on the same surviving item.
        await chord('z', true);
        await waitCount(5);
        await page.waitForFunction(() => document.activeElement?.dataset?.a11yId === 'block.move');
        await chord('z');
        await waitCount(4);
        await page.waitForFunction(() => document.activeElement?.dataset?.a11yId === 'block.move');
        await chord('y');
        await waitCount(5);
        await page.waitForFunction(() => document.activeElement?.dataset?.a11yId === 'block.move');
        await chord('z');
        await waitCount(4);
        await page.waitForFunction(() => document.activeElement?.dataset?.a11yId === 'block.move');

        // Cut removes the focused block and focuses the neighbour that took its slot.
        await chord('x');
        await waitCount(3);
        await page.waitForFunction(() => document.activeElement?.dataset?.a11yId === 'block.up');
        assert.deepEqual((await treeitems()).map(item => item.id), ['script.flag', 'block.loop', 'block.up']);
        await waitTreeFocus();

        // Paste inserts the cut block again as a new script and focuses it.
        await chord('v');
        await waitCount(4);
        await page.waitForFunction(() => {
            const el = document.activeElement;
            return el?.dataset?.a11yRole === 'treeitem' && el.textContent.trim() === 'move 12 steps' &&
                el.dataset.a11yId?.startsWith('script.') && el.dataset.a11yId !== 'script.flag';
        });

        // Undo removes the pasted script and returns focus to the remaining tree.
        await chord('z');
        await waitCount(3);
        await page.waitForFunction(() => document.activeElement?.dataset?.a11yId === 'block.up');
        assert.deepEqual((await treeitems()).map(item => item.id), ['script.flag', 'block.loop', 'block.up']);
    });

    await section('a tall project mirrors only a window and End scrolls the last block into view', async () => {
        await open(tallProject(80));
        await page.waitForFunction(() => document.querySelector('#rustwarp-a11y-mirror [data-a11y-id="script.hat"]'));
        const initial = await treeitems();
        assert.ok(initial.length > 0 && initial.length < 60, `windowed mirror has ${initial.length} tree items`);
        assert.ok(!initial.some(item => item.name === 'move 80 steps'), 'far blocks are not mirrored before scrolling');
        assert.equal(initial.filter(item => item.tabindex === 0).length, 1);
        assert.ok(await enterTreeFromKeyboard(), 'Tab enters the tall tree');
        assert.equal((await activeBlock()).id, 'script.hat');

        await page.keyboard.press('End');
        await page.waitForFunction(() => {
            const el = document.activeElement;
            return el?.dataset?.a11yRole === 'treeitem' &&
                el.getAttribute('aria-posinset') === '80' &&
                el.getAttribute('aria-setsize') === '80';
        });
        const last = await activeBlock();
        assert.equal(last.name, 'move 80 steps');
        assert.ok(last.rect.top >= 0 && last.rect.bottom <= 720 && last.rect.left >= 0 && last.rect.right <= 1280,
            `revealed block is on screen: ${JSON.stringify(last.rect)}`);
        const afterScroll = await treeitems();
        assert.ok(afterScroll.length > 0 && afterScroll.length < 70, `scrolled mirror has ${afterScroll.length} tree items`);
        assert.ok(afterScroll.some(item => item.name === 'move 80 steps'));

        await page.keyboard.press('Home');
        await page.waitForFunction(() => document.activeElement?.dataset?.a11yId === 'script.hat');
        const first = await activeBlock();
        assert.ok(first.rect.top >= 0 && first.rect.left >= 0 && first.rect.top < 720 && first.rect.left < 1280,
            `Home brought the first script back: ${JSON.stringify(first.rect)}`);
    });

    await section('a project without blocks removes the tree without errors', async () => {
        const empty = project();
        empty.targets[1].blocks = {};
        await open(empty);
        await page.waitForFunction(() => document.querySelectorAll('#rustwarp-a11y-mirror [data-a11y-role="treeitem"]').length === 0);
        await page.waitForTimeout(300);
        assert.equal((await treeitems()).length, 0);
        assert.equal(await page.evaluate(() => document.querySelector('#rustwarp-a11y-mirror [role="tree"]') === null), true, 'the empty tree container is removed');
        assert.ok(await page.evaluate(() => document.querySelectorAll('#rustwarp-a11y-mirror > [data-a11y-id]').length > 8), 'other controls remain mirrored');
        await open();
        await page.waitForFunction(() =>
            document.querySelectorAll('#rustwarp-a11y-mirror [data-a11y-role="treeitem"]').length === 3 &&
            document.querySelector('#rustwarp-a11y-mirror [data-a11y-id="block.up"]'));
        assert.deepEqual((await treeitems()).map(item => item.id), ['script.flag', 'block.loop', 'block.up']);
    });

    assert.deepEqual(errors, []);
} finally {
    if (process.env.SHOT) await browser.contexts()[0]?.pages()[0]?.screenshot({path: process.env.SHOT}).catch(() => {});
    await browser.close();
}
