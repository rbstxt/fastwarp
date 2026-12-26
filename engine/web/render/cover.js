// Which parts of a costume have anything to see. Movies stack hundreds of large, mostly empty
// costumes in one frame; painting only the parts that show saves most of the GPU's work.

const SIZE = 256; // the costume is examined at this size
const CELLS = 16;
const MARGIN = 2; // pixels of that size: rounding and smoothing at the edges

let canvas = null;

const cell = (value, size) => Math.max(0, Math.min(CELLS - 1, Math.floor(value * CELLS / size)));
const rangeMask = (lo, hi) => ((1 << (hi - lo + 1)) - 1) << lo;

// Cells that hold anything, or that are touched by the margin around anything. One bit per cell and
// one mask per row: the old loop wrote every cell around every pixel, which took most of the time
// spent examining a costume.
export const clearHoles = (opaque, data, w, h) => {
    const edge = MARGIN + 1;
    const columnMasks = new Uint16Array(w);
    for (let x = 0; x < w; x++) columnMasks[x] = rangeMask(cell(x - edge, w), cell(x + 1 + edge, w));
    const rows = new Uint16Array(CELLS);
    for (let y = 0; y < h; y++) {
        const y0 = cell(y - edge, h), y1 = cell(y + 1 + edge, h), row = y * w;
        let mask = 0;
        for (let x = 0; x < w; x++) {
            if ((data[row + x] >>> 24) !== 255) mask |= columnMasks[x];
        }
        if (mask) for (let r = y0; r <= y1; r++) rows[r] |= mask;
    }
    for (let r = 0; r < CELLS; r++) {
        const mask = rows[r];
        if (!mask) continue;
        const keep = (~mask) & 0xffff;
        for (let c = 0, at = r * CELLS; c < CELLS; c++, at++) {
            if (opaque[at]) opaque[at] = (keep >> c) & 1;
        }
    }
};

// The color (0 to 1) of a costume that has just one, however transparent in places, or null.
const onlyColor = (data, strongest) => {
    if (strongest >>> 24 < 200) return null;
    const r = strongest & 255, g = (strongest >>> 8) & 255, b = (strongest >>> 16) & 255;
    for (let i = 0; i < data.length; i++) {
        const pixel = data[i];
        if (pixel === strongest || pixel >>> 24 === 0) continue;
        let dr = (pixel & 255) - r; if (dr < 0) dr = -dr;
        let dg = ((pixel >>> 8) & 255) - g; if (dg < 0) dg = -dg;
        let db = ((pixel >>> 16) & 255) - b; if (db < 0) db = -db;
        if (dg > dr) dr = dg;
        if (db > dr) dr = db;
        if (dr * (pixel >>> 24) > 510) return null; // two levels once drawn
    }
    return [r / 255, g / 255, b / 255];
};

/**
 * What `findCover` learns from the pixels of a picture of w by h: the box around the visible pixels,
 * the color when there is only one, the filled cells and the cells that hide everything below them.
 */
export const coverPixels = (data, w, h) => {
    const filled = new Uint8Array(CELLS * CELLS);
    const opaque = new Uint8Array(CELLS * CELLS);
    const filledRows = new Uint16Array(CELLS);
    const holeRows = new Uint16Array(CELLS);
    let left = w, right = -1, top = h, bottom = -1, strongest = 0, strongestAlpha = 0;
    const columnMasks = new Uint16Array(w);
    for (let x = 0; x < w; x++) columnMasks[x] = rangeMask(cell(x - MARGIN, w), cell(x + 1 + MARGIN, w));
    // Holes are looked for in the same pass as the filled cells and the strongest pixel.
    const holes = w >= CELLS && h >= CELLS ? new Uint16Array(w) : null;
    const edge = MARGIN + 1;
    if (holes) for (let x = 0; x < w; x++) holes[x] = rangeMask(cell(x - edge, w), cell(x + 1 + edge, w));
    // What onlyColor() finds, checked while scanning once the strongest pixel is known: a pixel with
    // full alpha never gets replaced, so everything after it can be checked in the same pass.
    let colorOk = true, checking = false, strongestAt = -1, cr = 0, cg = 0, cb = 0;
    // Per row, the mask of cells containing or next to an opaque pixel, then spread to the row's
    // margin above and below. One OR per pixel replaces writing every surrounding cell.
    for (let y = 0; y < h; y++) {
        const row = y * w, y0 = cell(y - MARGIN, h), y1 = cell(y + 1 + MARGIN, h);
        const hy0 = holes ? cell(y - edge, h) : 0, hy1 = holes ? cell(y + 1 + edge, h) : 0;
        let mask = 0, holeMask = 0, rowLeft = w, rowRight = -1;
        for (let x = 0; x < w; x++) {
            const i = row + x, pixel = data[i], alpha = pixel >>> 24;
            if (alpha === 255) {
                if (alpha > strongestAlpha) {
                    strongestAlpha = alpha; strongest = pixel;
                    if (!checking) { checking = true; strongestAt = i; cr = pixel & 255; cg = (pixel >>> 8) & 255; cb = (pixel >>> 16) & 255; }
                } else if (checking && colorOk) {
                    let dr = (pixel & 255) - cr; if (dr < 0) dr = -dr;
                    let dg = ((pixel >>> 8) & 255) - cg; if (dg < 0) dg = -dg;
                    let db = ((pixel >>> 16) & 255) - cb; if (db < 0) db = -db;
                    if (dg > dr) dr = dg;
                    if (db > dr) dr = db;
                    if (dr * 255 > 510) colorOk = false;
                }
                if (rowRight < 0) rowLeft = x;
                rowRight = x;
                mask |= columnMasks[x];
            } else {
                if (holes) holeMask |= holes[x];
                if (alpha === 0) continue;
                if (alpha > strongestAlpha) { strongestAlpha = alpha; strongest = pixel; }
                if (checking && colorOk && pixel !== strongest) {
                    let dr = (pixel & 255) - cr; if (dr < 0) dr = -dr;
                    let dg = ((pixel >>> 8) & 255) - cg; if (dg < 0) dg = -dg;
                    let db = ((pixel >>> 16) & 255) - cb; if (db < 0) db = -db;
                    if (dg > dr) dr = dg;
                    if (db > dr) dr = db;
                    if (dr * alpha > 510) colorOk = false;
                }
                if (rowRight < 0) rowLeft = x;
                rowRight = x;
                mask |= columnMasks[x];
            }
        }
        if (holeMask) for (let r = hy0; r <= hy1; r++) holeRows[r] |= holeMask;
        if (rowRight < 0) continue;
        if (rowLeft < left) left = rowLeft;
        if (rowRight > right) right = rowRight;
        if (y < top) top = y;
        bottom = y;
        for (let r = y0; r <= y1; r++) filledRows[r] |= mask;
    }
    // Pixels before the first full-alpha pixel were scanned before the color to compare with was known.
    if (strongestAlpha === 255 && colorOk && strongestAt > 0) {
        for (let i = 0; i < strongestAt; i++) {
            const pixel = data[i];
            if (pixel === strongest || pixel >>> 24 === 0) continue;
            let dr = (pixel & 255) - cr; if (dr < 0) dr = -dr;
            let dg = ((pixel >>> 8) & 255) - cg; if (dg < 0) dg = -dg;
            let db = ((pixel >>> 16) & 255) - cb; if (db < 0) db = -db;
            if (dg > dr) dr = dg;
            if (db > dr) dr = db;
            if (dr * (pixel >>> 24) > 510) { colorOk = false; break; }
        }
    }
    for (let r = 0; r < CELLS; r++) {
        const mask = filledRows[r];
        if (mask) for (let c = 0, at = r * CELLS; c < CELLS; c++, at++) if ((mask >> c) & 1) filled[at] = 1;
        // Cells that hide everything below them, smoothing at the edges included.
        if (strongestAlpha === 255 && holes) {
            const holeMask = holeRows[r];
            for (let c = 0, at = r * CELLS; c < CELLS; c++, at++) opaque[at] = (holeMask >> c) & 1 ? 0 : 1;
        }
    }
    let color;
    if (strongestAlpha === 255) color = colorOk ? [cr / 255, cg / 255, cb / 255] : null;
    else color = onlyColor(data, strongest);
    return {left, right, top, bottom, filled, color, opaque};
};

/** The box is [left, top, right, bottom], in 0 to 1 of the costume's texture. */
export const findCover = costume => {
    const {width, height, type, source} = costume;
    const scale = Math.min(type === 'bitmap' ? 1 : Infinity, SIZE / Math.max(width, height));
    let w, h, data;
    const silhouette = costume.silhouette;
    if (type === 'bitmap' && silhouette && !silhouette._lazyData && silhouette._colorData) {
        w = silhouette._width;
        h = silhouette._height;
        data = new Uint32Array(silhouette._colorData.buffer, silhouette._colorData.byteOffset, w * h);
    } else {
        // Shrinking a bitmap could lose single dots, so bitmaps are read at full size.
        w = Math.max(1, type === 'bitmap' ? costume.pixelWidth : Math.floor(width * scale));
        h = Math.max(1, type === 'bitmap' ? costume.pixelHeight : Math.floor(height * scale));
        canvas ||= document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const context = canvas.getContext('2d', {willReadFrequently: true});
        if (type !== 'bitmap') context.setTransform(scale, 0, 0, scale, 0, 0);
        context.drawImage(source, 0, 0);
        data = new Uint32Array(context.getImageData(0, 0, w, h).data.buffer);
    }

    const {left, right, top, bottom, filled, color, opaque} = coverPixels(data, w, h);
    // Which cells to draw, and which hide what is below, is worked out from this in rt.blood (rt_cover_make).
    if (right < 0) return {box: [], filled, color: null, opaque: null};
    const box = [
        Math.max(0, (left - MARGIN) / w), Math.max(0, (top - MARGIN) / h),
        Math.min(1, (right + 1 + MARGIN) / w), Math.min(1, (bottom + 1 + MARGIN) / h)
    ];
    return {box, filled, color, opaque};
};


export const SPARSE_CELLS = 32;
export const SPARSE_LOOK = 16;

/**
 * What the GPU's sparse-picture inspection found for one picture. The inspection looks at a
 * SPARSE_CELLS by SPARSE_CELLS grid; the runtime's cover grid is coarser, so two by two of those
 * cells are folded into one. The box is one sparse cell wider than the ink on every side: the
 * shader already looks one texel beyond each cell, and the wider box keeps filtering or rounding
 * at the edge from ever clipping a pixel. Opaque and one-color information cannot be known from
 * this test, so they stay empty rather than guessing.
 */
export const sparseCover = (data, slot = 0, slots = SPARSE_LOOK) => {
    const filled = new Uint8Array(CELLS * CELLS);
    let left = SPARSE_CELLS, right = -1, top = SPARSE_CELLS, bottom = -1;
    const rowStride = SPARSE_CELLS * slots, x0 = slot * SPARSE_CELLS;
    for (let y = 0; y < SPARSE_CELLS; y++) {
        const row = y * rowStride + x0;
        for (let x = 0; x < SPARSE_CELLS; x++) {
            if (!data[(row + x) * 4]) continue;
            filled[(y >> 1) * CELLS + (x >> 1)] = 1;
            if (x < left) left = x;
            if (x > right) right = x;
            if (y < top) top = y;
            bottom = y;
        }
    }
    if (right < 0) return {box: [], filled, color: null, opaque: null, sparse: true};
    const box = [
        Math.max(0, (left - 1) / SPARSE_CELLS), Math.max(0, (top - 1) / SPARSE_CELLS),
        Math.min(1, (right + 2) / SPARSE_CELLS), Math.min(1, (bottom + 2) / SPARSE_CELLS)
    ];
    return {box, filled, color: null, opaque: null, sparse: true};
};

/**
 * Clears `opaque` where it is not certain for a drawing made of shapes. Where two shapes meet there is a faint line, but not
 * if it falls between two pixels; half a pixel further it shows. That takes drawing it once more, so
 * it is done only for costumes that keep covering others.
 */
export const proveSolid = costume => {
    const {width, height, source, cover} = costume, scale = SIZE / Math.max(width, height);
    const w = Math.max(1, Math.floor(width * scale)), h = Math.max(1, Math.floor(height * scale));
    canvas.width = w;
    canvas.height = h;
    const context = canvas.getContext('2d', {willReadFrequently: true});
    context.setTransform(scale, 0, 0, scale, 0.5, 0.5);
    context.drawImage(source, 0, 0);
    clearHoles(cover.opaque, new Uint32Array(context.getImageData(0, 0, w, h).data.buffer), w, h);
};
