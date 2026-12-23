// Asks scratch-render itself (engine/tools/ref/setup.sh fetches it) what the tests of render_cpu compare with:
//   node make-cases.cjs <engine/tools/ref> <seed> <worlds> <questions> > cases.json
// Its CPU paths run unchanged; only the browser below them is replaced. Drawings consist of rectangles on a
// grid of 8, so that pictures of 1/8 and larger are the same in every rasterizer.
const Module = require('module'), path = require('path'), zlib = require('zlib');
const [ref, seedText, worlds, questions] = process.argv.slice(2);
const src = path.resolve(ref, 'vendor/scratch-render/src');

let state = Number(seedText) >>> 0;
const random = () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const int = (a, b) => a + Math.floor(random() * (b - a + 1));
const pick = list => list[int(0, list.length - 1)];

global.ImageData = class ImageData {
    constructor (a, b, c) {
        if (typeof a === 'number') { this.width = a; this.height = b; this.data = new Uint8ClampedArray(a * b * 4); } else { this.data = a; this.width = b; this.height = c; }
    }
};
class Canvas {
    constructor () { this.set(0, 0); this.matrix = [1, 0, 0, 1, 0, 0]; }
    set (w, h) { this.w = Math.trunc(w); this.h = Math.trunc(h); this.pixels = new Uint8ClampedArray(this.w * this.h * 4); }
    get width () { return this.w; } set width (w) { this.set(w, this.h); }
    get height () { return this.h; } set height (h) { this.set(this.w, h); }
    getContext () { return this; }
    clearRect () { this.pixels.fill(0); }
    setTransform (...m) { this.matrix = m; }
    getImageData () { return new ImageData(new Uint8ClampedArray(this.pixels), this.w, this.h); }
    drawImage (image) {
        if (image instanceof Canvas) { this.pixels.set(image.pixels); return; }
        const scale = image.rects ? this.matrix[0] : 1;
        for (const {x, y, w, h, color} of image.rects) {
            for (let j = y * scale; j < (y + h) * scale && j < this.h; j++) {
                for (let i = x * scale; i < (x + w) * scale && i < this.w; i++) this.pixels.set([...color, 255], ((j * this.w) + i) * 4);
            }
        }
    }
}
class Image {
    set src (_) { this.naturalWidth = this.naturalHeight = 1; this.rects = Image.next.rects; this.onload(); }
}
global.HTMLCanvasElement = Canvas;
global.HTMLImageElement = Image;
global.HTMLVideoElement = class {};
global.document = {createElement: name => (name === 'canvas' ? new Canvas() : name === 'img' ? new Image() : {})};
global.window = global;

const load = Module._load;
Module._load = (name, ...rest) => {
    if (name === '@turbowarp/scratch-svg-renderer') return {loadSvgString: x => x, serializeSvgToString: x => x.text};
    if (name.includes('loader!')) return '';
    if (name.includes('TextBubbleSkin')) return class {};
    return load(name, ...rest);
};
const need = name => require(path.join(src, name));
const RenderWebGL = need('RenderWebGL.js'), Drawable = need('Drawable.js'), Skin = need('Skin.js');
const BitmapSkin = need('BitmapSkin.js'), SVGSkin = need('SVGSkin.js');
Module.createRequire(path.join(src, 'x.js'))('twgl.js').createTexture = () => ({});
// With the pixelate effect, transformPoint makes the picture at 100% while pixels are being read, which
// leaves an outline without data until the next question. Make it before.
const update = Drawable.prototype.updateCPURenderAttributes;
Drawable.prototype.updateCPURenderAttributes = function () {
    update.call(this);
    if (this.enabledEffects & 8) { this.skin.getTexture(); this.skin._silhouette.unlazy(); }
};
BitmapSkin.prototype._setTexture = function (data) { this._silhouette.update(data); };

const crc = bytes => {
    let c = ~0;
    for (const b of bytes) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xEDB88320 & -(c & 1)); }
    return ~c >>> 0;
};
const png = (w, h, data) => {
    const chunk = (name, body) => {
        const head = Buffer.alloc(4), tail = Buffer.alloc(4), named = Buffer.concat([Buffer.from(name), body]);
        head.writeUInt32BE(body.length); tail.writeUInt32BE(crc(named));
        return Buffer.concat([head, named, tail]);
    };
    const size = Buffer.alloc(13);
    size.writeUInt32BE(w); size.writeUInt32BE(h, 4); size[8] = 8; size[9] = 6;
    const rows = [];
    for (let y = 0; y < h; y++) rows.push(Buffer.from([0]), Buffer.from(data.buffer, y * w * 4, w * 4));
    return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', size), chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]).toString('base64');
};

const PALETTE = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 255], [0, 0, 0], [250, 130, 7], [128, 128, 128], [90, 60, 200]];
const makeBitmap = () => {
    const res = pick([1, 2, 2]), w = pick([1, 2, int(3, 40), int(20, 90), int(40, 200)]), h = pick([1, int(2, 40), int(20, 70), int(40, 150)]);
    const data = new Uint8ClampedArray(w * h * 4), circle = random() < 0.5, faint = random() < 0.5 ? [255, 255, 255, 128, 3] : [255];
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const inside = circle ? (((x - (w / 2)) / w) ** 2) + (((y - (h / 2)) / h) ** 2) < 0.2 : (x >> 3 ^ y >> 2) % 3 !== 0;
            if (inside) data.set([...PALETTE[((x >> 3) + (y >> 3)) % PALETTE.length], pick(faint)], ((y * w) + x) * 4);
        }
    }
    const cx = int(-5, w + 5), cy = int(0, h), k = 3 - res, big = new Uint8ClampedArray(w * h * 4 * k * k);
    for (let y = 0; y < h * k; y++) for (let x = 0; x < w * k; x++) for (let c = 0; c < 4; c++) big[(((y * w * k) + x) * 4) + c] = data[(((Math.floor(y / k) * w) + Math.floor(x / k)) * 4) + c];
    return {
        spec: {format: 'png', res, cx, cy, data: png(w, h, data)},
        skin: (id, renderer) => { const skin = new BitmapSkin(id, renderer); skin.setBitmap(new ImageData(big, w * k, h * k), 2, [cx * k / 2, cy * k / 2]); return skin; }
    };
};
const makeDrawing = () => {
    const width = pick([int(1, 20) * 8, int(8, 160), int(40, 1200) / 8]), height = int(1, 15) * 8, x = pick([0, -4.5, 12.1]), y = pick([0, 7]);
    const rects = Array.from({length: int(1, 5)}, () => ({x: int(0, width / 8) * 8, y: int(0, (height / 8) - 1) * 8, w: int(1, 20) * 8, h: int(1, 12) * 8, color: pick(PALETTE)}));
    const cx = int(-10, width + 10) + x, cy = int(0, height) + y;
    const body = rects.map(r => `<rect x="${r.x}" y="${r.y}" width="${r.w}" height="${r.h}" fill="rgb(${r.color})"/>`).join('');
    const text = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${x} ${y} ${width} ${height}"><g transform="translate(${x} ${y})">${body}</g></svg>`;
    return {
        spec: {format: 'svg', res: 1, cx, cy, data: text},
        skin: (id, renderer) => {
            const skin = new SVGSkin(id, renderer);
            Image.next = {rects};
            skin.setSVG({text, viewBox: {baseVal: {x: Math.fround(x), y: Math.fround(y), width: Math.fround(width), height: Math.fround(height)}}}, [cx, cy]);
            return skin;
        }
    };
};

const EFFECTS = ['color', 'fisheye', 'whirl', 'pixelate', 'mosaic', 'brightness', 'ghost'];
const rawEffect = i => pick([[int(-300, 300), 25], [int(-120, 200), 50], [int(-400, 400), 90], [int(-80, 80), 20], [int(-30, 60), 10], [int(-120, 120), 20], [int(-10, 120), 50, 100]][i]);

const out = {worlds: []};
for (let n = 0; n < Number(worlds); n++) {
    const renderer = Object.create(RenderWebGL.prototype), gl = {canvas: {clientWidth: 480, clientHeight: 360}};
    Object.assign(renderer, {
        _gl: gl, _allDrawables: [], _allSkins: [], _drawList: [], _xLeft: -240, _xRight: 240, _yBottom: -180, _yTop: 180, _nativeSize: [480, 360],
        _backgroundColor4f: [1, 1, 1, 1], _backgroundColor3b: new Uint8ClampedArray([255, 255, 255]), _useGpuMode: RenderWebGL.UseGpuModes.ForceCPU,
        offscreenTouching: false, allowPrivateSkinAccess: true, maxTextureDimension: 2048, customFonts: {}
    });
    Object.defineProperty(renderer, '_visibleDrawList', {get () { return this._drawList.filter(id => this._allDrawables[id]._visible); }});
    renderer.skinWasAltered = skin => { for (const d of renderer._allDrawables) if (d && d.skin === skin) d._skinWasAltered(); };
    const made = Array.from({length: int(3, 7)}, () => (random() < 0.5 ? makeBitmap() : makeDrawing()));
    renderer._allSkins = made.map((m, i) => m.skin(i, renderer));
    const pen = new Skin(99, renderer);
    Object.defineProperty(pen, 'size', {get: () => [480, 360]});
    pen._rotationCenter[0] = 240; pen._rotationCenter[1] = 180;
    const penPixels = new ImageData(480, 360);
    pen._silhouette.update(penPixels, true);
    pen.getTexture = () => ({});

    const count = int(2, 8), looks = [];
    const world = {costumes: made.map(m => m.spec), metrics: renderer._allSkins.map(s => [...s.size, ...s.rotationCenter]), targets: count, ops: []};
    const apply = (i, look) => {
        const d = renderer._allDrawables[i], old = looks[i];
        const [scale, direction] = [[look.style === 1 && look.direction < 0 ? -look.size : look.size, look.size], look.style === 0 ? look.direction : 90];
        d.skin = renderer._allSkins[look.costume];
        if (!old || old.x !== look.x || old.y !== look.y) d.updatePosition([look.x, look.y]);
        d.updateDirection(direction);
        d.updateScale(scale);
        d.updateVisible(look.visible);
        EFFECTS.forEach((name, k) => { if ((old ? old.effects[k] : 0) !== look.effects[k]) d.updateEffect(name, look.effects[k]); });
        looks[i] = look;
        world.ops.push(['set', i, look.x, look.y, look.direction, look.size, look.costume, look.style, look.visible ? 1 : 0, look.effects]);
    };
    const near = pick([10, 20, 40, 80, 300]);
    const place = () => pick([int(-near, near), (random() - 0.5) * 2 * near]);
    const fresh = i => ({
        x: place(), y: place(), direction: pick([90, 90, -90, 0, 180, int(-179, 180), (random() * 360) - 180]), size: pick([100, 100, 50, 200, int(13, 300), 30.5, 700]),
        costume: int(0, made.length - 1), style: int(0, 2), visible: random() < 0.95 || i === 0,
        effects: EFFECTS.map((_, k) => (random() < 0.08 ? rawEffect(k) : 0))
    });
    for (let i = 0; i < count; i++) renderer._allDrawables.push(new Drawable(i, renderer));
    const penDrawable = new Drawable(count, renderer);
    penDrawable.skin = pen;
    renderer._allDrawables.push(penDrawable);
    renderer._drawList = [0, count, ...Array.from({length: count - 1}, (_, i) => i + 1)];
    for (let i = 0; i < count; i++) apply(i, fresh(i));

    for (let q = 0; q < Number(questions); q++) {
        const kind = random(), i = int(1, count - 1);
        if (kind < 0.35) {
            const look = {...looks[i], effects: [...looks[i].effects]}, other = fresh(i), what = pick(['place', 'place', 'place', 'place', 'direction', 'size', 'costume', 'style', 'visible', 'effect']);
            if (what === 'place') { look.x = other.x; look.y = other.y; } else if (what === 'effect') { const k = int(0, 6); look.effects[k] = pick([0, rawEffect(k)]); } else look[what] = other[what];
            apply(i, look);
        } else if (kind < 0.4) {
            const x0 = int(-240, 200), x1 = int(x0, 239), y = int(-180, 179), color = pick(PALETTE);
            for (let x = x0; x <= x1; x++) penPixels.data.set([...color, 255], (((179 - y) * 480) + x + 240) * 4);
            world.ops.push(['pen', x0, x1, y, color]);
        } else if (kind < 0.43) {
            for (const id of renderer._visibleDrawList) if (id !== count) renderer._allDrawables[id].skin.getTexture(renderer._allDrawables[id].scale);
            world.ops.push(['frame']);
        } else if (kind < 0.5) {
            const {left, right, top, bottom} = renderer.getBounds(i);
            world.ops.push(['bounds', i, [left, right, top, bottom]]);
        } else if (kind < 0.57) {
            const x = int(-240, 239), y = int(-179, 180), at = [Math.round(looks[i].x) + int(-20, 20), Math.round(looks[i].y) + int(-20, 20)], [px, py] = pick([[x, y], at, at, at]);
            world.ops.push(['point', i, px, py, renderer.drawableTouching(i, px + 240, 180 - py, 1, 1) ? 1 : 0]);
        } else if (kind < 0.62) {
            const [px, py] = [Math.round(looks[i].x) + int(-20, 20), Math.round(looks[i].y) + int(-20, 20)];
            const ids = Array.from({length: count}, (_, k) => k);
            world.ops.push(['pick', px, py, renderer.pick(px + 240, 180 - py, 1, 1, ids)]);
        } else if (kind < 0.8) {
            const others = Array.from({length: count - 1}, (_, k) => k + 1).filter(() => random() < 0.6);
            world.ops.push(['touching', i, others, renderer.isTouchingDrawables(i, others) ? 1 : 0]);
        } else {
            const wild = () => [int(0, 255), int(0, 255), int(0, 255)], color = pick([pick(PALETTE), pick(PALETTE), wild()]), mask = random() < 0.3 ? pick([pick(PALETTE), pick(PALETTE), wild()]) : null;
            world.ops.push(['color', i, color, mask, renderer.isTouchingColor(i, color, mask || undefined) ? 1 : 0]);
        }
    }
    out.worlds.push(world);
}
process.stdout.write(`${JSON.stringify(out)}\n`);
