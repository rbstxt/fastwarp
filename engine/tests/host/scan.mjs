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
function picture ([width, height, block, holes, dots = 1]) {
    const w = width * dots, h = height * dots, data = new Uint8ClampedArray(w * h * 4), across = Math.ceil(w / block), cells = Array.from({length: across * Math.ceil(h / block)}, () => [one(colors), random() < holes ? one([0, 0, 90]) : 255]);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const [c, alpha] = cells[(Math.floor(y / block) * across) + Math.floor(x / block)];
        data.set([c >> 16, (c >> 8) & 255, c & 255, alpha], ((y * w) + x) * 4);
    }
    const silhouette = new Silhouette();
    silhouette.updatePixels(w, h, data);
    return {type: 'bitmap', width, height, centerX: width / 2, centerY: height / 2, pixelWidth: w, pixelHeight: h, source: null, imageLoaded: true, variants: new Map(), silhouette, maxTextureScale: 1};
}
function rendererFor (pictures, forgetful, count) {
    const renderer = createRenderer({getContext: () => gl, width: 480, height: 360}, {width: 480, height: 360});
    renderer.addCostume = async id => { const c = renderer.costumes.costumes[id] = pictures[id]; return {width: c.width, height: c.height, centerX: c.centerX, centerY: c.centerY}; };
    renderer.costumes.openAll = async () => {};
    renderer.drawFrame = renderer.flushPen = () => {};
    const {touchingColor} = renderer;
    renderer.touchingColor = function (...a) { count.asked++; const seen = touchingColor.apply(this, a); if (forgetful) this.forgetLook(); return seen; };
    return renderer;
}
async function play (names, script, sprites, sizes, warp, times = 2) {
    const pictures = sizes.map(picture), result = [];
    for (let k = 0; k < times; k++) {
        const count = {asked: 0}, start = performance.now();
        const out = await run(names, {out: []}, script, {sprites, warp, renderer: rendererFor(pictures, times === 2 && k === 1, count)});
        result.push({out, asked: count.asked, ms: performance.now() - start});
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

let questions = 0, asked = 0;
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
    const small = () => [whole(1, 5), whole(1, 5), 1, one([0, 0, 0.4]), one([1, 2])], large = () => [whole(20, 300), whole(20, 300), whole(1, 9), one([0, 0.2, 0.5]), one([1, 2])];
    const [now, plain] = await play(names, script, [{costumes: 2, rotationStyle: one(['all around', 'left-right', "don't rotate"])}, ...Array.from({length: whole(0, 3)}, () => ({x: whole(-100, 100), y: whole(-80, 80), direction: one([90, 90, 45, -30]), size: one([100, 100, 250])}))],
        [[480, 360, whole(5, 60), 0.1], small(), small(), large(), large(), large()], random() < 0.8);
    const first = now.out.findIndex((x, i) => x !== plain.out[i]);
    assert.equal(first, -1, `round ${round}: answer ${first} of ${now.out.length}`);
    assert.equal(now.out.length, plain.out.length);
    questions += now.out.length; asked += now.asked;
}
console.log(`${questions} questions about colors, ${asked} for the renderer PASS`);
process.exit(0);
