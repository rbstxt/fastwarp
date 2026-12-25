// Host-level behaviour of the video sensing extension: state, throttling, casting,
// stop/reset/dispose lifecycle and the extension block entry points. No browser needed;
// the camera provider is a deterministic in-memory queue.
import assert from 'node:assert/strict';
import Values from '../../web/host/values.js';
import Extensions from '../../web/host/extensions.js';
import {VideoSensing} from '../../web/host/video-sensing.js';
import {FakeRT} from './fakes.js';

const W = 480, H = 360;

const makeFrame = step => {
    const data = new Uint8ClampedArray(W * H * 4);
    const bar = 40 + ((step % 8) * 45);
    for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
            const i = ((y * W) + x) * 4;
            const value = x >= bar && x < bar + 60 ? 240 : (x < W / 2 ? 200 : 20);
            data[i] = data[i + 1] = data[i + 2] = value;
            data[i + 3] = 255;
        }
    }
    return data;
};

const rt = new FakeRT();
const values = new Values(rt);
const target = {markSlow () {}, name: 'Sprite', ptr: rt.allocRaw(256), isStage: false, disposed: false};
const frames = Array.from({length: 8}, (_, i) => ({data: makeFrame(i)}));
let now = 1000;
let frameIndex = 0;
const provider = {
    enabled: false,
    enables: 0,
    disables: 0,
    lastData: null,
    lastTime: -Infinity,
    enableVideo () {
        if (!this.enabled) this.enables++;
        this.enabled = true;
        return Promise.resolve(this);
    },
    disableVideo () {
        this.enabled = false;
        this.disables++;
        this.lastData = null;
        this.lastTime = -Infinity;
    },
    getFrame ({cacheTimeout = 16} = {}) {
        if (!this.enabled) return null;
        if (!this.lastData || this.lastTime + cacheTimeout < now) {
            this.lastData = frames[frameIndex++ % frames.length];
            this.lastTime = now;
        }
        return this.lastData;
    }
};
const runtime = {
    values,
    rt,
    memory: rt.memory,
    renderer: null,
    info: {targets: [{isStage: true, videoState: 'on', videoTransparency: 50}]},
    env: {videoProvider: provider},
    currentStepTime: 1000 / 30,
    dateNow: () => now,
    targetFromPtr: ptr => (ptr >>> 0) === target.ptr ? target : null
};
const bits = value => values.jsToBits(value);
// The player's own camera, which it turns on and off itself; the editor's is tested at the end.
const owning = runtime => {
    const sensing = new VideoSensing(runtime);
    sensing.shared = false;
    sensing._start();
    return sensing;
};
const sensing = runtime.videoSensing = owning(runtime);
const extensions = new Extensions(runtime);
const onStage = () => values.bitsToJS(extensions.value(target.ptr, 38, bits('motion'), bits('Stage')));
const onSprite = () => values.bitsToJS(extensions.value(target.ptr, 38, bits('motion'), bits('this sprite')));
const direction = () => values.bitsToJS(extensions.value(target.ptr, 38, bits('direction'), bits('Stage')));
const hat = reference => values.bitsToJS(extensions.value(target.ptr, 39, bits(reference), bits(0)));

// Loading with videoState on starts the camera once, with the default transparency 50.
assert.equal(provider.enables, 1, 'camera requested on load');
assert.equal(sensing.transparency, 50);
assert.equal(sensing.videoState, 'on');
assert.equal(sensing.mirror, true);
assert.equal(onStage(), -1, 'no frames yet');
assert.equal(direction(), -1, 'no frames yet direction');
assert.equal(onSprite(), -1, 'no frames yet sprite');
assert.equal(hat(-2), true, '-1 > -2');
assert.equal(hat(0), false, '-1 > 0 is false');

// Throttling follows _loop: first call records the time, frames are added only > 33ms later.
sensing.step();
assert.equal(sensing.detector.frameNumber, 0);
now += 33;
sensing.step();
assert.equal(sensing.detector.frameNumber, 0, '33ms is not more than INTERVAL');
now += 1;
sensing.step();
assert.equal(sensing.detector.frameNumber, 1, 'first frame after 34ms');
now += 34;
sensing.step();
assert.equal(sensing.detector.frameNumber, 2, 'second frame');

const motion = onStage();
assert.ok(motion > 0, `motion amount ${motion}`);
assert.equal(motion, sensing.detector.motionAmount);
assert.equal(direction(), sensing.detector.motionDirection);
assert.notEqual(direction(), -1);
assert.equal(onSprite(), 0, 'without a renderer a drawable overlaps no pixels');
assert.equal(hat(0), false);
assert.equal(hat(-1), true);

// The compiled block entry points take NaN-boxed values exactly like the blocks evaluate.
extensions.run(target.ptr, 11, bits('25'), 0n);
assert.equal(sensing.transparency, 25);
extensions.run(target.ptr, 11, bits('abc'), 0n);
assert.equal(sensing.transparency, 0, 'Cast.toNumber(NaN) is 0');
extensions.run(target.ptr, 11, bits(true), 0n);
assert.equal(sensing.transparency, 1, 'Cast.toNumber(true) is 1');
extensions.run(target.ptr, 11, bits(150), 0n);
assert.equal(sensing.transparency, 150, 'stored value is not clamped');

extensions.run(target.ptr, 10, bits('on-flipped'), 0n);
assert.equal(sensing.videoState, 'on-flipped');
assert.equal(sensing.mirror, false);
extensions.run(target.ptr, 10, bits('on'), 0n);
assert.equal(sensing.mirror, true);
extensions.run(target.ptr, 10, bits('off'), 0n);
assert.equal(sensing.enabled, false);
assert.equal(provider.enables, 1, 'toggling between on states does not restart the stream');
assert.equal(provider.disables, 1);
// scratch-vm keeps the detector frames when the video is turned off, so the last values remain.
assert.equal(onStage(), motion, 'turning video off keeps the last motion value');

// Green flag reset clears the detector and motion states while keeping the video setting.
extensions.run(target.ptr, 10, bits('on'), 0n);
sensing.step();
assert.ok(sensing.detector.frameNumber > 0);
sensing.reset();
assert.equal(sensing.detector.frameNumber, 0);
assert.equal(sensing.detector.curr, null);
assert.equal(sensing.detector.prev, null);
assert.equal(onStage(), -1);

// Stop stops the camera but keeps the configured state; reset resumes it.
extensions.run(target.ptr, 10, bits('on-flipped'), 0n);
sensing.stop();
assert.equal(sensing.enabled, false);
assert.equal(provider.enabled, false);
const enablesBeforeResume = provider.enables;
sensing.reset();
assert.equal(provider.enables, enablesBeforeResume + 1, 'reset after stop re-enables the camera');
assert.equal(sensing.mirror, false);
// With video off, reset must not request the camera.
extensions.run(target.ptr, 10, bits('off'), 0n);
sensing.stop();
const enablesBeforeOff = provider.enables;
sensing.reset();
assert.equal(provider.enables, enablesBeforeOff, 'off stays off on green flag');
// Weird state values enable the video without mirroring, like scratch-vm.
extensions.run(target.ptr, 10, bits(0), 0n);
assert.equal(sensing.enabled, true);
assert.equal(sensing.mirror, false);
assert.equal(provider.enables, enablesBeforeOff + 1);

// whenMotionGreaterThan uses JS Number() on its reference, not Scratch's NaN-to-0 cast.
assert.equal(hat('not a number'), false, 'motion > NaN is false even for -1');
assert.equal(hat(true), false, '-1 > 1 is false');

// dispose stops the camera for good.
sensing.dispose();
assert.equal(provider.enabled, false);
assert.equal(sensing.disposed, true);
const disables = provider.disables;
const enables = provider.enables;
sensing.stop();
sensing.reset();
sensing.videoToggle(bits('on'));
assert.equal(provider.disables, disables);
assert.equal(provider.enables, enables);

// A project saved with videoState off never requests the camera.
{
    const offProvider = {
        enabled: false, enables: 0, disables: 0,
        enableVideo () { this.enabled = true; this.enables++; return Promise.resolve(this); },
        disableVideo () { this.enabled = false; this.disables++; },
        getFrame () { return null; }
    };
    const offRuntime = {
        values, rt, memory: rt.memory, renderer: null,
        info: {targets: [{isStage: true, videoState: 'off', videoTransparency: '50'}]},
        env: {videoProvider: offProvider},
        currentStepTime: 1000 / 30, dateNow: () => now, targetFromPtr: () => null
    };
    const off = owning(offRuntime);
    assert.equal(offProvider.enables, 0, 'off at load requests no camera');
    assert.equal(off.videoState, 'off');
    off.videoToggle(bits('on'));
    assert.equal(offProvider.enables, 1, 'turn video on requests it');
    off.dispose();
    assert.equal(offProvider.enabled, false);
}

// A missing camera provider behaves like TurboWarp without a camera: no throw, -1 values.
{
    const silentRuntime = {
        values, rt, memory: rt.memory, renderer: null,
        info: {targets: [{isStage: true, videoState: 'on', videoTransparency: 50}]},
        env: {videoProvider: {
            enableVideo () { return Promise.reject(new Error('denied')); },
            disableVideo () {},
            getFrame () { throw new Error('no camera'); }
        }},
        currentStepTime: 1000 / 30, dateNow: () => now, targetFromPtr: () => null
    };
    const silent = new VideoSensing(silentRuntime);
    now += 100;
    silent.step();
    assert.equal(silent.videoOn(target.ptr, bits('motion'), bits('this sprite')), -1);
    assert.equal(silent.whenMotionGreaterThan(target.ptr, bits(0)), false);
    assert.equal(silent.setVideoTransparency(bits('bad')), undefined);
    assert.equal(silent.transparency, 0);
    silent.dispose();
}

// The editor's camera belongs to scratch-vm: compiling, stopping and closing leave it alone.
{
    const calls = [];
    const shared = {
        enableVideo () { calls.push('on'); return Promise.resolve(); },
        disableVideo () { calls.push('off'); },
        getFrame () { return null; }
    };
    const make = () => new VideoSensing({
        values, rt, memory: rt.memory, renderer: null,
        info: {targets: [{isStage: true, videoState: 'on', videoTransparency: 50}]},
        env: {videoProvider: shared},
        currentStepTime: 1000 / 30, dateNow: () => now, targetFromPtr: () => null
    });
    const first = make();
    assert.deepEqual(calls, [], 'a project that was only compiled');
    first.reset();
    first.step();
    assert.deepEqual(calls, ['on'], 'the green flag');
    const second = make();
    first.stop();
    first.dispose();
    assert.deepEqual(calls, ['on'], 'the picture stays after a stop');
    second.step();
    assert.deepEqual(calls, ['on', 'on'], 'started without the flag');
    second.videoToggle(bits('off'));
    assert.deepEqual(calls, ['on', 'on', 'off'], 'the block turns it off');
}

console.log('ok - video sensing host behaviour');
