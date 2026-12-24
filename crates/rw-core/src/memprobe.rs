// Temporary allocation probe for the wasm editor memory investigation.
// This module is intentionally small and allocation-free on the recording path.

use std::cell::UnsafeCell;
use std::fmt::Write as _;

const CAPACITY: usize = 8192;
const FIELDS: usize = 4;

struct Ring(UnsafeCell<[u64; CAPACITY * FIELDS]>);
struct Counter(UnsafeCell<usize>);

unsafe impl Sync for Ring {}
unsafe impl Sync for Counter {}

impl Counter {
    const fn new(value: usize) -> Self {
        Self(UnsafeCell::new(value))
    }
    fn load(&self) -> usize {
        unsafe { *self.0.get() }
    }
    fn store(&self, value: usize) {
        unsafe { *self.0.get() = value };
    }
}

static RING: Ring = Ring(UnsafeCell::new([0; CAPACITY * FIELDS]));
static NEXT: Counter = Counter::new(0);
static TAKEN: Counter = Counter::new(0);
static LIVE: Counter = Counter::new(0);
static PEAK: Counter = Counter::new(0);
static NOTES: Counter = Counter::new(0);

pub fn record(kind: u64, a: u64, b: u64, c: u64) {
    // The editor wasm is single-threaded, and this temporary probe does not allocate while
    // recording, so the counters cannot be re-entered.
    let seq = NEXT.load();
    NEXT.store(seq + 1);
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
    NOTES.store(NOTES.load() + 1);
    record(10_000 + code, a, b, c);
}

pub fn account_alloc(size: usize) {
    let live = LIVE.load() + size;
    LIVE.store(live);
    if live > PEAK.load() {
        PEAK.store(live);
    }
}

pub fn account_dealloc(size: usize) {
    LIVE.store(LIVE.load().saturating_sub(size));
}

pub fn account_realloc(old_size: usize, new_size: usize) {
    if new_size >= old_size {
        account_alloc(new_size - old_size);
    } else {
        account_dealloc(old_size - new_size);
    }
}

pub fn take_json() -> String {
    let end = NEXT.load();
    let available_start = end.saturating_sub(CAPACITY);
    let start = TAKEN.load().max(available_start);
    let mut out = format!(
        "{{\"live\":{},\"peak\":{},\"notes\":{},\"start\":{},\"end\":{},\"events\":[",
        LIVE.load(),
        PEAK.load(),
        NOTES.load(),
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
    TAKEN.store(end);
    out
}
