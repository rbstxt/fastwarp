// How the renderer put its batch together while that was still JavaScript: what tests/rt/batch.mjs holds rt_batch against.
const CELLS = 16, MOST = 12;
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

export const solidRects = opaque => (opaque.includes(1) ? mergeCells(opaque.slice(), CELLS, [0, 0, 1, 1], INNER).rects : NOTHING);


export const cellsOf = (filled, box) => {
    if (!box.length) return [];
    const {rects, area} = mergeCells(filled.slice(), CELLS, [0, 0, 1, 1], box);
    return rects.length <= MOST * 4 && area < (box[2] - box[0]) * (box[3] - box[1]) * 0.8 ? rects : box;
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

export const moveBox = (box, fisheye, whirled) => {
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

// What the color and brightness effects make of one color (0 to 1), as the shader does it. The shader's
// clamp turns "not a number" into 0; projects set the color effect to Infinity, which gives that.
const unit = x => (x > 0 ? Math.min(x, 1) : 0);
export const tintColor = (color, fx, mask, out) => {
    const e = 1e-3;
    let r = Math.min(color[0] / (1 + e), 1), g = Math.min(color[1] / (1 + e), 1), b = Math.min(color[2] / (1 + e), 1);
    if ((mask & 1) !== 0) {
        // convertRGB2HSV
        const blue = b > g, top = blue ? b : g, second = blue ? g : b, red = r > top;
        const v0 = red ? r : top, last = red ? top : r, offset = red ? (blue ? -1 : 0) : (blue ? 2 / 3 : -1 / 3);
        const c = v0 - Math.min(second, last);
        let hue = Math.abs(offset + ((last - second) / ((6 * c) + e))), s = c / (v0 + e), v = v0;
        if (v < 0.055) { hue = 0; s = 1; v = 0.055; } else if (s < 0.09) { hue = 0; s = 0.09; }
        hue += fx[0];
        hue -= Math.floor(hue);
        const k = v * s;
        r = (unit(Math.abs((hue * 6) - 3) - 1) * k) + v - k;
        g = (unit(2 - Math.abs((hue * 6) - 2)) * k) + v - k;
        b = (unit(2 - Math.abs((hue * 6) - 4)) * k) + v - k;
    }
    if ((mask & 32) !== 0) { r = unit(r + fx[5]); g = unit(g + fx[5]); b = unit(b + fx[5]); }
    out[0] = r * (1 + e); out[1] = g * (1 + e); out[2] = b * (1 + e);
};

