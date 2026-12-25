//! Decoded pictures of costumes: kept for the thread that asks, and shared with those that paint or decode beside it.

use super::costume::{Costume, Picture};
use super::outline::Outline;
use super::svg::Fonts;
use crate::render::Source;
use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock, PoisonError, Weak};
use std::time::Instant;

/// Bytes of decoded pictures to keep. The least recently used go first; they can be decoded again.
const PICTURE_BUDGET: usize = 64 << 20;
/// Bytes of pictures that wait for somebody to ask.
const AHEAD_BUDGET: usize = 12 << 20;

/// Decoded pictures, found by costume and scale.
#[derive(Default)]
pub struct Pictures {
    kept: Vec<Kept>,
    /// Where in `kept` a costume was found last.
    hints: Vec<u32>,
    bytes: usize,
    time: u64,
}

struct Kept {
    costume: u32,
    scale: f64,
    picture: Option<Arc<Picture>>,
    used: u64,
}

impl Pictures {
    pub fn get(&mut self, costume: u32, scale: f64) -> Option<Option<Arc<Picture>>> {
        self.time += 1;
        let is_it = |k: &Kept| k.costume == costume && k.scale == scale;
        let hint = self.hints.get(costume as usize).map_or(usize::MAX, |i| *i as usize);
        let at = if self.kept.get(hint).is_some_and(is_it) { hint } else { self.kept.iter().position(is_it)? };
        if at != hint {
            if self.hints.len() <= costume as usize {
                self.hints.resize(costume as usize + 1, u32::MAX);
            }
            self.hints[costume as usize] = at as u32;
        }
        let kept = &mut self.kept[at];
        kept.used = self.time;
        Some(kept.picture.clone())
    }
    pub fn has(&self, costume: u32, scale: f64) -> bool { self.kept.iter().any(|k| k.costume == costume && k.scale == scale) }
    pub fn put(&mut self, costume: u32, scale: f64, picture: Option<Arc<Picture>>) {
        self.bytes += picture.as_ref().map_or(0, |p| p.rgba.len());
        self.kept.push(Kept { costume, scale, picture, used: self.time });
        while self.bytes > PICTURE_BUDGET && self.kept.len() > 1 {
            // The one just added is the newest.
            let old = (0..self.kept.len() - 1).min_by_key(|i| self.kept[*i].used).unwrap();
            self.bytes -= self.kept.swap_remove(old).picture.map_or(0, |p| p.rgba.len());
        }
    }
}

/// Which picture: the number that a costume was given when it was added, and the bits of the scale.
type Key = (u64, u64);

enum Work {
    /// Some thread is at it.
    Begun,
    /// Decoded before anybody asked. The number tells the order.
    Ahead(Arc<Picture>, u64),
    /// Somebody has it.
    Taken(Weak<Picture>),
}

/// What it takes to decode a picture, for all threads.
#[derive(Default)]
pub struct Files {
    pub source: Mutex<Option<Source>>,
    pub fonts: Fonts,
    work: Mutex<HashMap<Key, Work>>,
    /// Outlines of photos that some thread is at, or that wait for somebody to ask.
    outlines: Mutex<HashMap<Key, Arc<OnceLock<Option<Arc<Outline>>>>>>,
    done: Condvar,
    /// Threads that decode ahead. It changes under the lock of `work`.
    beside: AtomicUsize,
}

struct Beside(Arc<Files>);

impl Beside {
    fn new(files: &Arc<Files>) -> Beside {
        let _work = files.work();
        files.beside.fetch_add(1, Relaxed);
        Beside(files.clone())
    }
}

impl Drop for Beside {
    fn drop(&mut self) {
        let _work = self.0.work();
        self.0.beside.fetch_sub(1, Relaxed);
        self.0.done.notify_all();
    }
}

/// Whoever waits for a picture shall not do so forever when decoding it failed badly.
struct Begun<'a>(&'a Files, Key);

impl Drop for Begun<'_> {
    fn drop(&mut self) {
        let mut work = self.0.work();
        if let Some(Work::Begun) = work.get(&self.1) {
            work.remove(&self.1);
        }
        self.0.done.notify_all();
    }
}

impl Files {
    fn work(&self) -> MutexGuard<'_, HashMap<Key, Work>> { self.work.lock().unwrap_or_else(PoisonError::into_inner) }

    fn decode(&self, id: u32, costume: &Costume, scale: f64, shape: bool) -> Option<Picture> {
        let read;
        let bytes: &[u8] = match &costume.bytes {
            Some(bytes) => bytes,
            None => {
                read = self.source.lock().unwrap_or_else(PoisonError::into_inner).as_mut().and_then(|source| source(id))?;
                &read
            }
        };
        costume.decode(bytes, scale, &self.fonts, shape)
    }

    /// Decodes a picture, or takes it from another thread that has done so or is at it.
    pub fn picture(&self, id: u32, costume: &Costume, scale: f64) -> Option<Arc<Picture>> {
        let begun = std::time::Instant::now();
        let out = self.picture_(id, costume, scale);
        if begun.elapsed().as_millis() >= 1 { eprintln!("WAIT picture {id} {:?} ms {:?} size {:?} scale {scale}", begun.elapsed().as_millis(), std::thread::current().name(), costume.size); }
        out
    }
    fn picture_(&self, id: u32, costume: &Costume, scale: f64) -> Option<Arc<Picture>> {
        let key = (costume.number, scale.to_bits());
        let mut work = self.work();
        loop {
            let known = match work.get(&key) {
                Some(Work::Begun) => {
                    work = self.done.wait(work).unwrap_or_else(PoisonError::into_inner);
                    continue;
                }
                Some(Work::Ahead(picture, _)) => picture.clone(),
                Some(Work::Taken(picture)) if let Some(picture) = picture.upgrade() => return Some(picture),
                _ => break,
            };
            work.insert(key, Work::Taken(Arc::downgrade(&known)));
            return Some(known);
        }
        work.insert(key, Work::Begun);
        drop(work);
        let begun = Begun(self, key);
        let picture = self.decode(id, costume, scale, false).map(Arc::new);
        if let Some(picture) = &picture {
            self.work().insert(key, Work::Taken(Arc::downgrade(picture)));
        }
        drop(begun);
        picture
    }

    /// The outline of a costume with photos, whose pixels do not count for it. Another thread may have it already, or be at it.
    pub fn outline(&self, id: u32, costume: &Costume, scale: f64) -> Option<Arc<Outline>> {
        let outline = self.make_outline(id, costume, scale);
        self.outlines.lock().unwrap_or_else(PoisonError::into_inner).remove(&(costume.number, scale.to_bits()));
        outline
    }

    #[cfg(test)]
    pub fn outlines_made(&self) -> usize { self.outlines.lock().unwrap().values().filter(|o| o.get().is_some()).count() }

    fn make_outline(&self, id: u32, costume: &Costume, scale: f64) -> Option<Arc<Outline>> {
        let made = self.outlines.lock().unwrap_or_else(PoisonError::into_inner).entry((costume.number, scale.to_bits())).or_default().clone();
        made.get_or_init(|| self.decode(id, costume, scale, true).map(|shape| Arc::new(Outline::new(&shape)))).clone()
    }

    /// Waits for the pictures that are being decoded, but not longer than this.
    pub fn rest(&self, until: Instant) {
        let mut work = self.work();
        while self.beside.load(Relaxed) != 0 && let Some(left) = until.checked_duration_since(Instant::now()).filter(|left| !left.is_zero()) {
            work = self.done.wait_timeout(work, left).unwrap_or_else(PoisonError::into_inner).0;
        }
    }

    /// Decodes pictures on another thread, as somebody will likely ask for them, or only makes their outlines. Pictures that
    /// still nobody wants go first when they get too many.
    pub fn ahead(self: &Arc<Files>, wanted: Vec<(u32, Costume, f64)>, outlines: bool) {
        if wanted.is_empty() || std::thread::available_parallelism().map_or(1, |n| n.get()) < 2 {
            return;
        }
        let files = Beside::new(self);
        // Drawings can be deep. Without a thread, whoever asks decodes them.
        let _ = std::thread::Builder::new().stack_size(16 << 20).spawn(move || for (id, costume, scale) in wanted {
            if outlines {
                files.0.make_outline(id, &costume, scale);
            } else {
                files.0.decode_ahead(id, &costume, scale);
            }
            // On the way there were copies much larger than the picture, and each thread keeps what it frees.
            crate::engine::trim();
        });
    }

    fn decode_ahead(&self, id: u32, costume: &Costume, scale: f64) {
        let key = (costume.number, scale.to_bits());
        {
            let mut work = self.work();
            match work.get(&key) {
                Some(Work::Begun | Work::Ahead(..)) => return,
                Some(Work::Taken(picture)) if picture.strong_count() > 0 => return,
                _ => work.insert(key, Work::Begun),
            };
        }
        let _begun = Begun(self, key);
        let Some(picture) = self.decode(id, costume, scale, false) else { return };
        let mut work = self.work();
        let ahead = |work: &HashMap<Key, Work>| -> (usize, Option<(u64, Key)>, u64) {
            work.iter().filter_map(|(key, work)| if let Work::Ahead(picture, time) = work { Some((*time, *key, picture.rgba.len())) } else { None })
                .fold((0, None, 0), |(sum, first, last), (time, key, size)| (sum + size, Some(first.map_or((time, key), |first: (u64, Key)| first.min((time, key)))), last.max(time)))
        };
        let time = ahead(&work).2 + 1;
        while let (sum, Some((_, first)), _) = ahead(&work) && sum + picture.rgba.len() > AHEAD_BUDGET {
            work.remove(&first);
        }
        if picture.rgba.len() <= AHEAD_BUDGET {
            work.insert(key, Work::Ahead(Arc::new(picture), time));
        }
    }
}
