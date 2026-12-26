// The batch of pictures that rt.wasm puts together, against the JavaScript it replaced (batch-reference.js): every
// picture that reaches the GPU, on which texture, drawn by a program that has its effects, and what hides others.
// usage: node tests/rt/batch.mjs [seed] [rounds]
import fs from 'node:fs';
import {Batch} from '../../web/render/batch.js';
import {findCover} from '../../web/render/cover.js';
import {cellsOf, solidRects, moveBox, gridCover, gridSolid, tintColor} from './batch-reference.js';
const bytes = fs.readFileSync(process.env.RT_WASM || new URL('../../dist/rt.wasm', import.meta.url));
let seed = +(process.argv[2] ?? 1);
const rounds = +(process.argv[3] ?? 60);
const rnd = () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
const ri = n => Math.floor(rnd() * n), pick = a => a[ri(a.length)], f32 = Math.fround;
let bad = 0, pictures = 0, hidden = 0, draws = 0, gridded = 0;
const fail = (...what) => { if (bad++ < 8) console.log(...what); };

// Pixels with one or more boxes of color; some opaque, some of one color
const paint = (w, h) => {
    const data = new Uint32Array(w * h), one = rnd() < 0.5, color = ri(0x1000000);
    for (let k = pick([0, 1, 1, 2, 3]); k > 0; k--) {
        const x0 = pick([0, 0, ri(w)]), y0 = pick([0, 0, ri(h)]), x1 = pick([w, x0 + 1 + ri(w - x0)]), y1 = pick([h, y0 + 1 + ri(h - y0)]);
        const c = ((one ? color : ri(0x1000000)) | (pick([255, 255, 255, 220, 90]) << 24)) >>> 0;
        for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) data[(y * w) + x] = c;
    }
    return data;
};
let proof = null; // the pixels that a drawing gives when it is drawn once more
globalThis.document = {createElement: () => ({getContext: () => ({setTransform () {}, drawImage () {}, getImageData: (x, y, w, h) => ({data: {buffer: proof(w, h).buffer}})})})};

for (let round = 0; round < rounds; round++) {
    const e = new WebAssembly.Instance(new WebAssembly.Module(bytes), {}).exports;
    e.rt_init();
    const rt = {memory: e.memory, ...e};
    const COSTUMES = 1 + ri(40), stageW = pick([480, 480, 640]), stageH = 360, area = stageW * stageH;
    const instancePrograms = [];
    for (let f = 0; f < 64; f++) if (f === 0 || f === 32 || f === 31 || rnd() < 0.5) instancePrograms[f] = {ready: true};
    const made = {pictures: [], solids: [], hiding: []};
    let units = new Array(14).fill(null), group = null, views = null;
    const renderer = {
        instancePrograms, parallelCompile: null, drawStats: {lines: 0}, stageWidth: stageW, stageHeight: stageH, penTexture: 'pen', solids: null,
        _memoryViews: ({buffer}) => (views && views.buffer === buffer ? views : views = {buffer, u8: new Uint8Array(buffer), i32: new Int32Array(buffer), u32: new Uint32Array(buffer), f32: new Float32Array(buffer), f64: new Float64Array(buffer)}),
        _clearUnit: i => { units[i] = null; },
        _bindUnit: (i, texture, linear) => { if (!texture) fail('a unit gets a texture that is gone'); units[i] = {texture, linear}; },
        _drawSolids: (data, from, count) => { made.solids.push(...data.slice(from, from + (count * 12))); made.hiding.push(made.pictures.length); },
        _drawInstances: (features, unit, first, count) => {
            draws++;
            if (!instancePrograms[features]) fail('a program that is not ready');
            if (first !== group.next) fail('pictures left out between draws', first, group.next);
            group.next = first + count;
            for (let i = first; i < first + count; i++) {
                const d = group.data.slice(i * 29, (i + 1) * 29), w = new Uint32Array(d.buffer, d.byteOffset, 29);
                const packed = w[28], slot = packed & 15, mask = (packed >>> 4) & 511;
                if ((features & 32) && slot !== unit) fail('one texture was promised', slot, unit);
                if ((mask & 31 & ~features) !== 0) fail('the program lacks an effect', mask, features);
                w[28] = packed & ~15;
                made.pictures.push({d, unit: units[slot]});
            }
        },
        gl: {bindBuffer () {}, depthMask () {}, disable () {}, bufferData: (target, data, usage, from, count) => { group = {data: data.slice(from, from + count), next: 0}; made.total = (made.total || 0) + (count / 29); }}
    };
    // The store: pictures are made when they are first asked for, and sometimes a texture goes.
    const holders = new Set();
    const store = {
        costumes: [], holders, time: 1, batch: null,
        variantFor (costume, sx, sy) {
            const level = costume.type === 'bitmap' ? 0 : store.level(costume, sx, sy), known = costume.variants.get(level);
            if (known) return known;
            if (costume.empty) return null;
            let holder = rnd() < 0.6 && [...holders].find(h => h.shared && h.variants.length < 12);
            if (!holder) { holder = {texture: {}, shared: rnd() < 0.7, lastUse: 0, variants: []}; holders.add(holder); }
            const size = pick([256, 512, 1024]), w = 10 + ri(size - 10), h = 10 + ri(size - 10), x = holder.shared ? ri(size - w) : 0, y = holder.shared ? ri(size - h) : 0;
            const tw = holder.shared ? size : w, th = holder.shared ? size : h;
            const variant = {holder, costume, level, texture: holder.texture, inAtlas: holder.shared, textureWidth: tw, textureHeight: th,
                u: x / tw, v: y / th, uw: w / tw, vh: h / th, u0: (x + 0.5) / tw, v0: (y + 0.5) / th, u1: (x + w - 0.5) / tw, v1: (y + h - 0.5) / th};
            holder.variants.push(variant);
            costume.variants.set(level, variant);
            store.batch.variant(variant);
            return variant;
        },
        level (costume, sx, sy) {
            const s = Math.max(Math.abs(sx), Math.abs(sy));
            return Math.max(0, Math.min(costume.maxLevel, Math.ceil(Math.log2(s / 100)) + 8));
        }
    };
    renderer.costumes = store;
    const metrics = e.rt_metrics(COSTUMES), known = [];
    for (let id = 0; id < COSTUMES; id++) {
        const svg = rnd() < 0.5, width = pick([20, 48, 100, 480, 960]), height = pick([20, 48, 100, 360, 720]);
        new Float64Array(e.memory.buffer).set([width, height, width / 2, height / 2], (metrics >>> 3) + (id * 4));
        const w = pick([16, 48, 96]), h = pick([16, 48, 90]), data = paint(w, h);
        const costume = {id, type: svg ? 'svg' : 'bitmap', width, height, pixelWidth: w, pixelHeight: h, maxLevel: svg ? 8 + ri(4) : 0, variants: new Map(), empty: svg && rnd() < 0.05,
            sourceSize: 100, source: {}, imageLoaded: true, silhouette: {_width: w, _height: h, _colorData: new Uint8Array(data.buffer)}};
        if (svg) costume.data = data;
        if (svg && rnd() < 0.7) costume.cover = findCover({...costume, type: 'bitmap'});
        store.costumes.push(costume);
        known.push({farea: 0});
    }
    // A drawing is measured on a canvas; there, the same pixels again.
    let measured = null;
    proof = (w, h) => { const c = measured, out = new Uint32Array(w * h); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) out[(y * w) + x] = c.data[(Math.floor(y * c.pixelHeight / h) * c.pixelWidth) + Math.floor(x * c.pixelWidth / w)]; return out; };
    const batch = new Batch(renderer, rt), h = batch.at >>> 2;
    const examine = batch._examine.bind(batch);
    batch._examine = costume => { measured = costume; return examine(costume); };
    // What the reference knows of a cover
    const reference = costume => {
        const k = known[costume.id], {cover} = costume;
        if (!cover) return null;
        if (k.from !== cover) {
            k.from = cover;
            k.cover = {box: cover.box, filled: cover.filled, opaque: cover.opaque && cover.opaque.slice(), color: cover.color, cells: cellsOf(cover.filled, cover.box), wanted: 0, same: 0,
                solid: costume.type === 'bitmap' && cover.opaque && cover.box.length ? solidRects(cover.opaque) : []};
            k.cover.unproven = costume.type !== 'bitmap' && !!cover.opaque && cover.box.length > 0 && cover.opaque.includes(1);
        }
        return k.cover;
    };
    let covered = false;
    for (let frame = 0; frame < 40; frame++) {
        store.time++;
        batch.frame(store.time);
        const sprites = rnd() < 0.5, stride = sprites ? 96 : 80, few = rnd() < 0.6, count = pick([1, 5, 60, 300, frame % 20 === 19 ? 1500 : 200]), out = e.rt_alloc(count * stride) >>> 0;
        const {f32: F, u32: U, f64: D} = renderer._memoryViews(rt.memory);
        const layerAt = rnd() < 0.3 ? ri(count) : -1;
        const some = few ? Array.from({length: 1 + ri(3)}, () => ri(COSTUMES)) : null, still = rnd() < 0.7, fisheye = pick([0.5, 1.5, 0.02, 3]);
        for (let i = 0; i < count; i++) {
            const o = (out + (i * stride)) >>> 2, gid = some ? pick(some) : ri(COSTUMES);
            for (let k = 0; k < 6; k++) F[o + k] = rnd() * 800 - 400;
            const mask = pick([0, 0, 0, 1, 32, 33, 64, 2, 2, 4, 6, 8, 9, 16, 34, 127]), scale = pick([100, 100, 100.4, 37, 60, 180, 260, 700, 2]) * (rnd() < 0.2 ? -1 : 1);
            const fx = [rnd(), 1, 0, 0, 1, 0, 1];
            if (!(mask & 1)) fx[0] = 0;
            if (mask & 2) fx[1] = still ? fisheye : pick([rnd() * 3, 0.03, 1]);
            if (mask & 4) fx[2] = still ? 0.75 : rnd() * 6 - 3;
            if (mask & 8) fx[3] = pick([rnd() * 5, 20, 47, 500]);
            if (mask & 16) fx[4] = 3;
            if (mask & 32) fx[5] = rnd() * 2 - 1;
            if (mask & 64) fx[6] = rnd() * 0.9 + 0.05;
            F.set(fx, o + 6);
            F[o + 13] = mask;
            U[o + 14] = gid;
            const size = pick([100, 3000, 5000, area * 0.2, area * 0.5, area]), exact = Math.abs(scale) > 99 && Math.abs(scale) < 101;
            U[o + 15] = (rnd() < 0.6 ? 1 : 0) | (size > 4000 ? 2 : 0) | (exact ? 4 : 0) | (mask << 4);
            F[o + 16] = scale; F[o + 17] = scale; F[o + 18] = size; F[o + 19] = 90;
            if (sprites) { D[(o >>> 1) + 10] = scale; D[(o >>> 1) + 11] = scale; }
        }
        const input = F.slice(out >>> 2, (out + (count * stride)) >>> 2), inputU = new Uint32Array(input.buffer);
        made.pictures.length = made.solids.length = made.hiding.length = 0;
        const before = store.costumes.map(c => c.cover);
        const cut = layerAt < 0 ? count : layerAt;
        // Proofs are asked for in the middle but arrive afterwards.
        measured = null;
        const proveAt = () => { const id = renderer._memoryViews(rt.memory).u32[h + 20]; if (id) measured = store.costumes[id - 1]; return id; };
        const add = (from, to) => {
            const run = rt.rt_batch;
            batch.rt = {...rt, rt_batch: (...a) => { const r = run(...a); if (!r) proveAt(); return r; }};
            batch.add(out, from, to, stride);
            batch.rt = rt;
        };
        // ---- what JavaScript made of it. Covers appear while the frame is put together, so it is asked afterwards.
        const farea = known.map(() => 0);
        const expected = [], solids = [], groupStart = [];
        let provenThisFrame = 0;
        const refer = (from, to) => {
            for (let i = from; i < to; i++) {
                const o = i * (stride / 4), gid = inputU[o + 14], costume = store.costumes[gid], flags = inputU[o + 15], mask = (flags >>> 4) & 127, size = input[o + 18];
                const level = costume.type === 'bitmap' ? 0 : store.level(costume, input[o + 16], input[o + 17]), variant = costume.variants.get(level);
                if (!variant) { if (!costume.empty) fail('no picture was made', costume.id, level); continue; }
                farea[gid] += size;
                let cover = reference(costume);
                const large = (flags & 2) !== 0;
                // Found in this very frame: only from the record on whose turn it was.
                if (cover && !before[gid] && !(known[gid].since === frame || known[gid].since < frame)) {
                    if ((large || (mask & 33)) && farea[gid] > area * 3) known[gid].since = frame; else cover = null;
                }
                const nearest = costume.type === 'bitmap' || ((flags & 5) === 5 && (mask & 30) === 0);
                const fx = [...input.slice(o + 6, o + 13)], tint = [0, 0, 0];
                let parts = [0, 0, 1, 1], draw = mask, across = 0, down = 0;
                if (cover) {
                    if (large && !(mask & 24)) {
                        const moving = (mask & 6) !== 0;
                        if (!moving && (flags & 1)) parts = cover.cells;
                        else {
                            const fe = moving ? fx[1] : 1, wh = moving ? fx[2] : 0;
                            if (!(fe < 0.05)) {
                                if (cover.fisheye !== fe || cover.whirl !== wh) {
                                    cover.fisheye = fe; cover.whirl = wh;
                                    const b = cover.box;
                                    if (!moving) cover.moved = b;
                                    else if (wh === 0 && fe <= 1 && b.length === 4 && b[0] <= 0.5 && b[2] >= 0.5 && b[1] <= 0.5 && b[3] >= 0.5) cover.moved = b;
                                    else cover.moved = moveBox(b, fe, wh !== 0);
                                    cover.grid = cover.gridSolid = null; cover.same = 0;
                                }
                                cover.same++;
                                parts = wh !== 0 || size <= area * 0.25 || cover.same < 4 ? cover.moved : (cover.grid ||= gridCover(cover, cover.moved, fe));
                                if (parts === cover.grid) gridded++;
                            }
                        }
                    }
                    if (cover.color && (mask & 33)) { tintColor(cover.color, fx, mask, tint); draw = (mask & ~33) | 256; }
                }
                if (((mask & 31) === 8 || (draw & 31) === 8) && costume.width / fx[3] <= 3 && costume.height / fx[3] <= 3) { across = costume.width / fx[3]; down = costume.height / fx[3]; draw &= ~8; }
                const tinted = (draw & 256) !== 0, first = expected.length;
                const put = (part, place) => {
                    const d = new Float32Array(29);
                    d.set([...part, variant.u0, variant.v0, variant.u1, variant.v1,
                        place.u, place.v, place.uw, place.vh,
                        tinted ? tint[0] : fx[0], fx[1], fx[2], fx[3],
                        input[o], input[o + 1], input[o + 2], input[o + 3], input[o + 4], input[o + 5],
                        costume.width, costume.height,
                        fx[4], tinted ? tint[2] : fx[5], fx[6], tint[1]]);
                    const across = nearest && variant.inAtlas && place === variant ? variant.textureWidth : 0;
                    expected.push({d, packed: (draw << 4) | (across << 13), texture: variant.texture, linear: !nearest, i});
                };
                if (across || down) {
                    for (let y = 0; y < down; y++) for (let x = 0; x < across; x++) put([x / across, y / down, Math.min(1, (x + 1) / across), Math.min(1, (y + 1) / down)], {
                        u: Math.min(variant.u1, Math.max(variant.u0, variant.u + ((x + 0.5) / across * variant.uw))), v: Math.min(variant.v1, Math.max(variant.v0, variant.v + ((y + 0.5) / down * variant.vh))), uw: 0, vh: 0});
                    continue;
                }
                for (let p = 0; p < parts.length; p += 4) put(parts.slice(p, p + 4), variant);
                if (covered && large && cover && expected.length > first && fx[6] === 1 && !(draw & 28)) {
                    if (cover.unproven && farea[gid] > area * 6 && ++cover.wanted > 24 && !provenThisFrame && !frameExamined) provenThisFrame = gid + 1;
                    if (cover.solid.length && (costume.type === 'bitmap' || Math.max(variant.uw * variant.textureWidth, variant.vh * variant.textureHeight) >= 250)) {
                        let sp = cover.solid;
                        if (draw & 2) sp = cover.fisheye !== fx[1] || cover.whirl !== fx[2] || cover.same < 12 ? [] : (cover.gridSolid ||= gridSolid(cover, cover.moved, cover.fisheye));
                        for (let p = 0; p < sp.length; p += 4) solids.push({m: input.slice(o, o + 6), first, part: sp.slice(p, p + 4)});
                    }
                }
            }
        };
        let frameExamined = false;
        for (const [from, to, layer] of [[0, cut, false], [cut, count, layerAt >= 0]]) {
            if (layer) {
                batch.addLayer(stageW, stageH, 0.001, 0.002, true);
                const d = new Float32Array(29);
                d.set([0, 0, 1, 1, 0.001, 0.002, 1 - 0.001, 1 - 0.002, 0, 0, 1, 1, 0, 1, 0, 0,
                    -stageW, 0, 0, -stageH, 0, 0, stageW, stageH, 1, 0, 1, 0]);
                expected.push({d, packed: 0, texture: 'pen', linear: false, i: 'layer'});
            }
            const wasExamined = store.costumes.map(c => c.cover);
            const pre = store.costumes.map(c => c.cover && c.cover.opaque && c.cover.opaque.slice());
            add(from, to);
            frameExamined = renderer._memoryViews(rt.memory).u32[h + 11] !== 0 && !measured ? true : store.costumes.some((c, i) => c.cover && !wasExamined[i] && c.type === 'svg') || frameExamined;
            const proven = measured && store.costumes.some(c => c === measured && wasExamined[c.id]) ? measured : null;
            refer(from, to);
            // A proof clears doubtful cells; the old way used them within the frame, the new one from the next record list on.
            for (const c of store.costumes) {
                const k = known[c.id].cover;
                if (!k || !k.unproven || !c.cover || !c.cover.opaque) continue;
                if (pre[c.id] && c === proven && provenThisFrame === c.id + 1) { k.opaque = c.cover.opaque.slice(); k.unproven = false; k.solid = solidRects(k.opaque); k.gridSolid = null; }
            }
        }
        const areaBefore = expected.length;
        batch.draw();
        if (made.pictures.length !== areaBefore) { fail('pictures', made.pictures.length, 'for', areaBefore, 'round', round, 'frame', frame); break; }
        for (let k = 0; k < expected.length; k++) {
            const a = made.pictures[k], b = expected[k];
            if (!a.unit || a.unit.texture !== b.texture || a.unit.linear !== b.linear) { fail('texture of', b.i, a.unit && a.unit.linear, b.linear); break; }
            const off = b.d.findIndex((x, j) => j < 28 && !(Object.is(x, a.d[j]) || Math.abs(x - a.d[j]) < 2e-6 * Math.max(1, Math.abs(x)) || (x === 0 && a.d[j] === 0)));
            if (off >= 0) { fail('word', off, 'of', b.i, a.d[off], 'for', b.d[off], 'round', round, 'frame', frame); break; }
            const packed = new Uint32Array(a.d.buffer, a.d.byteOffset, 29)[28];
            if (packed !== b.packed) { fail('packed', b.i, packed, 'for', b.packed, 'round', round, 'frame', frame); break; }
        }
        pictures += expected.length;
        // Solid parts: those that were used must be among the expected, with the same places
        if (made.solids.length && made.hiding.length === 1 && made.hiding[0] === 0) {
            const n = made.solids.length / 12;
            hidden += n;
            if (n !== Math.min(4096, solids.length)) fail('solids', n, 'for', solids.length, 'round', round, 'frame', frame);
            else for (let k = 0; k < n; k++) {
                const got = made.solids.slice(k * 12, (k + 1) * 12), want = [...solids[k].m, solids[k].first - 0.5, 0, ...solids[k].part.map(f32)];
                if (want.some((x, j) => Math.abs(x - got[j]) > 2e-6 * Math.max(1, Math.abs(x)))) { fail('solid', k, got, want); break; }
            }
        }
        covered = renderer._memoryViews(rt.memory).u32[h + 28] !== 0;
        e.rt_free(out);
        if (rnd() < 0.15 && holders.size) { // a texture goes
            const holder = pick([...holders]);
            batch.drop(holder);
            for (const variant of holder.variants) variant.costume.variants.delete(variant.level);
            holders.delete(holder);
        }
        if (bad) break;
    }
    batch.release();
    if (bad) break;
}
// near_pow through the box that a fisheye moves
{
    const e = new WebAssembly.Instance(new WebAssembly.Module(bytes), {}).exports;
    e.rt_init();
    const at = e.rt_alloc(32) >>> 0;
    for (let i = 0; i < 20000; i++) {
        const x = rnd(), y = rnd(), box = [x, y, x + (rnd() * (1 - x)), y + (rnd() * (1 - y))], fisheye = pick([rnd(), rnd() * 4, 1, 60, 0.05]), whirled = rnd() < 0.5;
        new Float64Array(e.memory.buffer).set(box, at >>> 3);
        e.rt_cover_move(at, fisheye, whirled ? 1 : 0);
        const got = new Float64Array(e.memory.buffer, at, 4), want = moveBox(box, fisheye, whirled);
        if (want.some((v, j) => !(Math.abs(v - got[j]) < 1e-9))) fail('moved box', box, fisheye, whirled, [...got], want);
    }
}
console.log(`${pictures} pictures in ${draws} draws, ${hidden} solid parts, ${gridded} in pieces, ${bad} mismatches`);
process.exit(bad ? 1 : 0);
