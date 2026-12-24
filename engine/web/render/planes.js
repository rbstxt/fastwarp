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
export function makeRoom (plane, across, up) {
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
/**
 * Whether the outlines have a point in common that `test` agrees with. `one` belongs to `a`, which is straight, and `other`
 * to `b`, or it is null when that is not and has to be looked at point by point.
 */
export function outlinesMeet (a, one, b, other, left, right, bottom, top, test) {
    const count = right - left + 1, straight = other !== null;
    let lastA = -3, lastB = -3;
    for (let y = bottom; y <= top; y++) {
        const rowA = a.rows[y - bottom], rowB = straight ? b.rows[y - bottom] : y;
        // Rows that were looked at for the y before.
        if (rowA === lastA && rowB === lastB && test === null) continue;
        lastA = rowA; lastB = rowB;
        if (rowA < -1 || rowA >= a.height || (straight && (rowB < -1 || rowB >= b.height))) continue;
        const fromA = one.row(rowA), fromB = straight && fromA >= 0 ? other.row(rowB) : 0;
        if (fromA < 0 || fromB < 0) continue;
        for (let x = 0; ; x++) {
            x = nextCovered(a.columns, count, one.words, fromA, x);
            if (x >= count) break;
            if (!straight) {
                if (planeCovers(b, left + x, y) && (test === null || test(left + x, y))) return true;
                continue;
            }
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
        for (let x = left; x <= right; x++) if (planeCovers(a, x, y) && planeCovers(b, x, y)) return true;
    }
    return false;
}
