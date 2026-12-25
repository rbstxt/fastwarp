// Which parts of a costume have anything to see. Movies stack hundreds of large, mostly empty
// costumes in one frame; painting only the parts that show saves most of the GPU's work.

const SIZE = 256; // the costume is examined at this size
const CELLS = 16;
const MARGIN = 2; // pixels of that size: rounding and smoothing at the edges
const MOST = 12; // rectangles per costume; past this the plain box is cheaper

let canvas = null;

const NOTHING = [];
// The outermost pixels of a drawing with a fractional size are half transparent.
const INNER = [0.01, 0.01, 0.99, 0.99];

// Merges the marked cells of an n by n grid lying in `frame` into rectangles: along the row, then down
// while the whole row matches. Uses up `marked`.
const mergeCells = (marked, n, frame, limits) => {
    const rects = [], width = (frame[2] - frame[0]) / n, height = (frame[3] - frame[1]) / n;
    let area = 0;
    for (let y = 0; y < n; y++) {
        for (let x = 0; x < n; x++) {
            if (!marked[(y * n) + x]) continue;
            let x1 = x, y1 = y + 1;
            while (x1 < n && marked[(y * n) + x1]) x1++;
            const whole = () => { for (let i = x; i < x1; i++) if (!marked[(y1 * n) + i]) return false; return true; };
            while (y1 < n && whole()) y1++;
            for (let j = y; j < y1; j++) marked.fill(0, (j * n) + x, (j * n) + x1);
            const rect = [
                Math.max(frame[0] + (x * width), limits[0]), Math.max(frame[1] + (y * height), limits[1]),
                Math.min(frame[0] + (x1 * width), limits[2]), Math.min(frame[1] + (y1 * height), limits[3])
            ];
            if (rect[2] <= rect[0] || rect[3] <= rect[1]) continue;
            rects.push(...rect);
            area += (rect[2] - rect[0]) * (rect[3] - rect[1]);
        }
    }
    return {rects, area};
};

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

const solidRects = opaque => (opaque.includes(1) ? mergeCells(opaque.slice(), CELLS, [0, 0, 1, 1], INNER).rects : NOTHING);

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

/** Rectangles as [left, top, right, bottom] flattened, in 0 to 1 of the costume's texture. */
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
    if (right < 0) return {box: [], cells: [], filled, color: null, opaque: null, solid: NOTHING};
    const kept = filled.slice();
    const box = [
        Math.max(0, (left - MARGIN) / w), Math.max(0, (top - MARGIN) / h),
        Math.min(1, (right + 1 + MARGIN) / w), Math.min(1, (bottom + 1 + MARGIN) / h)
    ];

    const {rects: cells, area} = mergeCells(filled, CELLS, [0, 0, 1, 1], box);
    const worth = cells.length <= MOST * 4 && area < (box[2] - box[0]) * (box[3] - box[1]) * 0.8;
    const cover = {box, cells: worth ? cells : box, filled: kept, color, opaque, solid: NOTHING, wanted: 0};
    if (type === 'bitmap') cover.solid = solidRects(opaque);
    else cover.unproven = opaque.includes(1);
    return cover;
};

/**
 * Finishes `solid` for a drawing made of shapes. Where two shapes meet there is a faint line, but not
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
    cover.solid = solidRects(cover.opaque);
    cover.unproven = false;
};

/**
 * The box (as in findCover) that a costume's visible box fills once fisheye and whirl have moved it.
 * The shader asks, for each place on screen, which place of the costume shows there; this follows the
 * edge of the box the other way.
 */
// Boundary points in middle-centered coordinates, kept for callers that cache them.
export const boxPath = box => {
    const [left, top, right, bottom] = box;
    const steps = 24, path = new Float64Array((steps * 4 + 1) * 2);
    for (let i = 0; i <= steps * 4; i++) {
        const side = Math.min(3, Math.floor(i / steps)), t = (i / steps) - side;
        const x = side === 0 ? left + ((right - left) * t) : side === 1 ? right : side === 2 ? right - ((right - left) * t) : left;
        const y = side === 0 ? top : side === 1 ? top + ((bottom - top) * t) : side === 2 ? bottom : bottom - ((bottom - top) * t);
        path[i * 2] = (x * 2) - 1;
        path[i * 2 + 1] = (y * 2) - 1;
    }
    return path;
};

const fisheyeEdge = (fixed, lo, hi, q, minimum) => {
    if (fixed === 0) return 0;
    const loSq = lo * lo, hiSq = hi * hi;
    const nearSq = lo <= 0 && hi >= 0 ? 0 : Math.min(loSq, hiSq);
    const farSq = Math.max(loSq, hiSq);
    const useNear = ((fixed > 0) === minimum) === (q > 0);
    const lengthSq = (fixed * fixed) + (useNear ? nearSq : farSq);
    return fixed * (lengthSq < 1 ? Math.pow(lengthSq, q) : 1);
};

const placeMoved = v => Math.max(0, Math.min(1, (v + 1) / 2));

export const moveBox = (box, fisheye, whirled, path = null) => {
    if (!box.length) return box;
    const L = (box[0] * 2) - 1, T = (box[1] * 2) - 1, R = (box[2] * 2) - 1, B = (box[3] * 2) - 1;
    let x0, x1, y0, y1;
    if (fisheye === 1) {
        x0 = L; x1 = R; y0 = T; y1 = B;
    } else {
        const q = ((1 / fisheye) - 1) * 0.5;
        x0 = fisheyeEdge(L, T, B, q, true);
        x1 = fisheyeEdge(R, T, B, q, false);
        y0 = fisheyeEdge(T, L, R, q, true);
        y1 = fisheyeEdge(B, L, R, q, false);
    }
    if (whirled) { // turns everything within reach of the middle, so any side can hold it
        let farSq = Math.max(L * L, R * R) + Math.max(T * T, B * B);
        if (fisheye !== 1 && farSq > 0 && farSq < 1) farSq = Math.pow(farSq, 1 / fisheye);
        const far = Math.sqrt(farSq);
        if (-far < x0) x0 = -far;
        if (far > x1) x1 = far;
        if (-far < y0) y0 = -far;
        if (far > y1) y1 = far;
    }
    return [placeMoved(x0 - 0.01), placeMoved(y0 - 0.01), placeMoved(x1 + 0.01), placeMoved(y1 + 0.01)];
};

const GRID = 6;
const SOLID_GRID = 14;
// The 17 points walked around a piece of the grid, as side and position along it.
const EDGE_SIDE = [], EDGE_T = [];
for (let k = 0; k <= 16; k++) {
    const side = Math.min(3, k >> 2);
    EDGE_SIDE.push(side);
    EDGE_T.push((k / 4) - side);
}

// Calls `see` with the cells of the costume that each piece of an n by n grid over `box` can show.
const eachPiece = (box, n, fisheye, see) => {
    const lines = [0, 1].map(axis => Array.from({length: n + 1}, (_, i) => box[axis] + ((box[axis + 2] - box[axis]) * i / n)));
    const cell = v => Math.max(0, Math.min(CELLS - 1, Math.floor(v * CELLS)));
    const curved = fisheye !== 1, power = fisheye - 1;
    for (let j = 0; j < n; j++) {
        const top = lines[1][j], bottom = lines[1][j + 1];
        for (let i = 0; i < n; i++) {
            const left = lines[0][i], right = lines[0][i + 1];
            let x0 = left, x1 = right, y0 = top, y1 = bottom;
            if (curved) {
                const width = right - left, height = bottom - top;
                x0 = y0 = Infinity; x1 = y1 = -Infinity;
                let gapSq = 0, lastX = 0, lastY = 0;
                for (let k = 0; k <= 16; k++) {
                    const side = EDGE_SIDE[k], t = EDGE_T[k];
                    const x = ((side === 0 ? left + (width * t) : side === 1 ? right : side === 2 ? right - (width * t) : left) * 2) - 1;
                    const y = ((side === 0 ? top : side === 1 ? top + (height * t) : side === 2 ? bottom : bottom - (height * t)) * 2) - 1;
                    const lengthSq = (x * x) + (y * y);
                    let ax, ay;
                    if (lengthSq > 0 && lengthSq < 1) {
                        const scale = Math.pow(lengthSq, power * 0.5);
                        ax = ((x * scale) + 1) / 2;
                        ay = ((y * scale) + 1) / 2;
                    } else {
                        ax = ((x + 1) / 2);
                        ay = ((y + 1) / 2);
                    }
                    if (k) {
                        const dx = ax - lastX, dy = ay - lastY, stepSq = (dx * dx) + (dy * dy);
                        if (stepSq > gapSq) gapSq = stepSq;
                    }
                    lastX = ax; lastY = ay;
                    if (ax < x0) x0 = ax;
                    if (ax > x1) x1 = ax;
                    if (ay < y0) y0 = ay;
                    if (ay > y1) y1 = ay;
                }
                const gap = Math.sqrt(gapSq);
                x0 -= gap / 2; x1 += gap / 2; y0 -= gap / 2; y1 += gap / 2;
            }
            see(i, j, cell(x0), cell(y0), cell(x1), cell(y1), left, top, right, bottom);
        }
    }
};

/**
 * Splits `box` (already moved by the fisheye) into a grid and keeps the squares with something to
 * see. Neighbours share their corners exactly, so rotated pieces leave no gaps between them.
 */
export const gridCover = (cover, box, fisheye) => {
    if (!box.length) return box;
    const {filled} = cover, parts = [];
    eachPiece(box, GRID, fisheye, (i, j, x0, y0, x1, y1, ...rect) => {
        for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) if (filled[(y * CELLS) + x]) { parts.push(...rect); return; }
    });
    return parts.length <= GRID * GRID * 4 * 0.7 ? parts : box;
};

/** The parts of a costume moved by the fisheye that hide everything below them. */
export const gridSolid = (cover, box, fisheye) => {
    if (!box.length || !cover.solid.length) return NOTHING;
    const {opaque} = cover, marked = new Uint8Array(SOLID_GRID * SOLID_GRID);
    eachPiece(box, SOLID_GRID, fisheye, (i, j, x0, y0, x1, y1) => {
        if (x0 === 0 || y0 === 0 || x1 === CELLS - 1 || y1 === CELLS - 1) return;
        for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) if (!opaque[(y * CELLS) + x]) return;
        marked[(j * SOLID_GRID) + i] = 1;
    });
    return mergeCells(marked, SOLID_GRID, box, box).rects;
};
