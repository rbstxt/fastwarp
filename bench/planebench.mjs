import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
// Synthetic "turned small sprite against a large straight sprite": old vs new planes.js.
const [oldDir, newDir] = process.argv.slice(2).map(d => pathToFileURL(resolve(d)).href);
const {Silhouette} = await import(newDir + '/silhouette.js');
const OLD = await import(oldDir + '/planes.js');
const NEW = await import(newDir + '/planes.js');
const f = Math.fround;
function mkPlane(M, sil, width, height, x, y, turn, pxW, pxH, linear) {
    const p = M.newPlane(), cos = Math.cos(turn), sin = Math.sin(turn);
    const across = width * 100 / pxW, up = height * 100 / pxH;
    return Object.assign(p, {
        i0: f(-cos / across), i4: f(-sin / across), i12: f(((cos * x) + (sin * y)) / across),
        i1: f(sin / up), i5: f(-cos / up), i13: f(((cos * y) - (sin * x)) / up),
        width, height, data: sil._colorData, silhouette: sil, linear
    });
}
function bbox(b) {
    const det = b.i0 * b.i5 - b.i1 * b.i4, m0 = b.i5 / det, m1 = -b.i1 / det, m4 = -b.i4 / det, m5 = b.i0 / det, m12 = -(m0 * b.i12 + m4 * b.i13), m13 = -(m1 * b.i12 + m5 * b.i13);
    let l = Infinity, r = -Infinity, bo = Infinity, t = -Infinity;
    for (const [u, v] of [[0, 0], [1, 0], [0, 1], [1, 1]]) { const x = m0 * u + m4 * v + m12, y = m1 * u + m5 * v + m13; l = Math.min(l, x); r = Math.max(r, x); bo = Math.min(bo, y); t = Math.max(t, y); }
    return [l, r, bo, t];
}
let seed = 4242;
const rnd = () => (seed = seed * 48271 % 2147483647) / 2147483647;
const W1 = 495, H1 = 415, d1 = new Uint8ClampedArray(W1 * H1 * 4);
for (let i = 3; i < d1.length; i += 4) d1[i] = rnd() < 0.6 ? 255 : 0;
const s1 = new Silhouette(); s1.updatePixels(W1, H1, d1); s1.asked = 100;
function circle(W, H) { const d = new Uint8ClampedArray(W * H * 4), c = (W - 1) / 2, r = Math.min(W, H) * 0.47; for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (Math.hypot(x - c, y - c) < r) d[((y * W + x) * 4) + 3] = 255; const s = new Silhouette(); s.updatePixels(W, H, d); s.asked = 100; return s; }
for (const [label, sil, W, H] of [['70x70', circle(70, 70), 70, 70], ['20x20', circle(20, 20), 20, 20], ['10x7', circle(10, 7), 10, 7]]) for (const linear of [true, false]) {
    const tests = [];
    for (let q = 0; q < 20000; q++) {
        const bx = -200 + rnd() * 400, by = -150 + rnd() * 300, turn = rnd() * Math.PI * 2;
        const a = mkPlane(OLD, s1, W1, H1, 0, 0, 0, W1, H1, linear), b = mkPlane(OLD, sil, W, H, bx, by, turn, W, H, linear);
        const [bl, br, bb, bt] = bbox(b);
        const left = Math.max(-240, Math.floor(bl)), right = Math.min(240, Math.ceil(br)), bottom = Math.max(-180, Math.floor(bb)), top = Math.min(180, Math.ceil(bt));
        if (right >= left && top >= bottom) tests.push([a, b, left, right, bottom, top]);
    }
    let hO = 0, hN = 0, t0 = performance.now();
    for (const [a, b, l, r, bo, t] of tests) if (OLD.planesMeet(a, b, l, r, bo, t)) hO++;
    const t1 = performance.now();
    for (const [a, b, l, r, bo, t] of tests) if (NEW.planesMeet(a, b, l, r, bo, t)) hN++;
    const t2 = performance.now();
    console.log(`planes ${label} ${linear ? 'linear' : 'nearest'} n=${tests.length} old=${(t1 - t0).toFixed(1)}ms new=${(t2 - t1).toFixed(1)}ms ratio=${((t1 - t0) / (t2 - t1)).toFixed(2)} hits=${hO}/${hN} ${hO === hN ? 'OK' : 'MISMATCH'}`);
}
