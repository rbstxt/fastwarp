// What rt.wasm works out for the renderer about the waiting pen commands, against plain re-tellings:
// which stamps show and where, which lines can go out as points, which part of a frame is on the pen
// layer already, and the pictures it paints itself.
// usage: node tests/rt/pendraw.mjs [seed] [rounds]
import fs from 'node:fs';
import {Affine, Bounds, computeDrawableAffine, aabbFromAffine} from '../../web/render/math.js';
import {convertEffects} from '../../web/render/effects.js';
const bytes = fs.readFileSync(process.env.RT_WASM || new URL('../../dist/rt.wasm', import.meta.url));
const e = new WebAssembly.Instance(new WebAssembly.Module(bytes), {}).exports;
e.rt_init();
let seed = +(process.argv[2] ?? 1);
const rounds = +(process.argv[3] ?? 400);
const rnd = () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
const ri = n => Math.floor(rnd() * n), pick = a => a[ri(a.length)];
const cmd = e.rt_cmd(), f32 = Math.fround;
const F = () => new Float32Array(e.memory.buffer), U = () => new Uint32Array(e.memory.buffer), D = () => new Float64Array(e.memory.buffer);
let bad = 0;
const fail = (...what) => { if (bad++ < 6) console.log(...what); };

// A sprite as the compiler lays it out
const sprite = () => { const t = e.rt_alloc(272); U().fill(0, t >>> 2, (t + 272) >>> 2); const d = D();
    for (const [at, x] of [[16, 90], [24, 100], [128, 1], [136, 66.66], [144, 100], [152, 100]]) d[(t + at) >>> 3] = x;
    for (const at of [176, 180, 268]) F()[(t + at) >>> 2] = 1; return t; };

// Stamps
{
    const COSTUMES = 40, metrics = e.rt_metrics(COSTUMES), sizes = [];
    for (let i = 0; i < COSTUMES; i++) {
        const w = pick([0, 1, 2, 16, 33.5, 480, 960, rnd() * 500]), h = pick([0, 1, 2, 16, 21.25, 360, 720, rnd() * 400]);
        const m = [w, h, pick([w / 2, Math.floor(w / 2), 0, rnd() * w]), pick([h / 2, Math.ceil(h / 2), 0, rnd() * h])];
        D().set(m, (metrics >>> 3) + i * 4); sizes.push(m);
    }
    const t = sprite(), out = e.rt_alloc(3000 * 80), affine = new Affine(), bounds = new Bounds(), fx = new Float64Array(7), raw = new Float64Array(7);
    let seen = 0, shown = 0;
    for (let round = 0; round < rounds; round++) {
        const count = 1 + ri(200), same = rnd() < 0.4;
        for (let i = 0; i < count; i++) {
            const d = D(), at = t >>> 3;
            if (!same || i === 0 || rnd() < 0.1) {
                U()[(t + 188) >>> 2] = ri(COSTUMES);
                U()[(t + 108) >>> 2] = pick([0, 0, 1, 2]);
                d[at + 2] = pick([90, 90, 0, 180, -90, 45, rnd() * 360 - 180]);
                d[at + 3] = pick([100, 100, 50, 200, 5, rnd() * 300, 100.5]);
                for (let k = 0; k < 7; k++) d[at + 5 + k] = rnd() < 0.75 ? 0 : pick([100, -100, 25, 1e9, -1e9, NaN, rnd() * 300 - 150, 99.8, 99.9]);
            }
            d[at] = pick([0, ri(481) - 240, rnd() * 900 - 450, 240, -240]);
            d[at + 1] = pick([0, ri(361) - 180, rnd() * 700 - 350, 180, -180]);
            e.rt_pen_stamp(t);
        }
        const q = pick([1, 1, 2, 1.5, 2.6666666666666665]), hq = ri(2), halfW = pick([240, 240, 320, 213.5]), halfH = 180;
        const from = U()[(cmd + 12) >>> 2], first = ri(count), n = count - first;
        const kept = e.rt_pen_prep_stamps(from, first, n, halfW, halfH, q, hq, out);
        const g = F(), gu = U();
        let k = 0;
        for (let i = first; i < count; i++) {
            const s = (from >>> 2) + i * 16, gid = g[s], [w, h, cx, cy] = sizes[gid], dir = g[s + 3], size = g[s + 4], rot = g[s + 5];
            for (let j = 0; j < 7; j++) raw[j] = g[s + 6 + j];
            const mask = convertEffects(raw, fx);
            const turn = rot ? 90 : dir, sx = rot === 1 ? (dir < 0 ? -1 : 1) * size : size;
            computeDrawableAffine(affine, g[s + 1], g[s + 2], turn, sx, size, w, h, cx, cy, !!hq);
            aabbFromAffine(affine, bounds);
            bounds.clamp(-halfW, halfW, -halfH, halfH);
            seen++;
            const wide = Math.ceil(bounds.right * q) - Math.floor(bounds.left * q), high = Math.ceil(bounds.top * q) - Math.floor(bounds.bottom * q);
            const o = (out >>> 2) + k * 20, here = k < kept && gu[o + 14] === gid && g[o + 4] === affine.m12 && g[o + 5] === affine.m13;
            // One that only touches the edge of the stage from outside covers no pixel: it may go or stay.
            const touches = bounds.right <= -halfW || bounds.left >= halfW || bounds.top <= -halfH || bounds.bottom >= halfH;
            const shows = fx[6] >= 0.0019 || Number.isNaN(fx[6]) ? wide > 0 && high > 0 : false;
            if (!shows || (touches && !here)) continue;
            if (!here) { fail('stamp left out', {gid, w, h, dir, size, rot, q, x: g[s + 1], y: g[s + 2], raw: [...raw], bounds}); break; }
            const want = [affine.m0, affine.m1, affine.m4, affine.m5, affine.m12, affine.m13, ...fx, mask, , , sx * q, size * q];
            want.forEach((x, j) => { if (!Object.is(f32(x) + 0, g[o + j] + 0)) fail('stamp word', j, x, g[o + j], {gid, dir, size, rot, raw: [...raw]}); });
            const area = (bounds.right - bounds.left) * (bounds.top - bounds.bottom), near = x => Math.abs(x * q) > 99 && Math.abs(x * q) < 101;
            const flags = (turn % 90 === 0 ? 1 : 0) | (area > 4000 ? 2 : 0) | (near(sx) && near(size) ? 4 : 0) | mask << 4;
            if (gu[o + 15] !== flags) fail('stamp flags', gu[o + 15], flags, {dir, size, rot, area});
            k++; shown++;
        }
        if (k !== kept) fail('stamps kept', kept, 'instead of', k);
        e.rt_cmd_reset();
    }
    console.log(`stamps: ${seen} seen, ${shown} shown, ${bad} bad`);
}

// Lines: what goes out as points, and what is left out
{
    const start = bad, lines = e.rt_alloc(3000 * 40), out = e.rt_alloc(3000 * 40), modes = {};
    const halfW = 240, halfH = 180;
    for (let round = 0; round < rounds * 4; round++) {
        const count = 1 + ri(60), first = ri(5), most = pick([64, 254, 1022]), kind = pick(['int', 'dots', 'mixed', 'lines']);
        const odd = pick([0, 0, 0.05, 0.3]);
        const g = F(), at = (lines >>> 2) + first * 10;
        for (let i = 0; i < count; i++) {
            const wild = rnd() < odd, a = wild ? pick([0, 0, 0.5, 1]) : 1, dot = kind === 'mixed' ? rnd() < 0.7 : kind !== 'lines';
            const int = kind === 'int' && !(wild && rnd() < 0.3), far = wild && rnd() < 0.5;
            const x = (int ? ri(480) - 239.5 : rnd() * 480 - 240) + (far ? pick([-480, 480, 300, -241]) : 0), y = (int ? ri(360) - 179.5 : rnd() * 360 - 180) + (far ? pick([360, -360, 181]) : 0);
            const dx = dot ? pick([0, -0]) : rnd() * 600 - 300, dy = dot ? 0 : rnd() * 600 - 300;
            g.set([rnd() * a, rnd() * a, rnd() * a, a, int ? 1 : pick([1, 2, 5.5, 100, wild ? 1000 : 3]), Math.hypot(dx, dy), x, y, dx, dy], at + i * 10);
        }
        const result = e.rt_pen_scan_lines(lines, first, count, halfW, halfH, most, out), kept = result >>> 3, mode = result & 7;
        modes[mode] = (modes[mode] || 0) + 1;
        const packed = mode === 1 || mode === 5, points = packed || mode === 2 || mode === 4, from = packed || mode === 3 ? out >>> 2 : at, step = packed ? 7 : 10;
        const fields = packed ? [0, 1, 2, 3, 4, 6, 7] : [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
        let k = 0;
        for (let i = 0; i < count; i++) {
            const l = [...g.subarray(at + i * 10, at + i * 10 + 10)], here = k < kept && fields.every((w, j) => Object.is(l[w], g[from + k * step + j]));
            const r = l[4] / 2 + 1, out1 = (a, b, half) => (a < -half - r && b < -half - r) || (a > half + r && b > half + r);
            const shows = l[3] > 0 && !out1(l[6], l[6] + l[8], halfW) && !out1(l[7], l[7] + l[9], halfH);
            if (!here) { if (shows) { fail('line left out', {mode, i, count, kind}, l); break; } continue; }
            k++;
            // A point whose middle is off the stage may be dropped whole by the GPU.
            if (points && (l[8] || l[9] || l[4] > most || Math.abs(l[6]) >= halfW || Math.abs(l[7]) >= halfH)) fail('not a point', mode, l);
            if ((mode === 2 || mode === 5) && (l[3] < 1 || l[4] !== 1 || (l[6] - 0.5) % 1 || (l[7] - 0.5) % 1)) fail('not a plain dot', mode, l);
        }
        if (k !== kept) fail('lines kept', kept, 'instead of', k, {mode, count, kind});
    }
    console.log(`lines: modes ${JSON.stringify(modes)}, ${bad - start} bad`);
}

// The summary kept while lines are recorded, and the dots painted here
{
    const start = bad, t = sprite(), rgba = e.rt_alloc(480 * 360 * 4), pack = e.rt_alloc(20000 * 40);
    let painted = 0;
    for (let round = 0; round < rounds; round++) {
        const plain = rnd() < 0.5, count = 1 + ri(300), d = D(), at = t >>> 3;
        e.rt_pen_color(t, BigInt(0));
        e.rt_pen_size(t, plain ? 1 : pick([1, 2, 600, 20]));
        e.rt_pen_param(t, 3, plain ? 0 : pick([0, 0, 50, 100]));
        for (let i = 0; i < count; i++) {
            if (rnd() < 0.3) e.rt_pen_param(t, 0, ri(100));
            D()[at] = plain || rnd() < 0.7 ? ri(479) - 239 : rnd() * 600 - 300;
            D()[at + 1] = plain || rnd() < 0.7 ? ri(359) - 179 : rnd() * 400 - 200;
            e.rt_pen_down(t);
        }
        const u = U(), g = F(), from = u[cmd >>> 2], n = u[(cmd + 4) >>> 2];
        let flags = 0, outside = 0;
        for (let i = 0; i < n; i++) {
            const l = g.subarray((from >>> 2) + i * 10, (from >>> 2) + i * 10 + 10), off = !(l[3] > 0) || Math.abs(l[6]) >= 240 || Math.abs(l[7]) >= 180;
            if (l[8] || l[9]) flags |= 3;
            else if (l[4] !== 1 || l[3] < 1 || (l[6] - 0.5) % 1 || (l[7] - 0.5) % 1) flags |= 2;
            if (off) { flags |= 4; outside++; }
            if (l[4] > 512) flags |= 8;
        }
        const got = u[(cmd + 48) >>> 2];
        // Saying too much only costs the short cut.
        if (flags & ~got || (plain && got !== flags) || u[(cmd + 52) >>> 2] !== outside) fail('summary', {got, flags, outside, gotOutside: u[(cmd + 52) >>> 2]});
        if (!(flags & 7)) {
            painted++;
            const want = new Uint32Array(480 * 360);
            for (let i = 0; i < n; i++) {
                const l = g.subarray((from >>> 2) + i * 10, (from >>> 2) + i * 10 + 10), c = x => Math.floor(f32(f32(x * 255) + 0.5));
                want[(Math.floor(l[7] + 180) * 480) + Math.floor(l[6] + 240)] = (0xff000000 | c(l[2]) << 16 | c(l[1]) << 8 | c(l[0])) >>> 0;
            }
            for (const whole of [true, false]) {
                if (whole) e.rt_pen_raster_int1_lines(from, 0, n, 480, 360, rgba);
                else {
                    for (let i = 0; i < n; i++) for (const [j, w] of [0, 1, 2, 3, 4, 6, 7].entries()) F()[(pack >>> 2) + i * 7 + j] = F()[(from >>> 2) + i * 10 + w];
                    e.rt_pen_raster_int1(pack, n, 480, 360, rgba);
                }
                const picture = U().subarray(rgba >>> 2, (rgba >>> 2) + 480 * 360), at = want.findIndex((x, i) => x !== picture[i]);
                if (at !== -1) fail('painted', whole, at, picture[at].toString(16), want[at].toString(16));
            }
        }
        e.rt_cmd_reset();
    }
    console.log(`summaries: ${rounds} seen, ${painted} painted, ${bad - start} bad`);
}

// What of a frame need not be drawn: the pen layer as the list of everything painted since it was wiped.
{
    const start = bad, t = sprite(), plans = [0, 0, 0, 0];
    const run = op => { const at = t >>> 3; if (op[0] === 'line') { D()[at] = op[1]; e.rt_pen_down(t); } else { D()[at] = op[1]; e.rt_pen_stamp(t); } };
    const same = (a, b) => a.length === b.length && a.every((x, i) => x[0] === b[i][0] && x[1] === b[i][1]);
    // The commands from run `run`, `skip` into it, told as operations
    const told = (firstRun, skip) => {
        const u = U(), g = F(), list = [];
        for (let r = firstRun; r < u[(cmd + 28) >>> 2]; r++) {
            const at = (u[(cmd + 24) >>> 2] >>> 2) + r * 3;
            for (let i = r === firstRun ? skip : 0; i < u[at + 2]; i++) list.push(u[at] === 0 ?
                ['line', g[(u[cmd >>> 2] >>> 2) + (u[at + 1] + i) * 10 + 6]] : ['stamp', g[(u[(cmd + 12) >>> 2] >>> 2) + (u[at + 1] + i) * 16 + 1]]);
        }
        return list;
    };
    let layer = [], last = null, ops = [];
    for (let round = 0; round < rounds * 20; round++) {
        const cleared = rnd() < 0.6, k = rnd();
        if (k < 0.35) ops = ops.concat(Array.from({length: ri(4)}, () => [pick(['line', 'stamp']), ri(9) + 0.5]));
        else if (k < 0.5) ops = Array.from({length: ri(8)}, () => [pick(['line', 'stamp']), ri(9) + 0.5]);
        else if (k < 0.6 && ops.length) { ops = ops.slice(); ops[ri(ops.length)] = ['line', ri(9) + 0.5]; }
        else if (k < 0.65) ops = [];
        if (ops.length > 40) ops = [];
        if (cleared) e.rt_pen_clear();
        ops.forEach(run);
        const now = told(0, 0), want = cleared ? now : layer.concat(now), plan = now.length ? e.rt_pen_plan() : 0;
        plans[plan]++;
        if (plan === 1) { if (!cleared || !same(layer, want)) fail('not a repeat', layer.length, want.length); }
        else if (plan === 2) {
            const u = U(), rest = told(u[(cmd + 108) >>> 2], u[(cmd + 120) >>> 2]);
            if (!cleared || !same(layer.concat(rest), want)) fail('not a longer frame', layer.length, rest.length, want.length);
        } else if (plan === 3) {
            // Painted once more, it stays the same commands on the same layer.
            if (cleared || !last || !same(last, now)) fail('not the same again');
        }
        layer = plan === 3 ? layer.concat(now) : want;
        if (layer.length > 4000) { layer = []; e.rt_cmd_reset(); e.rt_pen_clear(); last = null; }
        else if (cleared || now.length) last = cleared && !now.length ? null : now;
        e.rt_cmd_reset();
    }
    console.log(`plans: ${plans}, ${bad - start} bad`);
}
if (bad) process.exit(1);
