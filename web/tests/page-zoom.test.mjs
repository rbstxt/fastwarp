import assert from 'node:assert/strict';
import test from 'node:test';
import {installPageZoomGuards, installDragReleaseGuards} from '../ui-input-guards.js';

test('native zoom bypasses the editor without cancelling browser defaults', () => {
    const target = new EventTarget();
    installPageZoomGuards(target);
    function check(type, fields, zoom) {
        let stopped = false;
        const event = Object.assign(new Event(type, {cancelable: true}), fields,
            {stopPropagation() { stopped = true; }});
        assert.equal(target.dispatchEvent(event), true);
        assert.equal(stopped, zoom);
    }
    for (const key of ['+', '=', '-', '0']) {
        check('keydown', {key, metaKey: true}, true);
        check('keydown', {key, ctrlKey: true}, true);
        check('keydown', {key}, false);
    }
    check('keydown', {ctrlKey: true, key: 's'}, false);
    check('wheel', {ctrlKey: true}, true);
    check('wheel', {}, false);
    for (const type of ['gesturestart', 'gesturechange', 'gestureend']) check(type, {}, true);
});

test('pinch interrupts a drag and the next single touch reaches the editor', () => {
    globalThis.window = new EventTarget();
    globalThis.MouseEvent = Event;
    globalThis.TouchEvent = Event;
    globalThis.document = new EventTarget();
    const canvas = new EventTarget();
    try {
        installDragReleaseGuards(canvas);
        const touch = (type, count) => Object.assign(new Event(type, {cancelable: true}),
            {touches: Array.from({length: count}, () => ({clientX: 1, clientY: 2}))});
        canvas.dispatchEvent(touch('touchstart', 1));
        let received = 0;
        for (const type of ['touchstart', 'touchmove', 'touchend']) {
            window.addEventListener(type, () => received++);
        }
        for (const [type, count] of [['touchstart', 2], ['touchmove', 2], ['touchend', 1],
            ['touchmove', 1], ['touchend', 0]]) {
            assert.equal(window.dispatchEvent(touch(type, count)), true);
        }
        assert.equal(received, 0);
        window.dispatchEvent(touch('touchstart', 1));
        assert.equal(received, 1);
    } finally {
        delete globalThis.window;
        delete globalThis.MouseEvent;
        delete globalThis.TouchEvent;
        delete globalThis.document;
    }
});

const areaWindow = () => Object.assign(new EventTarget(), {
    __rustwarpPinchAreas: new Float32Array([100, 50, 300, 250]),
});
const areaCanvas = () => Object.assign(new EventTarget(), {
    getBoundingClientRect: () => ({left: 10, top: 20}),
});

test('pinch and Ctrl+wheel over the blocks reach the editor', () => {
    globalThis.window = areaWindow();
    try {
        const canvas = areaCanvas();
        const other = new EventTarget();
        installPageZoomGuards(window, canvas);
        const passed = (type, target, clientX, clientY) => {
            let stopped = false;
            const event = Object.assign(new Event(type, {cancelable: true}), {ctrlKey: true, clientX, clientY,
                stopPropagation() { stopped = true; }});
            Object.defineProperty(event, 'target', {value: target});
            window.dispatchEvent(event);
            assert.equal(event.defaultPrevented, false);
            return !stopped;
        };
        assert.equal(passed('wheel', canvas, 110, 70), true);
        assert.equal(passed('wheel', canvas, 109, 70), false, 'left of the blocks');
        assert.equal(passed('wheel', canvas, 310, 70), false, 'right of the blocks');
        assert.equal(passed('wheel', other, 150, 100), false, 'something covers the blocks');
        // A gesture keeps its first choice.
        assert.equal(passed('gesturestart', canvas, 150, 100), true);
        assert.equal(passed('gesturechange', canvas, 0, 0), true);
        assert.equal(passed('gestureend', canvas, 0, 0), true);
        assert.equal(passed('gesturestart', canvas, 0, 0), false);
        assert.equal(passed('gesturechange', canvas, 150, 100), false);
        window.__rustwarpPinchAreas = new Float32Array();
        assert.equal(passed('wheel', canvas, 150, 100), false, 'a dialog is open');
    } finally {
        delete globalThis.window;
    }
});

test('two fingers over the blocks zoom and pan them instead of the page', () => {
    class Init extends Event {
        constructor(type, init) {
            super(type, init);
            for (const [key, value] of Object.entries(init)) {
                if (!['bubbles', 'cancelable'].includes(key)) this[key] = value;
            }
        }
    }
    Object.assign(globalThis, {window: areaWindow(), document: new EventTarget(),
        MouseEvent: Init, WheelEvent: Init, TouchEvent: Init});
    try {
        const canvas = areaCanvas();
        installDragReleaseGuards(canvas);
        const sent = [];
        for (const type of ['mousemove', 'wheel']) canvas.addEventListener(type, event => sent.push(event));
        const send = (type, ...points) => {
            const event = Object.assign(new Event(type, {cancelable: true}),
                {touches: points.map(([clientX, clientY]) => ({clientX, clientY, target: canvas}))});
            Object.defineProperty(event, 'target', {value: canvas});
            window.dispatchEvent(event);
            return event.defaultPrevented;
        };
        assert.equal(send('touchstart', [150, 100]), false);
        assert.equal(send('touchstart', [150, 100], [250, 100]), true);
        assert.equal(send('touchmove', [100, 110], [300, 110]), true);
        const zoom = sent.find(event => event.type === 'wheel' && event.ctrlKey);
        const pan = sent.find(event => event.type === 'wheel' && !event.ctrlKey);
        assert.ok(Math.abs(Math.exp(-zoom.deltaY / 100) - 2) < 1e-9);
        assert.deepEqual([pan.deltaX, pan.deltaY], [0, -10]);
        assert.deepEqual([sent[0].type, sent[0].clientX, sent[0].clientY], ['mousemove', 200, 110]);
        send('touchend', [100, 110]);
        send('touchend');
        sent.length = 0;
        assert.equal(send('touchstart', [0, 0], [250, 100]), false, 'one finger is outside the blocks');
        assert.equal(send('touchmove', [0, 0], [280, 100]), false);
        assert.equal(sent.length, 0);
        send('touchend');
    } finally {
        for (const key of ['window', 'document', 'MouseEvent', 'WheelEvent', 'TouchEvent']) delete globalThis[key];
    }
});
