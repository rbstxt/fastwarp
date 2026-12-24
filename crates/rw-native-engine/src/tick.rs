//! The clock as two words in the runtime's memory, so that scripts read the time without leaving compiled code.
//!
//! `Date.now()` changes once in a millisecond. While scripts run, a timer of the system interrupts their very thread at
//! each of those moments, and what it calls writes the new time: no instruction of the thread runs in between, so
//! this is no coarser than asking. Where there is no such timer the project asks the host each time.

#[cfg(target_os = "linux")]
mod timer {
    use crate::inject::ctl;
    use std::sync::atomic::{AtomicPtr, AtomicU64, Ordering::Relaxed};

    /// What the handler knows. Never freed: a last signal could still be on its way.
    struct Shared {
        words: AtomicPtr<u8>,
        origin_ms: f64,
        /// `CLOCK_MONOTONIC` at `origin_ms`.
        start_ns: i64,
    }

    pub struct Ticker {
        timer: libc::timer_t,
        thread: libc::pid_t,
        shared: &'static Shared,
    }

    // SAFETY: a timer's id may be used from any thread; which one it interrupts is checked at each start.
    unsafe impl Send for Ticker {}

    fn monotonic() -> i64 {
        let mut t = libc::timespec { tv_sec: 0, tv_nsec: 0 };
        // SAFETY: writes to `t` alone, and may be called in a signal handler.
        unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC, &mut t) };
        t.tv_sec as i64 * 1_000_000_000 + t.tv_nsec as i64
    }

    /// SAFETY: `words` points to `ctl::END` bytes, aligned to 8, or is null.
    unsafe fn write(words: *mut u8, now: f64) {
        if words.is_null() {
            return;
        }
        for (at, value) in [(ctl::NOW, now), (ctl::DAYS, super::days(now))] {
            unsafe { AtomicU64::from_ptr(words.add(at as usize).cast()) }.store(value.to_bits(), Relaxed);
        }
    }

    extern "C" fn on_tick(_: libc::c_int, info: *mut libc::siginfo_t, _: *mut libc::c_void) {
        // SAFETY: signals of this number come from the timers made below, which carry the address of a `Shared`.
        unsafe {
            if (*info).si_code != libc::SI_TIMER {
                return;
            }
            let shared = &*((*info).si_value().sival_ptr as *const Shared);
            let ms = (monotonic() - shared.start_ns) / 1_000_000;
            write(shared.words.load(Relaxed), shared.origin_ms + ms as f64);
        }
    }

    fn number() -> libc::c_int { libc::SIGRTMIN() + 7 }

    fn thread_id() -> libc::pid_t { unsafe { libc::gettid() } }

    fn make(shared: &'static Shared) -> Option<libc::timer_t> {
        // SAFETY: plain calls with structs that live through them. The handler keeps to what a handler may do. It runs
        // on the thread's signal stack (wasmtime sets one up), since compiled code may be at the end of its own.
        unsafe {
            let mut action: libc::sigaction = std::mem::zeroed();
            action.sa_sigaction = on_tick as extern "C" fn(libc::c_int, *mut libc::siginfo_t, *mut libc::c_void) as usize;
            action.sa_flags = libc::SA_SIGINFO | libc::SA_RESTART | libc::SA_ONSTACK;
            if libc::sigaction(number(), &action, std::ptr::null_mut()) != 0 {
                return None;
            }
            let mut event: libc::sigevent = std::mem::zeroed();
            event.sigev_notify = libc::SIGEV_THREAD_ID;
            event.sigev_signo = number();
            event.sigev_value.sival_ptr = shared as *const Shared as *mut libc::c_void;
            event.sigev_notify_thread_id = thread_id();
            let mut timer: libc::timer_t = std::mem::zeroed();
            (libc::timer_create(libc::CLOCK_MONOTONIC, &mut event, &mut timer) == 0).then_some(timer)
        }
    }

    impl Ticker {
        /// `elapsed`: since `origin_ms`. `None` where timers do not work.
        pub fn new(origin_ms: f64, elapsed: impl Fn() -> std::time::Duration) -> Option<Ticker> {
            // This order can only put the moments a few nanoseconds late.
            let elapsed = elapsed().as_nanos() as i64;
            let start_ns = monotonic() - elapsed;
            let shared: &'static Shared = Box::leak(Box::new(Shared { words: AtomicPtr::default(), origin_ms, start_ns }));
            let ticker = Ticker { timer: make(shared)?, thread: thread_id(), shared };
            // A sandbox may accept a timer and never let it ring, and scripts would wait for ever.
            let words = [const { AtomicU64::new(0) }; ctl::END as usize / 8];
            shared.words.store(words.as_ptr() as *mut u8, Relaxed);
            let from = monotonic();
            ticker.set(from + 1000, 0);
            while words[0].load(Relaxed) == 0 && monotonic() - from < 20_000_000 {
                std::hint::spin_loop();
            }
            ticker.stop();
            (words[0].load(Relaxed) != 0).then_some(ticker)
        }

        fn set(&self, first_ns: i64, interval_ns: i64) -> bool {
            let time = |ns: i64| libc::timespec { tv_sec: (ns / 1_000_000_000) as _, tv_nsec: (ns % 1_000_000_000) as _ };
            let spec = libc::itimerspec { it_interval: time(interval_ns), it_value: time(first_ns) };
            // SAFETY: the timer exists as long as `self`.
            unsafe { libc::timer_settime(self.timer, libc::TIMER_ABSTIME, &spec, std::ptr::null_mut()) == 0 }
        }

        /// From here to `stop` the words at `words` follow the clock.
        ///
        /// SAFETY: `ctl::END` bytes aligned to 8 that stay there until `stop`, and that nothing else writes to.
        pub unsafe fn start(&mut self, words: *mut u8) -> bool {
            if self.thread != thread_id() {
                let Some(timer) = make(self.shared) else { return false };
                // SAFETY: made by `make` and deleted once.
                unsafe { libc::timer_delete(self.timer) };
                (self.timer, self.thread) = (timer, thread_id());
            }
            self.shared.words.store(words, Relaxed);
            let ms = (monotonic() - self.shared.start_ns) / 1_000_000;
            // Before the timer is set, or this could take back what it has written. A moment that is over by then
            // makes it ring at once.
            unsafe { write(words, self.shared.origin_ms + ms as f64) };
            self.set(self.shared.start_ns + (ms + 1) * 1_000_000, 1_000_000)
        }

        pub fn stop(&self) {
            self.set(0, 0);
            self.shared.words.store(std::ptr::null_mut(), Relaxed);
        }
    }

    impl Drop for Ticker {
        fn drop(&mut self) {
            self.stop();
            // SAFETY: as above.
            unsafe { libc::timer_delete(self.timer) };
        }
    }
}

#[cfg(not(target_os = "linux"))]
mod timer {
    pub enum Ticker {}

    impl Ticker {
        pub fn new(_: f64, _: impl Fn() -> std::time::Duration) -> Option<Ticker> { None }
        pub unsafe fn start(&mut self, _: *mut u8) -> bool { match *self {} }
        pub fn stop(&self) { match *self {} }
    }
}

pub use timer::Ticker;

/// Days since 2000 in local time, where summer time does not count: the time zone cancels out.
pub fn days(now: f64) -> f64 { (now - 946_684_800_000.0) / 86_400_000.0 }
