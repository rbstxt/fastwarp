//! What the thread that runs the scripts hands to the one that draws. Everything here is plain numbers, copied out of the
//! engine's memory at the end of a frame, so that neither thread waits for the other.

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

#[derive(Default)]
pub struct Picture {
    pub pen: Pen,
    /// From back to front; the pen layer goes above the first, which is the stage.
    pub looks: Vec<Look>,
    pub bubbles: Vec<Bubble>,
}

impl Picture {
    /// Puts a newer picture over this one, which was never drawn. What the pen did must not get lost.
    fn replace(&mut self, new: &mut Picture) {
        if new.pen.wiped {
            std::mem::swap(&mut self.pen, &mut new.pen);
        } else {
            self.pen.runs.append(&mut new.pen.runs);
            self.pen.lines.append(&mut new.pen.lines);
            self.pen.stamps.append(&mut new.pen.stamps);
        }
        std::mem::swap(&mut self.looks, &mut new.looks);
        std::mem::swap(&mut self.bubbles, &mut new.bubbles);
        new.clear();
    }

    /// Keeps the memory for the next frame.
    pub fn clear(&mut self) {
        self.pen.wiped = false;
        self.pen.runs.clear();
        self.pen.lines.clear();
        self.pen.stamps.clear();
        self.looks.clear();
        self.bubbles.clear();
    }
}

#[derive(Default)]
struct Waiting {
    picture: Picture,
    there: bool,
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
        let mut waiting = self.0.1.wait_while(self.0.0.lock().unwrap(), |w| !w.there && !w.closed).unwrap();
        if !waiting.there {
            return None;
        }
        waiting.there = false;
        std::mem::swap(&mut waiting.picture, drawn);
        Some(())
    }

    pub fn close(&self) {
        self.0.0.lock().unwrap().closed = true;
        self.0.1.notify_one();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(x: f32) -> Picture {
        let mut picture = Picture::default();
        picture.pen.runs.push(Run { stamps: false, count: 1 });
        picture.pen.lines.push([x; 10]);
        picture.looks.push(Look { x, ..Look::default() });
        picture
    }

    #[test]
    fn pictures_that_nobody_took_keep_their_pen() {
        let (mailbox, mut drawn) = (Mailbox::default(), Picture::default());
        mailbox.send(&mut line(1.0));
        mailbox.send(&mut line(2.0));
        mailbox.take(&mut drawn).unwrap();
        assert_eq!((drawn.pen.lines.len(), drawn.looks.len(), drawn.looks[0].x), (2, 1, 2.0));
        // A wipe takes away what came before it.
        mailbox.send(&mut line(3.0));
        let mut wiped = line(4.0);
        wiped.pen.wiped = true;
        mailbox.send(&mut wiped);
        assert!(!wiped.pen.wiped && wiped.pen.lines.is_empty());
        mailbox.take(&mut drawn).unwrap();
        assert_eq!((drawn.pen.wiped, drawn.pen.lines.len(), drawn.pen.lines[0][0]), (true, 1, 4.0));
        mailbox.close();
        assert!(mailbox.take(&mut drawn).is_none());
    }
}
