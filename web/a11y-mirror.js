// DOM accessibility mirror for the single-canvas FastWarp UI.
//
// FastWarp draws its whole editor on one WebGL canvas, so a screen reader and the Tab key see
// only that canvas. `rw-theme::a11y` lets widgets register (stable id, role, name, state, rect)
// while they draw; `rw-app` sends only changed items here. This module keeps real, visually
// transparent buttons / links / tabs / inputs / headings over the canvas from that list. Pointer
// events stay on the canvas (`pointer-events: none`); activation, grid arrows, slider changes and
// Escape are sent back to Rust, which replays them on the drawn widget.
//
// The design (live regions, keyed patch mirror, deferred scroll updates) follows the approach
// of anomalyco/rune's web accessibility bridge, MIT licensed:
//   https://github.com/anomalyco/rune/blob/d2a013388cea7e5d9e11986ecf7d385a30f89bba/crates/rune/src/platform/web/bridge.js
// This file is an independent, much smaller implementation.

import {isGridKey, moveInGroup, nextSliderValue} from './a11y-nav.mjs';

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
    #${ROOT_ID} > [role="tree"] > [data-a11y-role="treeitem"]:focus { outline: 3px solid Highlight; outline-offset: 2px; }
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
    if (role === 'textbox' || role === 'searchbox') return 'textbox';
    if (role === 'slider') return 'slider';
    if (role === 'alert') return 'alert';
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
        el.type = item.role === 'searchbox' ? 'search' : 'text';
        el.spellcheck = false;
        el.autocomplete = 'off';
        // Real text entry stays in the egui canvas; the mirror only reads the value aloud.
        // Enter moves focus into the canvas field (see `bindActivation`).
        el.addEventListener('beforeinput', event => event.preventDefault());
    } else if (key === 'slider' || key === 'alert' || key === 'treeitem') {
        el = document.createElement('div');
    } else if (key.startsWith('heading')) {
        el = document.createElement(`h${key.slice('heading'.length)}`);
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

function setNumberAttr(el, name, value) {
    if (value === undefined || value === null || !Number.isFinite(Number(value))) {
        if (el.hasAttribute(name)) el.removeAttribute(name);
    } else {
        const text = String(value);
        if (el.getAttribute(name) !== text) el.setAttribute(name, text);
    }
}

const IMPLICIT_ROLES = new Set(['button', 'link', 'textbox', 'heading', 'alert']);

function applyItem(entry, item) {
    const el = entry.el;
    const role = item.role;
    const rect = item.rect || [0, 0, 0, 0];
    el.style.left = `${rect[0]}px`;
    el.style.top = `${rect[1]}px`;
    el.style.width = `${rect[2]}px`;
    el.style.height = `${rect[3]}px`;
    el.dataset.a11yRole = role;
    if (item.group === undefined || item.group === null) delete el.dataset.a11yGroup;
    else el.dataset.a11yGroup = String(item.group);

    if (role === 'textbox' || role === 'searchbox') {
        const value = item.value ?? '';
        if (el.value !== value) el.value = value;
        const label = item.name || '';
        if (el.getAttribute('aria-label') !== label) el.setAttribute('aria-label', label);
    } else {
        const text = item.name || '';
        if (el.textContent !== text) el.textContent = text;
    }

    if (IMPLICIT_ROLES.has(role)) {
        if (el.hasAttribute('role')) el.removeAttribute('role');
    } else if (role !== 'searchbox' && el.getAttribute('role') !== role) {
        el.setAttribute('role', role);
    }
    if (role === 'searchbox' && el.getAttribute('role') !== 'searchbox') {
        el.setAttribute('role', 'searchbox');
    }
    if (role === 'alert' && el.getAttribute('role') !== 'alert') {
        el.setAttribute('role', 'alert');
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
    const tabIndex = String(tabbable ? 0 : -1);
    // Write the attribute explicitly: a div's default tabIndex is already -1, so assigning the
    // property would skip creating tabindex="-1" and programmatic focus (roving hints) would fail.
    if (el.getAttribute('tabindex') !== tabIndex) el.setAttribute('tabindex', tabIndex);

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
    if (role === 'slider') {
        setNumberAttr(el, 'aria-valuemin', item.min);
        setNumberAttr(el, 'aria-valuemax', item.max);
        setNumberAttr(el, 'aria-valuenow', item.now);
        if (item.value !== undefined && item.value !== null) {
            if (el.getAttribute('aria-valuetext') !== item.value) el.setAttribute('aria-valuetext', item.value);
        } else if (el.hasAttribute('aria-valuetext')) {
            el.removeAttribute('aria-valuetext');
        }
        const orientation = item.vertical ? 'vertical' : 'horizontal';
        if (el.getAttribute('aria-orientation') !== orientation) el.setAttribute('aria-orientation', orientation);
    } else if (el.hasAttribute('aria-valuenow')) {
        for (const name of ['aria-valuemin', 'aria-valuemax', 'aria-valuenow', 'aria-valuetext', 'aria-orientation']) {
            el.removeAttribute(name);
        }
    }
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
    root.tabIndex = -1;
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

    let lastActivated = null;

    // egui swallows Tab while the canvas itself has focus (after any click on it), which would trap
    // keyboard users there. Let the browser move focus instead. Text fields focus eframe's text
    // agent, not the canvas, so Tab between block inputs still reaches egui.
    const releaseTab = event => {
        if (event.key !== 'Tab' || event.ctrlKey || event.metaKey || event.altKey) return;
        if (canvas && document.activeElement === canvas) event.stopImmediatePropagation();
    };
    window.addEventListener('keydown', releaseTab, {capture: true});

    // A real pointer press means the dialog was opened by mouse, not by a mirror control: forget
    // the last mirror activation so focus is not given back to a stale control later.
    const clearActivationOnPointer = () => {
        lastActivated = null;
    };
    canvas?.addEventListener('pointerdown', clearActivationOnPointer, {capture: true});

    const nodes = new Map();
    const queue = [];
    let scheduled = false;
    let lastModal = null;
    let lastModalDepth = 0;
    /** Openers saved when a modal layer opened, so closing restores focus. */
    const modalStack = [];
    let activateFn = typeof options.activate === 'function' ? options.activate : null;
    let treeKeyFn = typeof options.treeKey === 'function' ? options.treeKey : null;
    let treeFocusFn = typeof options.treeFocus === 'function' ? options.treeFocus : null;
    let tree = null;
    let treeLabel = '';
    const callbacks = {
        key: typeof options.key === 'function' ? options.key : null,
        slider: typeof options.slider === 'function' ? options.slider : null,
        dismiss: typeof options.dismiss === 'function' ? options.dismiss : null,
    };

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

    const debug = {
        syncs: 0,
        applies: 0,
        patches: 0,
        mutations: 0,
        lastPatch: null,
        lastSyncAt: 0,
        live: {polite: [], assertive: []},
        nodes() {
            const list = [];
            for (const entry of nodes.values()) {
                if (!entry || !entry.el || !entry.item) continue;
                list.push({
                    id: entry.item.id,
                    role: entry.item.role,
                    name: entry.item.name,
                    tag: entry.el.tagName.toLowerCase(),
                    rect: entry.el.getBoundingClientRect().toJSON(),
                    inert: Boolean(entry.el.inert),
                });
            }
            return list;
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

    function entryFor(el) {
        if (!el || !el.dataset) return null;
        const entry = nodes.get(el.dataset.a11yId);
        return entry && entry.el === el ? entry : null;
    }

    /** eframe's hidden IME input (inserted right after the canvas) that receives typed text. */
    function eframeTextAgent() {
        const el = canvas ? canvas.nextElementSibling : null;
        return el && el.tagName === 'INPUT' ? el : null;
    }

    function isEframeTextAgent(el) {
        return Boolean(el && el === eframeTextAgent());
    }

    /** Hand DOM focus to eframe's text agent so an egui text field can receive keystrokes. */
    function focusEframeTextAgent() {
        const agent = eframeTextAgent();
        if (agent) return focusEl(agent);
        if (canvas) return focusEl(canvas);
        return false;
    }

    function activate(id) {
        lastActivated = {id, at: performance.now()};
        const entry = nodes.get(id);
        if (!entry || !entry.item || !entry.el) return;
        if (entry.item.disabled || entry.item.inert || entry.el.inert || entry.el.disabled) return;
        const fn = typeof activateFn === 'function' ? activateFn : installed?.activate;
        if (typeof fn !== 'function') return;
        try {
            fn(id);
        } catch (error) {
            console.error('[FastWarp] accessibility activation failed', error);
        }
    }

    function canFocus(el) {
        if (!el || !document.contains(el) || el === root) return Boolean(el && el === root);
        const entry = entryFor(el);
        if (!entry || !entry.item || !entry.el) return false;
        if (el.inert || el.disabled || entry.item.inert || entry.item.disabled) return false;
        if (tree && tree.inert && tree.contains(el)) return false;
        return el.tabIndex >= 0;
    }

    function tabbables() {
        const list = [];
        for (const el of root.querySelectorAll('[data-a11y-id]')) {
            if (canFocus(el) && el !== root) list.push(el);
        }
        return list;
    }

    function firstFocusable() {
        return tabbables()[0] ?? null;
    }

    function focusEl(el, preventScroll = true) {
        if (!el) return false;
        try {
            el.focus({preventScroll});
        } catch {
            el.focus();
        }
        return true;
    }

    function focusInitial(preferred) {
        if (preferred && canFocus(preferred)) return focusEl(preferred);
        const first = firstFocusable();
        if (first) return focusEl(first);
        // No control inside the dialog: focus the dialog root itself so its name is announced.
        return focusEl(root);
    }

    function groupMembers(entry) {
        const item = entry.item;
        const role = item.role;
        const ids = [];
        for (const el of root.querySelectorAll('[data-a11y-id]')) {
            const other = entryFor(el);
            if (!other || !other.item) continue;
            if (other.item.inert || other.el.inert || other.item.disabled) continue;
            if (other.item.role !== role) continue;
            if (role === 'radio' && (other.item.group ?? null) !== (item.group ?? null)) continue;
            ids.push(other.item.id);
        }
        return ids;
    }

    function onControlKeyDown(event, entry) {
        if (!entry || !entry.item || !entry.el) return;
        const item = entry.item;
        const key = event.key;
        if (key === 'Enter' || key === ' ' || key === 'Spacebar') return;
        if (event.ctrlKey || event.metaKey || event.altKey) return;
        if (item.role === 'tab' || item.role === 'radio') {
            if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(key)) return;
            const ids = groupMembers(entry);
            const next = moveInGroup(ids, item.id, key);
            if (!next) return;
            event.preventDefault();
            event.stopPropagation();
            if (next === item.id) return;
            const target = nodes.get(next);
            if (!target || !target.el) return;
            focusEl(target.el);
            activate(next);
            return;
        }
        if (item.role === 'slider') return;
        if (isGridKey(key) && typeof callbacks.key === 'function') {
            event.preventDefault();
            event.stopPropagation();
            try {
                callbacks.key(item.id, key, event.shiftKey, event.ctrlKey || event.metaKey);
            } catch (error) {
                console.error('[FastWarp] accessibility key failed', error);
            }
        }
    }

    function onSliderKeyDown(event, entry) {
        const item = entry?.item;
        if (!item) return;
        const next = nextSliderValue(item, event.key, event.shiftKey);
        if (next === null) return;
        event.preventDefault();
        event.stopPropagation();
        item.now = next;
        entry.el.setAttribute('aria-valuenow', String(next));
        if (typeof callbacks.slider === 'function') {
            try {
                callbacks.slider(item.id, next);
            } catch (error) {
                console.error('[FastWarp] accessibility slider failed', error);
            }
        }
    }

    function bindActivation(entry) {
        const el = entry.el;
        el.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            if (entry.item) activate(entry.item.id);
        });
        el.addEventListener('keydown', event => {
            const item = entry.item;
            if (!item) return;
            if (item.role === 'treeitem') {
                // Modifier shortcuts run through the canvas path (eframe listens for keydown on
                // the canvas); Rust returns focus to the same, new, or surviving tree item.
                if (event.ctrlKey || event.metaKey) {
                    if (!event.altKey && !event.isComposing) {
                        const modKey = (event.key || '').toLowerCase();
                        let shortcut = null;
                        if (modKey === 'z') shortcut = event.shiftKey ? 'redo' : 'undo';
                        else if (modKey === 'y' && !event.shiftKey) shortcut = 'redo';
                        else if (modKey === 'c' && !event.shiftKey) shortcut = 'copy';
                        else if (modKey === 'x' && !event.shiftKey) shortcut = 'cut';
                        else if (modKey === 'v' && !event.shiftKey) shortcut = 'paste';
                        if (shortcut) {
                            event.preventDefault();
                            event.stopPropagation();
                            if (!event.repeat) {
                                sendTreeKey(item.id, 'shortcut');
                                if (canvas) {
                                    focusEl(canvas);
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
                    if (!event.repeat || repeatable) sendTreeKey(item.id, action);
                    if (action === 'edit' && !event.repeat && canvas) {
                        // eframe hands the keyboard to its text agent only while its canvas is
                        // focused; the editor returns focus here if the block has no field.
                        focusEl(canvas);
                    }
                    return;
                }
                if (key === ' ' || key === 'Spacebar') {
                    event.preventDefault();
                    event.stopPropagation();
                    if (!event.repeat) activate(item.id);
                }
                return;
            }
            if (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') {
                if (item.role === 'textbox' || item.role === 'searchbox') {
                    if (event.key !== 'Enter') return;
                    // Enter hands typing to the egui field. Focus the canvas first so eframe sees
                    // the app has focus and moves the keyboard into its text agent after the click.
                    if (canvas) focusEl(canvas);
                }
                if (item.role === 'slider') return;
                event.preventDefault();
                event.stopPropagation();
                if (!event.repeat) activate(item.id);
                return;
            }
            if (item.role === 'slider') {
                onSliderKeyDown(event, entry);
            } else {
                onControlKeyDown(event, entry);
            }
        });
        el.addEventListener('keyup', event => {
            const item = entry.item;
            if (!item) return;
            if (event.key === ' ' || event.key === 'Spacebar' || event.key === 'Enter') {
                if (item.role === 'slider') return;
                if ((item.role === 'textbox' || item.role === 'searchbox') && event.key !== 'Enter') return;
                event.preventDefault();
            }
        });
        el.addEventListener('focus', () => {
            if (entry.item?.role === 'treeitem') sendTreeFocus(entry.item.id);
        });
    }

    // Escape on any focused mirror control is forwarded to the canvas as a key press, so the
    // modal's own Escape handling (close, cancel, close a dropdown first) runs unchanged.
    const onRootKeyDown = event => {
        if (event.key !== 'Escape' || event.ctrlKey || event.metaKey || event.altKey) return;
        if (!root.contains(event.target)) return;
        event.preventDefault();
        event.stopPropagation();
        if (typeof callbacks.dismiss === 'function') {
            try {
                callbacks.dismiss();
            } catch (error) {
                console.error('[FastWarp] accessibility dismiss failed', error);
            }
        }
    };
    root.addEventListener('keydown', onRootKeyDown, true);

    // Focus trap: while a modal is open Tab cycles through the controls of that modal only and
    // can never reach the inert background or the page around the canvas.
    const onDocumentKeyDown = event => {
        if (event.key !== 'Tab' || event.ctrlKey || event.metaKey || event.altKey) return;
        if (lastModalDepth <= 0) return;
        const list = tabbables();
        const active = document.activeElement;
        if (!list.length) {
            event.preventDefault();
            focusEl(root);
            return;
        }
        const activeInRoot = Boolean(active && root.contains(active));
        // While a canvas text field (eframe's text agent) is being edited, Tab belongs to egui.
        if (!activeInRoot && active !== document.body && active !== document.documentElement && active !== canvas) {
            return;
        }
        const first = list[0];
        const last = list[list.length - 1];
        if (event.shiftKey) {
            if (active === first || !list.includes(active)) {
                event.preventDefault();
                focusEl(last);
            }
        } else if (active === last || !list.includes(active)) {
            event.preventDefault();
            focusEl(first);
        }
    };
    document.addEventListener('keydown', onDocumentKeyDown, true);

    function applyPatch(patch) {
        if (!patch || typeof patch !== 'object') return;
        const activeBefore = document.activeElement;
        const activeInRoot = Boolean(activeBefore && root.contains(activeBefore));
        let activeId = null;
        if (activeInRoot) {
            const entry = entryFor(activeBefore);
            if (entry && entry.item) activeId = entry.item.id;
        }

        if (Array.isArray(patch.remove)) {
            for (const id of patch.remove) {
                const entry = nodes.get(id);
                if (!entry || !entry.el) continue;
                entry.el.remove();
                nodes.delete(id);
            }
        }
        if (Array.isArray(patch.upsert)) {
            for (const item of patch.upsert) {
                if (!item || typeof item.id !== 'string') continue;
                const parent = item.role === 'treeitem'
                    ? ensureTree(typeof patch.tree === 'string' && patch.tree ? patch.tree : treeLabel)
                    : root;
                let entry = nodes.get(item.id);
                if (entry && (!entry.el || entry.key !== tagKey(item))) {
                    const focused = document.activeElement === entry.el;
                    const replacement = createNode(item);
                    if (entry.el) entry.el.replaceWith(replacement.el);
                    else parent.append(replacement.el);
                    entry = replacement;
                    nodes.set(item.id, entry);
                    bindActivation(entry);
                    if (entry.el.parentElement !== parent) parent.append(entry.el);
                    if (focused) focusEl(replacement.el);
                } else if (!entry) {
                    entry = createNode(item);
                    nodes.set(item.id, entry);
                    bindActivation(entry);
                    parent.append(entry.el);
                } else if (entry.el.parentElement !== parent) {
                    parent.append(entry.el);
                }
                entry.item = item;
                applyItem(entry, item);
            }
        }
        if (typeof patch.tree === 'string' && patch.tree && patch.tree !== treeLabel) {
            treeLabel = patch.tree;
            if (tree) ensureTree(treeLabel);
        } else if (patch.tree === null) {
            treeLabel = '';
        }
        if (tree && treeLabel) ensureTree(treeLabel);
        if (Array.isArray(patch.order)) {
            const keep = new Set(patch.order);
            for (const [id, entry] of Array.from(nodes.entries())) {
                if (!keep.has(id)) {
                    entry.el?.remove();
                    nodes.delete(id);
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
                if (!entry || !entry.el) continue;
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
        if (tree && tree.children.length === 0) {
            tree.remove();
            tree = null;
        }
        if (tree) {
            // The tree container is inert while every tree item is inert (modal open).
            const hasActive = Array.from(tree.children).some(child => !child.inert);
            const inert = !hasActive;
            if (tree.inert !== inert) tree.inert = inert;
            if (inert) {
                if (tree.getAttribute('aria-hidden') !== 'true') tree.setAttribute('aria-hidden', 'true');
            } else if (tree.hasAttribute('aria-hidden')) {
                tree.removeAttribute('aria-hidden');
            }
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
        }

        const depth = Number.isInteger(patch.modalDepth) ? Math.max(0, patch.modalDepth) : lastModalDepth;
        const hintEntry = typeof patch.focus === 'string' ? nodes.get(patch.focus) : null;
        const hint = hintEntry && hintEntry.el ? hintEntry.el : null;

        if (depth > lastModalDepth) {
            // A modal (or a stacked modal) opened. Remember where focus was so it can be restored.
            // Both the element and its id are kept: a fullscreen modal skips drawing the covered
            // editor, so the opener's DOM node is removed and recreated with the same id on close.
            let opener = activeInRoot && activeBefore && activeBefore !== root ? activeBefore : null;
            let openerId = opener ? activeId : null;
            if (!opener && lastActivated && performance.now() - lastActivated.at < 1000) {
                // eframe's text agent may already have taken DOM focus for the dialog's
                // autofocused field. Remember the mirror control that opened the dialog.
                const previous = nodes.get(lastActivated.id);
                if (previous && previous.el && document.contains(previous.el)) {
                    opener = previous.el;
                    openerId = lastActivated.id;
                }
            }
            const openedFromMirror = openerId !== null;
            for (let level = lastModalDepth; level < depth; level++) {
                modalStack.push({el: opener, id: openerId});
                opener = null;
                openerId = null;
            }
            lastModalDepth = depth;
            if (patch.textFocus) {
                // The dialog autofocused an egui text field (prompt, variable, username, ...).
                // Give the keyboard to eframe's text agent instead of a mirror button, whether
                // the dialog was opened by keyboard or by pointer, so typing works immediately.
                focusEframeTextAgent();
            } else if (openedFromMirror) {
                // Keyboard-opened dialogs without a text field start focus on their first control.
                // Pointer-opened dialogs leave DOM focus on the canvas.
                focusInitial(hint);
            }
            return;
        }
        if (depth < lastModalDepth) {
            let opener = null;
            let openerId = null;
            while (modalStack.length > depth) {
                const saved = modalStack.pop();
                if (saved) {
                    if (saved.el) opener = saved.el;
                    if (saved.id) openerId = saved.id;
                }
            }
            lastModalDepth = depth;
            const savedNode = opener && document.contains(opener) && canFocus(opener)
                ? opener
                : (openerId && nodes.has(openerId) ? nodes.get(openerId).el : null);
            if (hint && canFocus(hint)) {
                focusEl(hint);
            } else if (savedNode && canFocus(savedNode)) {
                focusEl(savedNode);
            } else if (depth > 0 && (opener || openerId)) {
                focusInitial(null);
            } else if (opener || openerId) {
                // The opener itself is gone (for example a dropdown entry that closed with its
                // menu). Land on the first live control.
                const fallback = firstFocusable();
                if (fallback) focusEl(fallback);
                else if (canvas) focusEl(canvas);
            } else if (activeInRoot && activeBefore && (!document.contains(activeBefore) || activeBefore.inert || activeBefore.disabled)) {
                // Opened by pointer: there is no opener in the mirror; hand keyboard control back
                // to the editor canvas instead of leaving focus on a removed dialog button.
                if (canvas) focusEl(canvas);
            }
            return;
        }

        if (hint) {
            if (canFocus(hint)) focusEl(hint);
            return;
        }
        if (activeInRoot) {
            const replacement = activeId ? nodes.get(activeId) : null;
            if (replacement && replacement.el && canFocus(replacement.el)) {
                if (document.activeElement !== replacement.el) focusEl(replacement.el);
            } else if (!document.contains(activeBefore) || activeBefore.inert || activeBefore.disabled || activeBefore.tabIndex < 0) {
                if (depth > 0) {
                    focusInitial(null);
                } else if (!document.contains(activeBefore)) {
                    // The focused control disappeared (filtered out, list shrank). Keep focus
                    // inside the mirror when anything focusable remains instead of dropping it
                    // on <body>; otherwise return to the canvas.
                    const fallback = firstFocusable();
                    if (fallback && fallback !== document.activeElement) focusEl(fallback);
                    else if (canvas) focusEl(canvas);
                }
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
        for (const entry of nodes.values()) entry.el?.remove();
        nodes.clear();
        if (tree) {
            tree.remove();
            tree = null;
        }
        queue.length = 0;
        modalStack.length = 0;
        root.removeEventListener('keydown', onRootKeyDown, true);
        document.removeEventListener('keydown', onDocumentKeyDown, true);
        root.remove();
        window.removeEventListener('keydown', releaseTab, {capture: true});
        canvas?.removeEventListener('pointerdown', clearActivationOnPointer, {capture: true});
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
