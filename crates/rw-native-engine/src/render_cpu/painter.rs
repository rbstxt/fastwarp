//! Paints pen commands on the pen layer, and full logs of them on other threads while the scripts go on.
//!
//! A log that is full goes to those threads together with the layer, and the scripts fill another one. They wait only
//! where that is full too before the layer is back, and where a question needs the layer. So each command is painted
//! after the same ones as without other threads, on the same layer.

use super::effects::GHOST;
use super::math::{clamp, snap};
use super::pen::{self, Pen, Rect};
use super::{Costumes, Look, State, stamp_look};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering::Relaxed};
use std::sync::mpsc::{Receiver, channel};
use std::time::Instant;

/// The stage: its size, and whether sprites keep the fractions of their positions ("high quality pen").
#[derive(Clone, Copy)]
pub struct Stage {
    pub width: f64,
    pub height: f64,
    pub exact: bool,
}

/// Makes a part of the pen layer show all commands. Once `void` is set nobody wants it any more.
pub fn paint(pen: &mut Pen, costumes: &mut Costumes, stage: Stage, asked: Rect, void: &AtomicBool) {
    let (width, height) = (pen.width, pen.height);
    let mut squares = Vec::new();
    for (first, part) in pen.begin(asked) {
        if pen.by_square(first, part) {
            pen.fill_bins(|stamp| {
                let look = stamp_look(stamp);
                let costume = costumes.get(look.costume)?;
                let b = snap(clamp(State::new(look, costume, stage.exact).aabb, stage.width / 2.0, stage.height / 2.0));
                // The clip is in Scratch units from the middle; one more pixel on each side for the rounding.
                let (left, right) = (b.left + stage.width / 2.0 - 1.0, b.right + stage.width / 2.0 + 1.0);
                let (top, bottom) = (stage.height / 2.0 - b.top - 1.0, stage.height / 2.0 - b.bottom + 1.0);
                (b.right > b.left && b.top > b.bottom).then(|| Rect {
                    left: left.max(0.0) as usize,
                    right: (right as usize).min(width),
                    top: top.max(0.0) as usize,
                    bottom: (bottom as usize).min(height),
                })
            });
            squares.extend(pen.squares(first, part));
            continue;
        }
        let commands: usize = pen.log.runs[first..].iter().map(|run| run.count).sum();
        let large = part.large() && commands >= 256;
        let mut cover = None;
        if large && pen.log.runs[first..].iter().all(|run| !run.stamps) {
            if pen::lines(&mut pen.layer, &pen.log, first, part, width, height, void) {
                continue;
            }
        } else if large {
            cover = pen::Cover::new(&pen.log, first, part, width, height);
        }
        let mut number = 0;
        for i in first..pen.log.runs.len() {
            let run = pen.log.runs[i];
            for k in cover.as_ref().map_or(0, |cover| cover.first).saturating_sub(number).min(run.count)..run.count {
                if k % 64 == 0 && void.load(Relaxed) {
                    return;
                }
                let at = run.first + k;
                if run.stamps {
                    one(pen, costumes, stage, pen::Command::Stamp(at), part);
                    continue;
                }
                let open = cover.as_ref().map_or(Some(part), |cover| cover.open(number + k, &pen.log.lines[at * pen::LINE..][..pen::LINE], (0, height), width, height));
                if let Some(open) = open {
                    one(pen, costumes, stage, pen::Command::Line(at), open);
                }
            }
            number += run.count;
        }
    }
    if !squares.is_empty() && !void.load(Relaxed) {
        pen.paint_lines(&mut squares);
    }
    for (square, at, from) in squares {
        let mut i = from;
        while let Some(command) = pen.command(at, i) && !void.load(Relaxed) {
            one(pen, costumes, stage, command, square);
            i += 1;
        }
    }
}

#[inline(always)]
pub fn one(pen: &mut Pen, costumes: &mut Costumes, stage: Stage, command: pen::Command, part: Rect) {
    match command {
        pen::Command::Line(at) => pen::line(&mut pen.layer, 0, pen.width, pen.height, part, &pen.log.lines[at * pen::LINE..][..pen::LINE]),
        pen::Command::Stamp(at) => {
            let look = stamp_look(&pen.log.stamps[at * pen::STAMP..][..pen::STAMP]);
            sprite(&mut pen.layer, (pen.width, pen.height), costumes, stage, look, part);
        }
    }
}

/// Draws a sprite as it looks on a stage of its own size.
pub fn sprite(layer: &mut [u8], (width, height): (usize, usize), costumes: &mut Costumes, stage: Stage, look: Look, part: Rect) {
    let Some(costume) = costumes.get(look.costume) else { return };
    let Some(scale) = costume.scale_for(look.size) else { return };
    let (state, size) = (State::new(look, costume, stage.exact), costume.size);
    if state.mask & GHOST != 0 && state.fx[6] == 0.0 {
        return;
    }
    let clip = snap(clamp(state.aabb, stage.width / 2.0, stage.height / 2.0));
    if !(clip.right > clip.left && clip.top > clip.bottom) {
        return;
    }
    let Some(picture) = costumes.picture(look.costume, scale, true) else { return };
    let paint = pen::Paint { affine: &state.affine, picture: &picture, size, fx: &state.fx, mask: state.mask, nearest: state.nearest, clip, part };
    pen::sprite(layer, width, height, &paint);
}

/// The threads for full logs, which are not there before the first one is.
#[derive(Default)]
pub struct Painter {
    threads: Threads,
    job: Option<Job>,
    /// The costumes as they know them, for stamps: with a cache of its own.
    costumes: Option<Costumes>,
    outdated: bool,
    /// The buffers of a log that is painted.
    spare: pen::Log,
}

#[derive(Default)]
enum Threads {
    #[default]
    NotYet,
    None,
    Some(rayon::ThreadPool),
}

type Painted = (Pen, Option<Costumes>);

struct Job {
    /// Brings back the layer with nothing left to paint, and the costumes.
    done: Receiver<Painted>,
    /// It has come back already.
    painted: Option<Painted>,
    void: Arc<AtomicBool>,
}

impl Painter {
    /// As where there is only one processor.
    #[cfg(test)]
    pub fn stay_alone(&mut self) { self.threads = Threads::None }

    /// Another costume has got a number that was in use.
    pub fn forget_costumes(&mut self) { self.outdated = true }

    fn pool(&mut self) -> Option<&rayon::ThreadPool> {
        if let Threads::NotYet = self.threads {
            // One processor is left to the scripts.
            let threads = std::thread::available_parallelism().map_or(1, |n| n.get()).min(9) - 1;
            // Drawings on stamps can be deep. A failure is told where the layer is waited for.
            let pool = (threads > 0).then(|| rayon::ThreadPoolBuilder::new().num_threads(threads).stack_size(16 << 20).panic_handler(|_| {}).build());
            self.threads = match pool { Some(Ok(pool)) => Threads::Some(pool), _ => Threads::None };
        }
        if let Threads::Some(pool) = &self.threads { Some(pool) } else { None }
    }

    /// Waits for the log that is being painted, if there is one.
    fn wait(&mut self) -> Option<Pen> {
        let job = self.job.take()?;
        let begun = std::time::Instant::now();
        let (mut pen, costumes) = job.painted.map_or_else(|| job.done.recv(), Ok).expect("the pen layer could not be painted");
        if begun.elapsed().as_millis() >= 1 { eprintln!("WAIT pen {:?} ms", begun.elapsed().as_millis()); }
        self.costumes = costumes;
        self.spare = std::mem::take(&mut pen.log);
        Some(pen)
    }

    /// Waits for the log that is being painted, but not longer than this.
    pub fn rest(&mut self, until: Instant) {
        if let Some(job) = &mut self.job && job.painted.is_none() {
            job.painted = job.done.recv_timeout(until.saturating_duration_since(Instant::now())).ok();
        }
    }

    /// Has the layer of `pen` again, which may have gone along with a log.
    pub fn fetch(&mut self, pen: &mut Pen) {
        if std::mem::take(&mut pen.away) && let Some(done) = self.wait() {
            pen.take_layer(done);
        }
    }

    /// Nobody will look at what is being painted: the pen has wiped the stage.
    pub fn give_up(&mut self) {
        if let Some(job) = &self.job {
            job.void.store(true, Relaxed);
        }
    }

    /// Paints a full log and leaves an empty one.
    pub fn paint(&mut self, pen: &mut Pen, costumes: &mut Costumes, stage: Stage) {
        let stamps = pen.log.runs.iter().any(|run| run.stamps);
        if self.pool().is_none() {
            paint(pen, costumes, stage, pen.all(), &AtomicBool::new(false));
            pen.trim();
            return;
        }
        self.fetch(pen);
        // One that was given up may still be at work.
        self.wait();
        if stamps && (self.costumes.is_none() || std::mem::take(&mut self.outdated)) {
            self.costumes = Some(costumes.for_stamps());
        }
        let next = pen.next(std::mem::take(&mut self.spare));
        let mut full = std::mem::replace(pen, next);
        let (sender, done) = channel();
        let void = Arc::new(AtomicBool::new(false));
        self.job = Some(Job { done, painted: None, void: void.clone() });
        let mut costumes = self.costumes.take();
        self.pool().unwrap().spawn(move || {
            let all = full.all();
            paint(&mut full, costumes.as_mut().unwrap_or(&mut Costumes::default()), stage, all, &void);
            full.clear();
            let _ = sender.send((full, costumes));
        });
    }
}

impl Drop for Painter {
    fn drop(&mut self) { self.give_up() }
}
