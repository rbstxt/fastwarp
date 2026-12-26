// MPL-2.0. Matrix and geometry routines ported from scratch-render/Drawable.js and twgl.js.
export const ortho = (left, right, bottom, top, near, far, dst = new Float32Array(16)) => {
    dst[0] = 2 / (right - left); dst[1] = 0; dst[2] = 0; dst[3] = 0;
    dst[4] = 0; dst[5] = 2 / (top - bottom); dst[6] = 0; dst[7] = 0;
    dst[8] = 0; dst[9] = 0; dst[10] = 2 / (near - far); dst[11] = 0;
    dst[12] = (right + left) / (left - right);
    dst[13] = (top + bottom) / (bottom - top);
    dst[14] = (far + near) / (near - far);
    dst[15] = 1;
    return dst;
};

export const IDENTITY4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

export class Affine {
    constructor () {
        this.m0 = 1; this.m1 = 0; this.m4 = 0; this.m5 = 1; this.m12 = 0; this.m13 = 0;
        this.offsetX = 0; this.offsetY = 0;
        this.i0 = 1; this.i1 = 0; this.i4 = 0; this.i5 = 1; this.i12 = 0; this.i13 = 0;
        this.invDirty = false;
        // The inverse of the linear part, before rounding to f32; it stays when only the position moves.
        this.linKnown = false; this.linZero = false;
        this.lin0 = 1; this.lin1 = 0; this.lin4 = 0; this.lin5 = 1;
    }
    copyTo (out) {
        out.m0 = this.m0; out.m1 = this.m1; out.m4 = this.m4; out.m5 = this.m5; out.m12 = this.m12; out.m13 = this.m13;
        out.offsetX = this.offsetX; out.offsetY = this.offsetY;
        out.i0 = this.i0; out.i1 = this.i1; out.i4 = this.i4; out.i5 = this.i5; out.i12 = this.i12; out.i13 = this.i13;
        out.invDirty = this.invDirty;
        out.linKnown = this.linKnown; out.linZero = this.linZero;
        out.lin0 = this.lin0; out.lin1 = this.lin1; out.lin4 = this.lin4; out.lin5 = this.lin5;
        return out;
    }
    ensureInverse () {
        if (this.invDirty) this.invert();
        return this;
    }
    invert () {
        if (this.linKnown) {
            if (this.linZero) { this.i12 = 0; this.i13 = 0; } else {
                this.i12 = Math.fround(-((this.lin0 * this.m12) + (this.lin4 * this.m13)));
                this.i13 = Math.fround(-((this.lin1 * this.m12) + (this.lin5 * this.m13)));
            }
            this.invDirty = false;
            return this;
        }
        const det = (this.m0 * this.m5) - (this.m1 * this.m4);
        this.linKnown = true;
        if (!det) {
            this.linZero = true;
            this.i0 = 0; this.i1 = 0; this.i4 = 0; this.i5 = 0; this.i12 = 0; this.i13 = 0;
        } else {
            this.linZero = false;
            const id = 1 / det;
            this.i0 = this.m5 * id;
            this.i1 = -this.m1 * id;
            this.i4 = -this.m4 * id;
            this.i5 = this.m0 * id;
            this.lin0 = this.i0; this.lin1 = this.i1; this.lin4 = this.i4; this.lin5 = this.i5;
            this.i12 = -((this.i0 * this.m12) + (this.i4 * this.m13));
            this.i13 = -((this.i1 * this.m12) + (this.i5 * this.m13));
        }
        // twgl keeps the inverse in a Float32Array; pixel tests on texel borders depend on it.
        this.i0 = Math.fround(this.i0); this.i1 = Math.fround(this.i1); this.i4 = Math.fround(this.i4);
        this.i5 = Math.fround(this.i5); this.i12 = Math.fround(this.i12); this.i13 = Math.fround(this.i13);
        this.invDirty = false;
        return this;
    }
    transformX (x, y) { return (this.m0 * x) + (this.m4 * y) + this.m12; }
    transformY (x, y) { return (this.m1 * x) + (this.m5 * y) + this.m13; }
    inverseX (x, y) { if (this.invDirty) this.invert(); return (this.i0 * x) + (this.i4 * y) + this.i12; }
    inverseY (x, y) { if (this.invDirty) this.invert(); return (this.i1 * x) + (this.i5 * y) + this.i13; }
}

const DEG_TO_RAD = Math.PI / 180;
const SIN_PI = Math.fround(Math.sin(Math.PI));
const NEG_SIN_PI = Math.fround(-Math.sin(Math.PI));
let _lastDir = 90, _lastR00 = -1, _lastR01 = SIN_PI, _lastR10 = NEG_SIN_PI, _lastR11 = -1;

export const computeDrawableAffine = (out, x, y, direction, sizeX, sizeY, skinWidth, skinHeight, centerX, centerY, highQuality) => {
    // scratch-render stores positions, scales and matrix intermediates in twgl Float32Arrays.
    // Round at the same points or rotated antialiased edges can land a fraction of a texel away.
    if (!highQuality) {
        x = Math.round(x);
        y = Math.round(y);
    }
    x = Math.fround(x);
    y = Math.fround(y);
    sizeX = Math.fround(sizeX);
    sizeY = Math.fround(sizeY);
    let rotation00, rotation01, rotation10, rotation11;
    if (direction === 90) {
        rotation00 = -1; rotation01 = SIN_PI; rotation10 = NEG_SIN_PI; rotation11 = -1;
    } else if (direction === _lastDir) {
        rotation00 = _lastR00; rotation01 = _lastR01; rotation10 = _lastR10; rotation11 = _lastR11;
    } else {
        const rotation = (270 - direction) * DEG_TO_RAD;
        const c = Math.cos(rotation);
        const s = Math.sin(rotation);
        rotation00 = _lastR00 = Math.fround(c);
        rotation01 = _lastR01 = Math.fround(s);
        rotation10 = _lastR10 = Math.fround(-s);
        rotation11 = _lastR11 = rotation00;
        _lastDir = direction;
    }
    const adjusted0 = Math.fround((centerX - (skinWidth / 2)) * sizeX / 100);
    const adjusted1 = Math.fround(((centerY - (skinHeight / 2)) * sizeY / 100) * -1);
    const scale0 = Math.fround(skinWidth * sizeX / 100);
    const scale1 = Math.fround(skinHeight * sizeY / 100);
    out.m0 = Math.fround(scale0 * rotation00);
    out.m1 = Math.fround(scale0 * rotation01);
    out.m4 = Math.fround(scale1 * rotation10);
    out.m5 = Math.fround(scale1 * rotation11);
    out.offsetX = (rotation00 * adjusted0) + (rotation10 * adjusted1);
    out.offsetY = (rotation01 * adjusted0) + (rotation11 * adjusted1);
    out.m12 = Math.fround(out.offsetX + x);
    out.m13 = Math.fround(out.offsetY + y);
    out.invDirty = true;
    out.linKnown = false;
    return out;
};

/** The same result as computeDrawableAffine when only the position changed. */
export const moveDrawableAffine = (out, x, y, highQuality) => {
    out.m12 = Math.fround(out.offsetX + Math.fround(highQuality ? x : Math.round(x)));
    out.m13 = Math.fround(out.offsetY + Math.fround(highQuality ? y : Math.round(y)));
    out.invDirty = true;
    return out;
};

export const aabbFromAffine = (affine, out) => {
    // Half-extents of the unit square under the linear part; avoids 4 corners and 8 min/max calls.
    const hx = 0.5 * (Math.abs(affine.m0) + Math.abs(affine.m4));
    const hy = 0.5 * (Math.abs(affine.m1) + Math.abs(affine.m5));
    out.left = affine.m12 - hx;
    out.right = affine.m12 + hx;
    out.bottom = affine.m13 - hy;
    out.top = affine.m13 + hy;
    return out;
};

export class Bounds {
    constructor () { this.left = 0; this.right = 0; this.bottom = 0; this.top = 0; }
    get width () { return this.right - this.left; }
    get height () { return this.top - this.bottom; }
    copy (b) { this.left = b.left; this.right = b.right; this.bottom = b.bottom; this.top = b.top; return this; }
    clamp (left, right, bottom, top) {
        this.left = Math.min(Math.max(this.left, left), right);
        this.right = Math.min(Math.max(this.right, left), right);
        this.bottom = Math.min(Math.max(this.bottom, bottom), top);
        this.top = Math.min(Math.max(this.top, bottom), top);
        return this;
    }
    snapToInt () {
        this.left = Math.floor(this.left);
        this.right = Math.ceil(this.right);
        this.bottom = Math.floor(this.bottom);
        this.top = Math.ceil(this.top);
        return this;
    }
    intersects (b) { return this.left <= b.right && b.left <= this.right && this.bottom <= b.top && b.bottom <= this.top; }
    union (b) {
        this.left = Math.min(this.left, b.left); this.right = Math.max(this.right, b.right);
        this.bottom = Math.min(this.bottom, b.bottom); this.top = Math.max(this.top, b.top);
        return this;
    }
    intersection (b) {
        this.left = Math.max(this.left, b.left); this.right = Math.min(this.right, b.right);
        this.bottom = Math.max(this.bottom, b.bottom); this.top = Math.min(this.top, b.top);
        return this;
    }
}
