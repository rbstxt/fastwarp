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

impl Rect {
    /// Has room for most commands, so that each is painted in one go.
    pub fn large(&self) -> bool { (self.right - self.left) * (self.bottom - self.top) > 16 * TILE * TILE }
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

/// Which commands reach which square. A frame of many thousand lines that is asked about at many places would else
/// have all its lines looked through for every square.
#[derive(Default)]
struct Bins {
    /// Row by row; each command by its place in the order of all commands, and what it is: `line * 2` or `stamp * 2 + 1`.
    lists: Vec<Vec<(u32, u32)>>,
    /// So many runs are in, with so many commands.
    runs: usize,
    commands: u32,
    /// Where each run begins in the order of all commands.
    starts: Vec<u32>,
}

/// A command of the log.
#[derive(Clone, Copy)]
pub enum Command {
    Line(usize),
    Stamp(usize),
}

pub struct Pen {
    pub width: usize,
    pub height: usize,
    /// Premultiplied RGBA, rows from the top; nothing until something is painted.
    pub layer: Vec<u8>,
    /// How many runs of the log each square shows, row by row, or `UNWIPED`.
    tiles: Vec<u32>,
    pub log: Log,
    bins: Bins,
    /// How many commands were looked through since the last wipe.
    looked: usize,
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
        Pen { width: width.round().max(1.0) as usize, height: height.round().max(1.0) as usize, layer: Vec::new(), tiles: Vec::new(), log: Log::default(), bins: Bins::default(), looked: 0, empty: true, revision: 0 }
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
            self.forget_bins();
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
            self.forget_bins();
        }
    }

    fn forget_bins(&mut self) {
        if self.bins.runs != 0 {
            self.bins.lists.iter_mut().for_each(Vec::clear);
            self.bins.starts.clear();
            (self.bins.runs, self.bins.commands) = (0, 0);
        }
        self.looked = 0;
    }

    /// Whether commands should be looked up by square from now on: after they were looked through a few times.
    /// `part` is about to be painted from the run `first` on.
    pub fn by_square(&mut self, first: usize, part: Rect) -> bool {
        // Putting a command into its squares takes about as long as finding a few times that it is somewhere else.
        const TIMES: usize = 3;
        let all = self.log.lines.len() / LINE + self.log.stamps.len() / STAMP;
        if part.large() || all < 64 {
            return false;
        }
        if self.bins.runs != 0 || self.looked > TIMES * all {
            return true;
        }
        self.looked += self.log.runs[first..].iter().map(|run| run.count).sum::<usize>();
        false
    }

    /// Puts the commands since the last time into the squares that they reach. `stamp` tells the box of one.
    pub fn fill_bins(&mut self, mut stamp: impl FnMut(&[f32]) -> Option<Rect>) {
        let columns = self.width.div_ceil(TILE);
        let bins = &mut self.bins;
        bins.lists.resize(columns * self.height.div_ceil(TILE), Vec::new());
        for run in &self.log.runs[bins.runs..] {
            bins.starts.push(bins.commands);
            for i in run.first..run.first + run.count {
                let reached = if run.stamps { stamp(&self.log.stamps[i * STAMP..][..STAMP]) } else { reached(&self.log.lines[i * LINE..][..LINE], self.width, self.height) };
                if let Some(r) = reached {
                    for y in r.top / TILE..=(r.bottom - 1) / TILE {
                        for x in r.left / TILE..=(r.right - 1) / TILE {
                            bins.lists[y * columns + x].push((bins.commands, (i * 2) as u32 | run.stamps as u32));
                        }
                    }
                }
                bins.commands += 1;
            }
        }
        bins.runs = self.log.runs.len();
    }

    /// The squares of `part` with what has to be painted there, from the run `first` on.
    pub fn squares(&self, first: usize, part: Rect) -> impl Iterator<Item = (Rect, usize, usize)> + use<> {
        let columns = self.width.div_ceil(TILE);
        let start = self.bins.starts.get(first).copied().unwrap_or(self.bins.commands);
        let mut out = Vec::new();
        for y in part.top / TILE..part.bottom.div_ceil(TILE) {
            for x in part.left / TILE..part.right.div_ceil(TILE) {
                let at = y * columns + x;
                let from = self.bins.lists[at].partition_point(|c| c.0 < start);
                out.push((Rect { left: x * TILE, right: ((x + 1) * TILE).min(self.width), top: y * TILE, bottom: ((y + 1) * TILE).min(self.height) }, at, from));
            }
        }
        out.into_iter()
    }

    /// The command number `i` of the square `at`.
    pub fn command(&self, at: usize, i: usize) -> Option<Command> {
        self.bins.lists[at].get(i).map(|&(_, what)| if what & 1 == 0 { Command::Line(what as usize / 2) } else { Command::Stamp(what as usize / 2) })
    }
}

/// Where older commands cannot be seen any more, in blocks of 8 by 8 pixels of a part of the layer.
///
/// Projects that never wipe may draw hundreds of thousands of thick lines over each other. Two different pictures under
/// a line of opacity `a` come out nearer to each other: a difference `d` becomes at most `ceil((1 - a) * d)`. In the end
/// it may be 1, for blending in 8 bits is only defined that far. So it may be `floor(1 / (1 - a))` below the last line,
/// and so on downwards; where that has come to 255, what is further down does not count.
pub struct Cover {
    part: Rect,
    columns: usize,
    /// The first command, counted from the first of the scan, that a block has to be painted from.
    from: Vec<u32>,
    /// The least of these in squares of 4 by 4 blocks.
    least: Vec<u32>,
    pub first: usize,
}

const BLOCK: usize = 8;

impl Cover {
    /// Looks through the lines of the runs from `first` on. Nothing, where they do not lie over each other often.
    pub fn new(log: &Log, first: usize, part: Rect, width: usize, height: usize) -> Option<Cover> {
        if !deep(log, first, part, width, height) {
            return None;
        }
        let runs = &log.runs[first..];
        let lines = |run: &Run| if run.stamps { &[] } else { &log.lines[run.first * LINE..(run.first + run.count) * LINE] };
        let (columns, rows) = ((part.right - part.left).div_ceil(BLOCK), (part.bottom - part.top).div_ceil(BLOCK));
        let mut from = vec![0; columns * rows];
        let mut apart = vec![1.0f32; columns * rows];
        let mut open = columns * rows;
        let mut number = runs.iter().map(|run| run.count).sum::<usize>();
        // Long slanted lines have many blocks in their box and cover few.
        let mut looks = 64 * number;
        'all: for run in runs.iter().rev() {
            let end = number;
            number -= run.count;
            for (i, l) in lines(run).chunks_exact(LINE).enumerate().rev() {
                let at = number + i;
                debug_assert!(at < end);
                let keep = 1.0 - l[3].clamp(0.0, 1.0);
                // Whole pixels up to here, with a little less for the rounding.
                let inner = (l[4] - 1.0) * 0.5 - 0.01;
                if !(inner > 0.0 && keep < 1.0) {
                    continue;
                }
                // As in `line`: the middle of the first pixel lies at 0. Here from the corner of the part.
                let (x0, y0) = (l[6] + width as f32 / 2.0 - 0.5 - part.left as f32, l[7] + height as f32 / 2.0 - 0.5 - part.top as f32);
                let (dx, dy, square) = (l[8], l[9], l[8] * l[8] + l[9] * l[9]);
                let range = |a: f32, d: f32, count: usize| {
                    let (low, high) = ((a.min(a + d) - inner) / BLOCK as f32, (a.max(a + d) + inner + 1.0) / BLOCK as f32);
                    (low.ceil().max(0.0) as usize, (high.floor().max(0.0) as usize).min(count))
                };
                let ((left, right), (top, bottom)) = (range(x0, dx, columns), range(y0, dy, rows));
                if left >= right || top >= bottom {
                    continue;
                }
                let blocks = (right - left) * (bottom - top);
                if blocks > looks {
                    break 'all;
                }
                looks -= blocks;
                let inside = |x: f32, y: f32| {
                    let (px, py) = (x - x0, y - y0);
                    let along = if square < 1e-6 { 0.0 } else { ((px * dx + py * dy) / square).clamp(0.0, 1.0) };
                    let (ox, oy) = (px - along * dx, py - along * dy);
                    ox * ox + oy * oy <= inner * inner
                };
                for y in top..bottom {
                    for x in left..right {
                        let block = y * columns + x;
                        if apart[block] >= 255.0 {
                            continue;
                        }
                        // A line is convex: it covers what is between the corners.
                        let (a, b) = ((x * BLOCK) as f32, (y * BLOCK) as f32);
                        let (c, d) = (a + (BLOCK - 1) as f32, b + (BLOCK - 1) as f32);
                        if inside(a, b) && inside(c, b) && inside(a, d) && inside(c, d) {
                            apart[block] = (apart[block] / keep).floor();
                            if apart[block] >= 255.0 {
                                from[block] = at as u32;
                                open -= 1;
                            }
                        }
                    }
                }
                if open == 0 {
                    break 'all;
                }
            }
        }
        let first = from.iter().copied().min().unwrap_or(0) as usize;
        let mut least = vec![u32::MAX; columns.div_ceil(4) * rows.div_ceil(4)];
        for (i, from) in from.iter().enumerate() {
            let square = &mut least[i / columns / 4 * columns.div_ceil(4) + i % columns / 4];
            *square = (*square).min(*from);
        }
        Some(Cover { part, columns, from, least, first })
    }

    /// The part of the layer where the line with this number still has to be painted: around all such blocks.
    /// Nothing, too, where it reaches none of the rows.
    pub fn open(&self, number: usize, l: &[f32], rows: (usize, usize), width: usize, height: usize) -> Option<Rect> {
        let r = reached(l, width, height)?;
        if r.top >= rows.1 || r.bottom <= rows.0 {
            return None;
        }
        let part = self.part;
        let (left, right, top, bottom) = (r.left.max(part.left), r.right.min(part.right), r.top.max(part.top), r.bottom.min(part.bottom));
        if left >= right || top >= bottom {
            return None;
        }
        let (mut low, mut high, mut above, mut below) = (usize::MAX, 0, usize::MAX, 0);
        let (first, last) = ((left - part.left) / BLOCK, (right - part.left).div_ceil(BLOCK));
        let mut y = (top - part.top) / BLOCK;
        let end = (bottom - part.top).div_ceil(BLOCK);
        while y < end {
            let next = (y / 4 * 4 + 4).min(end);
            let squares = &self.least[y / 4 * self.columns.div_ceil(4)..][first / 4..last.div_ceil(4)];
            if squares.iter().any(|from| *from as usize <= number) {
                for y in y..next {
                    for x in first..last {
                        if self.from[y * self.columns + x] as usize <= number {
                            (low, high, above, below) = (low.min(x), high.max(x + 1), above.min(y), below.max(y + 1));
                        }
                    }
                }
            }
            y = next;
        }
        (low < high).then(|| Rect {
            left: left.max(part.left + low * BLOCK),
            right: right.min(part.left + high * BLOCK),
            top: top.max(part.top + above * BLOCK),
            bottom: bottom.min(part.top + below * BLOCK),
        })
    }
}

/// Which rows of a block of the layer a line has to be painted in.
#[derive(Clone, Copy)]
struct Piece {
    /// Counted from the first line that was looked at.
    line: u32,
    across: u16,
    down: u8,
    /// A bit for each row.
    rows: u8,
}

/// A line as `line` sees it, with the middle of the first pixel of a part of the layer at 0.
struct Shape {
    x0: f32,
    y0: f32,
    nx: f32,
    ny: f32,
    length: f32,
    reach: f32,
    alpha: f32,
}

impl Shape {
    /// Nothing for what `line` leaves out.
    #[inline(always)]
    fn new(l: &[f32], part: Rect, width: usize, height: usize) -> Option<Shape> {
        let (length, reach) = (l[5], (l[4] + 1.0) * 0.5);
        let (x0, y0) = (l[6] + width as f32 / 2.0 - 0.5 - part.left as f32, l[7] + height as f32 / 2.0 - 0.5 - part.top as f32);
        let (nx, ny) = if l[8].abs() < 1e-3 && l[9].abs() < 1e-3 { (1.0, 0.0) } else { (l[8] / length.max(1e-3), l[9] / length.max(1e-3)) };
        let sound = reach > 0.0 && reach.is_finite() && length.is_finite() && x0.is_finite() && y0.is_finite() && nx.is_finite() && ny.is_finite();
        sound.then_some(Shape { x0, y0, nx, ny, length, reach, alpha: l[3].clamp(0.0, 1.0) })
    }

    /// The square of the distance of a point.
    #[inline(always)]
    fn distance(&self, x: f32, y: f32) -> f32 {
        let (px, py) = (x - self.x0, y - self.y0);
        let along = px * self.nx + py * self.ny;
        let (off, across) = (along - along.max(0.0).min(self.length), py * self.nx - px * self.ny);
        off * off + across * across
    }
}

/// How far two different pictures below may be apart, in the pixels of a row of a block.
type Apart = [f32; BLOCK];

/// What `Cover` does, for each pixel, among rows of a layer that has only lines: what of them can still be seen.
///
/// Thick lines on a grid leave gaps, and the blocks around those never count as covered, though all but a few pixels
/// there are. Here only the pixels that are left are looked at, line after line from the newest on.
struct Uncovered {
    /// The newest first.
    pieces: Vec<Piece>,
    /// Lines before this one are painted as a whole: there was too much to note.
    whole: usize,
}

impl Uncovered {
    /// Too many to be worth it. They take 8 MB.
    const MOST: usize = 1 << 20;

    /// `row`: takes a row of a block, tells which pixels the line touches that can be seen, and how far they may be apart below.
    #[inline(always)]
    fn look(lines: &[&[f32]], part: Rect, width: usize, height: usize, row: impl Fn(&Shape, f32, f32, &mut Apart) -> (u32, bool)) -> Uncovered {
        let (columns, rows) = ((part.right - part.left).div_ceil(BLOCK), (part.bottom - part.top).div_ceil(BLOCK));
        // By rows of blocks, and in which rows not all may be anything.
        let mut apart: Vec<Apart> = vec![[255.0; BLOCK]; columns * rows * BLOCK];
        let mut open = vec![0u8; columns * rows];
        for y in 0..part.bottom - part.top {
            for x in 0..part.right - part.left {
                let block = y / BLOCK * columns + x / BLOCK;
                apart[block * BLOCK + y % BLOCK][x % BLOCK] = 1.0;
                open[block] |= 1 << (y % BLOCK);
            }
        }
        let mut blocks = columns * rows;
        let mut pieces: Vec<Piece> = Vec::new();
        let mut number = lines.iter().map(|run| run.len() / LINE).sum::<usize>();
        for l in lines.iter().rev().flat_map(|run| run.chunks_exact(LINE).rev()) {
            if blocks == 0 {
                break;
            }
            if pieces.len() > Self::MOST {
                return Uncovered { pieces, whole: number };
            }
            number -= 1;
            let Some(shape) = Shape::new(l, part, width, height) else { continue };
            let range = |a: f32, b: f32, count: usize| (((a.min(b) - shape.reach - 1.0).max(0.0) as usize), ((a.max(b) + shape.reach + 2.0).clamp(0.0, count as f32) as usize));
            let (top, bottom) = range(shape.y0, shape.y0 + shape.ny * shape.length, part.bottom - part.top);
            let (left, right) = range(shape.x0, shape.x0 + shape.nx * shape.length, part.right - part.left);
            if left >= right || top >= bottom {
                continue;
            }
            // From the middle of a block to the pixels in its corners it is less than 5.
            let rough = (shape.reach + 5.0) * (shape.reach + 5.0);
            for down in top / BLOCK..bottom.div_ceil(BLOCK) {
                for across in left / BLOCK..right.div_ceil(BLOCK) {
                    let block = down * columns + across;
                    let mut rest = open[block];
                    if rest == 0 {
                        continue;
                    }
                    let (x, y) = ((across * BLOCK) as f32, (down * BLOCK) as f32);
                    if shape.distance(x + 3.5, y + 3.5) > rough {
                        continue;
                    }
                    let mut touched = 0;
                    while rest != 0 {
                        let i = rest.trailing_zeros() as usize;
                        rest &= rest - 1;
                        let (hit, closed) = row(&shape, x, y + i as f32, &mut apart[block * BLOCK + i]);
                        touched |= ((hit != 0) as u8) << i;
                        open[block] &= !((closed as u8) << i);
                    }
                    if touched != 0 {
                        blocks -= (open[block] == 0) as usize;
                        pieces.push(Piece { line: number as u32, across: across as u16, down: down as u8, rows: touched });
                    }
                }
            }
        }
        Uncovered { pieces, whole: 0 }
    }

    fn look_slow(lines: &[&[f32]], part: Rect, width: usize, height: usize) -> Uncovered {
        Self::look(lines, part, width, height, |shape, x, y, apart| {
            // A little more counts as reached, and a little less as covered.
            let far = (shape.reach + 0.01) * (shape.reach + 0.01);
            let mut hit = 0;
            for (i, apart) in apart.iter_mut().enumerate() {
                let distance = shape.distance(x + i as f32, y);
                if distance < far && *apart < 255.0 {
                    let cover = (shape.reach - 0.01 - distance.sqrt()).clamp(0.0, 1.0);
                    *apart = (*apart / (1.0 - shape.alpha * cover)).floor();
                    hit |= 1 << i;
                }
            }
            (hit, hit != 0 && apart.iter().all(|v| *v >= 255.0))
        })
    }

    #[cfg(target_arch = "x86_64")]
    #[target_feature(enable = "avx2")]
    fn look_avx2(lines: &[&[f32]], part: Rect, width: usize, height: usize) -> Uncovered {
        use std::arch::x86_64::*;
        #[target_feature(enable = "avx2")]
        #[inline]
        fn row(shape: &Shape, x: f32, y: f32, apart: &mut Apart) -> (u32, bool) {
            let (all, zero, one, most) = (_mm256_set1_ps, _mm256_setzero_ps(), _mm256_set1_ps(1.0), _mm256_set1_ps(255.0));
            let py = y - shape.y0;
            let px = _mm256_add_ps(all(x - shape.x0), _mm256_setr_ps(0.0, 1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0));
            let along = _mm256_add_ps(_mm256_mul_ps(px, all(shape.nx)), all(py * shape.ny));
            let off = _mm256_sub_ps(along, _mm256_min_ps(_mm256_max_ps(along, zero), all(shape.length)));
            let across = _mm256_sub_ps(all(py * shape.nx), _mm256_mul_ps(px, all(shape.ny)));
            let distance = _mm256_add_ps(_mm256_mul_ps(off, off), _mm256_mul_ps(across, across));
            // SAFETY: eight floats.
            let was = unsafe { _mm256_loadu_ps(apart.as_ptr()) };
            let far = (shape.reach + 0.01) * (shape.reach + 0.01);
            let hit = _mm256_and_ps(_mm256_cmp_ps::<_CMP_LT_OQ>(distance, all(far)), _mm256_cmp_ps::<_CMP_LT_OQ>(was, most));
            let hits = _mm256_movemask_ps(hit) as u32;
            if hits == 0 {
                return (0, false);
            }
            let cover = _mm256_min_ps(_mm256_max_ps(_mm256_sub_ps(all(shape.reach - 0.01), _mm256_sqrt_ps(distance)), zero), one);
            let wider = _mm256_floor_ps(_mm256_div_ps(was, _mm256_sub_ps(one, _mm256_mul_ps(all(shape.alpha), cover))));
            let now = _mm256_blendv_ps(was, wider, hit);
            // SAFETY: eight floats.
            unsafe { _mm256_storeu_ps(apart.as_mut_ptr(), now) };
            (hits, _mm256_movemask_ps(_mm256_cmp_ps::<_CMP_GE_OQ>(now, most)) == 0xFF)
        }
        Self::look(lines, part, width, height, |shape, x, y, apart| row(shape, x, y, apart))
    }

    /// Paints them, the oldest first. `band` has the rows of the part.
    fn paint(&self, band: &mut [u8], lines: &[&[f32]], starts: &[usize], part: Rect, width: usize, height: usize) {
        #[cfg(target_arch = "x86_64")]
        let wide = width >= 8 && std::is_x86_feature_detected!("avx2");
        let mut row = None;
        let mut last = u32::MAX;
        for piece in self.pieces.iter().rev() {
            if piece.line != last {
                last = piece.line;
                let run = starts.partition_point(|start| *start <= last as usize) - 1;
                row = Row::new(&lines[run][(last as usize - starts[run]) * LINE..][..LINE], width, height);
            }
            let Some((row, y0)) = &mut row else { continue };
            let from = part.left + piece.across as usize * BLOCK;
            let to = (from + BLOCK).min(part.right);
            let mut rest = piece.rows;
            while rest != 0 {
                let down = piece.down as usize * BLOCK + rest.trailing_zeros() as usize;
                rest &= rest - 1;
                row.py = (part.top + down) as f32 - *y0;
                let pixels = &mut band[down * width * 4..][..width * 4];
                #[cfg(target_arch = "x86_64")]
                if wide {
                    // SAFETY: the processor has it.
                    unsafe { row.edge(pixels, from, to) };
                    continue;
                }
                row.paint(pixels, from, to);
            }
        }
    }
}

/// Whether lines lie over each other often.
fn deep(log: &Log, first: usize, part: Rect, width: usize, height: usize) -> bool {
    const DEEP: usize = 12;
    let area = (part.right - part.left) * (part.bottom - part.top);
    let mut painted = 0;
    log.runs[first..].iter().filter(|run| !run.stamps).flat_map(|run| log.lines[run.first * LINE..(run.first + run.count) * LINE].chunks_exact(LINE)).any(|l| {
        if let Some(r) = reached(l, width, height) {
            painted += r.right.min(part.right).saturating_sub(r.left.max(part.left)) * r.bottom.min(part.bottom).saturating_sub(r.top.max(part.top));
        }
        painted > DEEP * area
    })
}

/// Draws the lines of runs without stamps, on several threads, and only what of them can still be seen. `false`, and
/// nothing done, where they do not lie over each other often. What comes out does not depend on the number of threads.
pub fn lines(layer: &mut [u8], log: &Log, first: usize, part: Rect, width: usize, height: usize) -> bool {
    use rayon::prelude::*;
    if !deep(log, first, part, width, height) || width.max(height) > u16::MAX as usize {
        return false;
    }
    let all: Vec<&[f32]> = log.runs[first..].iter().map(|run| &log.lines[run.first * LINE..(run.first + run.count) * LINE]).collect();
    let starts: Vec<usize> = log.runs[first..].iter().scan(0, |sum, run| { *sum += run.count; Some(*sum - run.count) }).collect();
    // Rows of blocks: with a height that did not depend on the threads, neither does `Uncovered::whole`.
    const ROWS: usize = 4 * BLOCK;
    layer[part.top * width * 4..part.bottom * width * 4].par_chunks_mut(ROWS * width * 4).enumerate().for_each(|(i, band)| {
        let top = part.top + i * ROWS;
        let part = Rect { top, bottom: (top + ROWS).min(part.bottom), ..part };
        #[cfg(target_arch = "x86_64")]
        // SAFETY: the processor has it.
        let seen = if std::is_x86_feature_detected!("avx2") { unsafe { Uncovered::look_avx2(&all, part, width, height) } } else { Uncovered::look_slow(&all, part, width, height) };
        #[cfg(not(target_arch = "x86_64"))]
        let seen = Uncovered::look_slow(&all, part, width, height);
        for l in all.iter().flat_map(|run| run.chunks_exact(LINE)).take(seen.whole) {
            line(band, top, width, height, part, l);
        }
        seen.paint(band, &all, &starts, part, width, height);
    });
    true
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

/// The box of the pixels that a line may touch, a little too large; `line` looks closer.
fn reached(l: &[f32], width: usize, height: usize) -> Option<Rect> {
    let (x, y, reach) = (l[6] + width as f32 / 2.0, l[7] + height as f32 / 2.0, l[4] * 0.5 + 2.5);
    let (left, right) = (x.min(x + l[8]) - reach, x.max(x + l[8]) + reach);
    let (top, bottom) = (y.min(y + l[9]) - reach, y.max(y + l[9]) + reach);
    // Not a number makes these false.
    if !(right > 0.0 && bottom > 0.0 && left < width as f32 && top < height as f32) {
        return None;
    }
    Some(Rect { left: left.max(0.0) as usize, right: (right as usize + 1).min(width), top: top.max(0.0) as usize, bottom: (bottom as usize + 1).min(height) })
}

/// Draws the part of one line that lies in `part`: r, g, b, a premultiplied, thickness, length, x0, -y0, dx, -dy.
/// `layer` begins with the row `base`.
pub fn line(layer: &mut [u8], base: usize, width: usize, height: usize, part: Rect, l: &[f32]) {
    // Most lines are somewhere else, which a rough look shows.
    let (rough, x, y) = (l[4] * 0.5 + 2.5, l[6] + width as f32 / 2.0, l[7] + height as f32 / 2.0);
    if x.max(x + l[8]) + rough < part.left as f32 || x.min(x + l[8]) - rough > part.right as f32 || y.max(y + l[9]) + rough < part.top as f32 || y.min(y + l[9]) - rough > part.bottom as f32 {
        return;
    }
    let Some((mut row, y0)) = Row::new(l, width, height) else { return };
    let Row { x0, nx, ny, length, reach, .. } = row;
    let y1 = y0 + ny * length;
    let first = (y0.min(y1) - reach).ceil().max(part.top as f32);
    let last = (y0.max(y1) + reach).floor().min(part.bottom as f32 - 1.0);
    let (x1, far, near) = (x0 + nx * length, part.right as f32 - 1.0, part.left as f32);
    if first > last || x0.min(x1) - reach > far || x0.max(x1) + reach < near {
        return;
    }
    let (side, ahead) = (1.0 / -ny, 1.0 / nx);
    #[cfg(target_arch = "x86_64")]
    let wide = width >= 8 && std::is_x86_feature_detected!("avx2");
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
        let pixels = &mut layer[(y - base) * width * 4..][..width * 4];
        let (from, to) = (from as usize, to as usize + 1);
        row.py = py;
        #[cfg(target_arch = "x86_64")]
        if wide {
            // SAFETY: the processor has it.
            unsafe { row.paint_avx2(pixels, from, to) };
            continue;
        }
        row.paint(pixels, from, to);
    }
}

/// A row of pixels across a line.
struct Row {
    x0: f32,
    py: f32,
    nx: f32,
    ny: f32,
    length: f32,
    reach: f32,
    inner: f32,
    color: [f32; 4],
    solid: [u8; 4],
}

impl Row {
    /// The row at the beginning of a line, and where that is. Nothing for a line that cannot be drawn.
    #[inline]
    fn new(l: &[f32], width: usize, height: usize) -> Option<(Row, f32)> {
        let color = [l[0], l[1], l[2], l[3]].map(|v| v.clamp(0.0, 1.0));
        let (length, thickness) = (l[5], l[4]);
        // The middle of the first pixel lies at 0.
        let (x0, y0) = (l[6] + width as f32 / 2.0 - 0.5, l[7] + height as f32 / 2.0 - 0.5);
        let (dx, dy) = (l[8], l[9]);
        // Along the line; a point counts as going right. The shader adds a little to the length for that.
        let (nx, ny) = if dx.abs() < 1e-3 && dy.abs() < 1e-3 { (1.0, 0.0) } else { (dx / length.max(1e-3), dy / length.max(1e-3)) };
        let reach = (thickness + 1.0) * 0.5;
        if !(reach > 0.0 && reach.is_finite() && length.is_finite() && x0.is_finite() && y0.is_finite() && nx.is_finite() && ny.is_finite()) {
            return None;
        }
        // Up to here the line covers whole pixels.
        let inner = if reach >= 1.0 { (reach - 1.0) * (reach - 1.0) } else { -1.0 };
        Some((Row { x0, py: 0.0, nx, ny, length, reach, inner, color, solid: color.map(|v| (v * 255.0 + 0.5) as u8) }, y0))
    }

    /// Pixels between two of the row that the line covers as a whole. Close to its edge some may be left out.
    #[inline(always)]
    fn covered(&self, from: usize, to: usize) -> (usize, usize) {
        if self.inner <= 0.0 {
            return (to, to);
        }
        // The circles around both ends and the rectangle between them: each has an interval in the row, and the line,
        // which is convex, has all that is between the leftmost and the rightmost.
        let (mut left, mut right) = (f32::INFINITY, f32::NEG_INFINITY);
        for along in [0.0, self.length] {
            let (cx, cy) = (along * self.nx, along * self.ny);
            let rest = self.inner - (self.py - cy) * (self.py - cy);
            if rest > 0.0 {
                let half = rest.sqrt();
                (left, right) = (left.min(cx - half), right.max(cx + half));
            }
        }
        if self.length > 0.0 {
            let radius = self.inner.sqrt();
            let (mut low, mut high) = (f32::NEG_INFINITY, f32::INFINITY);
            for (slope, near, far) in [(-self.ny, -radius - self.py * self.nx, radius - self.py * self.nx), (self.nx, -self.py * self.ny, self.length - self.py * self.ny)] {
                if slope.abs() > 1e-3 {
                    let (a, b) = (near / slope, far / slope);
                    (low, high) = (low.max(a.min(b)), high.min(a.max(b)));
                } else if !(near <= 0.0 && far >= 0.0) {
                    return if left < right { self.within(left, right, from, to) } else { (to, to) };
                }
            }
            if low < high {
                (left, right) = (left.min(low), right.max(high));
            }
        }
        if left < right { self.within(left, right, from, to) } else { (to, to) }
    }

    #[inline(always)]
    fn within(&self, left: f32, right: f32, from: usize, to: usize) -> (usize, usize) {
        let first = (left + self.x0 + 0.01).ceil().max(from as f32) as usize;
        let end = ((right + self.x0 - 0.01).floor() + 1.0).clamp(0.0, to as f32) as usize;
        if first < end { (first, end) } else { (to, to) }
    }

    fn paint(&self, row: &mut [u8], from: usize, to: usize) {
        for (x, to) in row.chunks_exact_mut(4).enumerate().take(to).skip(from) {
            let px = x as f32 - self.x0;
            let along = px * self.nx + self.py * self.ny;
            let off = along - along.clamp(0.0, self.length);
            let across = self.py * self.nx - px * self.ny;
            let distance = off * off + across * across;
            if distance >= self.reach * self.reach {
                continue;
            }
            if distance <= self.inner {
                if self.color[3] == 1.0 { to.copy_from_slice(&self.solid) } else { blend(to, self.color) }
            } else {
                let cover = (self.reach - distance.sqrt()).clamp(0.0, 1.0);
                blend(to, self.color.map(|v| v * cover));
            }
        }
    }

    /// The same, eight pixels at a time. The row is at least that long.
    #[cfg(target_arch = "x86_64")]
    #[target_feature(enable = "avx2")]
    fn paint_avx2(&self, row: &mut [u8], from: usize, to: usize) {
        let (first, end) = self.covered(from, to);
        // Below that, going to and fro takes longer.
        if end - first < 8 {
            return self.edge(row, from, to);
        }
        self.edge(row, from, first);
        self.whole(row, first, end);
        self.edge(row, end, to);
    }

    /// Calls `eight` for all pixels between two, with the eight in memory and which of them are meant. They are
    /// loaded and stored as a whole: copying single ones to and fro would wait for the memory each time.
    #[cfg(target_arch = "x86_64")]
    #[target_feature(enable = "avx2")]
    #[inline]
    fn eights(row: &mut [u8], from: usize, to: usize, eight: impl Fn(i32, &mut [u8; 32], std::arch::x86_64::__m256i)) {
        use std::arch::x86_64::*;
        let last = row.len() / 4 - 8;
        let numbers = _mm256_setr_epi32(0, 1, 2, 3, 4, 5, 6, 7);
        let mut x = from;
        while x < to {
            let at = x.min(last);
            let (low, high) = ((x - at) as i32 - 1, (to - at) as i32);
            let meant = _mm256_and_si256(_mm256_cmpgt_epi32(numbers, _mm256_set1_epi32(low)), _mm256_cmpgt_epi32(_mm256_set1_epi32(high), numbers));
            eight(at as i32, (&mut row[at * 4..at * 4 + 32]).try_into().unwrap(), meant);
            x = at + 8;
        }
    }

    /// Pixels that the line covers as a whole.
    #[cfg(target_arch = "x86_64")]
    #[target_feature(enable = "avx2")]
    fn whole(&self, row: &mut [u8], from: usize, to: usize) {
        use std::arch::x86_64::*;
        if self.color[3] == 1.0 {
            return row[from * 4..to * 4].chunks_exact_mut(4).for_each(|to| to.copy_from_slice(&self.solid));
        }
        let [r, g, b, a] = self.color;
        let over = _mm256_mul_ps(_mm256_setr_ps(r, g, b, a, r, g, b, a), _mm256_set1_ps(255.0));
        let (keep, half) = (_mm256_set1_ps(1.0 - a), _mm256_set1_ps(0.5));
        let two = |was: __m128i| _mm256_cvttps_epi32(_mm256_add_ps(_mm256_add_ps(over, _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(was)), keep)), half));
        Self::eights(row, from, to, |_, to, meant| {
            // SAFETY: 32 bytes are read and written.
            unsafe {
                let was = _mm256_loadu_si256(to.as_ptr().cast());
                let (low, high) = (_mm256_castsi256_si128(was), _mm256_extracti128_si256::<1>(was));
                let words = _mm256_packus_epi16(
                    _mm256_packs_epi32(two(low), two(_mm_unpackhi_epi64(low, low))),
                    _mm256_packs_epi32(two(high), two(_mm_unpackhi_epi64(high, high))),
                );
                let made = _mm256_permutevar8x32_epi32(words, _mm256_setr_epi32(0, 4, 1, 5, 2, 6, 3, 7));
                _mm256_storeu_si256(to.as_mut_ptr().cast(), _mm256_blendv_epi8(was, made, meant));
            }
        });
    }

    #[cfg(target_arch = "x86_64")]
    #[target_feature(enable = "avx2")]
    fn edge(&self, row: &mut [u8], from: usize, to: usize) {
        Self::eights(row, from, to, |x, to, meant| {
            // SAFETY: the processor has AVX2 here.
            self.eight(x, to, meant)
        });
    }

    #[cfg(target_arch = "x86_64")]
    #[target_feature(enable = "avx2")]
    #[inline]
    fn eight(&self, x: i32, to: &mut [u8; 32], meant: std::arch::x86_64::__m256i) {
        use std::arch::x86_64::*;
        let (all, zero, one) = (_mm256_set1_ps, _mm256_setzero_ps(), _mm256_set1_ps(1.0));
        let px = _mm256_sub_ps(_mm256_cvtepi32_ps(_mm256_add_epi32(_mm256_set1_epi32(x), _mm256_setr_epi32(0, 1, 2, 3, 4, 5, 6, 7))), all(self.x0));
        let along = _mm256_add_ps(_mm256_mul_ps(px, all(self.nx)), all(self.py * self.ny));
        let off = _mm256_sub_ps(along, _mm256_min_ps(_mm256_max_ps(along, zero), all(self.length)));
        let across = _mm256_sub_ps(all(self.py * self.nx), _mm256_mul_ps(px, all(self.ny)));
        let distance = _mm256_add_ps(_mm256_mul_ps(off, off), _mm256_mul_ps(across, across));
        let near = _mm256_and_ps(_mm256_cmp_ps::<_CMP_LT_OQ>(distance, all(self.reach * self.reach)), _mm256_castsi256_ps(meant));
        if _mm256_movemask_ps(near) == 0 {
            return;
        }
        let whole = _mm256_cmp_ps::<_CMP_LE_OQ>(distance, all(self.inner));
        if _mm256_movemask_ps(_mm256_and_ps(whole, near)) == 0xFF && self.color[3] == 1.0 {
            let solid = _mm256_set1_epi32(i32::from_le_bytes(self.solid));
            // SAFETY: 32 bytes.
            return unsafe { _mm256_storeu_si256(to.as_mut_ptr().cast(), solid) };
        }
        let edge = _mm256_min_ps(_mm256_max_ps(_mm256_sub_ps(all(self.reach), _mm256_sqrt_ps(distance)), zero), one);
        let cover = _mm256_and_ps(_mm256_blendv_ps(edge, one, whole), near);
        blend_eight(to, cover, self.color);
    }
}

/// Eight pixels covered so much by a color.
#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2")]
#[inline]
fn blend_eight(to: &mut [u8; 32], cover: std::arch::x86_64::__m256, color: [f32; 4]) {
    use std::arch::x86_64::*;
    let (all, zero, one) = (_mm256_set1_ps, _mm256_setzero_ps(), _mm256_set1_ps(1.0));
    // Two pixels at a time, a number for each channel; nothing changes where the line does not cover anything.
    let [r, g, b, a] = color;
    let (color, alpha) = (_mm256_setr_ps(r, g, b, a, r, g, b, a), all(a));
    let mut made = [_mm256_setzero_si256(); 4];
    for (i, made) in made.iter_mut().enumerate() {
        let i = i as i32 * 2;
        let cover = _mm256_permutevar8x32_ps(cover, _mm256_setr_epi32(i, i, i, i, i + 1, i + 1, i + 1, i + 1));
        // SAFETY: i is at most 6: 8 bytes from 24 on are the last ones.
        let was = _mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(unsafe { _mm_loadl_epi64(to.as_ptr().add(i as usize * 4).cast()) }));
        let over = _mm256_mul_ps(_mm256_mul_ps(color, cover), all(255.0));
        let under = _mm256_mul_ps(was, _mm256_sub_ps(one, _mm256_mul_ps(alpha, cover)));
        let sum = _mm256_add_ps(_mm256_add_ps(over, under), all(0.5));
        *made = _mm256_cvttps_epi32(_mm256_min_ps(_mm256_max_ps(sum, zero), all(255.0)));
    }
    let words = _mm256_packus_epi16(_mm256_packs_epi32(made[0], made[1]), _mm256_packs_epi32(made[2], made[3]));
    // Packing goes by halves of the vectors.
    let bytes = _mm256_permutevar8x32_epi32(words, _mm256_setr_epi32(0, 4, 1, 5, 2, 6, 3, 7));
    // SAFETY: 32 bytes.
    unsafe { _mm256_storeu_si256(to.as_mut_ptr().cast(), bytes) };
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
        line(&mut layer, 0, 16, 16, Rect { left: 0, right: 16, top: 0, bottom: 16 }, &[1.0, 0.0, 0.0, 1.0, thickness, 0.0, x, -y, 0.0, 0.0]);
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
                    line(&mut fast, 0, 60, 40, Rect { left, right, top, bottom }, &l);
                }
            }
            slow(&mut want, 60, 40, &l);
            #[cfg(target_arch = "x86_64")]
            if std::is_x86_feature_detected!("avx2") {
                let (mut a, mut b): (Vec<u8>, Vec<u8>) = ((0..60 * 4).map(|i| i as u8).collect(), (0..60 * 4).map(|i| i as u8).collect());
                let (nx, ny) = (dx / l[5], dy / l[5]);
                let reach = (l[4] + 1.0) * 0.5;
                let color = [l[0], l[1], l[2], if random(1.0) < 0.0 { 1.0 } else { l[3] }].map(|v: f32| v.clamp(0.0, 1.0));
                let row = Row { x0: l[6] + 30.0, py: random(30.0), nx, ny, length: l[5], reach, inner: if reach >= 1.0 { (reach - 1.0) * (reach - 1.0) } else { -1.0 }, color, solid: color.map(|v| (v * 255.0 + 0.5) as u8) };
                row.paint(&mut a, 3, 57);
                // SAFETY: looked for above.
                unsafe { row.paint_avx2(&mut b, 3, 57) };
                assert_eq!(a, b);
            }
            for (i, (a, b)) in fast.iter().zip(&want).enumerate() {
                assert!(a.abs_diff(*b) <= 1, "{l:?} at {i}: {a} {b}");
            }
        }
    }

    #[test]
    fn covered_lines_do_not_count() {
        let mut seed = 11u32;
        let mut random = |range: f32| {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            (seed >> 8) as f32 / 16777216.0 * range
        };
        let (width, height) = (203, 150);
        let (mut skipped, mut all) = (0, 0);
        for round in 0..24 {
            let mut log = Log::default();
            for run in 0..3 {
                let (first, count) = (run * 700, 700);
                for _ in 0..count {
                    let a = [1.0, 0.5, 0.5, 0.75, 0.1, 0.0][random(6.0) as usize];
                    let (dx, dy) = if random(1.0) < 0.7 { (0.0, 0.0) } else { (random(90.0) - 45.0, random(60.0) - 30.0) };
                    let near = if round % 4 == 3 { 0.6 } else { 1.2 };
                    let (x, y) = ((random(203.0) - 101.0) * near, (random(150.0) - 75.0) * near);
                    log.lines.extend([a * random(1.0), a * random(1.0), 0.0, a, 1.0 + random(60.0), (dx * dx + dy * dy).sqrt(), x, y, dx, dy]);
                }
                log.runs.push(Run { stamps: false, first, count });
            }
            let part = if round % 2 == 0 { Rect { left: 0, right: width, top: 0, bottom: height } } else { Rect { left: 32, right: 160, top: 64, bottom: height } };
            let first = round % 3;
            let was: Vec<u8> = (0..width * height * 4).map(|_| random(255.9) as u8).collect();
            let (mut want, mut got) = (was.clone(), was.clone());
            let Some(cover) = Cover::new(&log, first, part, width, height) else { continue };
            for (number, l) in log.lines[first * 700 * LINE..].chunks_exact(LINE).enumerate() {
                line(&mut want, 0, width, height, part, l);
                all += 1;
                if number < cover.first {
                    skipped += 1;
                } else if let Some(open) = cover.open(number, l, (0, height), width, height) {
                    line(&mut got, 0, width, height, open, l);
                } else {
                    skipped += 1;
                }
            }
            let mut threads = was;
            assert!(lines(&mut threads, &log, first, part, width, height));
            for (i, (a, b)) in threads.iter().zip(&want).enumerate() {
                assert!(a.abs_diff(*b) <= 1, "round {round} by pixels at {i}: {a} {b}");
            }
            for (i, (a, b)) in got.iter().zip(&want).enumerate() {
                assert!(a.abs_diff(*b) <= 1, "round {round} at {i}: {a} {b}");
            }
        }
        assert!(skipped * 2 > all, "{skipped} of {all}");
    }

    /// Spirals from the middle outwards, half transparent, again and again.
    #[test]
    #[ignore = "measures"]
    fn time_of_spirals() {
        let (width, height) = (640, 480);
        let mut log = Log::default();
        for _ in 0..1200 {
            let (mut x, mut y, mut turn) = (0.0f32, 0.0f32, 0.0f32);
            for i in 0..179 {
                let (dx, dy) = ((i as f32).powf(1.4) * 0.14 * turn.sin(), (i as f32).powf(1.4) * 0.14 * turn.cos());
                log.lines.extend([0.5, i as f32 / 400.0, 0.0, 0.5, 33.0, 0.0, x, y, 0.0, 0.0]);
                log.lines.extend([0.5, i as f32 / 400.0, 0.0, 0.5, 33.0, (dx * dx + dy * dy).sqrt(), x, y, dx, dy]);
                (x, y, turn) = (x + dx, y + dy, turn + 0.9);
            }
        }
        let count = log.lines.len() / LINE;
        log.runs.push(Run { stamps: false, first: 0, count });
        let part = Rect { left: 0, right: width, top: 0, bottom: height };
        let mut layer = vec![0; width * height * 4];
        let start = std::time::Instant::now();
        assert!(lines(&mut layer, &log, 0, part, width, height));
        println!("{count} lines of spirals: {:?}", start.elapsed());
        let start = std::time::Instant::now();
        let mut all = vec![0; width * height * 4];
        log.lines.chunks_exact(LINE).for_each(|l| line(&mut all, 0, width, height, part, l));
        println!("all of them on one thread: {:?}", start.elapsed());
        assert!(layer.iter().zip(&all).all(|(a, b)| a.abs_diff(*b) <= 1));
    }

    /// Dots and short lines on a grid with gaps, again and again, as an emulator's screen draws them.
    #[test]
    #[ignore = "measures"]
    fn time_of_covered_lines() {
        let (width, height) = (640, 480);
        for gaps in [false, true] {
            let mut log = Log::default();
            for n in 0..430_000 {
                let (x, y) = if gaps { ((n % 14) as f32 * 48.0 + (n / 14 % 2) as f32 * 24.0, (n / 14 % 21) as f32 * 24.0) } else { ((n % 256) as f32 * 2.0 + 64.0, (n / 256 % 240) as f32 * 2.0) };
                let dx = if n % 9 < 5 { 0.0 } else { (1 << (n % 9 - 4)) as f32 * 0.7 };
                log.lines.extend([0.5, (n % 7) as f32 / 14.0, 0.0, 0.5, 33.333332, dx, x - 320.0, y - 240.0, dx, 0.0]);
            }
            log.runs.push(Run { stamps: false, first: 0, count: 430_000 });
            let part = Rect { left: 0, right: width, top: 0, bottom: height };
            let start = std::time::Instant::now();
            let mut layer = vec![0; width * height * 4];
            assert!(lines(&mut layer, &log, 0, part, width, height));
            println!("gaps {gaps}: {:?}", start.elapsed());
            let start = std::time::Instant::now();
            let mut all = vec![0; width * height * 4];
            log.lines.chunks_exact(LINE).for_each(|l| line(&mut all, 0, width, height, part, l));
            println!("all of them on one thread: {:?}", start.elapsed());
            assert!(layer.iter().zip(&all).all(|(a, b)| a.abs_diff(*b) <= 1));
        }
    }
}
