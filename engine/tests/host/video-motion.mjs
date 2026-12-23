// Checks the video motion detector against the pinned scratch-vm implementation on
// fixed image sequences and fixed drawable shapes. Run after tools/ref/setup.sh.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {VideoMotion, motionVector, scratchDegrees, scratchAtan2, WIDTH, HEIGHT} from '../../web/host/video-motion.js';

const require = createRequire(import.meta.url);
const ReferenceMotion = require('../../tools/ref/vendor/scratch-vm/src/extensions/scratch3_video_sensing/library.js');
const referenceMath = require('../../tools/ref/vendor/scratch-vm/src/extensions/scratch3_video_sensing/math.js');

const same = (a, b, label) => {
    assert.ok(Object.is(a, b), `${label}: expected ${String(b)}, got ${String(a)}`);
};

// Deterministic test frames: moving shapes plus a little LCG noise so every gradient
// term is exercised. Pixels are RGBA bytes in the same layout ImageData.data has.
const makeFrame = (index) => {
    const bytes = new Uint8ClampedArray(WIDTH * HEIGHT * 4);
    const bx = (index * 37) % 320;
    const by = 40 + ((index * 29) % 220);
    const cx = 80 + ((index * 53) % 300);
    const cy = 70 + ((index * 41) % 200);
    let state = (0x12345678 ^ (index * 0x9e3779b1)) >>> 0;
    for (let y = 0; y < HEIGHT; y++) {
        for (let x = 0; x < WIDTH; x++) {
            state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
            const noise = (state >>> 28) & 15;
            const inBox = x >= bx && x < bx + 96 && y >= by && y < by + 72;
            const dx = x - cx, dy = y - cy;
            const inCircle = dx * dx + dy * dy < 58 * 58;
            const stripe = ((x + index * 9) % 64) < 8;
            const i = ((y * WIDTH) + x) * 4;
            bytes[i] = (inBox ? 230 : (x * 2 + index * 11) & 255) ^ noise;
            bytes[i + 1] = (inCircle ? 220 : (y * 3 + index * 7) & 255) ^ noise;
            bytes[i + 2] = (stripe ? 240 : (x + y + index * 13) & 255) ^ noise;
            bytes[i + 3] = 255;
        }
    }
    return bytes;
};

const frames = Array.from({length: 8}, (_, i) => makeFrame(i + 1));
// A stationary pair and a linearly moving pattern alternate with the busier frames.
frames.splice(3, 0, new Uint8ClampedArray(frames[2]));
frames.splice(6, 0, makeFrame(0));

const compareMotion = (ref, ours, label) => {
    same(ours.frameNumber, ref.frameNumber, `${label} frameNumber`);
    same(ours.motionAmount, ref.motionAmount, `${label} motionAmount`);
    same(ours.motionDirection, ref.motionDirection, `${label} motionDirection`);
};

// Global motion on the fixed sequence.
{
    const ref = new ReferenceMotion();
    const ours = new VideoMotion();
    ref.analyzeFrame();
    ours.analyzeFrame();
    compareMotion(ref, ours, 'before frames');
    same(ours.motionAmount, -1, 'before frames amount');
    same(ours.motionDirection, -1, 'before frames direction');
    for (let i = 0; i < frames.length; i++) {
        const source = frames[i];
        ref.addFrame(source);
        ours.addFrame(source);
        // Mutating the caller's buffer afterwards must not change either detector.
        const touched = i === 0;
        const saved = touched ? source[400] : 0;
        if (touched) source[400] = saved ^ 0xff;
        ref.analyzeFrame();
        ours.analyzeFrame();
        compareMotion(ref, ours, `frame ${i}`);
        if (touched) source[400] = saved;
        // Asking again without a new frame leaves both values (including direction).
        ref.analyzeFrame();
        ours.analyzeFrame();
        compareMotion(ref, ours, `frame ${i} repeat`);
    }
    // Adding two frames before analyzing compares the latest with the frame before it.
    ref.addFrame(frames[0]);
    ref.addFrame(frames[1]);
    ours.addFrame(frames[0]);
    ours.addFrame(frames[1]);
    ref.analyzeFrame();
    ours.analyzeFrame();
    compareMotion(ref, ours, 'two frames added');
    // Reset drops stored frames and zeroes the values.
    ref.reset();
    ours.reset();
    same(ours.frameNumber, ref.frameNumber, 'reset frameNumber');
    same(ours.curr, ref.curr, 'reset curr');
    same(ours.prev, ref.prev, 'reset prev');
    ref.analyzeFrame();
    ours.analyzeFrame();
    compareMotion(ref, ours, 'after reset');
    same(ours.motionAmount, -1, 'after reset amount');
}

// The 2x2 solver and angle helpers agree bit-for-bit, including singular systems.
{
    const pairs = [
        [0, 0, 0, 0, 0], [0, 0, 0, 1, 0], [1, 0, 0, 0, 0],
        [4, 0, 4, 1, -1], [1, 2, 3, 4, 5], [25, 10, 4, 7, -3],
        [-5, 7, 11, -13, 17], [1e-9, 2e-9, 3e-9, 4e-9, 5e-9]
    ];
    for (const args of pairs) {
        const a = referenceMath.motionVector(...args);
        const b = motionVector(...args);
        same(b.u, a.u, `motionVector(${args}) u`);
        same(b.v, a.v, `motionVector(${args}) v`);
    }
    for (const degrees of [-720, -359, -180, -1, 0, 1, 89.5, 180, 270, 359, 720]) {
        same(scratchDegrees(degrees), referenceMath.scratchDegrees(degrees), `scratchDegrees(${degrees})`);
    }
    for (const [y, x] of [[0, 0], [1, 0], [0, 1], [-1, 0], [0, -1], [3, -4], [-7, 2], [0.5, 0.25]]) {
        same(scratchAtan2(y, x), referenceMath.scratchAtan2(y, x), `scratchAtan2(${y},${x})`);
    }
}

// Per-sprite local motion: same bounding box and per-pixel touching rules.
{
    const ref = new ReferenceMotion();
    const ours = new VideoMotion();
    for (const frame of frames.slice(0, 4)) {
        ref.addFrame(frame);
        ours.addFrame(frame);
    }
    const makeDrawable = (bounds, predicate) => {
        let updates = 0, touches = 0;
        return {
            get updates () { return updates; },
            get touches () { return touches; },
            updateCPURenderAttributes () { updates++; },
            getFastBounds () { return bounds; },
            isTouching (position) {
                touches++;
                return predicate(position[0], position[1]);
            }
        };
    };
    const cases = [
        {
            name: 'full stage',
            bounds: {left: -240, right: 240, top: 180, bottom: -180},
            predicate: () => true
        },
        {
            name: 'circle around origin',
            bounds: {left: -60.5, right: 60.5, top: 45.25, bottom: -45.25},
            predicate: (x, y) => x * x + y * y <= 40 * 40
        },
        {
            name: 'off-center rotated-ish box',
            bounds: {left: 13.2, right: 173.9, top: 121.7, bottom: -7.4},
            predicate: (x, y) => x >= 20 && x <= 130 && y <= 90 && y >= -30 && (Math.floor(x + y) & 3) !== 0
        },
        {
            name: 'outside frame',
            bounds: {left: 400, right: 500, top: 300, bottom: 200},
            predicate: () => true
        },
        {
            name: 'empty overlap',
            bounds: {left: -200, right: 200, top: 150, bottom: -150},
            predicate: () => false
        }
    ];
    for (const test of cases) {
        const stateRef = {motionFrameNumber: 0, motionAmount: 0, motionDirection: 0};
        const stateOurs = {motionFrameNumber: 0, motionAmount: 0, motionDirection: 0};
        const refDrawable = makeDrawable(test.bounds, test.predicate);
        const ourDrawable = makeDrawable(test.bounds, test.predicate);
        ref.getLocalMotion(refDrawable, stateRef);
        ours.getLocalMotion(ourDrawable, stateOurs);
        same(stateOurs.motionFrameNumber, stateRef.motionFrameNumber, `${test.name} frame`);
        same(stateOurs.motionAmount, stateRef.motionAmount, `${test.name} amount`);
        same(stateOurs.motionDirection, stateRef.motionDirection, `${test.name} direction`);
        same(ourDrawable.updates, refDrawable.updates, `${test.name} updates`);
        same(ourDrawable.touches, refDrawable.touches, `${test.name} touches`);

        // Second call on the same frame skips the drawable completely.
        const refDrawable2 = makeDrawable(test.bounds, () => { throw new Error('should not touch'); });
        const ourDrawable2 = makeDrawable(test.bounds, () => { throw new Error('should not touch'); });
        ref.getLocalMotion(refDrawable2, stateRef);
        ours.getLocalMotion(ourDrawable2, stateOurs);
        same(ourDrawable2.updates, refDrawable2.updates, `${test.name} cached updates`);
        same(stateOurs.motionAmount, stateRef.motionAmount, `${test.name} cached amount`);
        same(stateOurs.motionDirection, stateRef.motionDirection, `${test.name} cached direction`);
    }

    // A fresh frame recomputes each sprite's state from the same overlap.
    const next = frames[4];
    ref.addFrame(next);
    ours.addFrame(next);
    for (const test of cases) {
        const stateRef = {motionFrameNumber: 0, motionAmount: 0, motionDirection: 0};
        const stateOurs = {motionFrameNumber: 0, motionAmount: 0, motionDirection: 0};
        const a = makeDrawable(test.bounds, test.predicate);
        const b = makeDrawable(test.bounds, test.predicate);
        ref.getLocalMotion(a, stateRef);
        ours.getLocalMotion(b, stateOurs);
        same(stateOurs.motionFrameNumber, stateRef.motionFrameNumber, `${test.name} new frame`);
        same(stateOurs.motionAmount, stateRef.motionAmount, `${test.name} new frame amount`);
        same(stateOurs.motionDirection, stateRef.motionDirection, `${test.name} new frame direction`);
    }

    // Before two frames have arrived both report -1.
    ref.reset();
    ours.reset();
    const stateRef = {motionFrameNumber: 0, motionAmount: 5, motionDirection: 6};
    const stateOurs = {motionFrameNumber: 0, motionAmount: 5, motionDirection: 6};
    const any = makeDrawable({left: -240, right: 240, top: 180, bottom: -180}, () => true);
    ref.getLocalMotion(any, stateRef);
    ours.getLocalMotion(any, stateOurs);
    same(stateOurs.motionAmount, stateRef.motionAmount, 'no frames amount');
    same(stateOurs.motionDirection, stateRef.motionDirection, 'no frames direction');
    same(stateOurs.motionAmount, -1, 'no frames reports -1');
}

console.log('ok - video motion matches scratch-vm');
