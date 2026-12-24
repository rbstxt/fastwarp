// MPL-2.0. Ported from scratch-render/src/Silhouette.js.
let tileCanvas;
const TILE = 32;
const intMin = (i, j) => j ^ ((i ^ j) & ((i - j) >> 31));
const intMax = (i, j) => i ^ ((i ^ j) & ((i - j) >> 31));
const getPoint = (silhouette, x, y) => {
    const {_width: width, _height: height, _colorData: data} = silhouette;
    if (x >= width || y >= height || x < 0 || y < 0) return 0;
    silhouette._ensureTile(x, y);
    return data[(((y * width) + x) * 4) + 3];
};
const cornerWork = [new Uint8ClampedArray(4), new Uint8ClampedArray(4), new Uint8ClampedArray(4), new Uint8ClampedArray(4)];
const getColor4b = (silhouette, x, y, dst) => {
    const {_width: width, _height: height, _colorData: data} = silhouette;
    x = intMax(0, intMin(x, width - 1));
    y = intMax(0, intMin(y, height - 1));
    if (x >= width || y >= height || x < 0 || y < 0) return dst.fill(0);
    silhouette._ensureTile(x, y);
    const offset = ((y * width) + x) * 4;
    const alpha = data[offset + 3] / 255;
    dst[0] = data[offset] * alpha;
    dst[1] = data[offset + 1] * alpha;
    dst[2] = data[offset + 2] * alpha;
    dst[3] = data[offset + 3];
    return dst;
};
const getPremultipliedColor4b = (silhouette, x, y, dst) => {
    const {_width: width, _height: height, _colorData: data} = silhouette;
    x = intMax(0, intMin(x, width - 1));
    y = intMax(0, intMin(y, height - 1));
    silhouette._ensureTile(x, y);
    const offset = ((y * width) + x) * 4;
    dst[0] = data[offset];
    dst[1] = data[offset + 1];
    dst[2] = data[offset + 2];
    dst[3] = data[offset + 3];
    return dst;
};

export class Silhouette {
    constructor () {
        this._width = 0;
        this._height = 0;
        this._lazyData = null;
        this._colorData = null;
        this._getColor = getColor4b;
    }
    update (bitmapData, isPremultiplied = false) {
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
        this._width = width;
        this._height = height;
        this._lazyData = null;
        this._colorData = pixels;
        this._getColor = isPremultiplied ? getPremultipliedColor4b : getColor4b;
    }
    unlazy () {
        if (!this._lazyData || this._colorData) return;
        const width = this._width, height = this._height;
        if (!width || !height) return;
        this._colorData = new Uint8ClampedArray(width * height * 4);
        this._tileAcross = Math.ceil(width / TILE);
        this._tiles = new Uint8Array(this._tileAcross * Math.ceil(height / TILE));
    }

    // Reads one 32x32 tile of a lazy picture. Collision queries often touch a small part of a
    // large costume; reading its whole canvas into CPU memory just for those pixels was the cost.
    _ensureTile (x, y) {
        const source = this._lazyData;
        if (!source || !this._tiles) return;
        if (x < 0 || y < 0 || x >= this._width || y >= this._height) return;
        const tx = Math.floor(x / TILE), ty = Math.floor(y / TILE), tile = ty * this._tileAcross + tx;
        if (this._tiles[tile]) return;
        const x0 = tx * TILE, y0 = ty * TILE;
        const w = Math.min(TILE, this._width - x0), h = Math.min(TILE, this._height - y0);
        let data;
        if (typeof source.getContext === 'function') {
            data = source.getContext('2d', {willReadFrequently: true}).getImageData(x0, y0, w, h).data;
        } else {
            if (!tileCanvas) tileCanvas = document.createElement('canvas');
            tileCanvas.width = w; tileCanvas.height = h;
            const ctx = tileCanvas.getContext('2d', {willReadFrequently: true});
            ctx.clearRect(0, 0, w, h);
            ctx.drawImage(source, x0, y0, w, h, 0, 0, w, h);
            data = ctx.getImageData(0, 0, w, h).data;
        }
        for (let row = 0; row < h; row++) {
            const at = (((y0 + row) * this._width) + x0) * 4;
            this._colorData.set(data.subarray(row * w * 4, (row + 1) * w * 4), at);
        }
        this._tiles[tile] = 1;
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
