// Fast paths of the host: planesMeet and outlinesMeet look at a turned picture only on the part of each
// row where its texture can be, against looking at every point of the box.
// usage: node tests/host/hosthot.mjs
import assert from 'node:assert/strict';
import {Silhouette} from '../../web/render/silhouette.js';
import {newPlane, outlinesMeet, planeCovers, planesMeet, straighten} from '../../web/render/planes.js';

globalThis.ImageData ??= class {};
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

// planesMeet against looking at every point, with pictures much smaller than their box, some turned,
// some straight and some one texel wide or high.
let met = 0, straightBoth = 0, turned = 0;
for (let round = 0; round < 2500; round++) {
    const wa = [1, 2, 30, 128][whole(0, 3)], ha = [1, 2, 17, 96][whole(0, 3)];
    const wb = [1, 2, 29, 70][whole(0, 3)], hb = [1, 2, 15, 70][whole(0, 3)];
    const sa = picture(wa, ha, round % 5 ? 'dense' : 'one', random() * 0.8), sb = picture(wb, hb, round % 7 ? 'dense' : 'one', random() * 0.8);
    const xa = whole(-100, 100), ya = whole(-80, 80), xb = whole(-100, 100), yb = whole(-80, 80);
    const ta = [0, Math.PI, Math.PI / 2, 0.4, 1.1, -2.3][whole(0, 5)], tb = [0, Math.PI, Math.PI / 2, 0.7, -0.9, 2.9][whole(0, 5)];
    const a = plane(sa, wa, ha, xa, ya, ta, wa * 3.5, random() < 0.5), b = plane(sb, wb, hb, xb, yb, tb, wb * 2.5, random() < 0.5);
    const left = whole(-140, 40), right = left + whole(10, 90), bottom = whole(-110, 20), top = bottom + whole(10, 80);
    let expected = false;
    for (let y = bottom; y <= top && !expected; y++) for (let x = left; x <= right && !expected; x++) expected = planeCovers(a, x, y) && planeCovers(b, x, y);
    assert.equal(planesMeet(a, b, left, right, bottom, top), expected, `round ${round}`);
    met += expected ? 1 : 0;
    if ((right - left + 1) * (top - bottom + 1) <= 48) continue;
    // The outline paths, with and without the test callback that _findColor passes.
    const one = straighten(a, left, right, bottom, top), other = straighten(b, left, right, bottom, top);
    if (!one && !other) continue;
    for (const test of [null, (x, y) => ((x * 3 + y * 5) % 4) !== 0]) {
        let want = false;
        for (let y = bottom; y <= top && !want; y++) for (let x = left; x <= right && !want; x++) want = planeCovers(a, x, y) && planeCovers(b, x, y) && (test === null || test(x, y));
        if (one && other) {
            assert.equal(outlinesMeet(a, sa.outline(a.linear), b, sb.outline(b.linear), left, right, bottom, top, test), want, `straight round ${round}`);
            straightBoth++;
        } else if (one) {
            assert.equal(outlinesMeet(a, sa.outline(a.linear), b, null, left, right, bottom, top, test), want, `turned round ${round}`);
            turned++;
        } else {
            assert.equal(outlinesMeet(b, sb.outline(b.linear), a, null, left, right, bottom, top, test), want, `turned round ${round}`);
            turned++;
        }
    }
}
assert.ok(met > 50 && straightBoth > 20 && turned > 20);
console.log(`${2500} pairs of pictures, ${met} touching, ${straightBoth} straight, ${turned} with a turned picture PASS`);
