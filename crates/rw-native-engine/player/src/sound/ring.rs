//! Fixed-capacity, lock-free single-producer/single-consumer ring buffer.
//!
//! Neither `push` nor `pop` allocates, frees, or blocks. Dropping items happens on whichever side
//! takes them out, so the audio callback can hand finished buffers back to the control thread.

use std::cell::UnsafeCell;
use std::mem::MaybeUninit;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

struct Inner<T> {
    buf: Box<[UnsafeCell<MaybeUninit<T>>]>,
    cap: usize,
    /// Write index (owned by producer, read by consumer).
    head: AtomicUsize,
    /// Read index (owned by consumer, read by producer).
    tail: AtomicUsize,
}

// SAFETY: `head` and `tail` synchronize access to distinct slots between the single producer
// (`Tx`) and the single consumer (`Rx`). Sending values across threads requires `T: Send`.
unsafe impl<T: Send> Send for Inner<T> {}
unsafe impl<T: Send> Sync for Inner<T> {}

impl<T> Drop for Inner<T> {
    fn drop(&mut self) {
        let mut tail = *self.tail.get_mut();
        let head = *self.head.get_mut();
        while tail != head {
            let slot = tail % self.cap;
            // SAFETY: slots in `[tail, head)` are initialized and no `Tx`/`Rx` remains.
            unsafe {
                (*self.buf[slot].get()).assume_init_drop();
            }
            tail = tail.wrapping_add(1);
        }
    }
}

pub struct Tx<T>(Arc<Inner<T>>);
pub struct Rx<T>(Arc<Inner<T>>);

/// Creates a bounded ring holding up to `capacity` items (at least 1).
/// `capacity` should be a power of two only for speed; any positive size works because of wrapping
/// indices and modulo (`cap` slots, using full-range `usize` difference `head - tail`).
pub fn channel<T>(capacity: usize) -> (Tx<T>, Rx<T>) {
    let cap = capacity.max(1);
    let mut buf = Vec::with_capacity(cap);
    for _ in 0..cap {
        buf.push(UnsafeCell::new(MaybeUninit::uninit()));
    }
    let inner = Arc::new(Inner {
        buf: buf.into_boxed_slice(),
        cap,
        head: AtomicUsize::new(0),
        tail: AtomicUsize::new(0),
    });
    (Tx(inner.clone()), Rx(inner))
}

impl<T> Tx<T> {
    /// Sends `value` without blocking. Returns `Err(value)` if the ring is full.
    #[inline]
    pub fn push(&self, value: T) -> Result<(), T> {
        let head = self.0.head.load(Ordering::Relaxed);
        let tail = self.0.tail.load(Ordering::Acquire);
        if head.wrapping_sub(tail) >= self.0.cap {
            return Err(value);
        }
        let slot = head % self.0.cap;
        // SAFETY: only the producer writes `head % cap`, and the consumer has finished reading it
        // because `head - tail < cap`.
        unsafe {
            (*self.0.buf[slot].get()).write(value);
        }
        self.0.head.store(head.wrapping_add(1), Ordering::Release);
        Ok(())
    }

    #[inline]
    pub fn len(&self) -> usize {
        let head = self.0.head.load(Ordering::Relaxed);
        let tail = self.0.tail.load(Ordering::Acquire);
        head.wrapping_sub(tail)
    }

    #[inline]
    #[allow(dead_code)]
    pub fn is_full(&self) -> bool {
        self.len() >= self.0.cap
    }
}

impl<T> Rx<T> {
    /// Receives the oldest item without blocking.
    #[inline]
    pub fn pop(&self) -> Option<T> {
        let tail = self.0.tail.load(Ordering::Relaxed);
        let head = self.0.head.load(Ordering::Acquire);
        if tail == head {
            return None;
        }
        let slot = tail % self.0.cap;
        // SAFETY: only the consumer reads `tail % cap`, and the producer published it with Release.
        let value = unsafe { (*self.0.buf[slot].get()).assume_init_read() };
        self.0.tail.store(tail.wrapping_add(1), Ordering::Release);
        Some(value)
    }

    #[inline]
    #[allow(dead_code)]
    pub fn is_empty(&self) -> bool {
        self.0.tail.load(Ordering::Relaxed) == self.0.head.load(Ordering::Acquire)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    #[test]
    fn order_capacity_and_drop() {
        let (tx, rx) = channel::<u32>(3);
        assert!(rx.pop().is_none());
        assert_eq!(tx.push(1), Ok(()));
        assert_eq!(tx.push(2), Ok(()));
        assert_eq!(tx.push(3), Ok(()));
        assert_eq!(tx.push(4), Err(4));
        assert_eq!(rx.pop(), Some(1));
        assert_eq!(tx.push(4), Ok(()));
        assert_eq!(rx.pop(), Some(2));
        assert_eq!(rx.pop(), Some(3));
        assert_eq!(rx.pop(), Some(4));
        assert_eq!(rx.pop(), None);

        // Unread items must be dropped when both ends go away.
        let drops = Arc::new(AtomicUsize::new(0));
        struct Count(Arc<AtomicUsize>);
        impl Drop for Count {
            fn drop(&mut self) {
                self.0.fetch_add(1, Ordering::Relaxed);
            }
        }
        {
            let (tx, _rx) = channel::<Count>(4);
            assert!(tx.push(Count(drops.clone())).is_ok());
            assert!(tx.push(Count(drops.clone())).is_ok());
        }
        assert_eq!(drops.load(Ordering::Relaxed), 2);
    }

    #[test]
    fn cross_thread_preserves_every_item() {
        let (tx, rx) = channel::<usize>(64);
        let total = 20_000usize;
        let producer = std::thread::spawn(move || {
            for i in 0..total {
                let mut v = i;
                while let Err(back) = tx.push(v) {
                    v = back;
                    std::thread::yield_now();
                }
            }
        });
        for expected in 0..total {
            loop {
                if let Some(got) = rx.pop() {
                    assert_eq!(got, expected);
                    break;
                }
                std::thread::yield_now();
            }
        }
        producer.join().unwrap();
    }
}
