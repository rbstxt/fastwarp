//! The pen layer. Commands are only noted; they are painted when a question needs the layer, because most
//! projects that draw with the pen never look at it. A log that gets too long is painted beside the scripts (painter.rs).
//!
//! Lines follow the line mode of scratch-render's shaders/sprite.vert and sprite.frag (MPL-2.0).

use super::costume::Picture;
use super::effects::{shader_color, shader_point};
use super::math::Affine;
use crate::render::Bounds;
use rayon::prelude::*;
use std::borrow::Cow;
use std::sync::atomic::{AtomicBool, Ordering::Relaxed};

/// Floats per line and stamp in the command buffer (engine/docs/architecture.md).
pub const LINE: usize = 10;
pub const STAMP: usize = 16;

/// Commands kept at most between two wipes, in floats. A project that never wipes gets them painted then. Twice as much
/// is there while another log is being painted.
const MOST_KEPT: usize = 2 << 20;
/// Each full log makes room for a longer one, up to this. Where lines cover each other, a longer one takes no longer to
/// paint, and a project that fills them again and again has its last ones painted, not all.
const MOST_AFTER_ALL: usize = 8 << 20;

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
    /// The layer is where an earlier log is painted.
    pub away: bool,
    /// So long may the log get.
    pub most: usize,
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
        Pen { width: width.round().max(1.0) as usize, height: height.round().max(1.0) as usize, layer: Vec::new(), tiles: Vec::new(), log: Log::default(), bins: Bins::default(), looked: 0, empty: true, revision: 0, away: false, most: MOST_KEPT }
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
            self.away = false;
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
        !new.wipe && log.lines.len() + log.stamps.len() > self.most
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
        if self.log.lines.len() + self.log.stamps.len() > self.most {
            self.log = Log::default();
            self.clear();
        }
    }

    /// Forgets the commands, which the whole layer has to show.
    pub fn clear(&mut self) {
        let log = &mut self.log;
        (log.runs.clear(), log.lines.clear(), log.stamps.clear());
        log.wiped = false;
        self.tiles.fill(0);
        self.forget_bins();
    }

    /// Goes on where this one ends, with buffers for its log, while the layer is with this one.
    pub fn next(&self, log: Log) -> Pen { Pen { width: self.width, height: self.height, layer: Vec::new(), tiles: Vec::new(), log, bins: Bins::default(), looked: 0, empty: self.empty, revision: self.revision, away: true, most: (self.most * 2).min(MOST_AFTER_ALL.max(self.most)) } }

    /// The layer comes back from one that has cleared its log.
    pub fn take_layer(&mut self, from: Pen) { (self.layer, self.tiles) = (from.layer, from.tiles) }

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

    /// Paints squares from `squares` whose commands are all lines, on several threads if they are many, and leaves the others.
    pub fn paint_lines(&mut self, squares: &mut Vec<(Rect, usize, usize)>) {
            let (width, height, lines, lists) = (self.width, self.height, &self.log.lines[..], &self.bins.lists);
        let mut rows: Vec<Vec<(Rect, &[(u32, u32)])>> = vec![Vec::new(); height.div_ceil(TILE)];
        let stamps = !self.log.stamps.is_empty();
        squares.retain(|&(square, at, from)| {
            let commands = &lists[at][from..];
            let other = stamps && commands.iter().any(|c| c.1 & 1 != 0);
            if !other {
                rows[square.top / TILE].push((square, commands));
            }
            other
        });
        let count: usize = rows.iter().flatten().map(|square| square.1.len()).sum();
        let paint = |(band, squares): (&mut [u8], Vec<(Rect, &[(u32, u32)])>)| for (square, commands) in squares {
            if !last_lines(band, lines, commands, square, width, height) {
                commands.iter().for_each(|c| line(band, square.top, width, height, square, &lines[c.1 as usize / 2 * LINE..][..LINE]));
            }
        };
        let bands = TILE * width * 4;
        if count > 1 << 13 && rows.len() > 1 {
            self.layer.par_chunks_mut(bands).zip(rows).for_each(paint);
        } else {
            self.layer.chunks_mut(bands).zip(rows).for_each(paint);
        }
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

/// Which rows of a square a line has to be painted in: a bit for each. The line is counted from the first that was looked at.
struct Piece {
    line: u32,
    rows: u32,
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

    /// Where in a row a slanted line can be, a little too much, within `left` and `right`.
    #[inline(always)]
    fn within(&self, y: f32, left: f32, right: f32) -> (f32, f32) {
        let (py, reach) = (y - self.y0, self.reach + 1.0);
        let (a, b) = ((-reach - py * self.nx) / -self.ny, (reach - py * self.nx) / -self.ny);
        let (c, d) = ((-reach - py * self.ny) / self.nx, (self.length + reach - py * self.ny) / self.nx);
        (left.max(a.min(b) + self.x0).max(c.min(d) + self.x0), right.min(a.max(b) + self.x0).min(c.max(d) + self.x0))
    }
}

/// How far two different pictures below may be apart, in eight pixels of a row.
type Apart = [f32; BLOCK];

/// Bits from one up to before another.
#[inline(always)]
fn bits(from: usize, to: usize) -> u64 { (u64::MAX >> (64 - to)) & (u64::MAX << from) }

/// `Square`s are wider than high, as most pictures are painted row by row.
const WIDE: usize = 64;

/// What `Cover` does, for each pixel of a square of a layer that has only lines: what of them can still be seen.
///
/// Thick lines on a grid leave gaps, and the blocks around those never count as covered, though all but a few pixels
/// there are. Here only the pixels that are left are looked at, line after line from the newest on.
struct Square {
    part: Rect,
    /// The rows with pixels that are left, and which those are.
    rows: u32,
    open: [u64; TILE],
    apart: [[Apart; WIDE / BLOCK]; TILE],
    /// All of `apart` is 1.
    fresh: bool,
    /// The newest first.
    pieces: Vec<Piece>,
}

impl Square {
    fn new(part: Rect) -> Square {
        Square { part, rows: bits(0, part.bottom - part.top) as u32, open: [bits(0, part.right - part.left); TILE], apart: [[[1.0; BLOCK]; WIDE / BLOCK]; TILE], fresh: true, pieces: Vec::new() }
    }

    /// Looks at the lines with these numbers, the last one first. `eight`: takes eight pixels of a row, tells which of them
    /// the line touches and which cannot be seen below it, and how far they may be apart there.
    #[inline(always)]
    fn look(&mut self, lines: &[f32], numbers: &[u32], width: usize, height: usize, eight: impl Fn(&Shape, f32, f32, &mut Apart) -> (u32, u32)) {
        for &number in numbers.iter().rev() {
            if self.rows == 0 {
                return;
            }
            let Some(shape) = Shape::new(&lines[number as usize * LINE..][..LINE], self.part, width, height) else { continue };
            let (x1, y1, reach) = (shape.x0 + shape.nx * shape.length, shape.y0 + shape.ny * shape.length, shape.reach + 0.1);
            let (left, right) = ((shape.x0.min(x1) - reach).max(0.0), (shape.x0.max(x1) + reach).min(WIDE as f32 - 1.0));
            let (top, bottom) = ((shape.y0.min(y1) - reach).max(0.0), (shape.y0.max(y1) + reach).min(TILE as f32 - 1.0));
            if !(left <= right && top <= bottom) {
                continue;
            }
            let slanted = right - left > BLOCK as f32 && shape.nx.abs() > 1e-3 && shape.ny.abs() > 1e-3;
            // Pictures that are one apart stay so below less than a half.
            let faint = self.fresh && shape.alpha < 0.5;
            let mut rest = self.rows & bits(top as usize, bottom as usize + 1) as u32;
            let mut touched = 0;
            while rest != 0 {
                let y = rest.trailing_zeros() as usize;
                rest &= rest - 1;
                let (from, to) = if slanted { shape.within(y as f32, left, right) } else { (left, right) };
                if from > to {
                    continue;
                }
                let mut wanted = self.open[y] & bits(from as usize, to as usize + 1);
                if faint {
                    touched |= ((wanted != 0) as u32) << y;
                    continue;
                }
                while wanted != 0 {
                    let i = wanted.trailing_zeros() as usize / BLOCK;
                    let (hit, closed) = eight(&shape, (i * BLOCK) as f32, y as f32, &mut self.apart[y][i]);
                    touched |= (((hit as u64) << (i * BLOCK) & wanted != 0) as u32) << y;
                    wanted &= !(0xFF << (i * BLOCK));
                    self.open[y] &= !((closed as u64) << (i * BLOCK));
                }
                self.rows &= !(((self.open[y] == 0) as u32) << y);
            }
            if touched != 0 {
                self.fresh &= faint;
                self.pieces.push(Piece { line: number, rows: touched });
            }
        }
    }

    /// With what the processor has.
    fn look_wide(&mut self, lines: &[f32], numbers: &[u32], width: usize, height: usize) {
        #[cfg(target_arch = "x86_64")]
        if std::is_x86_feature_detected!("avx2") {
            // SAFETY: the processor has it.
            return unsafe { self.look_avx2(lines, numbers, width, height) };
        }
        self.look_slow(lines, numbers, width, height);
    }

    fn look_slow(&mut self, lines: &[f32], numbers: &[u32], width: usize, height: usize) {
        self.look(lines, numbers, width, height, |shape, x, y, apart| {
            // A little more counts as reached, and a little less as covered.
            let far = (shape.reach + 0.01) * (shape.reach + 0.01);
            let (mut hit, mut closed) = (0, 0);
            for (i, apart) in apart.iter_mut().enumerate() {
                let distance = shape.distance(x + i as f32, y);
                if distance < far {
                    let cover = (shape.reach - 0.01 - distance.sqrt()).clamp(0.0, 1.0);
                    *apart = (*apart / (1.0 - shape.alpha * cover)).floor();
                    hit |= 1 << i;
                    closed |= ((*apart >= 255.0) as u32) << i;
                }
            }
            (hit, closed)
        });
    }

    #[cfg(target_arch = "x86_64")]
    #[target_feature(enable = "avx2")]
    fn look_avx2(&mut self, lines: &[f32], numbers: &[u32], width: usize, height: usize) {
        use std::arch::x86_64::*;
        #[target_feature(enable = "avx2")]
        #[inline]
        fn eight(shape: &Shape, x: f32, y: f32, apart: &mut Apart) -> (u32, u32) {
            let (all, zero, one) = (_mm256_set1_ps, _mm256_setzero_ps(), _mm256_set1_ps(1.0));
            let py = y - shape.y0;
            let px = _mm256_add_ps(all(x - shape.x0), _mm256_setr_ps(0.0, 1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0));
            let along = _mm256_add_ps(_mm256_mul_ps(px, all(shape.nx)), all(py * shape.ny));
            let off = _mm256_sub_ps(along, _mm256_min_ps(_mm256_max_ps(along, zero), all(shape.length)));
            let across = _mm256_sub_ps(all(py * shape.nx), _mm256_mul_ps(px, all(shape.ny)));
            let distance = _mm256_add_ps(_mm256_mul_ps(off, off), _mm256_mul_ps(across, across));
            let far = (shape.reach + 0.01) * (shape.reach + 0.01);
            let hit = _mm256_cmp_ps::<_CMP_LT_OQ>(distance, all(far));
            let hits = _mm256_movemask_ps(hit) as u32;
            if hits == 0 {
                return (0, 0);
            }
            // SAFETY: eight floats.
            let was = unsafe { _mm256_loadu_ps(apart.as_ptr()) };
            let cover = _mm256_min_ps(_mm256_max_ps(_mm256_sub_ps(all(shape.reach - 0.01), _mm256_sqrt_ps(distance)), zero), one);
            let wider = _mm256_floor_ps(_mm256_div_ps(was, _mm256_sub_ps(one, _mm256_mul_ps(all(shape.alpha), cover))));
            let now = _mm256_blendv_ps(was, wider, hit);
            // SAFETY: eight floats.
            unsafe { _mm256_storeu_ps(apart.as_mut_ptr(), now) };
            (hits, _mm256_movemask_ps(_mm256_cmp_ps::<_CMP_GE_OQ>(now, all(255.0))) as u32)
        }
        self.look(lines, numbers, width, height, |shape, x, y, apart| eight(shape, x, y, apart));
    }

    /// Paints what was found, the oldest first. `band` has the rows of the square.
    fn paint(&self, band: &mut [u8], lines: &[f32], width: usize, height: usize) {
        for piece in self.pieces.iter().rev() {
            let Some(mut brush) = Brush::new(&lines[piece.line as usize * LINE..][..LINE], self.part, width, height) else { continue };
            let mut rest = piece.rows;
            while rest != 0 {
                let y = rest.trailing_zeros() as usize;
                rest &= rest - 1;
                brush.paint(&mut band[y * width * 4..][..width * 4], self.part.top + y);
            }
        }
    }
}

/// Which of some lines reach which squares of a part of the layer.
struct Sorted {
    /// Where the numbers for each square begin, row by row.
    starts: Vec<u32>,
    numbers: Vec<u32>,
}

impl Sorted {
    fn new(lines: &[f32], from: usize, to: usize, part: Rect, width: usize, height: usize) -> Sorted {
        let (columns, rows) = ((part.right - part.left).div_ceil(WIDE), (part.bottom - part.top).div_ceil(TILE));
        let boxes: Vec<[u16; 4]> = lines[from * LINE..to * LINE].par_chunks_exact(LINE).with_min_len(1 << 12).map(|l| {
            let Some(r) = reached(l, width, height) else { return [0; 4] };
            let (left, right, top, bottom) = (r.left.max(part.left), r.right.min(part.right), r.top.max(part.top), r.bottom.min(part.bottom));
            if left >= right || top >= bottom {
                return [0; 4];
            }
            [(left - part.left) / WIDE, (right - part.left).div_ceil(WIDE), (top - part.top) / TILE, (bottom - part.top).div_ceil(TILE)].map(|v| v as u16)
        }).collect();
        let mut starts = vec![0u32; columns * rows + 1];
        for of in &boxes {
            for y in of[2] as usize..of[3] as usize {
                starts[y * columns + of[0] as usize..y * columns + of[1] as usize].iter_mut().for_each(|count| *count += 1);
            }
        }
        // Each becomes the end of its square, and by filling them from the back the beginning.
        let mut sum = 0;
        for start in &mut starts {
            sum += *start;
            *start = sum;
        }
        let mut numbers = vec![0; sum as usize];
        for (i, of) in boxes.iter().enumerate().rev() {
            for y in of[2] as usize..of[3] as usize {
                for start in &mut starts[y * columns + of[0] as usize..y * columns + of[1] as usize] {
                    *start -= 1;
                    numbers[*start as usize] = (from + i) as u32;
                }
            }
        }
        Sorted { starts, numbers }
    }

    fn of(&self, square: usize) -> &[u32] { &self.numbers[self.starts[square] as usize..self.starts[square + 1] as usize] }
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
/// Once `void` is set nobody wants it any more.
pub fn lines(layer: &mut [u8], log: &Log, first: usize, part: Rect, width: usize, height: usize, void: &AtomicBool) -> bool {
    /// Lines that are sorted at first, from the newest on, as they may cover everything.
    const SOME: usize = 1 << 11;
    /// Too many pieces to be worth it. They take 8 MB. Tests shall come across that too.
    const MOST: usize = if cfg!(test) { 1 << 12 } else { 1 << 20 };
    // How many to sort next after `count`, so that it takes little memory where each reaches many squares.
    let more = |count: usize, sorted: &Sorted| (count * 2).min((count * (MOST / 2)).checked_div(sorted.numbers.len()).unwrap_or(usize::MAX)).max(64);
    if !deep(log, first, part, width, height) {
        return false;
    }
    let runs = &log.runs[first..];
    let end = |run: &Run| run.first + run.count;
    let lines: Cow<'_, [f32]> = if runs.windows(2).all(|two| end(&two[0]) == two[1].first) {
        log.lines[runs[0].first * LINE..end(&runs[runs.len() - 1]) * LINE].into()
    } else {
        runs.iter().flat_map(|run| &log.lines[run.first * LINE..end(run) * LINE]).copied().collect()
    };
    let columns = (part.right - part.left).div_ceil(WIDE);
    let mut bands: Vec<(usize, &mut [u8], Vec<Square>)> = layer[part.top * width * 4..part.bottom * width * 4].chunks_mut(TILE * width * 4).enumerate().map(|(i, rows)| {
        let top = part.top + i * TILE;
        let squares = (part.left..part.right).step_by(WIDE).map(|left| Square::new(Rect { left, right: (left + WIDE).min(part.right), top, bottom: (top + TILE).min(part.bottom) }));
        (i * columns, rows, squares.collect())
    }).collect();
    let (mut left, mut count, mut pieces) = (lines.len() / LINE, SOME, 0);
    while left > 0 && pieces <= MOST && !void.load(Relaxed) && bands.iter().any(|band| band.2.iter().any(|square| square.rows != 0)) {
        let sorted = Sorted::new(&lines, left.saturating_sub(count), left, part, width, height);
        (left, count) = (left.saturating_sub(count), more(count, &sorted));
        bands.par_iter_mut().for_each(|(at, _, squares)| for (i, square) in squares.iter_mut().enumerate() {
            square.look_wide(&lines, sorted.of(*at + i), width, height);
        });
        pieces = bands.iter().flat_map(|band| &band.2).map(|square| square.pieces.len()).sum();
    }
    // Where something can still be seen below them, the lines that nobody has looked at are painted as a whole.
    let (mut from, mut count) = (0, SOME);
    while from < left && !void.load(Relaxed) && bands.iter().any(|band| band.2.iter().any(|square| square.rows != 0)) {
        let sorted = Sorted::new(&lines, from, (from + count).min(left), part, width, height);
        let taken = from..(from + count).min(left);
        (from, count) = (from + count, more(count, &sorted));
        if sorted.numbers.len() > taken.len() * columns {
            // Large ones go quicker in one piece.
            bands.par_iter_mut().for_each(|(_, rows, squares)| {
                let part = Rect { left: part.left, right: part.right, ..squares[0].part };
                lines[taken.start * LINE..taken.end * LINE].chunks_exact(LINE).for_each(|l| line(rows, part.top, width, height, part, l));
            });
            continue;
        }
        bands.par_iter_mut().for_each(|(at, rows, squares)| for (i, square) in squares.iter().enumerate().filter(|(_, square)| square.rows != 0) {
            sorted.of(*at + i).iter().for_each(|number| line(rows, square.part.top, width, height, square.part, &lines[*number as usize * LINE..][..LINE]));
        });
    }
    bands.par_iter_mut().for_each(|(_, rows, squares)| for square in squares {
        if !void.load(Relaxed) {
            square.paint(rows, &lines, width, height);
        }
    });
    true
}

/// Paints the commands of a square if they are many lines of which only the last can be seen. What comes out is what all
/// of them give. `band` begins with the first row of the square.
fn last_lines(band: &mut [u8], lines: &[f32], commands: &[(u32, u32)], part: Rect, width: usize, height: usize) -> bool {
    const MANY: usize = 200;
    if commands.len() < MANY {
        return false;
    }
    let numbers: Vec<u32> = commands.iter().map(|c| c.1 / 2).collect();
    let mut square = Square::new(part);
    let mut from = numbers.len();
    while square.rows != 0 {
        // So many that it is no use.
        if (numbers.len() - from) * 3 > numbers.len() {
            return false;
        }
        let end = from;
        from = end.saturating_sub(MANY / 4);
        square.look_wide(lines, &numbers[from..end], width, height);
    }
    // Colors only come nearer to each other, so where black and white end the same, all would.
    let band = &mut band[..(part.bottom - part.top) * width * 4];
    let [was, black, white] = [None, Some(0), Some(255)].map(|color| {
        if let Some(color) = color {
            band.chunks_exact_mut(width * 4).for_each(|row| row[part.left * 4..part.right * 4].fill(color));
            numbers[from..].iter().for_each(|number| line(band, part.top, width, height, part, &lines[*number as usize * LINE..][..LINE]));
        }
        band.chunks_exact(width * 4).flat_map(|row| &row[part.left * 4..part.right * 4]).copied().collect::<Vec<u8>>()
    });
    if black != white {
        band.chunks_exact_mut(width * 4).zip(was.chunks_exact((part.right - part.left) * 4)).for_each(|(row, was)| row[part.left * 4..part.right * 4].copy_from_slice(was));
    }
    black == white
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
    let Some(mut brush) = Brush::new(l, part, width, height) else { return };
    let (y1, reach) = (brush.y0 + brush.row.ny * brush.row.length, brush.row.reach);
    let first = (brush.y0.min(y1) - reach).ceil().max(part.top as f32);
    let last = (brush.y0.max(y1) + reach).floor().min(part.bottom as f32 - 1.0);
    if first > last {
        return;
    }
    for y in first as usize..=last as usize {
        brush.paint(&mut layer[(y - base) * width * 4..][..width * 4], y);
    }
}

/// Draws the rows of a line in a part of the layer.
struct Brush {
    row: Row,
    y0: f32,
    /// One divided by the slopes, and the first and last column.
    side: f32,
    ahead: f32,
    near: f32,
    far: f32,
    #[cfg(target_arch = "x86_64")]
    wide: bool,
}

impl Brush {
    /// Nothing for a line that cannot be seen there.
    #[inline(always)]
    fn new(l: &[f32], part: Rect, width: usize, height: usize) -> Option<Brush> {
        let (row, y0) = Row::new(l, width, height)?;
        let (x1, near, far) = (row.x0 + row.nx * row.length, part.left as f32, part.right as f32 - 1.0);
        if row.x0.min(x1) - row.reach > far || row.x0.max(x1) + row.reach < near {
            return None;
        }
        #[cfg(target_arch = "x86_64")]
        let wide = width >= 8 && std::is_x86_feature_detected!("avx2");
        Some(Brush { side: 1.0 / -row.ny, ahead: 1.0 / row.nx, row, y0, near, far, #[cfg(target_arch = "x86_64")] wide })
    }

    /// `pixels` are those of the row `y` of the layer.
    #[inline(always)]
    fn paint(&mut self, pixels: &mut [u8], y: usize) {
        let Row { x0, nx, ny, length, reach, .. } = self.row;
        // The part of the row in the rectangle around the line: not too far to the side, nor past the ends.
        let py = y as f32 - self.y0;
        let (mut left, mut right) = (f32::NEG_INFINITY, f32::INFINITY);
        for (slope, inverse, low, high) in [(-ny, self.side, -reach - py * nx, reach - py * nx), (nx, self.ahead, -reach - py * ny, length + reach - py * ny)] {
            if slope.abs() > 1e-3 {
                let (a, b) = (low * inverse, high * inverse);
                left = left.max(a.min(b));
                right = right.min(a.max(b));
            }
        }
        let (from, to) = ((left + x0 - 1.0).max(self.near), (right + x0 + 1.0).min(self.far));
        if from > to {
            return;
        }
        let (from, to) = (from as usize, to as usize + 1);
        self.row.py = py;
        #[cfg(target_arch = "x86_64")]
        if self.wide {
            // SAFETY: the processor has it.
            return unsafe { self.row.paint_avx2(pixels, from, to) };
        }
        self.row.paint(pixels, from, to);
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
    #[cfg(target_arch = "x86_64")]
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
    #[cfg(target_arch = "x86_64")]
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
        let some = _mm256_movemask_ps(near);
        if some == 0 {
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
        // Thin lines have only a few pixels in a row.
        let (low, high) = to.split_at_mut(16);
        if some & 0x0F != 0 {
            blend_four(low.try_into().unwrap(), _mm256_castps256_ps128(cover), self.color);
        }
        if some & 0xF0 != 0 {
            blend_four(high.try_into().unwrap(), _mm256_extractf128_ps::<1>(cover), self.color);
        }
    }
}

/// Four pixels covered so much by a color.
#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2")]
#[inline]
fn blend_four(to: &mut [u8; 16], cover: std::arch::x86_64::__m128, [r, g, b, a]: [f32; 4]) {
    use std::arch::x86_64::*;
    let (all, zero, one) = (_mm256_set1_ps, _mm256_setzero_ps(), _mm256_set1_ps(1.0));
    // Two pixels at a time, a number for each channel; nothing changes where the line does not cover anything.
    let (color, alpha, cover) = (_mm256_setr_ps(r, g, b, a, r, g, b, a), all(a), _mm256_castps128_ps256(cover));
    // SAFETY: 16 bytes.
    let was = unsafe { _mm_loadu_si128(to.as_ptr().cast()) };
    let two = |was: __m128i, which: __m256i| {
        let cover = _mm256_permutevar8x32_ps(cover, which);
        let over = _mm256_mul_ps(_mm256_mul_ps(color, cover), all(255.0));
        let under = _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(was)), _mm256_sub_ps(one, _mm256_mul_ps(alpha, cover)));
        let sum = _mm256_add_ps(_mm256_add_ps(over, under), all(0.5));
        _mm256_cvttps_epi32(_mm256_min_ps(_mm256_max_ps(sum, zero), all(255.0)))
    };
    let first = two(was, _mm256_setr_epi32(0, 0, 0, 0, 1, 1, 1, 1));
    let second = two(_mm_unpackhi_epi64(was, was), _mm256_setr_epi32(2, 2, 2, 2, 3, 3, 3, 3));
    // Packing goes by halves of the vectors.
    let words = _mm256_permute4x64_epi64::<0b11_01_10_00>(_mm256_packs_epi32(first, second));
    let bytes = _mm_packus_epi16(_mm256_castsi256_si128(words), _mm256_extracti128_si256::<1>(words));
    // SAFETY: 16 bytes.
    unsafe { _mm_storeu_si128(to.as_mut_ptr().cast(), bytes) };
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
            assert!(lines(&mut threads, &log, first, part, width, height, &Default::default()));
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
        assert!(lines(&mut layer, &log, 0, part, width, height, &Default::default()));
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
            assert!(lines(&mut layer, &log, 0, part, width, height, &Default::default()));
            println!("gaps {gaps}: {:?}", start.elapsed());
            let start = std::time::Instant::now();
            let mut all = vec![0; width * height * 4];
            log.lines.chunks_exact(LINE).for_each(|l| line(&mut all, 0, width, height, part, l));
            println!("all of them on one thread: {:?}", start.elapsed());
            assert!(layer.iter().zip(&all).all(|(a, b)| a.abs_diff(*b) <= 1));
        }
    }
}
