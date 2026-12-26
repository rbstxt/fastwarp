// Fast paths of the host: the inverse kept when only a position moves, the range of a turned picture
// tested on a row, the outline made after the first glimpse of a large drawing, and the places looked
// at in advance. Each is compared with the slower way it replaces.
// usage: node tests/host/hosthot.mjs
import assert from 'node:assert/strict';
import {createRenderer} from '../../web/render/index.js';
import {Affine, computeDrawableAffine, moveDrawableAffine} from '../../web/render/math.js';
import {Silhouette} from '../../web/render/silhouette.js';
import {newPlane, outlinesMeet, planeCovers, planesMeet, straighten} from '../../web/render/planes.js';
import {run, set, add, get, repeat} from './project.mjs';

globalThis.window ??= {devicePixelRatio: 1};
globalThis.document ??= {createElement: () => ({getContext: () => gl, style: {}, width: 0, height: 0}), fonts: new Set()};
const gl = new Proxy({}, {get: (o, k) => o[k] ??= typeof k === 'string' && /^[A-Z0-9_]+$/.test(k) ? 1 : () => (/^(create|get)/.test(String(k)) ? {} : undefined)});

// The inverse of an affine whose position moves, against one worked out from the start.
{
    let seed = 5;
    const random = () => (seed = seed * 48271 % 2147483647) / 2147483647;
    const a = new Affine();
    for (let i = 0; i < 400; i++) {
        const b = new Affine();
        const direction = [90, 0, 180, -90, 45, -37.5, 123][i % 7], sizeX = [100, 50, 250, 0, 1][i % 5], sizeY = [100, 75, 0, 10][i % 4];
        const hq = i % 3 === 0, w = 480, h = 360, cx = 240, cy = 180;
        const x = random() * 900 - 450, y = random() * 700 - 350;
        computeDrawableAffine(a, x, y, direction, sizeX, sizeY, w, h, cx, cy, hq);
        a.ensureInverse();
        const x2 = random() * 900 - 450, y2 = random() * 700 - 350;
        moveDrawableAffine(a, x2, y2, hq);
        a.ensureInverse();
        computeDrawableAffine(b, x2, y2, direction, sizeX, sizeY, w, h, cx, cy, hq);
        b.ensureInverse();
        for (const k of ['i0', 'i1', 'i4', 'i5', 'i12', 'i13']) assert.ok(Object.is(a[k], b[k]), `affine ${i} ${k}: ${a[k]} vs ${b[k]}`);
        // A new shape at the same position must not keep the old linear part.
        const turn = random() * 360, sx = 20 + random() * 300;
        computeDrawableAffine(a, x2, y2, turn, sx, sx, w, h, cx, cy, hq);
        a.ensureInverse();
        const fresh = new Affine();
        computeDrawableAffine(fresh, x2, y2, turn, sx, sx, w, h, cx, cy, hq);
        fresh.ensureInverse();
        for (const k of ['i0', 'i1', 'i4', 'i5', 'i12', 'i13']) assert.ok(Object.is(a[k], fresh[k]), `affine shape ${i} ${k}`);
    }
}

// planesMeet and outlinesMeet with the row range, against looking at every point, with and without a test.
{
    let seed = 9;
    const random = () => (seed = seed * 48271 % 2147483647) / 2147483647, whole = (from, to) => from + Math.floor(random() * (to - from + 1));
    const f = Math.fround;
    function picture (width, height, fill, holes) {
        const data = new Uint8ClampedArray(width * height * 4);
        for (let i = 3; i < data.length; i += 4) data[i] = random() < holes ? 0 : 255;
        if (fill === 'one') { for (let i = 3; i < data.length; i += 4) data[i] = 0; data[(whole(0, width * height - 1) * 4) + 3] = 255; }
        const silhouette = new Silhouette();
        silhouette.updatePixels(width, height, data);
        silhouette.asked = 100;
        return silhouette;
    }
    function plane (silhouette, width, height, x, y, turn, scale, linear) {
        const cos = Math.cos(turn), sin = Math.sin(turn);
        return Object.assign(newPlane(), {
            i0: f(-cos / scale), i4: f(-sin / scale), i12: f(((cos * x) + (sin * y)) / scale),
            i1: f(sin / scale), i5: f(-cos / scale), i13: f(((cos * y) - (sin * x)) / scale),
            width, height, data: silhouette._colorData, silhouette, linear
        });
    }
    let met = 0, straightBoth = 0, withTest = 0;
    for (let round = 0; round < 2500; round++) {
        const wa = [1, 2, 30, 128][whole(0, 3)], ha = [1, 2, 17, 96][whole(0, 3)];
        const wb = [1, 2, 29, 70][whole(0, 3)], hb = [1, 2, 15, 70][whole(0, 3)];
        const sa = picture(wa, ha, round % 5 ? 'dense' : 'one', random() * 0.8), sb = picture(wb, hb, round % 7 ? 'dense' : 'one', random() * 0.8);
        const xa = whole(-100, 100), ya = whole(-80, 80), xb = whole(-100, 100), yb = whole(-80, 80);
        // A picture much smaller than its box, and some that are straight or turned by right angles.
        const ta = [0, Math.PI, Math.PI / 2, 0.4, 1.1, -2.3][whole(0, 5)], tb = [0, Math.PI, Math.PI / 2, 0.7, -0.9, 2.9][whole(0, 5)];
        const a = plane(sa, wa, ha, xa, ya, ta, wa * 3.5, random() < 0.5), b = plane(sb, wb, hb, xb, yb, tb, wb * 2.5, random() < 0.5);
        const left = whole(-140, 40), right = left + whole(10, 90), bottom = whole(-110, 20), top = bottom + whole(10, 80);
        let expected = false;
        for (let y = bottom; y <= top && !expected; y++) for (let x = left; x <= right && !expected; x++) expected = planeCovers(a, x, y) && planeCovers(b, x, y);
        assert.equal(planesMeet(a, b, left, right, bottom, top), expected, `round ${round}`);
        met += expected ? 1 : 0;
        // The straight outline paths, including the test callback that _findColor passes.
        if ((right - left + 1) * (top - bottom + 1) > 48) {
            const keep = (x, y) => ((x * 3 + y * 5) % 4) !== 0;
            const one = straighten(a, left, right, bottom, top), other = straighten(b, left, right, bottom, top);
            for (const test of [null, keep]) {
                let want = false;
                for (let y = bottom; y <= top && !want; y++) for (let x = left; x <= right && !want; x++) want = planeCovers(a, x, y) && planeCovers(b, x, y) && (test === null || test(x, y));
                if (one && other) {
                    assert.equal(outlinesMeet(a, sa.outline(a.linear), b, sb.outline(b.linear), left, right, bottom, top, test), want, `straight round ${round}`);
                    straightBoth++;
                } else if (one) {
                    assert.equal(outlinesMeet(a, sa.outline(a.linear), b, null, left, right, bottom, top, test), want, `turned round ${round}`);
                    withTest++;
                } else if (other) {
                    assert.equal(outlinesMeet(b, sb.outline(b.linear), a, null, left, right, bottom, top, test), want, `turned round ${round}`);
                    withTest++;
                }
            }
        }
    }
    assert.ok(met > 50 && straightBoth > 20 && withTest > 20);
}

// A large drawing glimpsed twice is read as its outline the second time; small ones keep their glimpses.
{
    const renderer = createRenderer({getContext: () => gl, width: 480, height: 360}, {width: 480, height: 360});
    const calls = {glimpse: 0, outline: 0};
    let answer = false;
    renderer.costumes.glimpse = (costume, u, v) => { calls.glimpse++; return answer; };
    renderer._readyOutline = state => {
        if (state.settled && state.silhouetteScale === state.costume.largestMIPScale) return;
        calls.outline++;
        state.settled = true;
        state.silhouetteScale = state.costume.largestMIPScale;
    };
    const stateOf = (width, height, type = 'svg') => {
        const costume = {type, width, height, imageLoaded: true, largestMIPScale: 1};
        const affine = new Affine();
        affine.i0 = 1; affine.i4 = 0; affine.i12 = 0; affine.i1 = 0; affine.i5 = 1; affine.i13 = 0; affine.invDirty = false;
        return {costume, affine, settled: false, silhouetteScale: 0, mask: 0, fx: new Float32Array(7), size: 100, rotationStyle: 'all around'};
    };
    // 128 x 128 = 16384 texels: the first size that is read as an outline after its first glimpse.
    const big = stateOf(128, 128);
    answer = false;
    assert.equal(renderer._pointInPicture(big, 0, 0, true), false);
    assert.deepEqual(calls, {glimpse: 1, outline: 0});
    answer = true;
    assert.equal(renderer._pointInPicture(big, 0, 0, true), true);
    assert.deepEqual(calls, {glimpse: 1, outline: 1}, 'the second glimpse is not drawn');
    assert.equal(renderer._pointInPicture(big, 0, 0, true), true);
    assert.deepEqual(calls, {glimpse: 1, outline: 1}, 'once settled it stays settled');
    // One texel under the limit keeps asking the keyhole every time.
    const small = stateOf(127, 128);
    calls.glimpse = calls.outline = 0; answer = true;
    for (let i = 0; i < 3; i++) assert.equal(renderer._pointInPicture(small, 0, 0, true), 2);
    assert.deepEqual(calls, {glimpse: 3, outline: 0});
    // A point outside the picture is answered without either.
    const off = stateOf(480, 360);
    calls.glimpse = calls.outline = 0; answer = true;
    assert.equal(renderer._pointInPicture(off, 1000, 1000, true), false);
    assert.deepEqual(calls, {glimpse: 0, outline: 0});
    // A bitmap has no glimpse and always goes to its outline.
    const bitmap = stateOf(480, 360, 'bitmap');
    calls.glimpse = calls.outline = 0;
    assert.equal(renderer._pointInPicture(bitmap, 0, 0, true), true);
    assert.deepEqual(calls, {glimpse: 0, outline: 1});
    // Without a glimpse asked for (touching a point) the outline is made at once.
    const direct = stateOf(480, 360);
    calls.glimpse = calls.outline = 0;
    assert.equal(renderer._pointInPicture(direct, 0, 0), true);
    assert.deepEqual(calls, {glimpse: 0, outline: 1});
}

// The places looked at in advance answer exactly what asking the renderer each time answers.
{
    const rendererFor = pictures => {
        const renderer = createRenderer({getContext: () => gl, width: 480, height: 360}, {width: 480, height: 360});
        renderer.addCostume = async id => { const c = renderer.costumes.costumes[id] = pictures[id]; return {width: c.width, height: c.height, centerX: c.centerX, centerY: c.centerY}; };
        renderer.costumes.openAll = async () => {};
        renderer.drawFrame = renderer.flushPen = () => {};
        return renderer;
    };
    let seed = 21;
    const random = () => (seed = seed * 48271 % 2147483647) / 2147483647;
    const palette = [0x123456, 0xa05060, 0x000000, 0xffffff];
    function picture (width, height, holes) {
        const data = new Uint8ClampedArray(width * height * 4);
        for (let i = 0; i < data.length; i += 4) { const c = palette[Math.floor(random() * palette.length)]; data[i] = c >> 16; data[i + 1] = (c >> 8) & 255; data[i + 2] = c & 255; data[i + 3] = random() < holes ? 0 : 255; }
        const silhouette = new Silhouette();
        silhouette.updatePixels(width, height, data);
        return {type: 'bitmap', width, height, centerX: width / 2, centerY: height / 2, pixelWidth: width, pixelHeight: height, source: null, imageLoaded: true, variants: new Map(), silhouette, maxTextureScale: 1};
    }
    const sizes = [[480, 360, 0], [2, 2, 0], [90, 70, 0.3], [60, 80, 0.1], [40, 40, 0.5]];
    const touching = c => ['sensing_touchingcolor', {COLOR: c}], out = x => ['data_addtolist', {ITEM: x}, {LIST: 'out'}];
    for (const hq of [false, true]) for (const [dx, dy] of [[1, 0], [0.5, 0], [1 / 3, 1], [7, 0], [-2, 1]]) {
        const script = [set('n', 0)];
        for (let row = 0; row < 4; row++) {
            script.push(['motion_sety', {Y: -20 + row * dy}], ['motion_setx', {X: -60}]);
            script.push(repeat(50, [['control_if', {CONDITION: touching('#123456'), SUBSTACK: [add('n')]}], ['motion_changexby', {DX: dx}], ['motion_changeyby', {DY: dy}], ['control_if', {CONDITION: touching('#a05060'), SUBSTACK: [add('n')]}]]));
        }
        script.push(out(get('n')));
        const sprites = [{costumes: 1}, {costumes: 1, x: 0, y: 0}, {costumes: 1, x: 30, y: 10}, {costumes: 1, x: -20, y: 15}];
        const pictures = sizes.map(([w, h, holes]) => picture(w, h, holes));
        const first = rendererFor(pictures);
        if (hq) first.setHQ(true);
        const expected = await run(['n'], {out: []}, script, {sprites, warp: true, renderer: first});
        const second = rendererFor(pictures);
        if (hq) second.setHQ(true);
        second._lookAhead = function () {};
        const plain = await run(['n'], {out: []}, script, {sprites, warp: true, renderer: second});
        assert.ok(expected[0] > 0, 'the questions found something');
        assert.deepEqual(plain, expected, `look ahead hq=${hq} step ${dx},${dy}`);
    }
}

console.log('host fast paths PASS');
