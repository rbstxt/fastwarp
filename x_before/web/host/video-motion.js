//# allFunctionsCalledOnLoad
// MPL-2.0. Video motion sensing primitives ported from TurboWarp/scratch-vm
// src/extensions/scratch3_video_sensing/{library.js,math.js}. Kept arithmetic- and
// loop-identical so the motion amount and direction match the reference exactly.

export const WIDTH = 480;
export const HEIGHT = 360;
const AMOUNT_SCALE = 100;
const LOCAL_AMOUNT_SCALE = AMOUNT_SCALE * 2e-4;
const THRESHOLD = 10;
const WINSIZE = 8;
const LOCAL_MAX_AMOUNT = 100;
const LOCAL_THRESHOLD = THRESHOLD / 3;
const TO_DEGREE = 180 / Math.PI;

const _motionVectorOut = {u: 0, v: 0};

export const motionVector = function (A2, A1B2, B1, C2, C1, out = _motionVectorOut) {
    const delta = ((A1B2 * A1B2) - (A2 * B1));
    if (delta) {
        const deltaX = -((C1 * A1B2) - (C2 * B1));
        const deltaY = -((A1B2 * C2) - (A2 * C1));
        const Idelta = 8 / delta;
        out.u = deltaX * Idelta;
        out.v = deltaY * Idelta;
    } else {
        const Norm = ((A1B2 + A2) * (A1B2 + A2)) + ((B1 + A1B2) * (B1 + A1B2));
        if (Norm) {
            const IGradNorm = 8 / Norm;
            const temp = -(C1 + C2) * IGradNorm;
            out.u = (A1B2 + A2) * temp;
            out.v = (B1 + A1B2) * temp;
        } else {
            out.u = 0;
            out.v = 0;
        }
    }
    return out;
};

export const scratchDegrees = function (degrees) {
    return ((degrees + 270) % 360) - 180;
};

export const scratchAtan2 = function (y, x) {
    return scratchDegrees(Math.atan2(y, x) * TO_DEGREE);
};

export class VideoMotion {
    constructor () {
        this.frameNumber = 0;
        this.lastAnalyzedFrame = 0;
        this.motionAmount = 0;
        this.motionDirection = 0;
        this.curr = null;
        this.prev = null;
        this._arrays = new ArrayBuffer(WIDTH * HEIGHT * 2);
        this._curr = new Uint8ClampedArray(this._arrays, 0, WIDTH * HEIGHT);
        this._prev = new Uint8ClampedArray(this._arrays, WIDTH * HEIGHT, WIDTH * HEIGHT);
    }

    reset () {
        this.frameNumber = 0;
        this.lastAnalyzedFrame = 0;
        this.motionAmount = this.motionDirection = 0;
        this.prev = this.curr = null;
    }

    addFrame (source) {
        this.frameNumber++;
        this.prev = this.curr;
        this.curr = new Uint32Array(source.buffer.slice(0));
        const _tmp = this._prev;
        this._prev = this._curr;
        this._curr = _tmp;
        for (let i = 0; i < this.curr.length; i++) {
            this._curr[i] = this.curr[i] & 0xff;
        }
    }

    analyzeFrame () {
        if (!this.curr || !this.prev) {
            this.motionAmount = this.motionDirection = -1;
            return;
        }
        if (this.lastAnalyzedFrame === this.frameNumber) {
            return;
        }
        this.lastAnalyzedFrame = this.frameNumber;

        const {_curr: curr, _prev: prev} = this;
        const winStep = (WINSIZE * 2) + 1;
        const wmax = WIDTH - WINSIZE - 1;
        const hmax = HEIGHT - WINSIZE - 1;
        let uu = 0;
        let vv = 0;
        let n = 0;

        for (let i = WINSIZE + 1; i < hmax; i += winStep) {
            for (let j = WINSIZE + 1; j < wmax; j += winStep) {
                let A2 = 0;
                let A1B2 = 0;
                let B1 = 0;
                let C1 = 0;
                let C2 = 0;
                let address = ((i - WINSIZE) * WIDTH) + j - WINSIZE;
                let nextAddress = address + winStep;
                const maxAddress = ((i + WINSIZE) * WIDTH) + j + WINSIZE;
                for (; address <= maxAddress; address += WIDTH - winStep, nextAddress += WIDTH) {
                    for (; address <= nextAddress; address += 1) {
                        const gradT = ((prev[address]) - (curr[address]));
                        const gradX = ((curr[address - 1]) - (curr[address + 1]));
                        const gradY = ((curr[address - WIDTH]) - (curr[address + WIDTH]));
                        A2 += gradX * gradX;
                        A1B2 += gradX * gradY;
                        B1 += gradY * gradY;
                        C2 += gradX * gradT;
                        C1 += gradY * gradT;
                    }
                }
                const {u, v} = motionVector(A2, A1B2, B1, C2, C1);
                if (-winStep < u && u < winStep && -winStep < v && v < winStep) {
                    uu += u;
                    vv += v;
                    n++;
                }
            }
        }

        uu /= n;
        vv /= n;
        this.motionAmount = Math.round(AMOUNT_SCALE * Math.hypot(uu, vv));
        if (this.motionAmount > THRESHOLD) {
            this.motionDirection = scratchAtan2(vv, uu);
        }
    }

    getLocalMotion (drawable, state) {
        if (!this.curr || !this.prev) {
            state.motionAmount = state.motionDirection = -1;
            return;
        }
        if (state.motionFrameNumber !== this.frameNumber) {
            const {_prev: prev, _curr: curr} = this;
            drawable.updateCPURenderAttributes();
            const boundingRect = drawable.getFastBounds();
            const xmin = Math.max(Math.floor(boundingRect.left + (WIDTH / 2)), 1);
            const xmax = Math.min(Math.floor(boundingRect.right + (WIDTH / 2)), WIDTH - 1);
            const ymin = Math.max(Math.floor((HEIGHT / 2) - boundingRect.top), 1);
            const ymax = Math.min(Math.floor((HEIGHT / 2) - boundingRect.bottom), HEIGHT - 1);

            let A2 = 0;
            let A1B2 = 0;
            let B1 = 0;
            let C1 = 0;
            let C2 = 0;
            let scaleFactor = 0;
            const position = [0, 0, 0];

            for (let i = ymin; i < ymax; i++) {
                for (let j = xmin; j < xmax; j++) {
                    position[0] = j - (WIDTH / 2);
                    position[1] = (HEIGHT / 2) - i;
                    if (drawable.isTouching(position)) {
                        const address = (i * WIDTH) + j;
                        const gradT = ((prev[address]) - (curr[address]));
                        const gradX = ((curr[address - 1]) - (curr[address + 1]));
                        const gradY = ((curr[address - WIDTH]) - (curr[address + WIDTH]));
                        A2 += gradX * gradX;
                        A1B2 += gradX * gradY;
                        B1 += gradY * gradY;
                        C2 += gradX * gradT;
                        C1 += gradY * gradT;
                        scaleFactor++;
                    }
                }
            }

            let {u, v} = motionVector(A2, A1B2, B1, C2, C1);
            let activePixelNum = 0;
            if (scaleFactor) {
                activePixelNum = scaleFactor;
                scaleFactor /= (2 * WINSIZE * 2 * WINSIZE);
                u = u / scaleFactor;
                v = v / scaleFactor;
            }
            state.motionAmount = Math.round(LOCAL_AMOUNT_SCALE * activePixelNum * Math.hypot(u, v));
            if (state.motionAmount > LOCAL_MAX_AMOUNT) {
                state.motionAmount = LOCAL_MAX_AMOUNT;
            }
            if (state.motionAmount > LOCAL_THRESHOLD) {
                state.motionDirection = scratchAtan2(v, u);
            }
            state.motionFrameNumber = this.frameNumber;
        }
    }
}
