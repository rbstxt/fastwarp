// Warming opens few at a time, so a picture a frame or the start needs is not stuck behind a
// crowd nobody looks at: what is asked for starts at once, the warming nobody asked for fills
// only the room there is, a warmed picture that is asked for later jumps the line, and the
// costumes scripts can read open with the worn ones first. usage: node tests/host/costume-queue.mjs
import assert from 'node:assert/strict';
import {CostumeStore} from '../../web/render/costumes.js';

const makeCanvas = () => {
    const canvas = {
        width: 0, height: 0,
        getContext () {
            return {
                imageSmoothingEnabled: true,
                clearRect () {}, setTransform () {}, drawImage () {},
                getImageData: (x, y, w, h) => ({data: new Uint8ClampedArray(w * h * 4)})
            };
        }
    };
    return canvas;
};

// Decodes are held back by hand: started counts what is in the browser, gates let one through.
let started = [], gates = [], atOnce = 0, mostAtOnce = 0;
globalThis.createImageBitmap = bytes => {
    atOnce++;
    mostAtOnce = Math.max(mostAtOnce, atOnce);
    const bitmap = {width: 10, height: 8, closed: 0, close () { bitmap.closed++; }};
    const gate = {};
    gates.push(gate);
    started.push(bitmap);
    gate.promise = new Promise(resolve => { gate.release = () => { atOnce--; resolve(bitmap); }; });
    return gate.promise;
};
globalThis.ImageData ??= class ImageData {};
globalThis.document = {createElement: tag => tag === 'canvas' ? makeCanvas() : {}};
globalThis.window ??= {devicePixelRatio: 1};

const png = () => {
    const bytes = new Uint8Array(64);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, 0x89504e47);
    view.setUint32(8, 13);
    view.setUint32(12, 0x49484452);
    view.setUint32(16, 10);
    view.setUint32(20, 8);
    view.setUint32(37, 0x49444154);
    return bytes;
};

const gl = new Proxy({}, {
    get (target, key) {
        if (typeof key !== 'string') return undefined;
        if (key in target) return target[key];
        if (/^[A-Z0-9_]+$/.test(key)) return 0x1000 + key.length;
        return () => ({});
    }
});

const reset = () => { started = []; gates = []; atOnce = 0; mostAtOnce = 0; };
const tick = () => new Promise(done => setTimeout(done, 0));
// Lets the openings that the room has space for reach their decode call.
const settle = async (times = 6) => { for (let i = 0; i < times; i++) await tick(); };

// 1. Warming opens few at a time, so the browser's picture pipeline stays free for demands.
{
    reset();
    const store = new CostumeStore(gl, 2048);
    store.lazy = true;
    for (let i = 0; i < 10; i++) await store.addCostume(i, {bytes: png(), dataFormat: 'png', cx: 5, cy: 4, res: 2});
    const warming = [];
    for (const costume of store.costumes) if (costume) warming.push(store.openSome(2) || Promise.resolve());
    await store.openSome(2);
    const more = store.openSome(8);
    await settle();
    assert.equal(started.length, 4, 'four warming decodes are in flight at most');
    assert.equal(mostAtOnce, 4);
    for (const gate of gates.splice(0)) gate.release();
    await settle();
    assert.equal(started.length, 8, 'the next ones follow as room opens up');
    assert.ok(mostAtOnce <= 4, 'never more than four warming at once');
    for (const gate of gates.splice(0)) gate.release();
    await settle();
    for (const gate of gates.splice(0)) gate.release();
    await Promise.all([more, ...warming]);
    console.log('queue: warming opens at most four pictures at once');
}

// 2. A picture a frame asks for opens before the warming that was queued first.
{
    reset();
    const store = new CostumeStore(gl, 2048);
    store.lazy = true;
    for (let i = 0; i < 8; i++) await store.addCostume(i, {bytes: png(), dataFormat: 'png', cx: 5, cy: 4, res: 2});
    store.openSome(8); // warming fills the room
    await settle();
    assert.equal(started.length, 4);
    // The frame needs costume 7: what a frame waits for never stands in line.
    const needed = store.open(store.costumes[7]);
    await settle();
    assert.equal(started.length, 5, 'the asked-for picture starts at once, the room is for warming only');
    for (const gate of gates.splice(0)) gate.release();
    await settle();
    const loaded = [];
    for (const costume of store.costumes) if (costume.imageLoaded) loaded.push(costume.id);
    assert.ok(loaded.includes(7), 'the asked-for picture is open');
    await needed;
    console.log('queue: an asked-for picture passes the warming line');
}

// 3. The costumes scripts can read open with the worn ones first.
{
    reset();
    const store = new CostumeStore(gl, 2048);
    store.lazy = true;
    for (let i = 0; i < 8; i++) {
        await store.addCostume(i, {bytes: png(), dataFormat: 'png', cx: 5, cy: 4, res: 2, worn: i === 6});
        store.costumes[i].script = true;
    }
    const order = [];
    for (const costume of store.costumes) {
        if (!costume) continue;
        const real = costume.open;
        costume.open = () => { order.push(costume.id); return real(); };
    }
    store.openScript();
    await settle(2);
    // What the start needs never stands in line: everything opens together, the worn one first.
    assert.equal(started.length, 8, 'the start opens its pictures together');
    assert.equal(order[0], 6, 'the worn costume opens first');
    for (const gate of gates.splice(0)) gate.release();
    await settle();
    console.log('queue: script costumes open with the worn ones first');
}

// 4. A warmed picture that a frame then asks for does not open twice, and the wait is the same one.
{
    reset();
    const store = new CostumeStore(gl, 2048);
    store.lazy = true;
    for (let i = 0; i < 6; i++) await store.addCostume(i, {bytes: png(), dataFormat: 'png', cx: 5, cy: 4, res: 2});
    store.openSome(6);
    await settle();
    assert.equal(started.length, 4, 'warming fills only the room');
    const again = store.open(store.costumes[5]);
    await settle();
    assert.equal(started.length, 5, 'the asked-for warming picture starts at once, not twice');
    for (const gate of gates.splice(0)) gate.release();
    await settle();
    for (const gate of gates.splice(0)) gate.release();
    await again;
    assert.equal(store.costumes[5].imageLoaded, true);
    assert.equal(started.length, 6, 'no costume was decoded twice');
    console.log('queue: asking for a warming picture does not decode it twice');
}
process.exit(0);
