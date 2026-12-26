import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
// Synthetic scanner: a 2x2 target moving along x over a few static pictures, asking touching color.
const [oldDir, newDir] = process.argv.slice(2).map(d => pathToFileURL(resolve(d)).href);
const {run, set, add, get, repeat} = await import(pathToFileURL(resolve('engine/tests/host/project.mjs')).href);
globalThis.window ??= {devicePixelRatio: 1};
globalThis.document ??= {createElement: () => ({getContext: () => gl, style: {}, width: 0, height: 0}), fonts: new Set()};
const gl = new Proxy({}, {get: (o, k) => o[k] ??= typeof k === 'string' && /^[A-Z0-9_]+$/.test(k) ? 1 : () => (/^(create|get)/.test(String(k)) ? {} : undefined)});
async function bench(which, dir) {
    const {createRenderer} = await import(dir + '/index.js');
    const {Silhouette} = await import(dir + '/silhouette.js');
    let seed = 7; const random = () => (seed = seed * 48271 % 2147483647) / 2147483647;
    function picture(w, h, holes) {
        const data = new Uint8ClampedArray(w * h * 4);
        for (let i = 0; i < data.length; i += 4) { data[i] = random() * 255; data[i + 1] = random() * 255; data[i + 2] = random() * 255; data[i + 3] = random() < holes ? 0 : 255; }
        const silhouette = new Silhouette(); silhouette.updatePixels(w, h, data);
        return {type: 'bitmap', width: w, height: h, centerX: w / 2, centerY: h / 2, pixelWidth: w, pixelHeight: h, source: null, imageLoaded: true, variants: new Map(), silhouette, maxTextureScale: 1};
    }
    const sizes = [[480, 360, 0], [2, 2, 0], [200, 160, 0.1], [100, 100, 0.3], [60, 60, 0.5]];
    const pictures = sizes.map(p => picture(...p));
    const renderer = createRenderer({getContext: () => gl, width: 480, height: 360}, {width: 480, height: 360});
    renderer.addCostume = async id => { const c = renderer.costumes.costumes[id] = pictures[id]; return {width: c.width, height: c.height, centerX: c.centerX, centerY: c.centerY}; };
    renderer.costumes.openAll = async () => {};
    renderer.drawFrame = renderer.flushPen = () => {};
    const touching = c => ['sensing_touchingcolor', {COLOR: c}], out = x => ['data_addtolist', {ITEM: x}, {LIST: 'out'}];
    const rows = 120, cols = 160, script = [set('n', 0), repeat(12, [['motion_sety', {Y: -60}], repeat(rows, [['motion_setx', {X: -80}], repeat(cols, [['control_if', {CONDITION: touching('#123456'), SUBSTACK: [add('n')]}], ['control_if', {CONDITION: touching('#a05060'), SUBSTACK: [add('n')]}], ['motion_changexby', {DX: 1}]]), ['motion_changeyby', {DY: 1}]]), ['looks_changeeffectby', {CHANGE: 5}, {EFFECT: 'BRIGHTNESS'}]]), out(get('n'))];
    const sprites = [{}, {}, {}, {}];
    const times = [];
    let res;
    for (let k = 0; k < 5; k++) {
        const t0 = performance.now();
        res = await run(['n'], {out: []}, script, {sprites, warp: true, renderer});
        times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    console.log(`scan ${which} result=${res[0]} min=${times[0].toFixed(1)}ms median=${times[2].toFixed(1)}ms`);
    return times[0];
}
const o = await bench('old', oldDir), n = await bench('new', newDir);
console.log(`scan ratio=${(o / n).toFixed(3)} (old ${o.toFixed(1)}ms, new ${n.toFixed(1)}ms)`);
