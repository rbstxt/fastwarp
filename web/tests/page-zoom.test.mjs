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
