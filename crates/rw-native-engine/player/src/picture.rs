//! What the thread that runs the scripts hands to the one that draws. Everything here is plain numbers, copied out of the
//! engine's memory at the end of a frame, so that neither thread waits for the other.

use rw_native_engine::render_cpu::CostumeCatalog;
use std::sync::{Arc, Condvar, Mutex};

/// A line as the runtime writes it (engine/docs/architecture.md): r, g, b, a (premultiplied), thickness, length, x0, -y0, dx, -dy.
pub type Line = [f32; 10];
/// A stamp as the runtime writes it.
pub type Stamp = [f32; 16];

/// Commands of the same kind that follow each other.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Run {
    pub stamps: bool,
    pub count: u32,
}

/// Pen commands since the last picture that was taken.
#[derive(Default)]
pub struct Pen {
    /// The layer is wiped before these.
    pub wiped: bool,
    pub runs: Vec<Run>,
    pub lines: Vec<Line>,
    pub stamps: Vec<Stamp>,
}

impl Pen {
    pub fn is_empty(&self) -> bool {
        !self.wiped && self.runs.is_empty()
    }

    pub fn clear(&mut self) {
        self.wiped = false;
        self.runs.clear();
        self.lines.clear();
        self.stamps.clear();
    }
}

/// A visible sprite, a clone or the stage.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Look {
    /// The number of the costume in the whole project.
    pub costume: u32,
    pub x: f32,
    pub y: f32,
    /// The angle that it is drawn at, in degrees, after the rotation style, and whether it is mirrored.
    pub direction: f32,
    pub mirrored: bool,
    /// Percent.
    pub size: f32,
    /// Color, fisheye, whirl, pixelate, mosaic, brightness, ghost, as the project sets them.
    pub effects: [f32; 7],
}

#[derive(Clone, Debug, PartialEq)]
pub struct Bubble {
    /// Which of `looks` says it.
    pub look: u32,
    pub text: String,
    pub think: bool,
}

pub struct Picture {
    pub stage: [f32; 2],
    pub high_quality: bool,
    /// Present when costumes were added or replaced; the drawing thread installs it once.
    pub costumes: Option<CostumeCatalog>,
    pub pen: Pen,
    /// From back to front; the pen layer goes above the first, which is the stage.
    pub looks: Vec<Look>,
    pub bubbles: Vec<Bubble>,
}

impl Default for Picture {
    fn default() -> Self {
        Picture {
            stage: [480.0, 360.0],
            high_quality: false,
            costumes: None,
            pen: Pen::default(),
            looks: Vec::new(),
            bubbles: Vec::new(),
        }
    }
}

impl Picture {
    /// Puts a newer picture over this one, which was never drawn. What the pen did must not get lost.
    fn replace(&mut self, new: &mut Picture) {
        if new.costumes.is_some() {
            // Another project: what the last one drew is gone.
            self.pen.clear();
        }
        if new.pen.wiped {
            std::mem::swap(&mut self.pen, &mut new.pen);
        } else {
            for run in new.pen.runs.drain(..) {
                if let Some(last) = self
                    .pen
                    .runs
                    .last_mut()
                    .filter(|last| last.stamps == run.stamps)
                {
                    last.count += run.count;
                } else {
                    self.pen.runs.push(run);
                }
            }
            self.pen.lines.append(&mut new.pen.lines);
            self.pen.stamps.append(&mut new.pen.stamps);
        }
        self.stage = new.stage;
        self.high_quality = new.high_quality;
        if let Some(costumes) = new.costumes.take() {
            self.costumes = Some(costumes);
        }
        std::mem::swap(&mut self.looks, &mut new.looks);
        std::mem::swap(&mut self.bubbles, &mut new.bubbles);
        new.clear();
    }

    /// Keeps the memory for the next frame.
    pub fn clear(&mut self) {
        self.costumes = None;
        self.pen.clear();
        self.looks.clear();
        self.bubbles.clear();
    }
}

#[derive(Default)]
struct Waiting {
    picture: Picture,
    there: bool,
    repaint: bool,
    closed: bool,
}

/// Holds the newest picture until the drawing thread takes it.
#[derive(Clone, Default)]
pub struct Mailbox(Arc<(Mutex<Waiting>, Condvar)>);

impl Mailbox {
    /// Never waits for the GPU. Leaves an empty picture whose memory can be used again.
    pub fn send(&self, picture: &mut Picture) {
        let mut waiting = self.0.0.lock().unwrap();
        if waiting.there {
            waiting.picture.replace(picture);
        } else {
            std::mem::swap(&mut waiting.picture, picture);
            waiting.there = true;
            self.0.1.notify_one();
        }
    }

    /// Waits for a picture and swaps it with the one that was drawn last. `None` once the mailbox is closed.
    pub fn take(&self, drawn: &mut Picture) -> Option<()> {
        drawn.clear();
        let mut waiting = self
            .0
            .1
            .wait_while(self.0.0.lock().unwrap(), |w| !w.there && !w.closed)
            .unwrap();
        if !waiting.there {
            return None;
        }
        waiting.there = false;
        waiting.repaint = false;
        std::mem::swap(&mut waiting.picture, drawn);
        Some(())
    }

    /// Takes a waiting picture without blocking. Returns `true` when one was waiting.
    pub fn try_take(&self, drawn: &mut Picture) -> bool {
        let mut waiting = self.0.0.lock().unwrap();
        if !waiting.there {
            return false;
        }
        drawn.clear();
        waiting.there = false;
        waiting.repaint = false;
        std::mem::swap(&mut waiting.picture, drawn);
        true
    }

    /// Wakes a drawing thread blocked in `take_or_repaint` (e.g. after a costume finished decoding).
    pub fn request_repaint(&self) {
        let mut waiting = self.0.0.lock().unwrap();
        waiting.repaint = true;
        self.0.1.notify_one();
    }

    /// Waits for either a new picture (`Some(true)`) or a repaint request (`Some(false)`, clearing only `drawn.pen`
    /// so the previous scene can be redrawn without re-applying pen commands). `None` once closed.
    pub fn take_or_repaint(&self, drawn: &mut Picture) -> Option<bool> {
        let mut waiting = self
            .0
            .1
            .wait_while(self.0.0.lock().unwrap(), |w| {
                !w.there && !w.repaint && !w.closed
            })
            .unwrap();
        if waiting.there {
            drawn.clear();
            waiting.there = false;
            waiting.repaint = false;
            std::mem::swap(&mut waiting.picture, drawn);
            return Some(true);
        }
        if waiting.repaint {
            waiting.repaint = false;
            drawn.pen.clear();
            return Some(false);
        }
        None
    }

    pub fn close(&self) {
        self.0.0.lock().unwrap().closed = true;
        self.0.1.notify_one();
    }

    pub fn is_closed(&self) -> bool {
        self.0.0.lock().unwrap().closed
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(x: f32) -> Picture {
        let mut picture = Picture::default();
        picture.pen.runs.push(Run {
            stamps: false,
            count: 1,
        });
        picture.pen.lines.push([x; 10]);
        picture.looks.push(Look {
            x,
            ..Look::default()
        });
        picture
    }

    #[test]
    fn pictures_that_nobody_took_keep_their_pen() {
        let (mailbox, mut drawn) = (Mailbox::default(), Picture::default());
        mailbox.send(&mut line(1.0));
        mailbox.send(&mut line(2.0));
        mailbox.take(&mut drawn).unwrap();
        assert_eq!(
            (drawn.pen.lines.len(), drawn.looks.len(), drawn.looks[0].x),
            (2, 1, 2.0)
        );
        // A wipe takes away what came before it.
        mailbox.send(&mut line(3.0));
        let mut wiped = line(4.0);
        wiped.pen.wiped = true;
        mailbox.send(&mut wiped);
        assert!(!wiped.pen.wiped && wiped.pen.lines.is_empty());
        mailbox.take(&mut drawn).unwrap();
        assert_eq!(
            (
                drawn.pen.wiped,
                drawn.pen.lines.len(),
                drawn.pen.lines[0][0]
            ),
            (true, 1, 4.0)
        );
        mailbox.close();
        assert!(mailbox.take(&mut drawn).is_none());
    }
}
