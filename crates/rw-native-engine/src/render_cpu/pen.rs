//! The pen layer. Commands are only noted; they are painted when a question needs the layer, because most
//! projects that draw with the pen never look at it.
//!
//! Lines follow the line mode of scratch-render's shaders/sprite.vert and sprite.frag (MPL-2.0).

use super::costume::Picture;
use super::effects::{shader_color, shader_point};
use super::math::Affine;
use crate::render::Bounds;

/// Floats per line and stamp in the command buffer (engine/docs/architecture.md).
pub const LINE: usize = 10;
pub const STAMP: usize = 16;

/// Commands kept at most between two wipes, in floats. A project that never wipes gets them painted then.
const MOST_KEPT: usize = 4 << 20;

/// The layer is painted in squares this wide, and only those that somebody looks at: a question is mostly about
/// a sprite's small box, and a frame can hold many thousand lines.
const TILE: usize = 32;
/// Stands for a square that still has to be wiped.
const UNWIPED: u32 = u32::MAX;

/// Columns and rows of the layer, from the top left, without the last ones.
#[derive(Clone, Copy, PartialEq, Debug)]
pub struct Rect {
    pub left: usize,
    pub right: usize,
    pub top: usize,
    pub bottom: usize,
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub struct Run {
    pub stamps: bool,
    pub first: usize,
    pub count: usize,
}

/// Commands since the layer was wiped, or since the last ones that were painted and dropped.
#[derive(Default)]
pub struct Log {
    pub runs: Vec<Run>,
    pub lines: Vec<f32>,
    pub stamps: Vec<f32>,
    /// Begins with a wipe.
    wiped: bool,
}

pub struct Pen {
    pub width: usize,
    pub height: usize,
    /// Premultiplied RGBA, rows from the top; nothing until something is painted.
    pub layer: Vec<u8>,
    /// How many runs of the log each square shows, row by row, or `UNWIPED`.
    tiles: Vec<u32>,
    pub log: Log,
    /// Nothing has been drawn since the last wipe.
    pub empty: bool,
    /// Counts the changes of the picture.
    pub revision: u32,
}

/// The parts of a command buffer, read from the runtime's memory.
struct Commands<'a> {
    lines: &'a [u8],
    stamps: &'a [u8],
    runs: Vec<Run>,
    wipe: bool,
}

impl<'a> Commands<'a> {
    fn read(mem: &'a [u8], cmd: u32) -> Option<Commands<'a>> {
        let word = |at: usize| Some(u32::from_le_bytes(mem.get(at..at + 4)?.try_into().ok()?) as usize);
        let head = |i: usize| word(cmd as usize + i * 4);
        let part = |ptr: usize, count: usize, floats: usize| {
            if count == 0 { Some(&[] as &[u8]) } else { mem.get(ptr..ptr.checked_add(count.checked_mul(floats * 4)?)?) }
        };
        let (line_count, stamp_count) = (head(1)?, head(4)?);
        let table = part(head(6)?, head(7)?, 3)?;
        let mut runs = Vec::with_capacity(head(7)?);
        for run in table.chunks_exact(12) {
            let n = |i: usize| u32::from_le_bytes(run[i * 4..i * 4 + 4].try_into().unwrap()) as usize;
            let run = Run { stamps: n(0) != 0, first: n(1), count: n(2) };
            if run.first.checked_add(run.count)? > if run.stamps { stamp_count } else { line_count } {
                return None;
            }
            if run.count != 0 {
                runs.push(run);
            }
        }
        Some(Commands { lines: part(head(0)?, line_count, LINE)?, stamps: part(head(3)?, stamp_count, STAMP)?, runs, wipe: head(9)? != 0 })
    }
}

/// wasm memory is little-endian, and so is every machine this runs on.
fn append(to: &mut Vec<f32>, from: &[u8]) {
    to.extend(from.chunks_exact(4).map(|b| f32::from_le_bytes(b.try_into().unwrap())));
}

fn same(a: &[f32], b: &[u8]) -> bool {
    a.len() * 4 == b.len() && a.iter().zip(b.chunks_exact(4)).all(|(a, b)| a.to_bits() == u32::from_le_bytes(b.try_into().unwrap()))
}

impl Pen {
    pub fn new(width: f64, height: f64) -> Pen {
        Pen { width: width.round().max(1.0) as usize, height: height.round().max(1.0) as usize, layer: Vec::new(), tiles: Vec::new(), log: Log::default(), empty: true, revision: 0 }
    }

    /// Takes the waiting commands. True when the kept ones should be painted now.
    pub fn take(&mut self, mem: &[u8], cmd: u32) -> bool {
        let Some(new) = Commands::read(mem, cmd) else { return false };
        if new.wipe {
            let log = &mut self.log;
            // Many projects wipe and draw the same scene again in every frame.
            if log.wiped && log.runs == new.runs && same(&log.lines, new.lines) && same(&log.stamps, new.stamps) {
                return false;
            }
            if !(self.empty && new.runs.is_empty()) {
                self.revision += 1;
            }
            log.runs.clear();
            log.lines.clear();
            log.stamps.clear();
            log.wiped = true;
            self.tiles.fill(UNWIPED);
            self.empty = true;
        }
        if new.runs.is_empty() {
            return false;
        }
        if !new.wipe {
            self.revision += 1;
        }
        self.empty = false;
        let log = &mut self.log;
        let (lines, stamps) = (log.lines.len() / LINE, log.stamps.len() / STAMP);
        log.runs.extend(new.runs.iter().map(|run| Run { first: run.first + if run.stamps { stamps } else { lines }, ..*run }));
        append(&mut log.lines, new.lines);
        append(&mut log.stamps, new.stamps);
        // What came with a wipe is no more than the runtime holds itself; only additions can go on forever.
        !new.wipe && log.lines.len() + log.stamps.len() > MOST_KEPT
    }

    /// The whole layer.
    pub fn all(&self) -> Rect { Rect { left: 0, right: self.width, top: 0, bottom: self.height } }

    /// What has to be painted before `asked` can be read: parts of the layer, each with the first run that it lacks.
    /// They count as painted from now on, up to the last run.
    pub fn begin(&mut self, asked: Rect) -> Vec<(usize, Rect)> {
        let (columns, end) = (self.width.div_ceil(TILE), self.log.runs.len() as u32);
        if self.layer.is_empty() {
            self.layer = vec![0; self.width * self.height * 4];
            self.tiles = vec![0; columns * self.height.div_ceil(TILE)];
        }
        let mut parts: Vec<(u32, Rect)> = Vec::new();
        if asked.left >= asked.right || asked.top >= asked.bottom {
            return Vec::new();
        }
        for y in asked.top / TILE..asked.bottom.min(self.height).div_ceil(TILE) {
            let row = parts.len();
            for x in asked.left / TILE..asked.right.min(self.width).div_ceil(TILE) {
                let shown = std::mem::replace(&mut self.tiles[y * columns + x], end);
                if shown == end {
                    continue;
                }
                let tile = Rect { left: x * TILE, right: ((x + 1) * TILE).min(self.width), top: y * TILE, bottom: ((y + 1) * TILE).min(self.height) };
                match parts[row..].last_mut() {
                    Some((other, part)) if *other == shown && part.right == tile.left => part.right = tile.right,
                    _ => parts.push((shown, tile)),
                }
            }
            // The row above often lacks the same.
            for i in (row..parts.len()).rev() {
                let (shown, part) = parts[i];
                if let Some((_, above)) = parts[..row].iter_mut().find(|(s, a)| *s == shown && a.bottom == part.top && a.left == part.left && a.right == part.right) {
                    above.bottom = part.bottom;
                    parts.remove(i);
                }
            }
        }
        parts.into_iter().map(|(shown, part)| {
            if shown == UNWIPED {
                for y in part.top..part.bottom {
                    self.layer[(y * self.width + part.left) * 4..(y * self.width + part.right) * 4].fill(0);
                }
            }
            (if shown == UNWIPED { 0 } else { shown as usize }, part)
        }).collect()
    }

    /// Forgets the commands when there are many, so that they stay few. The whole layer has to show them.
    pub fn trim(&mut self) {
        if self.log.lines.len() + self.log.stamps.len() > MOST_KEPT {
            self.log = Log::default();
            self.tiles.fill(0);
        }
    }
}

/// One colored pixel over another (`blendFunc(ONE, ONE_MINUS_SRC_ALPHA)`), rounded as 8 bit targets round.
#[inline(always)]
fn blend(px: &mut [u8], c: [f32; 4]) {
    let keep = 1.0 - c[3];
    let px: &mut [u8; 4] = px.try_into().unwrap();
    *px = std::array::from_fn(|k| {
        let v = c[k] * 255.0 + px[k] as f32 * keep + 0.5;
        // SAFETY: NaN becomes 0 and the rest fits.
        unsafe { v.max(0.0).min(255.0).to_int_unchecked::<i32>() as u8 }
    });
}

/// Draws the part of one line that lies in `part`: r, g, b, a premultiplied, thickness, length, x0, -y0, dx, -dy.
pub fn line(layer: &mut [u8], width: usize, height: usize, part: Rect, l: &[f32]) {
    let color = [l[0], l[1], l[2], l[3]].map(|v| v.clamp(0.0, 1.0));
    let (length, thickness) = (l[5], l[4]);
    // The middle of the first pixel lies at 0.
    let (x0, y0) = (l[6] + width as f32 / 2.0 - 0.5, l[7] + height as f32 / 2.0 - 0.5);
    let (dx, dy) = (l[8], l[9]);
    // Along the line; a point counts as going right. The shader adds a little to the length for that.
    let (nx, ny) = if dx.abs() < 1e-3 && dy.abs() < 1e-3 { (1.0, 0.0) } else { (dx / length.max(1e-3), dy / length.max(1e-3)) };
    let reach = (thickness + 1.0) * 0.5;
    if !(reach > 0.0 && reach.is_finite() && length.is_finite() && x0.is_finite() && y0.is_finite() && nx.is_finite() && ny.is_finite()) {
        return;
    }
    let y1 = y0 + ny * length;
    let first = (y0.min(y1) - reach).ceil().max(part.top as f32);
    let last = (y0.max(y1) + reach).floor().min(part.bottom as f32 - 1.0);
    let (x1, far, near) = (x0 + nx * length, part.right as f32 - 1.0, part.left as f32);
    if first > last || x0.min(x1) - reach > far || x0.max(x1) + reach < near {
        return;
    }
    // Up to here the line covers whole pixels.
    let inner = if reach >= 1.0 { (reach - 1.0) * (reach - 1.0) } else { -1.0 };
    let solid = color.map(|v| (v * 255.0 + 0.5) as u8);
    let (side, ahead) = (1.0 / -ny, 1.0 / nx);
    for y in first as usize..=last as usize {
        // The part of the row in the rectangle around the line: not too far to the side, nor past the ends.
        let py = y as f32 - y0;
        let (mut left, mut right) = (f32::NEG_INFINITY, f32::INFINITY);
        for (slope, inverse, low, high) in [(-ny, side, -reach - py * nx, reach - py * nx), (nx, ahead, -reach - py * ny, length + reach - py * ny)] {
            if slope.abs() > 1e-3 {
                let (a, b) = (low * inverse, high * inverse);
                left = left.max(a.min(b));
                right = right.min(a.max(b));
            }
        }
        let (left, right) = (left + x0, right + x0);
        let (from, to) = ((left - 1.0).max(near), (right + 1.0).min(far));
        if from > to {
            continue;
        }
        let row = &mut layer[y * width * 4..][..width * 4];
        for x in from as usize..=to as usize {
            let px = x as f32 - x0;
            let along = px * nx + py * ny;
            let off = along - along.clamp(0.0, length);
            let across = py * nx - px * ny;
            let distance = off * off + across * across;
            if distance >= reach * reach {
                continue;
            }
            let to = &mut row[x * 4..x * 4 + 4];
            if distance <= inner {
                if color[3] == 1.0 { to.copy_from_slice(&solid) } else { blend(to, color) }
            } else {
                let cover = (reach - distance.sqrt()).clamp(0.0, 1.0);
                blend(to, color.map(|v| v * cover));
            }
        }
    }
}

/// How a sprite is drawn, for stamps and snapshots.
pub struct Paint<'a> {
    pub affine: &'a Affine,
    pub picture: &'a Picture,
    /// The costume's size in Scratch units.
    pub size: [f64; 2],
    pub fx: &'a [f64; 7],
    pub mask: u32,
    pub nearest: bool,
    /// The part of the stage to draw on, and the part of the layer.
    pub clip: Bounds,
    pub part: Rect,
}

/// Draws a sprite as `ShaderManager.DRAW_MODE.default` does.
pub fn sprite(layer: &mut [u8], width: usize, height: usize, p: &Paint<'_>) {
    if !p.affine.is_finite() {
        return;
    }
    let (half_w, half_h) = (width as f64 / 2.0, height as f64 / 2.0);
    let columns = p.part.left.max((p.clip.left + half_w).max(0.0) as usize)..p.part.right.min((p.clip.right + half_w).clamp(0.0, width as f64) as usize);
    let rows = p.part.top.max((half_h - p.clip.top).max(0.0) as usize)..p.part.bottom.min((half_h - p.clip.bottom).clamp(0.0, height as f64) as usize);
    let (tw, th) = p.picture.size();
    let (fw, fh) = (tw as f64, th as f64);
    let texel = |x: i64, y: i64| p.picture.at(x.clamp(0, tw as i64 - 1) as usize, y.clamp(0, th as i64 - 1) as usize);
    for j in rows {
        let y = half_h - j as f64 - 0.5;
        for i in columns.clone() {
            let x = i as f64 + 0.5 - half_w;
            let m = p.affine;
            let u = 0.5 - (x * m.i0 + y * m.i4 + m.i12);
            let v = x * m.i1 + y * m.i5 + m.i13 + 0.5;
            if !(0.0..1.0).contains(&u) || !(0.0..1.0).contains(&v) {
                continue;
            }
            let [u, v] = shader_point(p.fx, p.mask, p.size, [u, v]);
            let c = if p.nearest {
                texel((u * fw).floor() as i64, (v * fh).floor() as i64).map(|v| v as f32 / 255.0)
            } else {
                let (x, y) = (u * fw - 0.5, v * fh - 0.5);
                let (ix, iy) = (x.floor(), y.floor());
                let (ax, ay) = ((x - ix) as f32, (y - iy) as f32);
                let (ix, iy) = (ix as i64, iy as i64);
                let corners = [texel(ix, iy), texel(ix + 1, iy), texel(ix, iy + 1), texel(ix + 1, iy + 1)];
                std::array::from_fn(|k| {
                    let [a, b, c, d] = corners.map(|t| t[k] as f32);
                    ((a * (1.0 - ax) + b * ax) * (1.0 - ay) + (c * (1.0 - ax) + d * ax) * ay) / 255.0
                })
            };
            if c[3] > 0.0 {
                blend(&mut layer[(j * width + i) * 4..][..4], shader_color(p.fx, p.mask, c));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dot(thickness: f32, x: f32, y: f32) -> Vec<u8> {
        let mut layer = vec![0; 16 * 16 * 4];
        line(&mut layer, 16, 16, Rect { left: 0, right: 16, top: 0, bottom: 16 }, &[1.0, 0.0, 0.0, 1.0, thickness, 0.0, x, -y, 0.0, 0.0]);
        layer
    }

    #[test]
    fn a_dot_of_width_one_is_one_pixel() {
        // The runtime moves lines of width 1 and 3 by half a pixel, as PenSkin.drawLine does.
        let layer = dot(1.0, 2.5, 3.5);
        let on: Vec<usize> = layer.chunks(4).enumerate().filter(|(_, px)| px[3] != 0).map(|(i, _)| i).collect();
        // Column 2 of the right half; 3 to 4 above the middle is row 8 - 4.
        assert_eq!(on, [4 * 16 + 10]);
        assert_eq!(layer[(4 * 16 + 10) * 4..][..4], [255, 0, 0, 255]);
    }

    /// The shader word by word, at every pixel.
    fn slow(layer: &mut [u8], w: usize, h: usize, l: &[f32]) {
        for j in 0..h {
            for i in 0..w {
                let (x, y) = (i as f64 + 0.5 - w as f64 / 2.0 - l[6] as f64, j as f64 + 0.5 - h as f64 / 2.0 - l[7] as f64);
                let len = l[5] as f64;
                let (nx, ny) = if len < 1e-3 { (1.0, 0.0) } else { (l[8] as f64 / len, l[9] as f64 / len) };
                let (along, across) = (x * nx + y * ny, y * nx - x * ny);
                let (tx, ty) = (along, across / 2.0 + 0.5);
                let d = (tx - tx.clamp(0.0, len)) * 0.5 + 0.5;
                let distance = ((0.5 - d).powi(2) + (0.5 - ty).powi(2)).sqrt() * 2.0 - (l[4] as f64 - 1.0) * 0.5;
                let cover = (1.0 - distance).clamp(0.0, 1.0) as f32;
                blend(&mut layer[(j * w + i) * 4..][..4], [l[0], l[1], l[2], l[3]].map(|v| v * cover));
            }
        }
    }

    #[test]
    fn lines_match_the_shader() {
        let mut seed = 7u32;
        let mut random = |range: f32| {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            ((seed >> 8) as f32 / 16777216.0 - 0.5) * range
        };
        for _ in 0..300 {
            let (dx, dy) = (random(80.0), random(60.0));
            let a = random(1.0) + 0.5;
            let l = [a, a * 0.5, 0.0, a, 1.0 + (random(1.0) + 0.5) * 20.0, (dx * dx + dy * dy).sqrt(), random(80.0), random(60.0), dx, dy];
            let (mut fast, mut want) = (vec![9; 60 * 40 * 4], vec![9; 60 * 40 * 4]);
            // In parts, as somebody may look at them.
            let (x, y) = ((random(59.0) + 30.0) as usize, (random(39.0) + 20.0) as usize);
            for (left, right) in [(0, x), (x, 60)] {
                for (top, bottom) in [(y, 40), (0, y)] {
                    line(&mut fast, 60, 40, Rect { left, right, top, bottom }, &l);
                }
            }
            slow(&mut want, 60, 40, &l);
            for (i, (a, b)) in fast.iter().zip(&want).enumerate() {
                assert!(a.abs_diff(*b) <= 1, "{l:?} at {i}: {a} {b}");
            }
        }
    }
}
