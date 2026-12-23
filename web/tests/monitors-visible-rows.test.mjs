// SPDX-License-Identifier: GPL-3.0-only
//
// Unit tests for web/monitors.js + web/monitor-list.js with a tiny dependency-free DOM:
// - A 200,000-item list monitor only reads and materializes the visible row window.
// - Repeated updates with unchanged labels/values do not rewrite DOM text or re-resolve opcodes.
// - list monitor import stays loadable without papaparse installed (lazy import).
//
// Run with: node --test web/tests/monitors-visible-rows.test.mjs
import assert from 'node:assert/strict';
import {after, before, describe, it} from 'node:test';

import {connectMonitors} from '../monitors.js';

class FakeClassList {
    constructor() {
        this.set = new Set();
    }
    add(...names) {
        for (const name of names) this.set.add(name);
    }
    remove(...names) {
        for (const name of names) this.set.delete(name);
    }
    toggle(name, force) {
        const next = force === undefined ? !this.set.has(name) : Boolean(force);
        if (next) this.set.add(name);
        else this.set.delete(name);
        return next;
    }
    contains(name) {
        return this.set.has(name);
    }
}

class FakeElement {
    constructor(tagName) {
        this.tagName = String(tagName).toUpperCase();
        this.children = [];
        this.parentNode = null;
        this.dataset = {};
        this.classList = new FakeClassList();
        this.listeners = new Map();
        this.attributes = new Map();
        this.hidden = false;
        this.scrollTop = 0;
        this.styleVars = {};
        this.style = {
            setProperty: (name, value) => {
                this.styleVars[name] = value;
            },
        };
        this._textContent = '';
        this.textWrites = 0;
        this.widthWrites = 0;
        this.heightWrites = 0;
        let width = '';
        let height = '';
        Object.defineProperty(this.style, 'width', {
            get: () => width,
            set: value => {
                width = String(value);
                this.widthWrites++;
            },
        });
        Object.defineProperty(this.style, 'height', {
            get: () => height,
            set: value => {
                height = String(value);
                this.heightWrites++;
            },
        });
        Object.defineProperty(this.style, 'left', {
            writable: true,
            value: '',
        });
        Object.defineProperty(this.style, 'top', {
            writable: true,
            value: '',
        });
    }
    set textContent(value) {
        this._textContent = String(value);
        this.textWrites++;
    }
    get textContent() {
        return this._textContent;
    }
    set className(value) {
        this._className = String(value);
    }
    get className() {
        return this._className ?? '';
    }
    get childElementCount() {
        return this.children.length;
    }
    append(...nodes) {
        for (const node of nodes) {
            if (!node) continue;
            if (node.isFragment) {
                this.append(...node.children);
                continue;
            }
            if (typeof node !== 'object') continue;
            node.parentNode = this;
            this.children.push(node);
        }
    }
    appendChild(node) {
        this.append(node);
        return node;
    }
    replaceChildren(...nodes) {
        for (const child of this.children) child.parentNode = null;
        this.children = [];
        this.append(...nodes);
    }
    remove() {
        if (this.parentNode) {
            const index = this.parentNode.children.indexOf(this);
            if (index !== -1) this.parentNode.children.splice(index, 1);
            this.parentNode = null;
        }
    }
    setAttribute(name, value) {
        this.attributes.set(name, String(value));
    }
    addEventListener(type, fn) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
    }
    removeEventListener(type, fn) {
        const list = this.listeners.get(type);
        if (!list) return;
        const index = list.indexOf(fn);
        if (index !== -1) list.splice(index, 1);
    }
    querySelector() {
        return null;
    }
    querySelectorAll() {
        return [];
    }
    contains() {
        return false;
    }
    focus() {}
    select() {}
    click() {}
    getBoundingClientRect() {
        return {left: 0, top: 0, width: 100, height: 100};
    }
    get clientHeight() {
        return 200;
    }
    get clientWidth() {
        return 100;
    }
    get offsetWidth() {
        return parseFloat(this.style.width) || 100;
    }
    get offsetHeight() {
        return parseFloat(this.style.height) || 200;
    }
    get offsetLeft() {
        return parseFloat(this.style.left) || 0;
    }
    get offsetTop() {
        return parseFloat(this.style.top) || 0;
    }
}

class FakeFragment {
    constructor() {
        this.isFragment = true;
        this.children = [];
    }
    append(...nodes) {
        this.children.push(...nodes);
    }
}

let originalDocument;
let originalWindow;
before(() => {
    originalDocument = globalThis.document;
    originalWindow = globalThis.window;
    globalThis.document = {
        body: new FakeElement('body'),
        createElement: tag => new FakeElement(tag),
        createDocumentFragment: () => new FakeFragment(),
        addEventListener() {},
        removeEventListener() {},
    };
    globalThis.window = {
        addEventListener() {},
        removeEventListener() {},
    };
});
after(() => {
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
});

function createHarness() {
    const container = new FakeElement('div');
    const runtime = {
        on() {},
        getLabelForOpcode() {
            runtime.labelCalls++;
            return null;
        },
        getTargetForStage: () => null,
        getTargetById: () => null,
        requestUpdateMonitor() {},
        labelCalls: 0,
    };
    const vm = {
        runtime,
        renderer: {getNativeSize: () => [480, 360]},
    };
    const monitors = connectMonitors(vm, container, error => { throw error; });
    return {vm, runtime, container, monitors};
}

function listMonitor(value) {
    return {
        id: 'list-monitor',
        targetId: null,
        spriteName: null,
        opcode: 'data_listcontents',
        value,
        params: {LIST: 'items'},
        mode: 'list',
        sliderMin: 0,
        sliderMax: 100,
        isDiscrete: true,
        x: 10,
        y: 20,
        width: 100,
        height: 200,
        visible: true,
    };
}

function trackedArray(values) {
    const accessed = new Set();
    const proxy = new Proxy(values, {
        get(target, prop, receiver) {
            if (typeof prop === 'string' && /^(?:0|[1-9]\d*)$/.test(prop)) {
                accessed.add(Number(prop));
            }
            return Reflect.get(target, prop, receiver);
        },
    });
    return {proxy, accessed};
}

describe('list monitor virtualization', () => {
    it('reads and renders only the visible rows of a 200,000-item list', () => {
        const {container, monitors, runtime} = createHarness();
        const items = new Array(200000);
        for (let i = 0; i < items.length; i++) items[i] = i;
        const {proxy, accessed} = trackedArray(items);
        const monitor = listMonitor(proxy);

        monitors.update([monitor]);
        const element = container.children[0];
        const body = element.children[1];
        const spacer = body.children[1];
        const rows = spacer.children.length;
        assert.ok(rows > 0 && rows < 40, `visible rows should be bounded, got ${rows}`);
        assert.ok(accessed.size > 0 && accessed.size <= rows + 2,
            `only visible rows may be read, read ${accessed.size} items for ${rows} rows`);
        assert.ok(Math.max(...accessed) < rows + 8,
            `indices read from the start of the list expected, max=${Math.max(...accessed)}`);
        assert.equal(runtime.labelCalls, 1);

        const label = element.children[0];
        const length = element.children[2].children[1];
        assert.equal(label.textWrites, 1);
        assert.equal(length.textWrites, 1);
        assert.equal(blobText(label), 'items');
        assert.equal(blobText(length), 'length 200000');

        // A second update with the same value array and scroll position is a no-op.
        const rowRefs = [...spacer.children];
        monitors.update([monitor]);
        assert.deepEqual(spacer.children, rowRefs);
        assert.equal(label.textWrites, 1);
        assert.equal(length.textWrites, 1);
        assert.equal(runtime.labelCalls, 1);
        assert.equal(accessed.size <= rows + 2, true);

        // Scroll near item 100,000: only the new visible window may be read/materialized.
        const second = trackedArray(items);
        monitor.value = second.proxy;
        const logicalHeight = items.length * 24;
        const spacerHeight = 1500000;
        const scale = (logicalHeight - 200) / (spacerHeight - 200);
        body.scrollTop = Math.floor((100000 * 24) / scale);
        monitors.update([monitor]);
        const scrolledRows = spacer.children.length;
        assert.ok(scrolledRows > 0 && scrolledRows < 40);
        assert.equal(spacer.children.length, scrolledRows);
        assert.ok(second.accessed.size > 0 && second.accessed.size <= scrolledRows + 2,
            `scrolled update read ${second.accessed.size} items for ${scrolledRows} rows`);
        assert.ok(Math.min(...second.accessed) >= 99990,
            `scrolled window should start near 100,000, min=${Math.min(...second.accessed)}`);
        assert.ok(Math.max(...second.accessed) < 100030,
            `scrolled window should end near 100,000, max=${Math.max(...second.accessed)}`);
        assert.equal(label.textWrites, 1);
        assert.equal(length.textWrites, 1);
        assert.equal(runtime.labelCalls, 1);

        // A list replacement still only renders the scrolled visible window.
        const replacement = items.slice();
        replacement[199999] = 'changed';
        const third = trackedArray(replacement);
        monitor.value = third.proxy;
        monitors.update([monitor]);
        assert.ok(third.accessed.size > 0 && third.accessed.size < 40,
            `replaced list read ${third.accessed.size} items`);
        assert.ok(Math.min(...third.accessed) >= 99990);
        assert.equal(length.textWrites, 1);
    });

    it('does not rewrite unchanged readout text for scalar and slider monitors', () => {
        const {container, monitors, runtime} = createHarness();
        const scalar = {
            id: 'var-monitor',
            targetId: null,
            spriteName: null,
            opcode: 'data_variable',
            value: 12,
            params: {VARIABLE: 'score'},
            mode: 'default',
            sliderMin: 0,
            sliderMax: 100,
            isDiscrete: true,
            x: 10,
            y: 40,
            width: 100,
            height: 24,
            visible: true,
        };
        monitors.update([scalar]);
        const element = container.children[0];
        const valueSpan = element.children[0].children[1];
        const labelSpan = element.children[0].children[0];
        assert.equal(valueSpan.textWrites, 1);
        assert.equal(labelSpan.textWrites, 1);
        assert.equal(runtime.labelCalls, 1);

        monitors.update([scalar]);
        assert.equal(valueSpan.textWrites, 1);
        assert.equal(labelSpan.textWrites, 1);
        assert.equal(runtime.labelCalls, 1);

        scalar.value = 13;
        monitors.update([scalar]);
        assert.equal(valueSpan.textWrites, 2);
        assert.equal(blobText(valueSpan), '13');
        assert.equal(runtime.labelCalls, 1);
    });

    it('puts a dragged slider back when the project keeps its old value', () => {
        const {container, monitors} = createHarness();
        const monitor = {
            id: 'var-monitor', targetId: null, spriteName: null, opcode: 'data_variable', value: 50,
            params: {VARIABLE: 'score'}, mode: 'slider', sliderMin: 0, sliderMax: 100, isDiscrete: true,
            x: 10, y: 40, width: 100, height: 24, visible: true,
        };
        monitors.update([monitor]);
        const slider = container.children[0].children.find(child => child.type === 'range');
        assert.equal(Number(slider.value), 50);
        slider.value = slider.valueAsNumber = 70;
        monitors.update([monitor]);
        assert.equal(Number(slider.value), 50);
    });
});

function blobText(element) {
    return element.textContent;
}
