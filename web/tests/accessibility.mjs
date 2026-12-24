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
    const openFpsHelp = async () => {
        const expanded = await page.evaluate(() => document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="settings.help.0"]')?.getAttribute('aria-expanded'));
        if (expanded === 'true') return;
        await node('settings.help.0').focus();
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="settings.help.0"]')?.getAttribute('aria-expanded') === 'true');
    };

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

    await section('clicking the canvas and pressing Tab leaves the canvas for a mirrored control', async () => {
        // A real pointer click on the editor canvas: eframe focuses the canvas and would swallow
        // Tab without the release guard. Tab must move DOM focus into the mirror instead.
        await page.mouse.click(480, 640);
        await page.waitForFunction(() => document.activeElement?.id === 'rustwarp-canvas');
        const focusedTag = await page.evaluate(() => document.activeElement?.tagName ?? '');
        assert.equal(focusedTag, 'CANVAS');
        await page.keyboard.press('Tab');
        await page.waitForFunction(() => Boolean(document.activeElement?.closest?.('#rustwarp-a11y-mirror')));
        const afterTab = await page.evaluate(() => ({
            id: document.activeElement?.dataset?.a11yId ?? '',
            inert: Boolean(document.activeElement?.inert),
        }));
        assert.ok(afterTab.id.length > 0, 'Tab moved from the canvas to a mirrored control');
        assert.equal(afterTab.inert, false);
    });

    await section('Advanced Settings takes focus, traps Tab, exposes checkboxes and closes with Escape back to its opener', async () => {
        await node('menubar.advanced').focus();
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => document.getElementById('rustwarp-a11y-mirror')?.getAttribute('role') === 'dialog');
        await page.waitForFunction(() => {
            const active = document.activeElement;
            return Boolean(active && active.closest && active.closest('#rustwarp-a11y-mirror') && !active.inert);
        });
        const opened = await page.evaluate(() => {
            const root = document.getElementById('rustwarp-a11y-mirror');
            const active = document.activeElement;
            const toggle = root.querySelector('[data-a11y-id="settings.toggle.0"]');
            const help = root.querySelector('[data-a11y-id="settings.help.0"]');
            const background = root.querySelector('[data-a11y-id="tab.code"]');
            return {
                activeId: active?.dataset?.a11yId ?? '',
                activeName: active?.getAttribute('aria-label') || active?.textContent?.trim() || '',
                toggleRole: toggle?.getAttribute('role'),
                toggleChecked: toggle?.getAttribute('aria-checked'),
                helpRole: help?.tagName.toLowerCase(),
                helpExpanded: help?.getAttribute('aria-expanded'),
                backgroundInert: Boolean(background?.inert),
                backgroundHidden: background?.getAttribute('aria-hidden'),
            };
        });
        assert.ok(opened.activeId && !opened.activeId.startsWith('menubar.'), `focus moved into the dialog (${opened.activeId})`);
        assert.ok(opened.activeName.length > 0);
        assert.equal(opened.toggleRole, 'checkbox');
        assert.ok(opened.toggleChecked === 'true' || opened.toggleChecked === 'false');
        assert.equal(opened.helpRole, 'button');
        assert.equal(opened.helpExpanded, 'false');
        assert.equal(opened.backgroundInert, true);
        assert.equal(opened.backgroundHidden, 'true');

        // The help disclosure toggles with Enter (and back to closed).
        await node('settings.help.0').focus();
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="settings.help.0"]')?.getAttribute('aria-expanded') === 'true');
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="settings.help.0"]')?.getAttribute('aria-expanded') === 'false');

        // Tab wraps inside the dialog instead of reaching the inert editor behind it.
        const bounds = await page.evaluate(() => {
            const root = document.getElementById('rustwarp-a11y-mirror');
            const list = Array.from(root.children).filter(el => {
                if (el === root) return false;
                if (el.tabIndex < 0 || el.disabled || el.inert) return false;
                const role = el.dataset.a11yRole;
                return role !== 'heading' && role !== 'alert';
            }).map(el => el.dataset.a11yId);
            return {first: list[0], last: list[list.length - 1], count: list.length};
        });
        assert.ok(bounds.count > 4, `settings dialog has tab stops (${bounds.count})`);
        await node(bounds.last).focus();
        await page.keyboard.press('Tab');
        assert.equal(await page.evaluate(() => document.activeElement?.dataset?.a11yId), bounds.first);
        assert.equal(await page.evaluate(() => Boolean(document.activeElement?.closest('#rustwarp-a11y-mirror') && !document.activeElement.inert)), true);
        await page.keyboard.press('Shift+Tab');
        assert.equal(await page.evaluate(() => document.activeElement?.dataset?.a11yId), bounds.last);

        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.getElementById('rustwarp-a11y-mirror')?.hasAttribute('role'));
        await page.waitForFunction(() => document.activeElement?.dataset?.a11yId === 'menubar.advanced');
        await page.waitForFunction(() => !document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="tab.code"]')?.inert);
        await page.waitForFunction(() => {
            const tree = document.querySelector('#rustwarp-a11y-mirror [role="tree"]');
            return !tree || !tree.inert;
        });
    });

    await section('a pointer-opened dialog leaves focus off the mirror, and an autofocused prompt accepts typing and Enter without a click', async () => {
        await page.waitForFunction(() => document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="menubar.advanced"]'));
        await clickMirror('menubar.advanced');
        await page.waitForFunction(() => {
            const root = document.getElementById('rustwarp-a11y-mirror');
            return root?.getAttribute('role') === 'dialog' && /advanced settings/i.test(root.getAttribute('aria-label') ?? '');
        });
        const mouseOpenedFocus = await page.evaluate(() => ({
            mirror: Boolean(document.activeElement?.closest?.('#rustwarp-a11y-mirror')),
            tag: document.activeElement?.tagName ?? '',
        }));
        assert.equal(mouseOpenedFocus.mirror, false, `pointer-opened dialog leaves DOM focus off the mirror (${mouseOpenedFocus.tag})`);
        await openFpsHelp();
        const linkId = await page.evaluate(() => document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id^="settings.fpsLink."]')?.dataset.a11yId ?? '');
        assert.ok(linkId, 'the custom framerate link is mirrored');
        // The dialog was opened by pointer, so DOM focus is on the canvas. Activate the link's
        // mirror handler without moving focus, the same state a canvas click leaves behind.
        await page.evaluate(() => document.getElementById('rustwarp-canvas').focus());
        await page.evaluate(id => {
            document.querySelector(`#rustwarp-a11y-mirror > [data-a11y-id="${id}"]`).click();
        }, linkId);
        await page.waitForFunction(() => document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="modal.prompt.input"]'), null, {timeout: 15000});
        const promptFocus = await page.evaluate(() => ({
            mirror: Boolean(document.activeElement?.closest?.('#rustwarp-a11y-mirror')),
            tag: document.activeElement?.tagName ?? '',
            value: document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="modal.prompt.input"]')?.value,
        }));
        assert.equal(promptFocus.mirror, false, `autofocused prompt keeps DOM focus off the mirror (${promptFocus.tag})`);
        assert.equal(promptFocus.tag, 'INPUT', 'the prompt hands DOM focus to eframe text agent');
        // The prompt selects its initial value on the frame after autofocus; let it settle.
        await page.waitForTimeout(250);
        await page.keyboard.type('45');
        await page.waitForFunction(() => document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="modal.prompt.input"]')?.value === '45');
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => !document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="modal.prompt.input"]'));
        await page.waitForFunction(() => document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="settings.toggle.0"]')?.getAttribute('aria-checked') === 'true');
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.getElementById('rustwarp-a11y-mirror')?.hasAttribute('role'));
    });

    await section('a keyboard-opened prompt keeps egui autofocus, submits with Enter and returns focus to its opener', async () => {
        await node('menubar.advanced').focus();
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => {
            const root = document.getElementById('rustwarp-a11y-mirror');
            return root?.getAttribute('role') === 'dialog' && /advanced settings/i.test(root.getAttribute('aria-label') ?? '');
        });
        await openFpsHelp();
        const linkId = await page.evaluate(() => document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id^="settings.fpsLink."]')?.dataset.a11yId ?? '');
        assert.ok(linkId, 'the custom framerate link is mirrored');
        await node(linkId).focus();
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="modal.prompt.input"]'));
        const promptFocus = await page.evaluate(() => ({
            mirror: Boolean(document.activeElement?.closest?.('#rustwarp-a11y-mirror')),
            tag: document.activeElement?.tagName ?? '',
        }));
        assert.equal(promptFocus.mirror, false, `keyboard-opened prompt keeps DOM focus off the mirror (${promptFocus.tag})`);
        assert.equal(promptFocus.tag, 'INPUT', 'Enter-opened prompt hands DOM focus to eframe text agent');
        await page.waitForTimeout(250);
        await page.keyboard.type('50');
        await page.waitForFunction(() => document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="modal.prompt.input"]')?.value === '50');
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => !document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="modal.prompt.input"]'));
        await page.waitForFunction(() => document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="settings.toggle.0"]')?.getAttribute('aria-checked') === 'true');
        await page.waitForFunction(id => document.activeElement?.dataset?.a11yId === id, linkId);
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.getElementById('rustwarp-a11y-mirror')?.hasAttribute('role'));
        await page.waitForFunction(() => document.activeElement?.dataset?.a11yId === 'menubar.advanced');
    });

    await section('the sprite library opens from its mirrored button, navigates the grid with arrows, scrolls to the focused card and closes with Escape', async () => {
        await page.waitForTimeout(200);
        const openerId = await page.evaluate(() => {
            const list = Array.from(document.querySelectorAll('#rustwarp-a11y-mirror > *'));
            const el = list.find(item => !item.inert && item.dataset.a11yRole === 'button' && (item.textContent || '').trim() === 'Choose a Sprite');
            if (!el) return null;
            el.focus({preventScroll: true});
            return el.dataset.a11yId;
        });
        assert.ok(openerId, 'the sprite add button is mirrored');
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => document.getElementById('rustwarp-a11y-mirror')?.getAttribute('role') === 'dialog' && /choose a sprite/i.test(document.getElementById('rustwarp-a11y-mirror')?.getAttribute('aria-label') ?? ''));
        await page.waitForFunction(() => document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="library.search"]'));
        await page.waitForFunction(() => document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="library.cell.0"]'));

        const library = await page.evaluate(() => {
            const root = document.getElementById('rustwarp-a11y-mirror');
            const search = root.querySelector('[data-a11y-id="library.search"]');
            const allTag = root.querySelector('[data-a11y-id="library.tag.all"]');
            const active = document.activeElement;
            const heading = root.querySelector('[data-a11y-role="heading"]');
            const background = root.querySelector('[data-a11y-id="tab.code"]');
            return {
                activeRole: active?.dataset?.a11yRole,
                activeInert: Boolean(active?.inert),
                dialogName: root.getAttribute('aria-label'),
                heading: heading?.textContent?.trim() ?? '',
                searchRole: search?.getAttribute('role'),
                searchType: search?.getAttribute('type'),
                searchName: search?.getAttribute('aria-label'),
                allRole: allTag?.getAttribute('role'),
                allSelected: allTag?.getAttribute('aria-selected'),
                backgroundRemovedOrInert: !background || Boolean(background.inert),
                totalNodes: root.children.length,
            };
        });
        assert.ok(library.activeRole, `initial focus is on a mirrored control (${library.activeRole})`);
        assert.equal(library.activeInert, false);
        assert.ok(library.dialogName.length > 0 && library.heading.length > 0);
        assert.equal(library.searchRole, 'searchbox');
        assert.equal(library.searchType, 'search');
        assert.ok(library.searchName.length > 0);
        assert.equal(library.allRole, 'tab');
        assert.equal(library.allSelected, 'true');
        // The fullscreen library skips drawing the covered editor, so its controls are removed
        // from the mirror (or, if present, inert); either way they cannot be reached.
        assert.equal(library.backgroundRemovedOrInert, true);

        // Tab moves from the Back button into the search field.
        await page.keyboard.press('Tab');
        await page.waitForFunction(() => document.activeElement?.dataset?.a11yId === 'library.search');

        // Enter on the mirrored search box hands typing to egui's autofocused search input.
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => document.activeElement?.tagName === 'INPUT' && !document.activeElement?.closest?.('#rustwarp-a11y-mirror'));
        await page.keyboard.type('cat');
        await page.waitForFunction(() => document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="library.search"]')?.value === 'cat');
        await page.keyboard.press('Backspace');
        await page.keyboard.press('Backspace');
        await page.keyboard.press('Backspace');
        await page.waitForFunction(() => document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="library.search"]')?.value === '');
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.getElementById('rustwarp-a11y-mirror')?.hasAttribute('role'));
        await page.waitForFunction(id => document.activeElement?.dataset?.a11yId === id, openerId);
        // Reopen from the restored opener and continue with the grid using the keyboard.
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => document.getElementById('rustwarp-a11y-mirror')?.getAttribute('role') === 'dialog' && /choose a sprite/i.test(document.getElementById('rustwarp-a11y-mirror')?.getAttribute('aria-label') ?? ''));
        await page.waitForFunction(() => document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="library.tag.all"]'));
        await page.waitForFunction(() => document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="library.cell.0"]'));

        // Tag pills are tabs: the arrow keys move the selection.
        await node('library.tag.all').focus();
        const nextTag = await page.evaluate(() => {
            const root = document.getElementById('rustwarp-a11y-mirror');
            const tabs = Array.from(root.children).filter(el => el.dataset.a11yRole === 'tab' && !el.inert).map(el => el.dataset.a11yId);
            return tabs[1];
        });
        assert.ok(nextTag && nextTag !== 'library.tag.all', 'another library tag exists');
        await page.keyboard.press('ArrowRight');
        await page.waitForFunction(id => document.querySelector(`#rustwarp-a11y-mirror > [data-a11y-id="${id}"]`)?.getAttribute('aria-selected') === 'true', nextTag);
        await page.keyboard.press('ArrowLeft');
        await page.waitForFunction(() => document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="library.tag.all"]')?.getAttribute('aria-selected') === 'true');
        await page.waitForFunction(() => document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="library.cell.0"]'));

        // Tab from the tag bar reaches the first card.
        await page.keyboard.press('Tab');
        let firstCell = null;
        for (let i = 0; i < 80 && !firstCell; i++) {
            firstCell = await page.evaluate(() => {
                const id = document.activeElement?.dataset?.a11yId ?? '';
                return /^library\.cell\.\d+$/.test(id) ? id : null;
            });
            if (!firstCell) await page.keyboard.press('Tab');
        }
        assert.ok(firstCell, 'Tab reaches the first library card');
        const startIndex = Number(firstCell.split('.')[2]);

        // Right arrow moves to the next card in the row.
        await page.keyboard.press('ArrowRight');
        await page.waitForFunction(start => {
            const id = document.activeElement?.dataset?.a11yId ?? '';
            return /^library\.cell\.\d+$/.test(id) && Number(id.split('.')[2]) > start;
        }, startIndex);
        const secondCell = await page.evaluate(() => document.activeElement?.dataset?.a11yId ?? '');
        assert.notEqual(secondCell, firstCell);

        // End jumps to the last card; the virtualised grid scrolls it into view and focuses it.
        await page.keyboard.press('End');
        await page.waitForFunction(previous => {
            const active = document.activeElement;
            const id = active?.dataset?.a11yId ?? '';
            if (id === previous || !/^library\.cell\.\d+$/.test(id)) return false;
            const rect = active.getBoundingClientRect();
            return rect.width > 0 && rect.top >= 0 && rect.bottom <= window.innerHeight;
        }, secondCell, {timeout: 15000});
        const afterEnd = await page.evaluate(() => {
            const root = document.getElementById('rustwarp-a11y-mirror');
            const active = document.activeElement;
            const rect = active.getBoundingClientRect();
            const cards = Array.from(root.children).filter(el => /^library\.cell\.\d+$/.test(el.dataset.a11yId ?? ''));
            return {
                id: active.dataset.a11yId,
                index: Number(active.dataset.a11yId.split('.')[2]),
                top: rect.top,
                bottom: rect.bottom,
                nodes: root.children.length,
                cards: cards.length,
                screenHeight: window.innerHeight,
            };
        });
        assert.ok(afterEnd.index > startIndex + 5, `End reached a later card (${startIndex} -> ${afterEnd.index})`);
        assert.ok(afterEnd.top >= 0 && afterEnd.bottom <= afterEnd.screenHeight + 1, 'focused card is on screen');
        assert.ok(afterEnd.nodes < 300 && afterEnd.cards < 60, `DOM stays virtualised (${afterEnd.cards} cards, ${afterEnd.nodes} nodes)`);

        // Escape closes the library and returns focus to the button that opened it.
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.getElementById('rustwarp-a11y-mirror')?.hasAttribute('role'));
        await page.waitForFunction(id => document.activeElement?.dataset?.a11yId === id, openerId);
        await page.waitForFunction(() => {
            const background = document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="tab.code"]');
            return Boolean(background && !background.inert);
        });
        await page.waitForTimeout(200);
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

    await section('a modal makes the block tree inert and closing it returns focus to the block', async () => {
        const immediate = await page.evaluate(() => {
            const el = document.querySelector('#rustwarp-a11y-mirror [data-a11y-id="block.loop"]');
            const before = document.activeElement;
            el.focus({preventScroll: true});
            const chain = [];
            for (let p = el; p; p = p.parentElement) {
                if (p.inert || p.hasAttribute?.('inert')) chain.push(p.id || p.tagName);
            }
            return {
                before: before?.dataset?.a11yId ?? before?.tagName ?? null,
                after: document.activeElement?.dataset?.a11yId ?? document.activeElement?.tagName ?? null,
                isFocus: document.activeElement === el,
                connected: el.isConnected,
                tabAttr: el.getAttribute('tabindex'),
                inertChain: chain,
                hasSize: Boolean(el.getBoundingClientRect().width && el.getBoundingClientRect().height),
                display: getComputedStyle(el).display,
                visibility: getComputedStyle(el).visibility,
            };
        });
        console.log('[focus-immediate]', JSON.stringify(immediate));
        const focusDiag = await page.evaluate(() => {
            const el = document.querySelector('#rustwarp-a11y-mirror [data-a11y-id="block.loop"]');
            const active = document.activeElement;
            return {
                exists: Boolean(el),
                activeId: active?.dataset?.a11yId ?? null,
                activeTag: active?.tagName ?? null,
                elInert: Boolean(el?.inert),
                elTab: el?.tabIndex ?? null,
                parentInert: Boolean(el?.parentElement?.inert),
                parentHidden: el?.parentElement?.getAttribute('aria-hidden') ?? null,
                rootRole: document.getElementById('rustwarp-a11y-mirror')?.getAttribute('role'),
                rootInert: Boolean(document.getElementById('rustwarp-a11y-mirror')?.inert),
                treeCount: document.querySelectorAll('#rustwarp-a11y-mirror [role="tree"]').length,
                lastModalDepth: window.__rustwarpA11yDebug?.lastPatch?.modalDepth,
            };
        });
        console.log('[modal-focus-diag]', JSON.stringify(focusDiag));
        await page.waitForFunction(() => document.activeElement?.dataset?.a11yId === 'block.loop', null, {timeout: 5000});
        await page.evaluate(() => {
            document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="menubar.advanced"]').click();
        });
        await page.waitForFunction(() => document.getElementById('rustwarp-a11y-mirror')?.getAttribute('role') === 'dialog');
        await page.waitForFunction(() => {
            const tree = document.querySelector('#rustwarp-a11y-mirror [role="tree"]');
            if (!tree) return true;
            return tree.inert && Array.from(tree.children).every(el => el.inert);
        });
        const inert = await page.evaluate(() => {
            const tree = document.querySelector('#rustwarp-a11y-mirror [role="tree"]');
            return {inert: tree.inert, hidden: tree.getAttribute('aria-hidden')};
        });
        assert.equal(inert.inert, true);
        assert.equal(inert.hidden, 'true');
        // Close from the mirrored close button; focus returns to the block and the tree is live.
        await page.locator('#rustwarp-a11y-mirror > [data-a11y-id^="modal.close."]').first().focus();
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => !document.getElementById('rustwarp-a11y-mirror')?.hasAttribute('role'));
        await page.waitForFunction(() => document.querySelector('#rustwarp-a11y-mirror [data-a11y-id="block.loop"]'));
        await page.waitForFunction(() => !document.querySelector('#rustwarp-a11y-mirror [role="tree"]')?.inert);
        await page.waitForFunction(() => document.activeElement?.dataset?.a11yId === 'block.loop');
        assert.equal(await page.evaluate(() => document.querySelector('#rustwarp-a11y-mirror [role="tree"]')?.inert), false);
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

    await section('the add-on settings page exposes its search, group disclosures and switches and operates them with the keyboard', async () => {
        await page.goto(new URL('addons.html', site).href);
        await page.waitForFunction(() => window.__rustwarpA11yDebug && document.querySelectorAll('#rustwarp-a11y-mirror > *').length > 4);
        await page.waitForFunction(() => document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="addons.search"]'));
        const pageInfo = await page.evaluate(() => {
            const root = document.getElementById('rustwarp-a11y-mirror');
            const search = root.querySelector('[data-a11y-id="addons.search"]');
            const sw = root.querySelector('[data-a11y-id^="addons.addon."][data-a11y-id$=".toggle"]');
            const group = root.querySelector('[data-a11y-id^="addons.group."]');
            const headerButton = root.querySelector('[data-a11y-id="addons.searchButton"]');
            const names = Array.from(root.children).filter(el => el.dataset.a11yRole !== 'heading' && el.dataset.a11yRole !== 'alert').map(el => (el.getAttribute('aria-label') || el.textContent || '').trim());
            const ids = Array.from(root.children).map(el => el.dataset.a11yId);
            return {
                searchRole: search?.getAttribute('role'),
                searchType: search?.getAttribute('type'),
                searchName: search?.getAttribute('aria-label') ?? '',
                switchRole: sw?.getAttribute('role'),
                switchChecked: sw?.getAttribute('aria-checked'),
                groupId: group?.dataset.a11yId ?? '',
                groupRole: group?.tagName.toLowerCase(),
                groupExpanded: group?.getAttribute('aria-expanded'),
                headerRole: headerButton?.tagName.toLowerCase(),
                headerName: headerButton?.textContent ?? '',
                uniqueIds: new Set(ids).size === ids.length,
                emptyNames: names.filter(name => !name.length).length,
            };
        });
        assert.equal(pageInfo.searchRole, 'searchbox');
        assert.equal(pageInfo.searchType, 'search');
        assert.ok(pageInfo.searchName.length > 0);
        assert.equal(pageInfo.switchRole, 'switch');
        assert.ok(pageInfo.switchChecked === 'true' || pageInfo.switchChecked === 'false');
        assert.ok(pageInfo.groupId.startsWith('addons.group.'), `a group disclosure is visible (${pageInfo.groupId})`);
        assert.equal(pageInfo.groupRole, 'button');
        assert.equal(pageInfo.groupExpanded, 'true');
        assert.equal(pageInfo.headerRole, 'button');
        assert.ok(pageInfo.headerName.length > 0);
        assert.equal(pageInfo.uniqueIds, true);
        assert.equal(pageInfo.emptyNames, 0);

        // Collapse and expand the first group with the keyboard (the disclosure stays focused).
        await node(pageInfo.groupId).focus();
        await page.keyboard.press('Enter');
        await page.waitForFunction(id => document.querySelector(`#rustwarp-a11y-mirror > [data-a11y-id="${id}"]`)?.getAttribute('aria-expanded') === 'false', pageInfo.groupId);
        await page.keyboard.press('Space');
        await page.waitForFunction(id => document.querySelector(`#rustwarp-a11y-mirror > [data-a11y-id="${id}"]`)?.getAttribute('aria-expanded') === 'true', pageInfo.groupId);

        // PageDown scrolls the virtualised list and hands focus to the first card now on screen.
        await page.keyboard.press('PageDown');
        await page.waitForFunction(() => {
            const active = document.activeElement;
            if (!/^addons\.addon\..*\.toggle$/.test(active?.dataset?.a11yId ?? '')) return false;
            const rect = active.getBoundingClientRect();
            return rect.top >= 54 && rect.bottom <= window.innerHeight + 1;
        });
        await page.keyboard.press('Home');
        await page.waitForFunction(() => {
            const active = document.activeElement;
            if (!/^addons\.addon\..*\.toggle$/.test(active?.dataset?.a11yId ?? '')) return false;
            const rect = active.getBoundingClientRect();
            return rect.top < window.innerHeight && rect.bottom > 54;
        });
    });

    assert.deepEqual(errors, []);
} finally {
    if (process.env.SHOT) await browser.contexts()[0]?.pages()[0]?.screenshot({path: process.env.SHOT}).catch(() => {});
    await browser.close();
}
