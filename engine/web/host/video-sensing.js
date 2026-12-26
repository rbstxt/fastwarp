//# allFunctionsCalledOnLoad
// MPL-2.0. Scratch 3.0 Video Sensing extension for the compiled runtime. Its numbers and
// state follow TurboWarp/scratch-vm src/extensions/scratch3_video_sensing/index.js and
// src/io/video.js. Loaded only when the compiled project actually uses the extension.
import {VideoMotion, WIDTH, HEIGHT} from './video-motion.js';
import {CameraProvider} from './video-camera.js';
import {VideoLayer, motionDrawable} from '../render/video.js';

const INTERVAL = 33;

export class VideoSensing {
    constructor (runtime) {
        this.runtime = runtime;
        this.detector = new VideoMotion();
        this.states = new Map(); // Target -> {motionFrameNumber, motionAmount, motionDirection}
        this.lastUpdate = null;
        this.lastPreview = null;
        this.enabled = false;
        this.mirror = true;
        this.disposed = false;

        const supplied = runtime.env && runtime.env.videoProvider;
        this.shared = Boolean(supplied && typeof supplied.enableVideo === 'function' && typeof supplied.getFrame === 'function');
        this.provider = this.shared ? supplied : new CameraProvider(runtime);

        const targets = runtime.info.targets || [];
        const stage = targets.find(target => target.isStage) || targets[0] || {};
        const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
        this.transparency = has(stage, 'videoTransparency') ?
            this.number(stage.videoTransparency) : 50;
        this.videoState = has(stage, 'videoState') ? stage.videoState : 'on';

        const renderer = runtime.renderer;
        this.layer = renderer && renderer.gl && renderer._spriteProgram ? new VideoLayer(renderer) : null;
        this.layer?.setTransparency(this.transparency);
        // A camera of somebody else's (the editor's) is left alone until this project runs: it was
        // only compiled so far, and may never be started.
        this.started = false;
        if (!this.shared) this._start();
    }

    _start () {
        this.started = true;
        this._toggle(this.videoState);
    }

    // Cast.toNumber.
    number (value) {
        return this.runtime.values.scratchNumber(value);
    }

    _frame (cacheTimeout) {
        if (this.disposed) return null;
        try {
            return this.provider.getFrame({
                dimensions: [WIDTH, HEIGHT],
                mirror: this.mirror,
                format: 'image-data',
                cacheTimeout
            }) || null;
        } catch (_) {
            return null;
        }
    }

    _enable () {
        if (this.disposed) return;
        const wasEnabled = this.enabled;
        this.enabled = true;
        this.lastPreview = null;
        if (!wasEnabled) {
            if (this.layer) this.layer.setVisible(true);
            if (this.runtime.renderer) this.runtime.renderer.stale = true;
        }
        try {
            const result = this.provider.enableVideo();
            if (result && typeof result.then === 'function') result.catch(() => {});
        } catch (_) {
            // No camera available or permission denied: blocks keep the same values as TurboWarp.
        }
    }

    _disable () {
        this.enabled = false;
        this.lastPreview = null;
        if (this.layer) {
            this.layer.setVisible(false);
            this.layer.clearFrame();
        }
        if (this.runtime.renderer) this.runtime.renderer.stale = true;
        try {
            this.provider.disableVideo();
        } catch (_) {
            // Ignore a provider that is already gone.
        }
    }

    _toggle (state) {
        this.videoState = state;
        if (state === 'off') {
            this._disable();
        } else {
            this._enable();
            this.mirror = state === 'on';
        }
    }

    videoToggle (valueBits) {
        const state = this.runtime.values.bitsToJS(valueBits);
        this._toggle(state);
    }

    setVideoTransparency (valueBits) {
        const transparency = this.number(this.runtime.values.bitsToJS(valueBits));
        this.transparency = transparency;
        if (this.layer) this.layer.setTransparency(transparency);
        if (this.runtime.renderer) this.runtime.renderer.stale = true;
    }

    _getMotionState (target) {
        let state = this.states.get(target);
        if (!state) {
            state = {motionFrameNumber: 0, motionAmount: 0, motionDirection: 0};
            if (target) this.states.set(target, state);
        }
        return state;
    }

    _analyzeLocalMotion (target) {
        const state = this._getMotionState(target);
        if (!target) {
            state.motionAmount = state.motionDirection = -1;
            return state;
        }
        if (!this.detector.curr || !this.detector.prev) {
            state.motionAmount = state.motionDirection = -1;
            return state;
        }
        if (state.motionFrameNumber !== this.detector.frameNumber) {
            const drawable = motionDrawable(this.runtime.renderer, this.runtime.memory, target.ptr);
            if (drawable) {
                this.detector.getLocalMotion(drawable, state);
            } else {
                // A sprite without a drawable skin overlaps no pixels.
                state.motionAmount = 0;
                state.motionFrameNumber = this.detector.frameNumber;
            }
        }
        return state;
    }

    videoOn (ptr, attributeBits, subjectBits) {
        const values = this.runtime.values;
        const target = this.runtime.targetFromPtr(ptr >>> 0);
        this.detector.analyzeFrame();
        let state = this.detector;
        if (values.bitsToJS(subjectBits) === 'this sprite') {
            state = this._analyzeLocalMotion(target);
        }
        if (values.bitsToJS(attributeBits) === 'motion') {
            return state.motionAmount;
        }
        return state.motionDirection;
    }

    whenMotionGreaterThan (ptr, referenceBits) {
        const values = this.runtime.values;
        const target = this.runtime.targetFromPtr(ptr >>> 0);
        this.detector.analyzeFrame();
        const state = this._analyzeLocalMotion(target);
        const reference = Number(values.bitsToJS(referenceBits));
        return state.motionAmount > reference;
    }

    // The motion detection loop (_loop) and the preview loop (io/video.js) in one call per frame.
    step () {
        if (this.disposed) return;
        if (!this.started) this._start();
        const now = this.runtime.dateNow();
        if (this.lastUpdate === null) this.lastUpdate = now;
        if (now - this.lastUpdate > INTERVAL) {
            const frame = this._frame(16);
            if (frame) {
                this.lastUpdate = now;
                this.detector.addFrame(frame.data);
            }
        }
        if (!this.enabled) return;
        const frame = this._frame(this.runtime.currentStepTime);
        if (frame) {
            if (this.layer) {
                if (this.lastPreview !== frame) {
                    this.lastPreview = frame;
                    this.layer.updateFrame(frame);
                    if (this.layer.visible && this.layer.ghost > 0 && this.runtime.renderer) {
                        this.runtime.renderer.stale = true;
                    }
                }
            } else {
                this.lastPreview = frame;
            }
        } else if (this.layer && this.layer.hasFrame) {
            this.layer.clearFrame();
            this.lastPreview = null;
            if (this.runtime.renderer) this.runtime.renderer.stale = true;
        }
    }

    // PROJECT_RUN_START: clear old frames and motion values, as the extension's reset() does.
    reset () {
        if (this.disposed) return;
        this.detector.reset();
        for (const state of this.states.values()) {
            state.motionAmount = 0;
            state.motionDirection = 0;
        }
        if (!this.started) {
            this._start();
        } else if (this.videoState === 'off') {
            if (this.enabled) this._disable();
        } else if (!this.enabled) {
            this.mirror = this.videoState === 'on';
            this._enable();
        }
    }

    // Stop everything: pressing stop, closing the player or loading another project. A shared
    // camera goes on, as in TurboWarp, and its owner turns it off.
    stop () {
        if (this.disposed || this.shared) return;
        this._disable();
    }

    dispose () {
        if (this.disposed) return;
        this.disposed = true;
        this.enabled = false;
        this.lastPreview = null;
        if (!this.shared) {
            try {
                this.provider.disableVideo();
            } catch (_) {
                // Nothing left to stop.
            }
        }
        if (this.layer) {
            this.layer.dispose();
            this.layer = null;
        }
        if (this.runtime.renderer) this.runtime.renderer.stale = true;
        this.detector.reset();
        this.states.clear();
    }
}

export const createVideoSensing = runtime => new VideoSensing(runtime);
export default VideoSensing;
