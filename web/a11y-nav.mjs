// Pure keyboard-navigation helpers for the accessibility mirror. Kept apart from the DOM code
// so the rules can be unit tested with plain `node --test` (web/tests/a11y-nav.test.mjs).

/** Next id in a tablist / radio group (wrapping), or null when the key is not a group key. */
export function moveInGroup(ids, currentId, key) {
    if (!ids.length) return null;
    const index = Math.max(0, ids.indexOf(currentId));
    switch (key) {
        case 'ArrowRight':
        case 'ArrowDown':
            return ids[(index + 1) % ids.length];
        case 'ArrowLeft':
        case 'ArrowUp':
            return ids[(index - 1 + ids.length) % ids.length];
        case 'Home':
            return ids[0];
        case 'End':
            return ids[ids.length - 1];
        default:
            return null;
    }
}

function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}

/**
 * Value of a slider after pressing `key`. `item` carries `{min, max, now, step, vertical}`.
 * Horizontal sliders use Left/Right, vertical ones Up/Down (both accept the other pair too,
 * like a native range input); Shift multiplies the step by 10; PageUp/PageDown move by 10%.
 */
export function nextSliderValue(item, key, shift = false) {
    const min = Number.isFinite(item.min) ? item.min : 0;
    const max = Number.isFinite(item.max) && item.max > min ? item.max : min + 1;
    const step = Number.isFinite(item.step) && item.step > 0 ? item.step : (max - min) / 100;
    const now = Number.isFinite(item.now) ? item.now : min;
    const big = shift ? step * 10 : step;
    const page = Math.max(step, (max - min) / 10);
    let next = now;
    switch (key) {
        case 'ArrowRight':
        case 'ArrowUp':
            next = now + big;
            break;
        case 'ArrowLeft':
        case 'ArrowDown':
            next = now - big;
            break;
        case 'PageUp':
            next = now + page;
            break;
        case 'PageDown':
            next = now - page;
            break;
        case 'Home':
            next = min;
            break;
        case 'End':
            next = max;
            break;
        default:
            return null;
    }
    next = clamp(next, min, max);
    // Snap to the step grid from min so continuous key presses stay exact.
    const snapped = min + Math.round((next - min) / step) * step;
    const digits = Math.max(0, Math.min(6, Math.ceil(-Math.log10(step)) + 1));
    return Number(clamp(snapped, min, max).toFixed(digits));
}

/** Whether a key is a grid navigation key the canvas should handle (via a11y_key). */
export function isGridKey(key) {
    return key === 'ArrowLeft' || key === 'ArrowRight' || key === 'ArrowUp' || key === 'ArrowDown' ||
        key === 'Home' || key === 'End' || key === 'PageUp' || key === 'PageDown';
}
