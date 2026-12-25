// "touching sprite?" for sprites that are not turned looks at 32 pixels at a time. Here it is asked about sparse pictures, where
// one pixel decides, and compared with looking at every point.
// usage: node tests/host/planes.mjs [seed] [rounds]
import assert from 'node:assert/strict';
import {Silhouette} from '../../web/render/silhouette.js';
import {newPlane, planeCovers, planesMeet} from '../../web/render/planes.js';

globalThis.ImageData ??= class {};
let state = Number(process.argv[2]) || 1;
const random = () => (state = state * 48271 % 2147483647) / 2147483647, whole = (from, to) => from + Math.floor(random() * (to - from + 1)), one = list => list[Math.floor(random() * list.length)];
const f = Math.fround;

function plane (dense) {
    const width = one([1, 2, 29, 30, 31, 61, 62, whole(1, 200)]), height = whole(1, 60), data = new Uint8ClampedArray(width * height * 4);
    if (dense) for (let i = 3, share = one([0.05, 0.3, 1]); i < data.length; i += 4) if (random() < share) data[i] = one([1, 255]);
    for (let left = one([0, 1, 1, 2, 5]); left > 0; left--) data[(((one([0, height - 1, whole(0, height - 1)]) * width) + one([0, width - 1, whole(0, width - 1)])) * 4) + 3] = one([1, 255]);
    const silhouette = new Silhouette(), p = newPlane(), across = width * one([0.5, 1, 1, 0.37, 3.1]) * one([1, 1, -1]), up = height * one([0.5, 1, 0.37, 3.1]);
    silhouette.updatePixels(width, height, data);
    silhouette.asked = 9;
    // As for a direction of 90 or 180 degrees, or now and then for a sprite that is turned.
    const turn = one([0, 0, 0, 0, Math.PI, whole(0, 6)]), tiny = one([0, 1.2246e-16, -1.8e-16]), cos = turn ? Math.cos(turn) : 1, sin = turn ? Math.sin(turn) : tiny;
    const x = one([0, whole(-20, 20), whole(-20, 20) + 0.5]), y = one([0, whole(-20, 20)]);
    return Object.assign(p, {
        i0: f(-cos / across), i4: f(-sin / across), i12: f(((cos * x) + (sin * y)) / across),
        i1: f(sin / up), i5: f(-cos / up), i13: f(((cos * y) - (sin * x)) / up),
        width, height, data, silhouette, linear: random() < 0.5
    });
}

let met = 0;
const rounds = Number(process.argv[3]) || 60000;
for (let round = 0; round < rounds; round++) {
    const which = whole(0, 2), a = plane(which === 1), b = plane(which === 2), left = whole(-60, 10), right = left + whole(6, 70), bottom = whole(-40, 10), top = bottom + whole(6, 50);
    let expected = false;
    for (let y = bottom; y <= top && !expected; y++) for (let x = left; x <= right && !expected; x++) expected = planeCovers(a, x, y) && planeCovers(b, x, y);
    assert.equal(planesMeet(a, b, left, right, bottom, top), expected, `round ${round}`);
    met += expected;
}
assert.ok(met > rounds / 50 && met < rounds);
console.log(`${rounds} pairs of sparse pictures, ${met} touching PASS`);
