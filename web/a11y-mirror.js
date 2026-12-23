// DOM accessibility mirror for the single-canvas FastWarp UI.
//
// FastWarp draws its whole editor on one WebGL canvas, so a screen reader and the Tab key see
// only that canvas. `rw-theme::a11y` lets widgets register (stable id, role, name, state, rect)
// while they draw; `rw-app` sends only changed items here. This module keeps real, visually
// transparent buttons / links / tabs / inputs / headings over the canvas from that list. Pointer
// events stay on the canvas (`pointer-events: none`); activation is sent back to Rust, which
// replays the click on the drawn widget.
//
// The design (live regions, keyed patch mirror, deferred scroll updates) follows the approach
// of anomalyco/rune's web accessibility bridge, MIT licensed:
//   https://github.com/anomalyco/rune/blob/d2a013388cea7e5d9e11986ecf7d385a30f89bba/crates/rune/src/platform/web/bridge.js
// This file is an independent, much smaller implementation.

const ROOT_ID = 'rustwarp-a11y-mirror';
const STYLE_ID = 'rustwarp-a11y-mirror-style';
const LIVE_ID = 'rustwarp-a11y-live';

const LIVE_POLITE = 'rustwarp-a11y-live-polite';
const LIVE_ASSERTIVE = 'rustwarp-a11y-live-assertive';

let installed = null;

function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
#${ROOT_ID} { position: fixed; inset: 0; z-index: 2147483000; pointer-events: none; }
#${ROOT_ID} > [role="tree"] {
    position: fixed; left: 0; top: 0; width: 0; height: 0; margin: 0; padding: 0; border: 0;
    overflow: visible; pointer-events: none; background: transparent;
}
#${ROOT_ID} > *,
#${ROOT_ID} > [role="tree"] > * {
    position: fixed; pointer-events: none; box-sizing: border-box; margin: 0; padding: 0; border: 0;
    background: transparent; color: transparent; font: inherit; overflow: hidden; white-space: nowrap;
    text-decoration: none; text-shadow: none; box-shadow: none; appearance: none; -webkit-appearance: none;
    opacity: 1; -webkit-user-select: none; user-select: none; forced-color-adjust: none;
}
#${ROOT_ID} > :focus,
#${ROOT_ID} > [role="tree"] > :focus { outline: none; }
#${ROOT_ID} > :focus-visible,
#${ROOT_ID} > [role="tree"] > :focus-visible {
    outline: 2px solid var(--rustwarp-a11y-focus, #005fcc); outline-offset: 2px; border-radius: 2px;
}
#${ROOT_ID} > [role="tree"] > [data-a11y-role="treeitem"]:focus {
    outline: 2px solid var(--rustwarp-a11y-focus, #005fcc); outline-offset: 2px; border-radius: 4px;
}
#${ROOT_ID} > input:focus-visible,
#${ROOT_ID} > input[data-a11y-focused="true"]:not([aria-hidden="true"]) {
    outline: auto; outline: auto 1px -webkit-focus-ring-color; outline-offset: 0; border-radius: 0;
}
@media (forced-colors: active) {
    #${ROOT_ID} > :focus-visible,
    #${ROOT_ID} > [role="tree"] > :focus-visible { outline: 3px solid Highlight; outline-offset: 2px; }
    #${ROOT_ID} > [role="tree"] > [data-a11y-role="treeitem"]:focus {
        outline: 3px solid Highlight; outline-offset: 2px;
    }
    #${ROOT_ID} > input:focus-visible,
    #${ROOT_ID} > input[data-a11y-focused="true"]:not([aria-hidden="true"]) {
        outline: 2px solid Highlight; outline-offset: 1px;
    }
}
#${LIVE_ID} {
    position: absolute; width: 1px; height: 1px; margin: -1px; overflow: hidden;
    clip-path: inset(50%); white-space: nowrap; border: 0; padding: 0;
}
`;
    document.head.append(style);
}

function ensureLiveRegions() {
    let live = document.getElementById(LIVE_ID);
    if (!live) {
        live = document.createElement('div');
        live.id = LIVE_ID;
        live.setAttribute('aria-hidden', 'false');
        const polite = document.createElement('div');
        polite.id = LIVE_POLITE;
        polite.setAttribute('aria-live', 'polite');
        polite.setAttribute('aria-atomic', 'true');
        polite.setAttribute('aria-relevant', 'additions text');
        polite.setAttribute('role', 'status');
        const assertive = document.createElement('div');
        assertive.id = LIVE_ASSERTIVE;
        assertive.setAttribute('aria-live', 'assertive');
        assertive.setAttribute('aria-atomic', 'true');
        assertive.setAttribute('aria-relevant', 'additions text');
        assertive.setAttribute('role', 'alert');
        live.append(polite, assertive);
        document.body.append(live);
    }
    return {
        polite: document.getElementById(LIVE_POLITE),
        assertive: document.getElementById(LIVE_ASSERTIVE),
    };
}

function tagKey(item) {
    const role = item.role;
    if (role === 'heading') return `heading${Math.min(6, Math.max(1, item.level || 2))}`;
    if (role === 'link') return 'link';
    if (role === 'textbox') return 'textbox';
    if (role === 'treeitem') return 'treeitem';
    return 'button';
}

function createNode(item) {
    const key = tagKey(item);
    let el;
    if (key === 'link') {
        el = document.createElement('a');
    } else if (key === 'textbox') {
        el = document.createElement('input');
        el.type = 'text';
        el.spellcheck = false;
        el.autocomplete = 'off';
        // Real text entry stays in the egui canvas; the mirror only reads the value aloud.
        // Enter moves focus into the canvas field (see `bindActivation`).
        el.addEventListener('beforeinput', event => event.preventDefault());
    } else if (key.startsWith('heading')) {
        el = document.createElement(`h${key.slice('heading'.length)}`);
    } else if (key === 'treeitem') {
        el = document.createElement('div');
    } else {
        el = document.createElement('button');
        el.type = 'button';
    }
    el.dataset.a11yId = item.id;
    return {el, key, item};
}

function setBoolAttr(el, name, value) {
    if (value === undefined || value === null) {
        if (el.hasAttribute(name)) el.removeAttribute(name);
    } else {
        const text = value ? 'true' : 'false';
        if (el.getAttribute(name) !== text) el.setAttribute(name, text);
    }
}

function applyItem(entry, item) {
    const el = entry.el;
    const role = item.role;
    const rect = item.rect || [0, 0, 0, 0];
    el.style.left = `${rect[0]}px`;
    el.style.top = `${rect[1]}px`;
    el.style.width = `${rect[2]}px`;
    el.style.height = `${rect[3]}px`;
    el.dataset.a11yRole = role;

    if (role === 'textbox') {
        const value = item.value ?? '';
        if (el.value !== value) el.value = value;
        const label = item.name || '';
        if (el.getAttribute('aria-label') !== label) el.setAttribute('aria-label', label);
    } else {
        const text = item.name || '';
        if (el.textContent !== text) el.textContent = text;
    }

    if (role === 'button' || role === 'link' || role === 'textbox' || role === 'heading') {
        if (el.hasAttribute('role')) el.removeAttribute('role');
    } else if (el.getAttribute('role') !== role) {
        el.setAttribute('role', role);
    }

    if (role === 'link') {
        if (item.href && !item.disabled) {
            if (el.getAttribute('href') !== item.href) el.setAttribute('href', item.href);
        } else if (el.hasAttribute('href')) {
            el.removeAttribute('href');
        }
    } else if (el.hasAttribute('href')) {
        el.removeAttribute('href');
    }

    const interactive = role !== 'heading';
    const tabbable = interactive && item.tabbable !== false && !item.disabled && !item.inert;
    const tabIndex = tabbable ? 0 : -1;
    if (el.tabIndex !== tabIndex) el.tabIndex = tabIndex;

    const disabled = Boolean(item.disabled);
    if (el.tagName === 'BUTTON' || el.tagName === 'INPUT') el.disabled = disabled;
    if (disabled) {
        if (el.getAttribute('aria-disabled') !== 'true') el.setAttribute('aria-disabled', 'true');
    } else if (el.hasAttribute('aria-disabled')) {
        el.removeAttribute('aria-disabled');
    }

    setBoolAttr(el, 'aria-selected', item.selected);
    setBoolAttr(el, 'aria-checked', item.checked);
    setBoolAttr(el, 'aria-pressed', item.pressed);
    setBoolAttr(el, 'aria-expanded', item.expanded);
    if (role === 'heading' || role === 'treeitem') {
        const level = String(Math.min(6, Math.max(1, item.level || 2)));
        if (el.getAttribute('aria-level') !== level) el.setAttribute('aria-level', level);
    } else if (el.hasAttribute('aria-level')) {
        el.removeAttribute('aria-level');
    }
    for (const [attr, value] of [['aria-posinset', item.posinset], ['aria-setsize', item.setsize]]) {
        if (value === undefined || value === null) {
            if (el.hasAttribute(attr)) el.removeAttribute(attr);
        } else {
            const text = String(value);
            if (el.getAttribute(attr) !== text) el.setAttribute(attr, text);
        }
    }

    const focused = Boolean(item.focused);
    if (focused) el.setAttribute('data-a11y-focused', 'true');
    else if (el.hasAttribute('data-a11y-focused')) el.removeAttribute('data-a11y-focused');

    const inert = Boolean(item.inert);
    if (el.inert !== inert) el.inert = inert;
    if (inert) {
        if (el.getAttribute('aria-hidden') !== 'true') el.setAttribute('aria-hidden', 'true');
    } else if (el.hasAttribute('aria-hidden')) {
        el.removeAttribute('aria-hidden');
    }
}

export function installA11yMirror(options = {}) {
    if (installed) {
        if (typeof options.activate === 'function') installed.activate = options.activate;
        if (typeof options.treeKey === 'function') installed.treeKey = options.treeKey;
        if (typeof options.treeFocus === 'function') installed.treeFocus = options.treeFocus;
        return installed.api;
    }
    const params = new URLSearchParams(location.search);
    if (['0', 'false', 'no', 'off'].includes((params.get('a11y') || '').toLowerCase())) {
        return {stop() {}};
    }

    ensureStyle();
    const root = document.createElement('div');
    root.id = ROOT_ID;
    root.setAttribute('aria-hidden', 'false');
    root.style.pointerEvents = 'none';
    document.body.append(root);
    const live = ensureLiveRegions();

    const canvas = document.getElementById('rustwarp-canvas');
    const previousCanvasTabIndex = canvas?.getAttribute('tabindex');
    // The canvas is a drawing surface, not a control; Tab should walk the mirror controls.
    // eframe sets tabindex=0 again when the runner starts or restarts, so keep it at -1.
    let canvasObserver = null;
    let bodyObserver = null;
    if (canvas) {
        canvas.setAttribute('tabindex', '-1');
        const excludeTextAgent = () => {
            const agent = canvas.nextElementSibling;
            if (agent && agent.tagName === 'INPUT' && agent.getAttribute('tabindex') !== '-1') {
                agent.setAttribute('tabindex', '-1');
            }
        };
        if (typeof MutationObserver === 'function') {
            canvasObserver = new MutationObserver(() => {
                if (canvas.getAttribute('tabindex') !== '-1') canvas.setAttribute('tabindex', '-1');
            });
            canvasObserver.observe(canvas, {attributes: true, attributeFilter: ['tabindex']});
            // eframe mounts its hidden IME text agent right after the canvas; it does not need
            // to be a Tab stop either.
            bodyObserver = new MutationObserver(excludeTextAgent);
            bodyObserver.observe(document.body, {childList: true});
            excludeTextAgent();
        }
    }

    // egui swallows Tab while the canvas itself has focus (after any click on it), which would trap
    // keyboard users there. Let the browser move focus instead. Text fields focus eframe's text
    // agent, not the canvas, so Tab between block inputs still reaches egui.
    const releaseTab = event => {
        if (event.key !== 'Tab' || event.ctrlKey || event.metaKey || event.altKey) return;
        if (canvas && document.activeElement === canvas) event.stopImmediatePropagation();
    };
    window.addEventListener('keydown', releaseTab, {capture: true});

    const nodes = new Map();
    const queue = [];
    let scheduled = false;
    let lastModal = null;
    let activateFn = typeof options.activate === 'function' ? options.activate : null;
    let treeKeyFn = typeof options.treeKey === 'function' ? options.treeKey : null;
    let treeFocusFn = typeof options.treeFocus === 'function' ? options.treeFocus : null;
    let tree = null;
    let treeLabel = '';

    function ensureTree(label) {
        if (!tree) {
            tree = document.createElement('div');
            tree.id = 'rustwarp-a11y-tree';
            tree.setAttribute('role', 'tree');
            tree.style.pointerEvents = 'none';
        }
        const text = typeof label === 'string' && label ? label : 'Blocks';
        if (tree.getAttribute('aria-label') !== text) tree.setAttribute('aria-label', text);
        if (tree.parentElement !== root) root.append(tree);
        return tree;
    }

    const debug = {
        syncs: 0,
        applies: 0,
        patches: 0,
        mutations: 0,
        lastPatch: null,
        lastSyncAt: 0,
        live: {polite: [], assertive: []},
        nodes() {
            return Array.from(nodes.values(), entry => ({
                id: entry.item?.id,
                role: entry.item?.role,
                name: entry.item?.name,
                tag: entry.el.tagName.toLowerCase(),
                rect: entry.el.getBoundingClientRect().toJSON(),
                inert: Boolean(entry.el.inert),
            }));
        },
    };
    if (typeof MutationObserver === 'function') {
        new MutationObserver(records => {
            debug.mutations += records.length;
        }).observe(root, {childList: true, subtree: true, attributes: true, characterData: true});
    }

    const liveState = {
        polite: {pending: [], scheduled: false, seq: 0},
        assertive: {pending: [], scheduled: false, seq: 0},
    };
    function announce(text, assertive) {
        const trimmed = typeof text === 'string' ? text.trim() : '';
        if (!trimmed) return;
        const lane = assertive ? 'assertive' : 'polite';
        const el = live[lane];
        if (!el) return;
        const state = liveState[lane];
        state.pending.push(trimmed);
        debug.live[lane].push(trimmed);
        if (state.scheduled) return;
        state.scheduled = true;
        const seq = ++state.seq;
        el.textContent = '';
        requestAnimationFrame(() => {
            state.scheduled = false;
            if (state.seq !== seq) return;
            const items = state.pending.splice(0);
            if (items.length) el.textContent = items.join('. ');
        });
    }

    function activate(id) {
        const entry = nodes.get(id);
        if (!entry || !entry.item || entry.item.disabled || entry.item.inert) return;
        const fn = typeof activateFn === 'function' ? activateFn : installed?.activate;
        if (typeof fn !== 'function') return;
        try {
            fn(id);
        } catch (error) {
            console.error('[FastWarp] accessibility activation failed', error);
        }
    }

    function sendTreeKey(id, key) {
        const fn = typeof treeKeyFn === 'function' ? treeKeyFn : installed?.treeKey;
        if (typeof fn !== 'function') return;
        try {
            fn(id, key);
        } catch (error) {
            console.error('[FastWarp] accessibility tree key failed', error);
        }
    }

    function sendTreeFocus(id) {
        const fn = typeof treeFocusFn === 'function' ? treeFocusFn : installed?.treeFocus;
        if (typeof fn !== 'function') return;
        try {
            fn(id);
        } catch (error) {
            console.error('[FastWarp] accessibility tree focus failed', error);
        }
    }

    function bindActivation(entry) {
        const el = entry.el;
        const id = entry.item.id;
        el.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            activate(id);
        });
        el.addEventListener('keydown', event => {
            if (entry.item?.role === 'treeitem') {
                // Leave modifier shortcuts to the canvas path; Tab stays with the browser.
                if (event.ctrlKey || event.metaKey) {
                    if (!event.altKey && !event.isComposing) {
                        const key = (event.key || '').toLowerCase();
                        let shortcut = null;
                        if (key === 'z') shortcut = event.shiftKey ? 'redo' : 'undo';
                        else if (key === 'y' && !event.shiftKey) shortcut = 'redo';
                        else if (key === 'c' && !event.shiftKey) shortcut = 'copy';
                        else if (key === 'x' && !event.shiftKey) shortcut = 'cut';
                        else if (key === 'v' && !event.shiftKey) shortcut = 'paste';
                        if (shortcut) {
                            event.preventDefault();
                            event.stopPropagation();
                            if (!event.repeat) {
                                // Tell the editor which item owns the shortcut so it can return
                                // focus to the same, new, or surviving item afterwards, then run
                                // the existing canvas shortcut path through eframe's canvas keydown.
                                sendTreeKey(id, 'shortcut');
                                canvas?.focus({preventScroll: true});
                                if (canvas) {
                                    canvas.dispatchEvent(new KeyboardEvent('keydown', {
                                        key: event.key,
                                        code: event.code,
                                        keyCode: event.keyCode,
                                        which: event.which,
                                        ctrlKey: event.ctrlKey,
                                        metaKey: event.metaKey,
                                        shiftKey: event.shiftKey,
                                        altKey: event.altKey,
                                        repeat: event.repeat,
                                        bubbles: false,
                                        cancelable: true,
                                    }));
                                }
                            }
                            return;
                        }
                    }
                    return;
                }
                if (event.altKey || event.isComposing) return;
                const key = event.key;
                let action = null;
                if (key === 'Enter') action = 'edit';
                else if (key === 'ArrowDown') action = 'next';
                else if (key === 'ArrowUp') action = 'prev';
                else if (key === 'ArrowRight') action = 'child';
                else if (key === 'ArrowLeft') action = 'parent';
                else if (key === 'Home') action = 'first';
                else if (key === 'End') action = 'last';
                else if (key === 'Delete' || key === 'Backspace') action = 'delete';
                if (action) {
                    event.preventDefault();
                    event.stopPropagation();
                    const repeatable = action !== 'edit' && action !== 'delete';
                    if (!event.repeat || repeatable) sendTreeKey(id, action);
                    if (action === 'edit' && !event.repeat) {
                        // eframe only hands focus to its text agent while its canvas is focused.
                        // The editor moves focus back to this item when the block has no field.
                        canvas?.focus({preventScroll: true});
                    }
                    return;
                }
                if (key === ' ' || key === 'Spacebar') {
                    event.preventDefault();
                    event.stopPropagation();
                    if (!event.repeat) activate(id);
                }
                return;
            }
            if (event.key !== 'Enter' && event.key !== ' ' && event.key !== 'Spacebar') return;
            if (entry.item.role === 'textbox' && event.key !== 'Enter') return;
            event.preventDefault();
            event.stopPropagation();
            if (!event.repeat) activate(id);
        });
        el.addEventListener('keyup', event => {
            if (event.key === ' ' || event.key === 'Spacebar' || event.key === 'Enter') {
                event.preventDefault();
            }
        });
        el.addEventListener('focus', () => {
            if (entry.item?.role === 'treeitem') sendTreeFocus(id);
        });
    }

    function firstFocusable() {
        for (const el of root.querySelectorAll('[data-a11y-id]')) {
            const entry = nodes.get(el.dataset.a11yId);
            if (!entry || !entry.item) continue;
            if (el.tabIndex >= 0 && !el.disabled && !el.inert && !entry.item.inert && !entry.item.disabled) {
                return el;
            }
        }
        return null;
    }

    function applyPatch(patch) {
        if (!patch || typeof patch !== 'object') return;
        const activeBefore = document.activeElement;
        const activeInRoot = Boolean(activeBefore && root.contains(activeBefore));
        let activeId = null;
        if (activeInRoot) {
            for (const entry of nodes.values()) {
                if (entry.el === activeBefore) {
                    activeId = entry.item.id;
                    break;
                }
            }
        }

        let changed = false;
        if (Array.isArray(patch.remove)) {
            for (const id of patch.remove) {
                const entry = nodes.get(id);
                if (!entry) continue;
                entry.el.remove();
                nodes.delete(id);
                changed = true;
            }
        }
        if (Array.isArray(patch.upsert)) {
            for (const item of patch.upsert) {
                const parent = item.role === 'treeitem'
                    ? ensureTree(typeof patch.tree === 'string' && patch.tree ? patch.tree : treeLabel)
                    : root;
                let entry = nodes.get(item.id);
                if (entry && entry.key !== tagKey(item)) {
                    const focused = document.activeElement === entry.el;
                    const replacement = createNode(item);
                    entry.el.replaceWith(replacement.el);
                    entry = replacement;
                    nodes.set(item.id, entry);
                    bindActivation(entry);
                    if (focused) replacement.el.focus({preventScroll: true});
                    changed = true;
                } else if (!entry) {
                    entry = createNode(item);
                    nodes.set(item.id, entry);
                    bindActivation(entry);
                    changed = true;
                }
                if (entry.el.parentElement !== parent) parent.append(entry.el);
                entry.item = item;
                applyItem(entry, item);
                changed = true;
            }
        }
        if (typeof patch.tree === 'string' && patch.tree && patch.tree !== treeLabel) {
            treeLabel = patch.tree;
            changed = true;
        } else if (patch.tree === null) {
            treeLabel = '';
        }
        if (tree && treeLabel) ensureTree(treeLabel);
        if (Array.isArray(patch.order)) {
            const keep = new Set(patch.order);
            for (const [id, entry] of Array.from(nodes.entries())) {
                if (!keep.has(id)) {
                    entry.el.remove();
                    nodes.delete(id);
                    changed = true;
                }
            }
            if (tree && root.lastElementChild !== tree) root.append(tree);
            let cursor = root.firstElementChild;
            const skipTree = () => {
                if (tree && cursor === tree) cursor = cursor.nextElementSibling;
            };
            skipTree();
            let treeCursor = tree ? tree.firstElementChild : null;
            for (const id of patch.order) {
                const entry = nodes.get(id);
                if (!entry) continue;
                const el = entry.el;
                if (entry.item?.role === 'treeitem') {
                    if (!tree) continue;
                    if (el === treeCursor) treeCursor = treeCursor.nextElementSibling;
                    else tree.insertBefore(el, treeCursor);
                } else if (el === cursor) {
                    cursor = cursor.nextElementSibling;
                    skipTree();
                } else {
                    root.insertBefore(el, cursor);
                }
            }
            if (tree && root.lastElementChild !== tree) root.append(tree);
        }
        if (patch.modal !== undefined && patch.modal !== lastModal) {
            lastModal = patch.modal;
            if (typeof patch.modal === 'string' && patch.modal) {
                root.setAttribute('role', 'dialog');
                root.setAttribute('aria-modal', 'true');
                root.setAttribute('aria-label', patch.modal);
            } else {
                root.removeAttribute('role');
                root.removeAttribute('aria-modal');
                root.removeAttribute('aria-label');
            }
            changed = true;
        }
        if (tree && tree.children.length === 0) {
            tree.remove();
            tree = null;
            changed = true;
        }
        if (tree) {
            // The tree container is inert while every tree item is inert (modal open).
            const hasActive = Array.from(tree.children).some(child => !child.inert);
            const inert = !hasActive;
            if (tree.inert !== inert) {
                tree.inert = inert;
                changed = true;
            }
            if (inert) {
                if (tree.getAttribute('aria-hidden') !== 'true') tree.setAttribute('aria-hidden', 'true');
            } else if (tree.hasAttribute('aria-hidden')) {
                tree.removeAttribute('aria-hidden');
            }
        }
        const requestedFocus = typeof patch.focus === 'string' ? nodes.get(patch.focus)?.el : null;
        if (!changed && !requestedFocus) return;
        if (requestedFocus && !requestedFocus.inert && requestedFocus.tabIndex >= 0) {
            if (document.activeElement !== requestedFocus) requestedFocus.focus({preventScroll: true});
            return;
        }
        if (activeInRoot) {
            const replacement = activeId ? nodes.get(activeId)?.el : null;
            if (replacement && !replacement.inert && replacement.tabIndex >= 0) {
                if (document.activeElement !== replacement) replacement.focus({preventScroll: true});
            } else if (!document.contains(activeBefore) || activeBefore.inert) {
                const target = firstFocusable();
                if (target && target !== document.activeElement) target.focus({preventScroll: true});
            }
        }
    }

    function flushQueue() {
        scheduled = false;
        while (queue.length) {
            const patch = queue.shift();
            applyPatch(patch);
            debug.applies++;
            debug.patches++;
        }
    }

    function sync(json) {
        debug.syncs++;
        debug.lastSyncAt = performance.now();
        let patch;
        try {
            patch = JSON.parse(json);
        } catch {
            return;
        }
        debug.lastPatch = patch;
        queue.push(patch);
        if (!scheduled) {
            scheduled = true;
            requestAnimationFrame(flushQueue);
        }
    }

    window.__rustwarpA11ySync = sync;
    window.__rustwarpA11yAnnounce = announce;
    window.__rustwarpA11yDebug = debug;

    const stop = () => {
        for (const entry of nodes.values()) entry.el.remove();
        nodes.clear();
        if (tree) {
            tree.remove();
            tree = null;
        }
        queue.length = 0;
        root.remove();
        window.removeEventListener('keydown', releaseTab, {capture: true});
        canvasObserver?.disconnect();
        bodyObserver?.disconnect();
        document.getElementById(LIVE_ID)?.remove();
        document.getElementById(STYLE_ID)?.remove();
        if (canvas) {
            if (previousCanvasTabIndex === null || previousCanvasTabIndex === undefined) {
                canvas.removeAttribute('tabindex');
            } else {
                canvas.setAttribute('tabindex', previousCanvasTabIndex);
            }
        }
        delete window.__rustwarpA11ySync;
        delete window.__rustwarpA11yAnnounce;
        delete window.__rustwarpA11yDebug;
        installed = null;
    };

    const api = {
        sync,
        announce,
        stop,
        debug,
        setActivate(fn) {
            activateFn = fn;
        },
    };
    installed = {
        api,
        activate: activateFn,
        treeKey: treeKeyFn,
        treeFocus: treeFocusFn,
        debug,
    };
    return api;
}
