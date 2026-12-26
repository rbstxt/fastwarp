// What rt.wasm works out for the renderer about the waiting pen commands, against plain re-tellings:
// which stamps show and where, which lines can be left out, and which part of a frame is on the pen
// layer already.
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
    U()[(t + 168) >>> 2] = 0x00ff0000; for (const at of [172, 268]) F()[(t + at) >>> 2] = 1; return t; };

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

// Sprites: which are drawn, where, and whether anything changed
{
    const start = bad, COSTUMES = 40, metrics = e.rt_metrics(COSTUMES), sizes = [], MOST = 60;
    for (let i = 0; i < COSTUMES; i++) {
        const w = pick([0, 2, 33.5, 480, 960, rnd() * 500]), h = pick([0, 2, 21.25, 360, 720, rnd() * 400]);
        const m = [w, h, pick([w / 2, 0, rnd() * w]), pick([h / 2, 0, rnd() * h])];
        D().set(m, (metrics >>> 3) + i * 4); sizes.push(m);
    }
    const all = Array.from({length: MOST}, sprite), list = e.rt_alloc(MOST * 4), out = e.rt_alloc(MOST * 96), seen = e.rt_alloc(8 + MOST * 112);
    const affine = new Affine(), bounds = new Bounds(), fx = new Float64Array(7), raw = new Float64Array(7);
    let told = 0, drawn = 0;
    const number = () => pick([100, -100, 25, 1e9, -1e9, NaN, Infinity, rnd() * 300 - 150, 99.8, 99.9]);
    const change = t => {
        const d = D(), u = U(), at = t >>> 3;
        u[(t + 188) >>> 2] = ri(COSTUMES); u[(t + 96) >>> 2] = ri(4); u[(t + 108) >>> 2] = pick([0, 0, 1, 2]); u[(t + 100) >>> 2] = rnd() < 0.8 ? 1 : 0;
        d[at] = pick([0, ri(481) - 240, rnd() * 900 - 450, -0.5]); d[at + 1] = pick([0, ri(361) - 180, rnd() * 700 - 350, 0.5]);
        d[at + 2] = pick([90, 90, 0, 180, -90, 45, rnd() * 360 - 180]); d[at + 3] = pick([100, 100, 50, 200, 5, rnd() * 300, 100.5, 50.00000001]);
        for (let k = 0; k < 7; k++) d[at + 5 + k] = rnd() < 0.8 ? 0 : number();
    };
    all.forEach(change);
    for (let round = 0; round < rounds; round++) {
        const n = 1 + ri(MOST), halfW = pick([240, 240, 320, 213.5]), halfH = 180, fbx = pick([1, 2, 1.5]), fby = pick([fbx, 1]), hq = ri(2);
        for (const t of all) if (rnd() < 0.3) change(t);
        U().set(all.slice(0, n), list >>> 2);
        all.forEach((t, i) => { U()[(t + 124) >>> 2] = i === 0 && round & 1 ? 1 : 0; });
        const kept = e.rt_sprites_prep(list, n, halfW, halfH, fbx, fby, hq, out);
        const f = F(), u = U(), d = D();
        let k = 0;
        for (let i = 0; i < n; i++) {
            const t = all[i], at = t >>> 3, stage = u[(t + 124) >>> 2], gid = u[(t + 188) >>> 2] + u[(t + 96) >>> 2];
            if ((!stage && !u[(t + 100) >>> 2]) || gid >= COSTUMES) continue;
            told++;
            const [w, h, cx, cy] = sizes[gid], dir = d[at + 2], size = d[at + 3], rot = u[(t + 108) >>> 2];
            for (let j = 0; j < 7; j++) raw[j] = d[at + 5 + j];
            const mask = convertEffects(raw, fx), turn = rot ? 90 : dir, sx = rot === 1 && dir < 0 ? -size : size;
            computeDrawableAffine(affine, d[at], d[at + 1], turn, sx, size, w, h, cx, cy, !!hq);
            aabbFromAffine(affine, bounds);
            if (fx[6] < 0.0019) continue;
            if ((mask & 30) === 0 && (bounds.right < -halfW || bounds.left > halfW || bounds.top < -halfH || bounds.bottom > halfH)) continue;
            const o = (out >>> 2) + k * 24, lean = Math.abs(affine.m1) + Math.abs(affine.m4);
            if (k >= kept || u[o + 14] !== gid) { fail('sprite left out', {i, gid, dir, size, raw: [...raw]}); break; }
            const area = Math.min(bounds.width, halfW * 2) * Math.min(bounds.height, halfH * 2);
            const want = [affine.m0, affine.m1, affine.m4, affine.m5, affine.m12, affine.m13, ...fx, mask, , , sx * fbx, size * fby, area, turn];
            want.forEach((x, j) => { if (!Object.is(f32(x) + 0, f[o + j] + 0)) fail('sprite word', j, x, f[o + j], {gid, dir, size, rot, raw: [...raw]}); });
            if (d[(o >>> 1) + 10] !== sx * fbx || d[(o >>> 1) + 11] !== size * fby) fail('sprite scale');
            const near = x => Math.abs(x) > 99 && Math.abs(x) < 101;
            const covers = fx[6] === 1 && (mask & 31) === 0 && lean < 1e-3 && Math.abs(affine.m0) * 0.5 - Math.abs(affine.m12) - lean >= halfW - 1e-3 &&
                Math.abs(affine.m5) * 0.5 - Math.abs(affine.m13) - lean >= halfH - 1e-3;
            const flags = (turn % 90 === 0 ? 1 : 0) | (bounds.width * bounds.height > 4000 ? 2 : 0) | (near(sx * fbx) && near(size * fby) ? 4 : 0) | (stage ? 8 : 0) | mask << 4 | (covers ? 2048 : 0);
            if (u[o + 15] !== flags) fail('sprite flags', u[o + 15], flags, {dir, size, rot, raw: [...raw]});
            k++; drawn++;
        }
        if (k !== kept) fail('sprites kept', kept, 'instead of', k);
        e.rt_sprites_same(list, n, seen);
        if (!e.rt_sprites_same(list, n, seen)) fail('the same sprites seem changed');
        const t = pick(all.slice(0, n)), shows = u[(t + 100) >>> 2] || u[(t + 124) >>> 2];
        const [word, size] = pick([[0, 8], [1, 8], [2, 8], [3, 8], [5 + ri(7), 8], [24, 4], [27, 4], [47, 4]]);
        if (size === 8) d[(t >>> 3) + word] = Object.is(d[(t >>> 3) + word], 12.5) ? 13 : 12.5; else u[(t >>> 2) + word] ^= 1;
        if (e.rt_sprites_same(list, n, seen) !== (shows ? 0 : 1)) fail('a change was missed', word);
        d[(t >>> 3) + 4] += 1; u[(t >>> 2) + 26] ^= 1;
        if (!e.rt_sprites_same(list, n, seen)) fail('volume and dragging do not show');
        if (size !== 8) u[(t >>> 2) + word] ^= 1;
    }
    console.log(`sprites: ${told} seen, ${drawn} drawn, ${bad - start} bad`);
}

// Lines: which are left out, and that runs keep their order while the lines are sent at once
{
    const start = bad, t = sprite(), g = e.rt_alloc(32 + 1024 * 12) >>> 0;
    let left = 0, parts = 0;
    const pushLine = odd => {
        e.rt_pen_down(t);
        const wild = rnd() < odd, a = wild ? pick([0, 0, 0.5, 1]) : 1, far = wild && rnd() < 0.5, dot = rnd() < 0.5;
        const x = rnd() * 480 - 240 + (far ? pick([-480, 480, 300, -241]) : 0), y = rnd() * 360 - 180 + (far ? pick([360, -360, 181]) : 0);
        const dx = dot ? pick([0, -0]) : rnd() * 600 - 300, dy = dot ? 0 : rnd() * 600 - 300, u = U();
        const at = (u[cmd >>> 2] >>> 2) + (u[(cmd + 4) >>> 2] - 1) * 8;
        F().set([x, y, dx, dy, pick([1, 2, 5.5, 100, wild ? 1000 : 3]), Math.hypot(dx, dy), 0, a], at);
        u[at + 6] = ri(0xffffffff);
    };
    for (let round = 0; round < rounds * 4; round++) {
        e.rt_cmd_reset();
        const odd = pick([0, 0.05, 0.6, 1]), count = 1 + ri(80), dense = rnd();
        for (let i = 0; i < count; i++) {
            if (rnd() < 0.15 * dense) { D()[t >>> 3] = i; e.rt_pen_stamp(t); continue; }
            pushLine(odd);
        }
        if (rnd() < 0.5) U()[(cmd + 56) >>> 2] = ri(count);
        const u = U(), c = cmd >>> 2, lines = u[c] >>> 2, runs = u[c + 6] >>> 2, runCount = u[c + 7], halfW = pick([240, 240, 320]), halfH = 180, most = pick([200000, 200000, 1024 + ri(9), 7]);
        const from = ri(Math.min(3, runCount)), skip = Math.min(u[runs + from * 3 + 2] - 1, ri(3));
        const want = [], sifted = halfW !== 240 || u[(cmd + 56) >>> 2] * 2 >= u[c + 1];
        for (let r = from; r < runCount; r++) {
            const [kind, first, many] = u.subarray(runs + r * 3, runs + r * 3 + 3), s = r === from ? skip : 0;
            for (let i = first + s; i < first + many; i++) {
                if (kind) { want.push('stamp ' + i); continue; }
                const l = [...F().subarray(lines + i * 8, lines + i * 8 + 8)], ra = l[4] / 2 + 1.4142135623730951, beyond = (a, b, half) => (a < -half - ra && b < -half - ra) || (a > half + ra && b > half + ra);
                want.push({l, must: l[7] > 0 && !beyond(l[0], l[0] + l[2], halfW) && !beyond(l[1], l[1] + l[3], halfH)});
            }
        }
        u.set([from, skip], g >>> 2);
        const got = [];
        for (let more = 1; more;) {
            more = e.rt_pen_gather(g, halfW, halfH, most);
            const v = U(), h = g >>> 2, at = v[h + 2] >>> 2, many = v[h + 3];
            if (many > most) fail('too many lines at once', many, most);
            parts++;
            let last = -1;
            for (let r = 0; r < v[h + 4]; r++) {
                const [kind, first, n] = v.subarray(h + 8 + r * 3, h + 11 + r * 3);
                if (kind === last && kind === 0) fail('two runs of lines side by side');
                last = kind;
                for (let i = first; i < first + n; i++) got.push(kind ? 'stamp ' + i : [...F().subarray(at + i * 8, at + i * 8 + 8)]);
            }
        }
        let k = 0;
        for (const w of want) {
            const x = got[k];
            if (typeof w === 'string' ? x === w : Array.isArray(x) && w.l.every((y, j) => Object.is(y, x[j]))) { k++; continue; }
            if (typeof w === 'string' || w.must || !sifted) { fail('left out', w, 'round', round); break; }
            left++;
        }
        if (k !== got.length) fail('drawn', got.length, 'instead of', k);
    }
    e.rt_cmd_reset();
    console.log(`lines: ${left} left out, ${parts} times sent, ${bad - start} bad`);
}

// The number of lines that may not show, counted while they are recorded
{
    const start = bad, t = sprite();
    let seen = 0;
    for (let round = 0; round < rounds; round++) {
        const at = t >>> 3;
        e.rt_pen_color(t, BigInt(0));
        e.rt_pen_size(t, pick([1, 2, 600, 20]));
        for (let i = 1 + ri(300); i--;) {
            if (rnd() < 0.1) e.rt_pen_param(t, 3, pick([0, 0, 50, 100]));
            D()[at] = rnd() * 600 - 300;
            D()[at + 1] = rnd() * 400 - 200;
            e.rt_pen_down(t);
        }
        const u = U(), g = F(), from = u[cmd >>> 2] >>> 2, n = u[(cmd + 4) >>> 2];
        let outside = 0;
        for (let i = 0; i < n; i++) { const l = g.subarray(from + i * 8, from + i * 8 + 8); if (!(l[7] > 0) || Math.abs(l[0]) >= 240 || Math.abs(l[1]) >= 180) outside++; }
        if (u[(cmd + 56) >>> 2] !== outside) fail('outside', outside, u[(cmd + 56) >>> 2]);
        seen += n;
        e.rt_cmd_reset();
    }
    console.log(`counted: ${seen} lines, ${bad - start} bad`);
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
                ['line', g[(u[cmd >>> 2] >>> 2) + (u[at + 1] + i) * 8]] : ['stamp', g[(u[(cmd + 12) >>> 2] >>> 2) + (u[at + 1] + i) * 16 + 1]]);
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
