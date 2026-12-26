// Whether the pictures of two sprites cover a common point of the stage.

/** The picture of a sprite on the stage, for asking which points it covers without the general way of _touchingCostume. */
export const newPlane = () => ({i0: 0.5, i1: 0.5, i4: 0.5, i5: 0.5, i12: 0.5, i13: 0.5, width: 0, height: 0, data: null, linear: false, silhouette: null, columns: new Int16Array(512), rows: new Int16Array(512)});
export const planeCovers = ({i0, i1, i4, i5, i12, i13, width, height, data, linear}, x, y) => {
    const lx = Math.fround(0.5 - ((i0 * x) + (i4 * y) + i12)), ly = Math.fround((i1 * x) + (i5 * y) + i13 + 0.5);
    const column = Math.abs(lx) < 1e-6 ? 0 : Math.floor(lx * (width - 1)), row = Math.abs(ly) < 1e-6 ? 0 : Math.floor(ly * (height - 1));
    if (column < -1 || row < -1 || column >= width || row >= height) return false;
    const at = (((row * width) + column) * 4) + 3;
    if (column >= 0 && row >= 0 && data[at] > 0) return true;
    if (!linear) return false;
    // A linear test also looks one pixel further.
    const further = column + 1 < width;
    if (row >= 0 && further && data[at + 4] > 0) return true;
    if (row + 1 >= height) return false;
    const next = at + (width * 4);
    return (column >= 0 && data[next] > 0) || (further && data[next + 4] > 0);
};
// Fewer points than this are quicker to look at one by one.
const FEW_POINTS = 48;
const columnOf = ({i0, i4, i12, width}, x, y) => {
    const at = Math.fround(0.5 - ((i0 * x) + (i4 * y) + i12));
    return Math.abs(at) < 1e-6 ? 0 : Math.max(-2, Math.min(width, Math.floor(at * (width - 1))));
};
const rowOf = ({i1, i5, i13, height}, x, y) => {
    const at = Math.fround((i1 * x) + (i5 * y) + i13 + 0.5);
    return Math.abs(at) < 1e-6 ? 0 : Math.max(-2, Math.min(height, Math.floor(at * (height - 1))));
};
function makeRoom (plane, across, up) {
    if (plane.columns.length <= across) plane.columns = new Int16Array(across + 64);
    if (plane.rows.length <= up) plane.rows = new Int16Array(up + 64);
}
/**
 * Fills in the column of the picture for each x and the row for each y, if they do not depend on each other. The matrix
 * of a sprite that is not turned has tiny numbers instead of zeros. Rounding keeps the order, so what is the same at both
 * ends is the same between them.
 */
export function straighten (plane, left, right, bottom, top) {
    if (Math.abs(plane.i4) > 1e-9 || Math.abs(plane.i1) > 1e-9) return false;
    makeRoom(plane, right - left, top - bottom);
    const {columns, rows} = plane;
    for (let x = left; x <= right; x++) {
        const column = columnOf(plane, x, bottom);
        if (column !== columnOf(plane, x, top)) return false;
        columns[x - left] = column + 2;
    }
    for (let y = bottom; y <= top; y++) {
        const row = rowOf(plane, left, y);
        if (row !== rowOf(plane, right, y)) return false;
        rows[y - bottom] = row;
    }
    return true;
}
/** The first place from `x` on whose column has its bit in the row that begins at `from`, or `count`. */
function nextCovered (columns, count, words, from, x) {
    const last = columns[count - 1] >> 5, forward = columns[count - 1] >= columns[0];
    while (x < count) {
        const column = columns[x];
        let word = column >> 5, bits, wanted;
        if (forward) {
            bits = words[from + word] & (-1 << (column & 31));
            while (bits === 0) {
                if (++word > last) return count;
                bits = words[from + word];
            }
            wanted = (word << 5) + 31 - Math.clz32(bits & -bits);
            if (wanted === column) return x;
            while (x < count && columns[x] < wanted) x++;
        } else {
            bits = words[from + word] & (-1 >>> (31 - (column & 31)));
            while (bits === 0) {
                if (--word < last) return count;
                bits = words[from + word];
            }
            wanted = (word << 5) + 31 - Math.clz32(bits);
            if (wanted === column) return x;
            while (x < count && columns[x] > wanted) x++;
        }
    }
    return count;
}
// A turned picture is tested one point at a time, but only where its texture can be at all: on a row the affine map
// is monotone, so the places whose texel is inside the picture form one interval. `rowBox` receives a wider interval.
const rowBox = [0, 0];
function planeRow ({i0, i1, i4, i5, i12, i13, width, height, linear}, y, left, right) {
    let lo = left, hi = right;
    const t4 = i4 * y, t5 = i5 * y, reach = Math.max(Math.abs(left), Math.abs(right));
    if (width > 1) {
        const wm = width - 1, eps = ((1.5 + Math.abs(t4) + Math.abs(i12) + (Math.abs(i0) * reach)) * 1e-7) + 1e-9;
        // 0.5 - (width / wm + eps) - t4 - i12 <= i0 * x <= 0.5 - L - t4 - i12
        const p = (0.5 - (width / wm) - eps - t4) - i12;
        const q = (0.5 - (linear ? (-1 / wm) - eps : -eps) - t4) - i12;
        if (i0 === 0) { if (p > 0 || q < 0) return false; } else {
            let x0 = p / i0, x1 = q / i0;
            if (x0 > x1) { const s = x0; x0 = x1; x1 = s; }
            if (x0 > lo) lo = Math.floor(x0);
            if (x1 < hi) hi = Math.ceil(x1);
            if (lo > hi) return false;
        }
    }
    if (height > 1) {
        const hm = height - 1, eps = ((1.5 + Math.abs(t5) + Math.abs(i13) + (Math.abs(i1) * reach)) * 1e-7) + 1e-9;
        const low = linear ? (-1 / hm) - eps : -eps, high = (height / hm) + eps;
        const p = ((low - t5) - i13) - 0.5;
        const q = ((high - t5) - i13) - 0.5;
        if (i1 === 0) { if (p > 0 || q < 0) return false; } else {
            let x0 = p / i1, x1 = q / i1;
            if (x0 > x1) { const s = x0; x0 = x1; x1 = s; }
            if (x0 > lo) lo = Math.floor(x0);
            if (x1 < hi) hi = Math.ceil(x1);
            if (lo > hi) return false;
        }
    }
    rowBox[0] = lo - 1; rowBox[1] = hi + 1;
    return true;
}
// planeCovers with the products of the row worked out once.
function planeAt ({i0, i1, i12, i13, width, height, data, linear}, x, t4, t5) {
    const lx = Math.fround(0.5 - (((i0 * x) + t4) + i12)), ly = Math.fround((((i1 * x) + t5) + i13) + 0.5);
    const column = Math.abs(lx) < 1e-6 ? 0 : Math.floor(lx * (width - 1)), row = Math.abs(ly) < 1e-6 ? 0 : Math.floor(ly * (height - 1));
    if (column < -1 || row < -1 || column >= width || row >= height) return false;
    const at = (((row * width) + column) * 4) + 3;
    if (column >= 0 && row >= 0 && data[at] > 0) return true;
    if (!linear) return false;
    const further = column + 1 < width;
    if (row >= 0 && further && data[at + 4] > 0) return true;
    if (row + 1 >= height) return false;
    const next = at + (width * 4);
    return (column >= 0 && data[next] > 0) || (further && data[next + 4] > 0);
}
/**
 * Whether the outlines have a point in common that `test` agrees with. `one` belongs to `a`, which is straight, and `other`
 * to `b`, or it is null when that is not and has to be looked at point by point.
 */
export function outlinesMeet (a, one, b, other, left, right, bottom, top, test) {
    const count = right - left + 1, straight = other !== null;
    const aWords = one.words, aColumns = a.columns;
    let lastA = -3, lastB = -3;
    if (!straight) {
        const {i0, i1, i4, i5, i12, i13, width, height, data, linear} = b, wm = width - 1, hm = height - 1, across = width * 4;
        for (let y = bottom; y <= top; y++) {
            const rowA = a.rows[y - bottom];
            if (rowA < -1 || rowA >= a.height) continue;
            const fromA = one.row(rowA);
            if (fromA < 0) continue;
            if (!planeRow(b, y, left, right)) continue;
            const last = Math.min(count - 1, rowBox[1] - left);
            let x = nextCovered(aColumns, count, aWords, fromA, Math.max(0, rowBox[0] - left));
            if (x > last) continue;
            const t4 = i4 * y, t5 = i5 * y;
            while (x <= last) {
                const px = left + x;
                const lx = Math.fround(0.5 - (((i0 * px) + t4) + i12)), ly = Math.fround((((i1 * px) + t5) + i13) + 0.5);
                const column = Math.abs(lx) < 1e-6 ? 0 : Math.floor(lx * wm), row = Math.abs(ly) < 1e-6 ? 0 : Math.floor(ly * hm);
                if (column >= -1 && row >= -1 && column < width && row < height) {
                    const at = (((row * width) + column) * 4) + 3;
                    let hit = column >= 0 && row >= 0 && data[at] > 0;
                    if (!hit && linear) {
                        const further = column + 1 < width;
                        if (row >= 0 && further && data[at + 4] > 0) hit = true;
                        else if (row + 1 < height) {
                            const next = at + across;
                            hit = (column >= 0 && data[next] > 0) || (further && data[next + 4] > 0);
                        }
                    }
                    if (hit && (test === null || test(px, y))) return true;
                }
                // The next place of the straight outline that is covered: usually the one right after.
                let next = x + 1;
                if (next <= last) {
                    const column = aColumns[next];
                    if ((aWords[fromA + (column >> 5)] & (1 << (column & 31))) === 0) next = nextCovered(aColumns, count, aWords, fromA, next);
                }
                x = next;
            }
        }
        return false;
    }
    for (let y = bottom; y <= top; y++) {
        const rowA = a.rows[y - bottom], rowB = b.rows[y - bottom];
        // Rows that were looked at for the y before.
        if (rowA === lastA && rowB === lastB && test === null) continue;
        lastA = rowA; lastB = rowB;
        if (rowA < -1 || rowA >= a.height || rowB < -1 || rowB >= b.height) continue;
        const fromA = one.row(rowA), fromB = fromA >= 0 ? other.row(rowB) : 0;
        if (fromA < 0 || fromB < 0) continue;
        for (let x = 0; ; x++) {
            x = nextCovered(aColumns, count, aWords, fromA, x);
            if (x >= count) break;
            const both = nextCovered(b.columns, count, other.words, fromB, x);
            if (both >= count) break;
            if (both > x) x = both - 1;
            else if (test === null || test(left + x, y)) return true;
        }
    }
    return false;
}
/** Whether both pictures cover one of the points in the box. */
export function planesMeet (a, b, left, right, bottom, top) {
    // The outlines are worth their making for pictures that are asked about again.
    if ((right - left + 1) * (top - bottom + 1) >= FEW_POINTS && a.silhouette.asked + b.silhouette.asked > 4) {
        const one = straighten(a, left, right, bottom, top), other = straighten(b, left, right, bottom, top);
        if (one) return outlinesMeet(a, a.silhouette.outline(a.linear), b, other ? b.silhouette.outline(b.linear) : null, left, right, bottom, top, null);
        if (other) return outlinesMeet(b, b.silhouette.outline(b.linear), a, null, left, right, bottom, top, null);
    }
    for (let y = bottom; y <= top; y++) {
        if (!planeRow(a, y, left, right)) continue;
        const loA = rowBox[0], hiA = rowBox[1];
        if (!planeRow(b, y, left, right)) continue;
        const lo = Math.max(left, loA, rowBox[0]), hi = Math.min(right, hiA, rowBox[1]);
        if (lo > hi) continue;
        const t4a = a.i4 * y, t5a = a.i5 * y, t4b = b.i4 * y, t5b = b.i5 * y;
        for (let x = lo; x <= hi; x++) if (planeAt(a, x, t4a, t5a) && planeAt(b, x, t4b, t5b)) return true;
    }
    return false;
}
