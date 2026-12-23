// Pure keyboard-navigation rules of the accessibility mirror (no browser needed).
import assert from 'node:assert/strict';
import test from 'node:test';
import {moveInGroup, nextSliderValue, isGridKey} from '../a11y-nav.mjs';

test('arrow keys move through a tab/radio group with wrap-around', () => {
    const ids = ['a', 'b', 'c'];
    assert.equal(moveInGroup(ids, 'a', 'ArrowRight'), 'b');
    assert.equal(moveInGroup(ids, 'c', 'ArrowRight'), 'a');
    assert.equal(moveInGroup(ids, 'a', 'ArrowLeft'), 'c');
    assert.equal(moveInGroup(ids, 'b', 'ArrowDown'), 'c');
    assert.equal(moveInGroup(ids, 'b', 'ArrowUp'), 'a');
    assert.equal(moveInGroup(ids, 'b', 'Home'), 'a');
    assert.equal(moveInGroup(ids, 'b', 'End'), 'c');
    assert.equal(moveInGroup(ids, 'b', 'Enter'), null);
    assert.equal(moveInGroup([], 'a', 'ArrowRight'), null);
});

test('sliders step, clamp and snap to the step grid', () => {
    const hue = {min: 0, max: 360, now: 180, step: 1};
    assert.equal(nextSliderValue(hue, 'ArrowRight'), 181);
    assert.equal(nextSliderValue(hue, 'ArrowLeft'), 179);
    assert.equal(nextSliderValue(hue, 'ArrowUp'), 181);
    assert.equal(nextSliderValue(hue, 'ArrowDown'), 179);
    assert.equal(nextSliderValue(hue, 'ArrowRight', true), 190);
    assert.equal(nextSliderValue(hue, 'Home'), 0);
    assert.equal(nextSliderValue(hue, 'End'), 360);
    assert.equal(nextSliderValue(hue, 'PageUp'), 216);
    const percent = {min: 0, max: 1, now: 0.5, step: 0.01};
    assert.equal(nextSliderValue(percent, 'ArrowRight'), 0.51);
    assert.equal(nextSliderValue(percent, 'ArrowLeft'), 0.49);
    assert.equal(nextSliderValue({min: 0, max: 360, now: 360, step: 1}, 'ArrowRight'), 360);
    assert.equal(nextSliderValue({min: 0, max: 360, now: 0, step: 1}, 'ArrowLeft'), 0);
    assert.equal(nextSliderValue(hue, 'Enter'), null);
});

test('grid navigation keys are recognised', () => {
    for (const key of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']) {
        assert.equal(isGridKey(key), true, key);
    }
    assert.equal(isGridKey('Enter'), false);
    assert.equal(isGridKey(' '), false);
});
