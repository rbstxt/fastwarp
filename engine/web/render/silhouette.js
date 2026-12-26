// MPL-2.0. Ported from scratch-render/src/Silhouette.js.
let updateCanvas;
const intMin = (i, j) => j ^ ((i ^ j) & ((i - j) >> 31));
const intMax = (i, j) => i ^ ((i ^ j) & ((i - j) >> 31));
const getPoint = ({_width: width, _height: height, _colorData: data}, x, y) => {
    if (x >= width || y >= height || x < 0 || y < 0) return 0;
    return data[(((y * width) + x) * 4) + 3];
};
const cornerWork = [new Uint8ClampedArray(4), new Uint8ClampedArray(4), new Uint8ClampedArray(4), new Uint8ClampedArray(4)];
const getColor4b = ({_width: width, _height: height, _colorData: data}, x, y, dst) => {
    x = intMax(0, intMin(x, width - 1));
    y = intMax(0, intMin(y, height - 1));
    if (x >= width || y >= height || x < 0 || y < 0) return dst.fill(0);
    const offset = ((y * width) + x) * 4;
    const alpha = data[offset + 3] / 255;
    dst[0] = data[offset] * alpha;
    dst[1] = data[offset + 1] * alpha;
    dst[2] = data[offset + 2] * alpha;
    dst[3] = data[offset + 3];
    return dst;
};
const getPremultipliedColor4b = ({_width: width, _height: height, _colorData: data}, x, y, dst) => {
    x = intMax(0, intMin(x, width - 1));
    y = intMax(0, intMin(y, height - 1));
    const offset = ((y * width) + x) * 4;
    dst[0] = data[offset];
    dst[1] = data[offset + 1];
    dst[2] = data[offset + 2];
    dst[3] = data[offset + 3];
    return dst;
};

// Colors that a picture is asked for, before the first one is forgotten.
const MOST_COLORS = 16;

const turned = color => ((color & 255) << 16) | (color & 0xff00) | ((color >> 16) & 255);

/**
 * Where a picture is not transparent, one bit for each pixel, with two columns and rows of nothing before it and one
 * after. With `linear` a bit tells whether the pixel, the one to the right, or the two below them are not. With `color`
 * only the pixels count that may look like it: those that agree in the bits of `care`, and half transparent ones. The
 * rows are worked out when they are first looked at.
 */
class Outline {
    constructor (data, width, height, linear, color = 0, care = 0) {
        // As the pixels are in memory, red comes last.
        this.color = turned(color); this.care = turned(care);
        this.data = data;
        this.pixels = new Uint32Array(data.buffer, data.byteOffset, width * height); this.width = width; this.height = height;
        this.stride = (width + 34) >> 5;
        this.words = new Int32Array(this.stride * (height + 3));
        this.ready = new Uint8Array(height + 3);
        this.exact = linear ? new Outline(data, width, height, false) : null;
    }
    /** Where the row begins in `words`, or -1 if there is nothing in it. Row -1 is what lies above the picture. */
    row (row) {
        const {ready, stride} = this, at = row + 2, from = at * stride;
        if (ready[at] === 0) ready[at] = this._make(row, from) ? 1 : 2;
        return ready[at] === 1 ? from : -1;
    }
    _make (row, from) {
        const {stride, words, exact} = this;
        let any = 0;
        if (exact) {
            const above = exact.row(row), below = exact.row(row + 1), w = exact.words, word = i => (above < 0 ? 0 : w[above + i]) | (below < 0 ? 0 : w[below + i]);
            if (above < 0 && below < 0) return false;
            let next = word(0);
            for (let i = 0; i < stride; i++) {
                const here = next;
                next = i + 1 < stride ? word(i + 1) : 0;
                any |= words[from + i] = here | (here >>> 1) | (next << 31);
            }
        } else if (row >= 0 && row < this.height) {
            const {pixels, width, color, care} = this;
            let at = from, bit = 2, word = 0, last = 0, wanted = 0;
            for (let x = row * width, end = x + width; x < end; x++) {
                const pixel = pixels[x];
                // Neighbors mostly look the same.
                if (pixel !== last) {
                    last = pixel;
                    const alpha = pixel >>> 24;
                    wanted = alpha !== 0 && (care === 0 || alpha !== 255 || ((pixel ^ color) & care) === 0) ? 1 : 0;
                }
                word |= wanted << bit;
                if (++bit === 32) {
                    any |= words[at++] = word;
                    bit = word = 0;
                }
            }
            if (bit !== 0) any |= words[at] = word;
        }
        return any !== 0;
    }
}

export class Silhouette {
    constructor () {
        this._outlines = [null, null];
        this._colored = [];
        this.asked = 0;
        this._width = 0;
        this._height = 0;
        this._lazyData = null;
        this._colorData = null;
        this._getColor = getColor4b;
    }
    update (bitmapData, isPremultiplied = false, nearestCopy = false) {
        this._outlines[0] = this._outlines[1] = null;
        this._colored.length = 0;
        this._nearestCopy = nearestCopy;
        if (bitmapData instanceof ImageData) {
            this._width = bitmapData.width;
            this._height = bitmapData.height;
            this._lazyData = null;
            this._colorData = bitmapData.data;
        } else {
            this._width = bitmapData.width || bitmapData.naturalWidth || bitmapData.videoWidth || 0;
            this._height = bitmapData.height || bitmapData.naturalHeight || bitmapData.videoHeight || 0;
            if (!(this._width && this._height)) return;
            this._lazyData = bitmapData;
            this._colorData = null;
        }
        this._getColor = isPremultiplied ? getPremultipliedColor4b : getColor4b;
    }
    updatePixels (width, height, pixels, isPremultiplied = false) {
        this._outlines[0] = this._outlines[1] = null;
        this._colored.length = 0;
        this._width = width;
        this._height = height;
        this._lazyData = null;
        this._colorData = pixels;
        this._getColor = isPremultiplied ? getPremultipliedColor4b : getColor4b;
    }
    /** The Outline of the picture, kept until the picture changes. */
    outline (linear) {
        const which = linear ? 1 : 0, known = this._outlines[which];
        if (known && known.data === this._colorData) return known;
        return (this._outlines[which] = new Outline(this._colorData, this._width, this._height, linear));
    }
    /** The Outline of what may look like a color. */
    colored (color, care) {
        const known = this._colored, wanted = turned(color & care), bits = turned(care);
        for (let i = 0; i < known.length; i++) if (known[i].color === wanted && known[i].care === bits && known[i].data === this._colorData) return known[i];
        if (known.length === MOST_COLORS) known.shift();
        const made = new Outline(this._colorData, this._width, this._height, false, color & care, care);
        known.push(made);
        return made;
    }
    unlazy () {
        if (!this._lazyData) return;
        const width = this._width, height = this._height;
        if (width && height) {
            if (!updateCanvas) updateCanvas = document.createElement('canvas');
            updateCanvas.width = width;
            updateCanvas.height = height;
            const ctx = updateCanvas.getContext('2d', {willReadFrequently: true});
            ctx.imageSmoothingEnabled = !this._nearestCopy;
            ctx.clearRect(0, 0, width, height);
            ctx.drawImage(this._lazyData, 0, 0, width, height);
            this._colorData = ctx.getImageData(0, 0, width, height).data;
        }
        this._lazyData = null;
    }
    colorAtNearest (vec, dst) {
        this.unlazy();
        if (!this._colorData) return dst.fill(0);
        return this._getColor(this, Math.floor(vec[0] * (this._width - 1)), Math.floor(vec[1] * (this._height - 1)), dst);
    }
    colorAtLinear (vec, dst) {
        this.unlazy();
        if (!this._colorData) return dst.fill(0);
        const x = vec[0] * (this._width - 1);
        const y = vec[1] * (this._height - 1);
        const x1D = x % 1, y1D = y % 1;
        const x0D = 1 - x1D, y0D = 1 - y1D;
        const xFloor = Math.floor(x), yFloor = Math.floor(y);
        const x0y0 = this._getColor(this, xFloor, yFloor, cornerWork[0]);
        const x1y0 = this._getColor(this, xFloor + 1, yFloor, cornerWork[1]);
        const x0y1 = this._getColor(this, xFloor, yFloor + 1, cornerWork[2]);
        const x1y1 = this._getColor(this, xFloor + 1, yFloor + 1, cornerWork[3]);
        dst[0] = (x0y0[0] * x0D * y0D) + (x0y1[0] * x0D * y1D) + (x1y0[0] * x1D * y0D) + (x1y1[0] * x1D * y1D);
        dst[1] = (x0y0[1] * x0D * y0D) + (x0y1[1] * x0D * y1D) + (x1y0[1] * x1D * y0D) + (x1y1[1] * x1D * y1D);
        dst[2] = (x0y0[2] * x0D * y0D) + (x0y1[2] * x0D * y1D) + (x1y0[2] * x1D * y0D) + (x1y1[2] * x1D * y1D);
        dst[3] = (x0y0[3] * x0D * y0D) + (x0y1[3] * x0D * y1D) + (x1y0[3] * x1D * y0D) + (x1y1[3] * x1D * y1D);
        return dst;
    }
    isTouchingNearest (vec) {
        this.unlazy();
        if (!this._colorData) return false;
        return getPoint(this, Math.floor(vec[0] * (this._width - 1)), Math.floor(vec[1] * (this._height - 1))) > 0;
    }
    isTouchingLinear (vec) {
        this.unlazy();
        if (!this._colorData) return false;
        const x = Math.floor(vec[0] * (this._width - 1));
        const y = Math.floor(vec[1] * (this._height - 1));
        return getPoint(this, x, y) > 0 || getPoint(this, x + 1, y) > 0 || getPoint(this, x, y + 1) > 0 || getPoint(this, x + 1, y + 1) > 0;
    }
}
