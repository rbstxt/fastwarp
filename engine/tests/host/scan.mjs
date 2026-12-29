// Projects that read pictures: "touching color?" for one pixel after another. The renderer answers for the next pixels in advance;
// here its answers are compared with those of a renderer that is made to forget everything after each question.
// usage: node tests/host/scan.mjs [seed] [rounds], or "time" in place of the seed
import assert from 'node:assert/strict';
import {createRenderer} from '../../web/render/index.js';
import {Silhouette} from '../../web/render/silhouette.js';
import {add, get, repeat, run, set} from './project.mjs';

globalThis.window ??= {devicePixelRatio: 1};
globalThis.document ??= {createElement: () => ({getContext: () => gl, style: {}, width: 0, height: 0}), fonts: new Set()};
// WebGL that does nothing; an empty pen layer is read back.
const gl = new Proxy({}, {get: (o, k) => o[k] ??= typeof k === 'string' && /^[A-Z0-9_]+$/.test(k) ? 1 : () => (/^(create|get)/.test(String(k)) ? {} : undefined)});
let seed = Number(process.argv[2]) || 7;
const random = () => (seed = seed * 48271 % 2147483647) / 2147483647, whole = (a, b) => a + Math.floor(random() * (b - a + 1)), one = list => list[whole(0, list.length - 1)];
const colors = [0, 0x000800, 0x080000, 0x080800, 0xffffff, 0x204060, 0xf8f8f0, 0x808080];

/** Costumes of random blocks of color: [width, height, block, share of see-through ones]. */
function picture ([width, height, block, holes, dots = 1, plain = 0]) {
    const w = width * dots, h = height * dots, data = new Uint8ClampedArray(w * h * 4), across = Math.ceil(w / block), palette = plain ? [one(colors), one(colors)] : colors, cells = Array.from({length: across * Math.ceil(h / block)}, () => [one(palette), random() < holes ? one([0, 0, 90]) : 255]);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const [c, alpha] = cells[(Math.floor(y / block) * across) + Math.floor(x / block)];
        data.set([c >> 16, (c >> 8) & 255, c & 255, alpha], ((y * w) + x) * 4);
    }
    // In a picture of two colors a single pixel can decide.
    for (let k = 0; k < plain; k++) {
        const c = one(colors);
        data.set([c >> 16, (c >> 8) & 255, c & 255, one([255, 255, 255, 90, 0])], ((whole(0, h - 1) * w) + whole(0, w - 1)) * 4);
    }
    const silhouette = new Silhouette();
    silhouette.updatePixels(w, h, data);
    return {type: 'bitmap', width, height, centerX: width / 2, centerY: height / 2, pixelWidth: w, pixelHeight: h, source: null, imageLoaded: true, variants: new Map(), silhouette, maxTextureScale: 1};
}
function rendererFor (pictures, forgetful, count, pen = null, ghosts = []) {
    const renderer = createRenderer({getContext: () => gl, width: 480, height: 360}, {width: 480, height: 360});
    renderer.addCostume = async id => { const c = renderer.costumes.costumes[id] = pictures[id]; return {width: c.width, height: c.height, centerX: c.centerX, centerY: c.centerY}; };
    renderer.costumes.openAll = async () => {};
    renderer.drawFrame = renderer.flushPen = () => {};
    if (pen) { renderer.penPixels.set(pen); renderer.penEmpty = false; }
    const {touchingColor, _findColor} = renderer;
    renderer._findColor = function (...a) { const found = forgetful ? null : _findColor.apply(this, a); count.found += found !== null; return found; };
    renderer.touchingColor = function (...a) {
        // The other sprites have no scripts here, so their ghost effect is written before the first question.
        if (!count.asked++) a[3].filter(ptr => ptr !== a[2]).forEach((ptr, i) => { new Float64Array(a[0].buffer)[(ptr >> 3) + 11] = i ? ghosts[i - 1] ?? 0 : 0; });
        const seen = touchingColor.apply(this, a); if (forgetful) this.forgetLook(); return seen; };
    return renderer;
}
async function play (names, script, sprites, sizes, warp, times = 2) {
    const pictures = sizes.map(picture), pen = times === 2 && random() < 0.5 ? picture([480, 360, whole(1, 60), 0.9, 1, 3]).silhouette._colorData : null, ghosts = times === 2 ? Array.from({length: 3}, () => one([0, 0, 50, 100])) : [], result = [];
    for (let k = 0; k < times; k++) {
        const count = {asked: 0, found: 0}, start = performance.now();
        const out = await run(names, {out: []}, script, {sprites, warp, renderer: rendererFor(pictures, times === 2 && k === 1, count, pen, ghosts)});
        result.push({out, asked: count.asked, found: count.found, ms: performance.now() - start});
    }
    return result;
}
const touching = c => ['sensing_touchingcolor', {COLOR: c}], both = (a, b) => ['sensing_coloristouchingcolor', {COLOR: a, COLOR2: b}], hex = c => `#${c.toString(16).padStart(6, '0')}`;
const out = x => ['data_addtolist', {ITEM: x}, {LIST: 'out'}], move = (axis, by) => [`motion_change${axis}by`, {[`D${axis.toUpperCase()}`]: by}], place = (axis, at) => [`motion_set${axis}`, {[axis.toUpperCase()]: at}];

if (process.argv[2] === 'time') {
    const rows = 120, columns = 160, script = [set('n', 0), repeat(12, [place('y', -60), repeat(rows, [place('x', -80), repeat(columns, [['control_if', {CONDITION: touching(hex(0)), SUBSTACK: [add('n')]}], ['control_if', {CONDITION: touching(hex(0x204060)), SUBSTACK: [add('n')]}], move('x', 1)]), move('y', 1)]), ['looks_changeeffectby', {CHANGE: 5}, {EFFECT: 'BRIGHTNESS'}]]), out(get('n'))];
    const rounds = await play(['n'], script, [{}, {}], [[480, 360, 480, 0], [1, 1, 1, 0], [200, 160, 1, 0.1]], true, 7);
    console.log(rounds[0].out, `${rounds[0].asked} of ${rows * columns * 24} questions reached the renderer`, `${(Math.min(...rounds.slice(1).map(r => r.ms)) * 1e6 / (rows * columns * 12)).toFixed(0)} ns a pixel`);
    process.exit(0);
}

let questions = 0, asked = 0, found = 0;
for (let round = 0; round < (Number(process.argv[3]) || 150); round++) {
    const script = [], names = ['n'], ask = () => out(random() < 0.75 ? touching(hex(one(colors))) : both(hex(one(colors)), hex(one(colors))));
    if (random() < 0.3) script.push(['motion_pointindirection', {DIRECTION: whole(0, 180)}]);
    if (random() < 0.3) script.push(['looks_setsizeto', {SIZE: whole(20, 700)}]);
    for (let k = 0; k < 4; k++) {
        const [dx, dy] = one([[1, 0], [1, 0], [2, 0], [-3, 0], [0, 1], [0.5, 0], [1 / 3, 1], [40, 1], [-1, -1]]), length = whole(1, 150);
        const body = [ask()];
        if (random() < 0.5) body.push(ask());
        if (dx) body.push(move('x', dx));
        if (random() < 0.3) body.push(ask());
        if (dy) body.push(move('y', dy));
        if (random() < 0.3) body.push(one([move('x', 1), ['looks_changeeffectby', {CHANGE: 9}, {EFFECT: one(['GHOST', 'COLOR', 'BRIGHTNESS', 'FISHEYE', 'PIXELATE', 'MOSAIC'])}], ['motion_turnright', {DEGREES: 7}], ['looks_changesizeby', {CHANGE: 3}], ['looks_nextcostume']]));
        script.push(place('x', whole(-250, 250)), place('y', whole(-190, 190)), repeat(whole(1, 3), [repeat(length, body), place('x', whole(-250, 100)), move('y', 1)]));
    }
    const small = () => [whole(1, 5), whole(1, 5), 1, one([0, 0, 0.4]), one([1, 2])], large = () => [whole(20, 300), whole(20, 300), whole(1, 9), one([0, 0.2, 0.5, 0.95]), one([1, 2]), one([0, 1, 3])], asker = random() < 0.4 ? () => [whole(8, 60), whole(8, 60), whole(1, 30), one([0, 0.5, 0.95]), one([1, 2]), one([0, 2])] : small;
    const [now, plain] = await play(names, script, [{costumes: 2, rotationStyle: one(['all around', 'left-right', "don't rotate"])}, ...Array.from({length: whole(0, 3)}, () => ({x: whole(-100, 100), y: whole(-80, 80), direction: one([90, 90, 45, -30]), size: one([100, 100, 250])}))],
        [[480, 360, whole(5, 60), one([0, 0.1]), 1, one([0, 2])], asker(), asker(), large(), large(), large()], random() < 0.8);
    const first = now.out.findIndex((x, i) => x !== plain.out[i]);
    assert.equal(first, -1, `round ${round}: answer ${first} of ${now.out.length}`);
    assert.equal(now.out.length, plain.out.length);
    questions += now.out.length; asked += now.asked; found += now.found;
}
assert.ok(found > questions / 50);
console.log(`${questions} questions about colors, ${asked} for the renderer, ${found} by outlines PASS`);

// "touching sprite?" against looking at every point of the box in the general way.
let pairs = 0, met = 0, linear = 0;
for (let round = 0; round < (Number(process.argv[3]) || 150); round++) {
    const pictures = [[480, 360, 60, 0.1], ...Array.from({length: 6}, () => [whole(1, 60), whole(1, 60), whole(1, 12), one([0, 0.3, 0.7, 0.95]), one([1, 2])])].map(picture), renderer = rendererFor(pictures, false, {asked: 0}), {touchingTargets} = renderer;
    // The runtime decides nearest/linear itself; marking the copies as svg costumes makes the real
    // rule answer both ways, so turned and effect-bearing pictures take the linear path on either side.
    // reset() makes a fresh costume store, so the rule goes in again behind it.
    const reset = renderer.reset.bind(renderer);
    renderer.reset = (...args) => {
        reset(...args);
        renderer.costumes.useNearest = (costume, scaleX, scaleY, direction, mask) => {
            if ((mask & 30) !== 0) return false;
            if (direction % 90 !== 0) return false;
            return Math.abs(scaleX) > 99 && Math.abs(scaleX) < 101 && Math.abs(scaleY) > 99 && Math.abs(scaleY) < 101;
        };
    };
    const copySkin = renderer._copySkin;
    renderer._copySkin = function (gid, costume, size) {
        copySkin.call(this, gid, costume, size);
        if (this._skinsAt) {
            const u32 = this._memoryViews(this.rt.memory).u32, entry = (this._skinsAt >>> 2) + gid * 4;
            if (u32[entry + 3] === 1) u32[entry + 3] = 2;
        }
    };
    renderer.touchingTargets = function (memory, ptr, others) {
        const answer = touchingTargets.call(this, memory, ptr, others), v = this._memoryViews(memory), target = this._prepareQueryTarget(v, ptr), box = this._queryBounds(target);
        let expected = false;
        for (const other of others) {
            const state = this._prepareQueryTarget(v, other);
            if (!box || !target.visible || !state.visible || !box.intersects(state.snapped)) continue;
            this._readyOutline(target); this._readyOutline(state);
            linear += !state.nearestCPU;
            for (let y = box.bottom; y <= box.top; y++) for (let x = box.left; x <= box.right; x++) if (this._touchingCostume(target, x, y) && this._touchingCostume(state, x, y)) expected = true;
        }
        assert.equal(answer, expected, `round ${round}, question ${pairs}`);
        pairs++; met += answer;
        return answer;
    };
    const step = () => one([move('x', whole(-30, 30)), move('y', whole(-30, 30)), ['motion_turnright', {DEGREES: one([whole(1, 90), 90, 180, 180])}], ['motion_pointindirection', {DIRECTION: one([90, 90, -90])}], ['motion_setrotationstyle', {}, {STYLE: one(['all around', 'left-right', "don't rotate"])}], ['looks_setsizeto', {SIZE: whole(20, 400)}], ['looks_seteffectto', {VALUE: whole(0, 60)}, {EFFECT: one(['GHOST', 'FISHEYE', 'WHIRL', 'PIXELATE', 'MOSAIC'])}], ['looks_cleargraphiceffects']]);
    const script = Array.from({length: 60}, () => [step(), out(['sensing_touchingobject', {TOUCHINGOBJECTMENU: one(['s1', 's2'])}])]).flat();
    await run([], {out: []}, script, {renderer, warp: true, sprites: [{costumes: 2}, ...Array.from({length: 2}, () => ({costumes: 2, x: whole(-40, 40), y: whole(-40, 40), size: one([100, 100, 57, 230]), direction: one([90, 90, 45, -30])}))]});
}
assert.ok(met > pairs / 20 && met < pairs && linear);
console.log(`${pairs} questions about sprites, ${met} touching, ${linear} smooth pictures PASS`);
process.exit(0);
