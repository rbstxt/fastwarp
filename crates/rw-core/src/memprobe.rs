// Temporary allocation probe for the wasm editor memory investigation.
// This module is intentionally small and allocation-free on the recording path.

use std::cell::UnsafeCell;
use std::fmt::Write as _;
use std::sync::atomic::Ordering::Relaxed;
use std::sync::atomic::{AtomicUsize, AtomicU64};

const CAPACITY: usize = 8192;
const FIELDS: usize = 4;

struct Ring(UnsafeCell<[u64; CAPACITY * FIELDS]>);

unsafe impl Sync for Ring {}

static RING: Ring = Ring(UnsafeCell::new([0; CAPACITY * FIELDS]));
static NEXT: AtomicUsize = AtomicUsize::new(0);
static TAKEN: AtomicUsize = AtomicUsize::new(0);
static LIVE: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);
static NOTES: AtomicU64 = AtomicU64::new(0);

pub fn record(kind: u64, a: u64, b: u64, c: u64) {
    // The editor wasm is single-threaded. Plain load/store avoids compare-exchange or
    // read-modify-write atomics, which wasm32 without the atomics feature cannot lower.
    let seq = NEXT.load(Relaxed);
    NEXT.store(seq + 1, Relaxed);
    let slot = (seq % CAPACITY) * FIELDS;
    unsafe {
        let ring = &mut *RING.0.get();
        ring[slot] = kind;
        ring[slot + 1] = a;
        ring[slot + 2] = b;
        ring[slot + 3] = c;
    }
}

pub fn note(code: u64, a: u64, b: u64, c: u64) {
    NOTES.store(NOTES.load(Relaxed) + 1, Relaxed);
    record(10_000 + code, a, b, c);
}

pub fn account_alloc(size: usize) {
    let live = LIVE.load(Relaxed) + size;
    LIVE.store(live, Relaxed);
    if live > PEAK.load(Relaxed) {
        PEAK.store(live, Relaxed);
    }
}

pub fn account_dealloc(size: usize) {
    LIVE.store(LIVE.load(Relaxed).saturating_sub(size), Relaxed);
}

pub fn account_realloc(old_size: usize, new_size: usize) {
    if new_size >= old_size {
        account_alloc(new_size - old_size);
    } else {
        account_dealloc(old_size - new_size);
    }
}

pub fn take_json() -> String {
    let end = NEXT.load(Relaxed);
    let available_start = end.saturating_sub(CAPACITY);
    let start = TAKEN.load(Relaxed).max(available_start);
    let mut out = format!(
        "{{\"live\":{},\"peak\":{},\"notes\":{},\"start\":{},\"end\":{},\"events\":[",
        LIVE.load(Relaxed),
        PEAK.load(Relaxed),
        NOTES.load(Relaxed),
        start,
        end
    );
    let mut first = true;
    for seq in start..end {
        let slot = (seq % CAPACITY) * FIELDS;
        let (kind, a, b, c) = unsafe {
            let ring = &*RING.0.get();
            (ring[slot], ring[slot + 1], ring[slot + 2], ring[slot + 3])
        };
        if !first {
            out.push(',');
        }
        first = false;
        let _ = write!(out, "[{seq},{kind},{a},{b},{c}]");
    }
    out.push_str("]}");
    TAKEN.store(end, Relaxed);
    out
}
