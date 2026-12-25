//! Which texels of a costume are not empty: `Silhouette` of scratch-render at one bit per texel, and the
//! convex hull that "touching edge" measures (`RenderWebGL._getConvexHullPointsForDrawable`; MPL-2.0).

use super::costume::Picture;
use super::effects::{self, transform_point};
use super::math::{floor_i32, Affine};
use std::sync::{Arc, OnceLock};

/// Rows of bits, each beginning at a new word.
struct Bits {
    words: Vec<u64>,
    stride: usize,
    width: i32,
    height: i32,
}

impl Bits {
    fn new(width: usize, height: usize) -> Bits {
        let stride = width.div_ceil(64);
        Bits { words: vec![0; stride * height], stride, width: width as i32, height: height as i32 }
    }
    #[inline(always)]
    fn row(&self, y: i32) -> &[u64] { &self.words[y as usize * self.stride..][..self.stride] }
    #[inline(always)]
    fn get(&self, x: i32, y: i32) -> bool {
        // As unsigned numbers, negative ones are too large as well.
        (x as u32) < self.width as u32 && (y as u32) < self.height as u32
            && self.words[y as usize * self.stride + (x as usize >> 6)] >> (x & 63) & 1 != 0
    }
}

/// Convex hull in the drawable's unit space, as `Drawable._getTransformedHullPoints` feeds it to the matrix.
pub type Hull = Arc<[(f32, f32)]>;

pub struct Outline {
    /// For `isTouchingNearest`.
    nearest: Bits,
    /// For `isTouchingLinear`: bit (x + 1, y + 1) tells whether any of the four texels from (x, y) on is set.
    linear: OnceLock<Bits>,
    /// First and last column and row with a texel, or `None` when all is empty.
    used: Option<[i32; 4]>,
    hull: OnceLock<Hull>,
}

/// Points on a row, and the columns of texels that they fall into.
#[derive(Default)]
pub struct Columns {
    of: Vec<i32>,
    /// Pieces in which the next point has the next column: where one begins, and how long it is. Empty if there are too many.
    /// At its own size, a costume has a column more or less than points, and so one or two breaks.
    pieces: Vec<(usize, usize)>,
}

impl Columns {
    fn find_pieces(&mut self) {
        self.pieces.clear();
        let mut from = 0;
        for i in 1..=self.of.len() {
            if i == self.of.len() || self.of[i] != self.of[i - 1] + 1 {
                self.pieces.push((from, i - from));
                from = i;
                if self.pieces.len() * 8 > self.of.len() {
                    return self.pieces.clear();
                }
            }
        }
    }
}

/// Which texture coordinates can touch at all: left, right, top, bottom.
pub type Reach = [f64; 4];

/// `Math.floor(Math.fround(v) * last)` with `getLocalPosition`'s care near 0, in steps that the compiler
/// can do for several numbers at once.
#[inline(always)]
fn texel(v: f64, last: f64) -> i32 {
    let v = v as f32 as f64;
    let v = if v.abs() < 1e-6 { 0.0 } else { v };
    let v = (v * last).max(-2.0).min(1e9);
    // SAFETY: the line above leaves only numbers that fit; `max` turns NaN into -2.
    let t: i32 = unsafe { v.to_int_unchecked() };
    t - (t as f64 > v) as i32
}

impl Outline {
    pub fn new(picture: &Picture) -> Outline {
        let (w, h) = picture.size();
        let mut bits = Bits::new(w, h);
        let mut used: Option<[i32; 4]> = None;
        let shift = picture.shift;
        for y in 0..h {
            if shift == 1 && y & 1 == 1 {
                let from = (y - 1) * bits.stride;
                bits.words.copy_within(from..from + bits.stride, y * bits.stride);
            } else {
                let row = &mut bits.words[y * bits.stride..][..bits.stride];
                for (x, px) in picture.row(y >> shift).chunks_exact(4).enumerate() {
                    // Enlarged pictures repeat every texel.
                    let bit = (px[3] != 0) as u64 * (1 + 2 * shift as u64);
                    let x = x << shift;
                    row[x >> 6] |= bit << (x & 63);
                }
            }
            let row = &bits.words[y * bits.stride..][..bits.stride];
            if let Some(first) = row.iter().position(|w| *w != 0) {
                let last = row.iter().rposition(|w| *w != 0).unwrap();
                let left = first as i32 * 64 + row[first].trailing_zeros() as i32;
                let right = last as i32 * 64 + 63 - row[last].leading_zeros() as i32;
                let u = used.get_or_insert([left, right, y as i32, y as i32]);
                *u = [u[0].min(left), u[1].max(right), u[2], y as i32];
            }
        }
        Outline { nearest: bits, linear: OnceLock::new(), used, hull: OnceLock::new() }
    }

    fn linear(&self) -> &Bits {
        self.linear.get_or_init(|| {
            let n = &self.nearest;
            let mut out = Bits::new(n.width as usize + 1, n.height as usize + 1);
            for y in 0..out.height as usize {
                for i in 0..n.stride {
                    let at = |y: usize| if y < n.height as usize { n.words[y * n.stride + i] } else { 0 };
                    let both = at(y) | if y > 0 { at(y - 1) } else { 0 };
                    let to = y * out.stride + i;
                    out.words[to] |= both | both << 1;
                    // The last word can spill into a word that only this picture has.
                    if both >> 63 != 0 && i + 1 < out.stride {
                        out.words[to + 1] |= 1;
                    }
                }
            }
            out
        })
    }

    #[inline]
    pub fn touching(&self, p: [f32; 2], nearest: bool) -> bool {
        if self.used.is_none() || p[0].is_nan() || p[1].is_nan() {
            return false;
        }
        let x = floor_i32(p[0] as f64 * (self.nearest.width - 1) as f64);
        let y = floor_i32(p[1] as f64 * (self.nearest.height - 1) as f64);
        if nearest { self.nearest.get(x, y) } else { self.linear().get(x.wrapping_add(1), y.wrapping_add(1)) }
    }

    /// Texture coordinates outside of this box touch nothing.
    pub fn reach(&self, nearest: bool, shaped: bool) -> Option<Reach> {
        let [mut left, mut right, mut top, mut bottom] = self.used?;
        let (w, h) = (self.nearest.width, self.nearest.height);
        if shaped {
            // Effects can show any texel anywhere on the costume, but nowhere else.
            (left, right, top, bottom) = (0, w - 1, 0, h - 1);
        }
        let before = !nearest as i32;
        // A costume of one texel is hit at every coordinate: all of them times 0 are 0.
        let span = |first: i32, last: i32, size: i32| {
            if size == 1 { (f64::NEG_INFINITY, f64::INFINITY) } else { ((first - before) as f64 / (size - 1) as f64, (last + 1) as f64 / (size - 1) as f64) }
        };
        let ((l, r), (t, b)) = (span(left, right, w), span(top, bottom, h));
        Some([l, r, t, b])
    }

    /// Sets bit `x - base` for every x from `x0` to `x1` where the costume touches the point (x, y).
    /// Exactly what `touching(affine.local(x, y))` says for each, but with the parts that a row shares
    /// worked out once. The caller has limited the row to `reach`.
    pub fn touching_row(&self, m: &Affine, nearest: bool, y: f64, x0: i32, x1: i32, base: i32, out: &mut [u64]) {
        let bits = if nearest { &self.nearest } else { self.linear() };
        let add = !nearest as i32;
        let (w1, h1) = ((self.nearest.width - 1) as f64, (self.nearest.height - 1) as f64);
        let row_of = |x: i32| floor_i32(m.local(x as f64, y)[1] as f64 * h1) + add;
        // Rounding keeps the order, so equal ends mean equal rows between them.
        let (first, last) = (row_of(x0), row_of(x1));
        if first == last && first as u32 >= bits.height as u32 {
            return;
        }
        let (y4, y5) = (y * m.i4, y * m.i5);
        let mut columns = [0i32; 64];
        let mut x = x0;
        while x <= x1 {
            let count = ((x1 - x) as usize + 1).min(64);
            for (i, to) in columns[..count].iter_mut().enumerate() {
                *to = texel(0.5 - ((x + i as i32) as f64 * m.i0 + y4 + m.i12), w1);
            }
            let mut word = 0u64;
            if first == last {
                let row = bits.row(first);
                for (i, tx) in columns[..count].iter().enumerate() {
                    let tx = (tx + add) as u32;
                    if tx < bits.width as u32 {
                        word |= (row[tx as usize >> 6] >> (tx & 63) & 1) << i;
                    }
                }
            } else {
                let mut rows = [0i32; 64];
                for (i, to) in rows[..count].iter_mut().enumerate() {
                    *to = texel((x + i as i32) as f64 * m.i1 + y5 + m.i13 + 0.5, h1);
                }
                for (i, (tx, ty)) in columns[..count].iter().zip(&rows).enumerate() {
                    word |= (bits.get(tx + add, ty + add) as u64) << i;
                }
            }
            let k = (x - base) as usize;
            out[k >> 6] |= word << (k & 63);
            if k & 63 != 0 && word >> (64 - (k & 63)) != 0 {
                out[(k >> 6) + 1] |= word >> (64 - (k & 63));
            }
            x += count as i32;
        }
    }

    /// For costumes that are not turned: the column of texels that each x from `x0` to `x1` falls into, if it
    /// is the same in all rows from `y0` to `y1`.
    pub fn columns(&self, m: &Affine, nearest: bool, [x0, x1, y0, y1]: [i32; 4], out: &mut Columns) -> bool {
        // Below this the slant is only the rounding of the sine of 180 degrees.
        if m.i4.abs() > 1e-12 || m.i1.abs() > 1e-12 {
            return false;
        }
        let (add, w1) = (!nearest as i32, (self.nearest.width - 1) as f64);
        let at = |x: i32, y: i32| texel(0.5 - (x as f64 * m.i0 + y as f64 * m.i4 + m.i12), w1) + add;
        out.of.clear();
        out.of.extend((x0..=x1).map(|x| at(x, y0)));
        out.find_pieces();
        // Rounding keeps the order, so what is the same in the first and last row is so in all of them.
        (x0..=x1).zip(&out.of).all(|(x, first)| at(x, y1) == *first)
    }

    /// `touching_row` for the columns that `columns` found, from x0 = `base` on.
    pub fn touching_columns(&self, m: &Affine, nearest: bool, y: f64, base: i32, columns: &Columns, out: &mut [u64]) {
        let (bits, pieces, columns) = (if nearest { &self.nearest } else { self.linear() }, &columns.pieces, &columns.of);
        let h1 = (self.nearest.height - 1) as f64;
        // The slant is far too small to matter here but for rounding, which the ends tell.
        let row_of = |x: i32| floor_i32(m.local(x as f64, y)[1] as f64 * h1) + !nearest as i32;
        let (first, last) = (row_of(base), row_of(base + columns.len() as i32 - 1));
        if first != last {
            return self.touching_row(m, nearest, y, base, base + columns.len() as i32 - 1, base, out);
        }
        if first as u32 >= bits.height as u32 {
            return;
        }
        let row = bits.row(first);
        for &(from, count) in pieces {
            let mut done = 0;
            while done < count {
                // As many as are left in the word they go to.
                let (to, column) = (from + done, columns[from + done]);
                let some = (count - done).min(64 - (to & 63));
                let word = |i: i32| usize::try_from(i).ok().and_then(|i| row.get(i)).copied().unwrap_or(0);
                let shift = column & 63;
                let taken = word(column >> 6) >> shift | if shift == 0 { 0 } else { word((column >> 6) + 1) << (64 - shift) };
                out[to >> 6] |= (taken & !0 >> (64 - some)) << (to & 63);
                done += some;
            }
        }
        if !pieces.is_empty() {
            return;
        }
        for (word, columns) in out.iter_mut().zip(columns.chunks(64)) {
            for (i, tx) in columns.iter().enumerate() {
                if (*tx as u32) < bits.width as u32 {
                    *word |= (row[*tx as usize >> 6] >> (tx & 63) & 1) << i;
                }
            }
        }
    }

    /// `size` is the skin's; the points only depend on effects that move texels.
    pub fn hull(&self, size: [f64; 2], fx: &[f64; 7], mask: u32) -> Hull {
        if mask & effects::SHAPE != 0 {
            return self.build_hull(size, |p| transform_point(fx, mask, size, p));
        }
        self.hull.get_or_init(|| self.build_hull(size, |p| p)).clone()
    }

    fn build_hull(&self, [width, height]: [f64; 2], shape: impl Fn([f32; 2]) -> [f32; 2]) -> Hull {
        let hit = |x: f64, y: f64| self.touching(shape([(x / width) as f32, (y / height) as f32]), false);
        // Above 0: a turn to the left.
        let det = |a: (f64, f64), b: (f64, f64), c: (f64, f64)| (b.0 - a.0) * (c.1 - a.1) - (b.1 - a.1) * (c.0 - a.0);
        let mut left: Vec<(f64, f64)> = Vec::new();
        let mut right: Vec<(f64, f64)> = Vec::new();
        let mut y = 0.0;
        while y < height && self.used.is_some() {
            let mut x = 0.0;
            while x < width && !hit(x, y) {
                x += 1.0;
            }
            if x < width {
                while left.len() > 1 && det(left[left.len() - 1], left[left.len() - 2], (x, y)) <= 0.0 {
                    left.pop();
                }
                left.push((x, y));
                // With a fractional width the scan from the right may miss; the left point is kept then.
                let mut r = width - 1.0;
                while r >= 0.0 {
                    if hit(r, y) {
                        x = r;
                        break;
                    }
                    r -= 1.0;
                }
                while right.len() > 1 && det(right[right.len() - 1], right[right.len() - 2], (x, y)) >= 0.0 {
                    right.pop();
                }
                right.push((x, y));
            }
            y += 1.0;
        }
        let (half_x, half_y) = (1.0 / width / 2.0, 1.0 / height / 2.0);
        left.iter().chain(&right).map(|(x, y)| ((0.5 + -x / width - half_x) as f32, (y / height - 0.5 + half_y) as f32)).collect()
    }
}
