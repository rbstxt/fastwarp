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

        // The help disclosure toggles with Enter.
        await node('settings.help.0').focus();
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="settings.help.0"]')?.getAttribute('aria-expanded') === 'true');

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
    });

    await section('a mouse-opened prompt keeps egui autofocus so typing and Enter submit without clicking first', async () => {
        await page.waitForFunction(() => document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="menubar.advanced"]'));
        await clickMirror('menubar.advanced');
        console.log('  .. clicked Advanced');
        await page.waitForFunction(() => {
            const root = document.getElementById('rustwarp-a11y-mirror');
            return root?.getAttribute('role') === 'dialog' && /advanced settings/i.test(root.getAttribute('aria-label') ?? '');
        });
        console.log('  .. settings open');
        const mouseOpenedFocus = await page.evaluate(() => ({
            mirror: Boolean(document.activeElement?.closest?.('#rustwarp-a11y-mirror')),
            tag: document.activeElement?.tagName ?? '',
        }));
        assert.equal(mouseOpenedFocus.mirror, false, `mouse-opened settings does not steal focus into the mirror (${mouseOpenedFocus.tag})`);
        await clickMirror('settings.help.0');
        const helpState = await page.evaluate(() => {
            const help = document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="settings.help.0"]');
            const box = help?.getBoundingClientRect().toJSON();
            return {expanded: help?.getAttribute('aria-expanded'), box};
        });
        console.log('  .. clicked help', JSON.stringify(helpState));
        await page.waitForFunction(() => document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="settings.help.0"]')?.getAttribute('aria-expanded') === 'true');
        console.log('  .. help open');
        const linkInfo = await page.evaluate(() => {
            const el = document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id^="settings.fpsLink."]');
            return {id: el?.dataset.a11yId ?? '', box: el?.getBoundingClientRect().toJSON(), text: el?.textContent ?? ''};
        });
        const linkId = linkInfo.id;
        assert.ok(linkId, 'the custom framerate link is mirrored');
        console.log('  .. fps link', JSON.stringify(linkInfo));
        const linkCenter = [linkInfo.box.x + linkInfo.box.width / 2, linkInfo.box.y + linkInfo.box.height / 2];
        const topElement = await page.evaluate(([x, y]) => {
            const el = document.elementFromPoint(x, y);
            return el ? {tag: el.tagName, id: el.id, cls: String(el.className).slice(0, 60)} : null;
        }, linkCenter);
        console.log('  .. element at link', JSON.stringify(topElement));
        // Diagnostics: mirror state, keyboard activation, and header click.
        const diag = await page.evaluate(() => {
            const root = document.getElementById('rustwarp-a11y-mirror');
            const t = root.querySelector('[data-a11y-id="settings.toggle.0"]');
            const l = root.querySelector('[data-a11y-id^="settings.fpsLink."]');
            const c = root.querySelector('[data-a11y-id^="modal.close."]');
            return {
                toggle: t ? {inert: t.inert, tab: t.tabIndex, disabled: t.disabled, box: t.getBoundingClientRect().toJSON()} : null,
                link: l ? {inert: l.inert, tab: l.tabIndex, disabled: l.disabled} : null,
                close: c ? {inert: c.inert, tab: c.tabIndex, box: c.getBoundingClientRect().toJSON()} : null,
                active: document.activeElement?.tagName + '#' + (document.activeElement?.id ?? '') + '.' + (document.activeElement?.dataset?.a11yId ?? ''),
            };
        });
        console.log('  .. diag', JSON.stringify(diag));
        // 1) real mouse click on the toggle hit area.
        await clickMirror('settings.toggle.0');
        await page.waitForTimeout(400);
        console.log('  .. toggle after mouse', await page.evaluate(() => document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="settings.toggle.0"]')?.getAttribute('aria-checked')));
        // 2) keyboard activation of the toggle through the mirror.
        await node('settings.toggle.0').focus();
        await page.keyboard.press('Space');
        await page.waitForTimeout(400);
        console.log('  .. toggle after Space', await page.evaluate(() => document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="settings.toggle.0"]')?.getAttribute('aria-checked')), await page.evaluate(() => document.activeElement?.dataset?.a11yId ?? document.activeElement?.tagName));
        // 3) keyboard activation of the link through the mirror.
        await node(linkId).focus();
        await page.keyboard.press('Enter');
        await page.waitForTimeout(500);
        console.log('  .. prompt after Enter', await page.evaluate(() => ({prompt: Boolean(document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="modal.prompt.input"]')), depth: window.__rustwarpA11yDebug?.lastPatch?.modalDepth, active: document.activeElement?.tagName + '.' + (document.activeElement?.dataset?.a11yId ?? '')})));
        await page.waitForFunction(() => document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="modal.prompt.input"]'), null, {timeout: 5000});
        console.log('  .. prompt open');
        // The mirror must not pull focus back to a button: egui's autofocused input receives keys.
        const promptFocus = await page.evaluate(() => ({
            mirror: Boolean(document.activeElement?.closest?.('#rustwarp-a11y-mirror')),
            tag: document.activeElement?.tagName ?? '',
            value: document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="modal.prompt.input"]')?.value,
        }));
        console.log('  .. prompt focus', JSON.stringify(promptFocus));
        assert.equal(promptFocus.mirror, false, `mouse-opened prompt keeps DOM focus off the mirror (${promptFocus.tag})`);
        // The prompt selects its initial value on the frame after autofocus; let it settle.
        await page.waitForTimeout(250);
        await page.keyboard.type('45');
        await page.waitForFunction(() => document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="modal.prompt.input"]')?.value === '45');
        console.log('  .. typed 45');
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => !document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="modal.prompt.input"]'));
        console.log('  .. prompt closed');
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
        await node('settings.help.0').focus();
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => document.querySelector('#rustwarp-a11y-mirror > [data-a11y-id="settings.help.0"]')?.getAttribute('aria-expanded') === 'true');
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
