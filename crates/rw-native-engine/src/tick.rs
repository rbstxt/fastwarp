//! `Date.now()` for scripts, without the way to the host.
//!
//! It changes once in a millisecond. On Linux it is two words in the runtime's memory (`Ticker`): while scripts run,
//! a timer of the system interrupts their very thread at each of those moments, and what it calls writes the new
//! time. No instruction of the thread runs in between, so this is no coarser than asking.
//!
//! No other system can interrupt a thread that punctually, and a second thread that writes the words would be late
//! whenever it does not get to run. There the project calls a function that looks at the processor's own counter
//! (`Counter`) and asks the system only when a millisecond may be over.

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

use crate::direct::{Context, leaf_code};
use std::cell::Cell;
use std::time::{Duration, Instant};

/// How the scripts of a project learn the time.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Source {
    /// `Ticker`.
    Memory,
    /// `Counter`.
    Counter,
    /// Always from the host; the only one for a made-up clock.
    Host,
    /// From the host too, where time stands still within a frame: a recording says how many passes there are.
    Recorded,
}

/// The processor's counter: a register that every core counts up in step, at the same pace whatever the core's own
/// speed. `None` where there is none like that.
fn ticks() -> Option<u64> {
    #[cfg(target_arch = "x86_64")]
    {
        use std::arch::x86_64::{__cpuid, _rdtsc};
        static STEADY: std::sync::LazyLock<bool> = std::sync::LazyLock::new(|| __cpuid(0x8000_0000).eax >= 0x8000_0007 && __cpuid(0x8000_0007).edx & 1 << 8 != 0);
        // SAFETY: only reads the counter.
        return STEADY.then(|| unsafe { _rdtsc() });
    }
    #[cfg(target_arch = "aarch64")]
    {
        let ticks: u64;
        // SAFETY: only reads the counter, which all of the systems this runs on let programs do.
        unsafe { std::arch::asm!("mrs {}, cntvct_el0", out(reg) ticks, options(nomem, nostack, preserves_flags)) };
        return Some(ticks);
    }
    #[allow(unreachable_code)]
    None
}

/// The time as last asked for, and for how long it is that.
///
/// The end of that time is reckoned from below: too early means asking the system once more, never a late answer. So
/// what scripts see is what asking each time would give them.
#[repr(C)]
pub struct Counter {
    /// The time holds as long as the counter is less than `span` past `from`. A counter that was set back (the
    /// machine slept) is very far past it.
    from: Cell<u64>,
    span: Cell<u64>,
    now: Cell<f64>,
    days: Cell<f64>,
    origin_ms: f64,
    start: Instant,
    /// Ticks of the counter in a nanosecond, and a little less; 0 while that is not known. Measured, because what
    /// processors say about it is not always right.
    pace: Cell<f64>,
    /// Where measuring began.
    measured_from: Cell<Option<(Duration, u64)>>,
}

impl Counter {
    pub fn new(origin_ms: f64, start: Instant) -> Counter {
        let zero = || Cell::new(0.0);
        let counter = Counter { from: Cell::new(0), span: Cell::new(0), now: zero(), days: zero(), origin_ms, start, pace: zero(), measured_from: Cell::new(None) };
        counter.ask();
        counter
    }

    /// Asks the system. Everything here is in the order that can only make `span` too short.
    #[cold]
    fn ask(&self) {
        let ticks_before = ticks();
        let elapsed = self.start.elapsed();
        let now = self.origin_ms + elapsed.as_millis() as f64;
        self.now.set(now);
        self.days.set(days(now));
        let Some(ticks_before) = ticks_before else { return };
        if self.pace.get() == 0.0 {
            self.measure(elapsed, ticks_before);
        }
        // Systems round their clocks down, Windows to 100 nanoseconds.
        let left = (1_000_000 - elapsed.subsec_nanos() % 1_000_000).saturating_sub(500);
        self.from.set(ticks_before);
        self.span.set((left as f64 * self.pace.get()) as u64);
    }

    /// From two looks at both clocks, between one and a hundred milliseconds apart.
    fn measure(&self, elapsed: Duration, ticks_before: u64) {
        if let Some((from, ticks_from)) = self.measured_from.get() {
            let nanos = (elapsed - from).as_nanos();
            if nanos < 1_000_000 {
                return;
            }
            if nanos < 100_000_000 && ticks_before > ticks_from {
                self.pace.set((ticks_before - ticks_from) as f64 / nanos as f64 * (1.0 - 1.0 / 256.0));
                return;
            }
        }
        // The other way round than in `ask`, so that a pause in between makes the pace too slow, not too fast.
        let elapsed = self.start.elapsed();
        self.measured_from.set(ticks().map(|t| (elapsed, t)));
    }

    #[inline(always)]
    fn look(&self) {
        if ticks().is_none_or(|t| t.wrapping_sub(self.from.get()) >= self.span.get()) {
            self.ask();
        }
    }
    #[inline(always)]
    pub fn now(&self) -> f64 {
        self.look();
        self.now.get()
    }
    #[inline(always)]
    pub fn days(&self) -> f64 {
        self.look();
        self.days.get()
    }
}

leaf_code! {
    // SAFETY: `define` gives these a `Counter` for their context.
    fn now_code(context) -> f64 { unsafe { &*context.cast::<Counter>() }.now() }
    fn days_code(context) -> f64 { unsafe { &*context.cast::<Counter>() }.days() }
}

/// Puts `Counter` in the place of the host's functions for the time.
pub fn define(linker: &mut wasmtime::Linker<crate::host::Host>, store: &mut wasmtime::Store<crate::host::Host>, origin_ms: f64, start: Instant) -> wasmtime::Result<()> {
    let counter = std::rc::Rc::new(Counter::new(origin_ms, start));
    for (name, code) in [("now", now_code as *const ()), ("days", days_code as *const ())] {
        let Some(func) = linker.get(&mut *store, "h", name)?.into_func() else { continue };
        let mut records = std::mem::take(&mut store.data_mut().leaves);
        // SAFETY: the type is that of the host's function; `code` touches nothing but the counter, which lives as
        // long as the record.
        let func = unsafe { records.with_context(&mut *store, func, code, counter.clone(), std::rc::Rc::as_ptr(&counter).cast()) };
        store.data_mut().leaves = records;
        linker.define(&mut *store, "h", name, func)?;
    }
    Ok(())
}

/// Days since 2000 in local time, where summer time does not count: the time zone cancels out.
pub fn days(now: f64) -> f64 { (now - 946_684_800_000.0) / 86_400_000.0 }

#[cfg(test)]
mod tests {
    use super::*;

    /// The counter's answer lies between two of the system's, always.
    #[test]
    fn is_what_asking_would_give() {
        let start = Instant::now();
        let origin = 1_700_000_000_000.0;
        let asked = || origin + start.elapsed().as_millis() as f64;
        let counter = Counter::new(origin, start);
        let mut looks = 0u64;
        while start.elapsed() < Duration::from_millis(400) {
            let before = asked();
            let (now, days) = (counter.now(), counter.days());
            let after = asked();
            assert!(before <= now && now <= after, "{before} {now} {after}");
            assert!(super::days(before) <= days && days <= super::days(after));
            looks += 1;
            if looks % 50_000 == 0 {
                std::thread::sleep(Duration::from_millis(3));
            }
        }
        assert!(ticks().is_none() || counter.pace.get() > 0.0);
    }
}
