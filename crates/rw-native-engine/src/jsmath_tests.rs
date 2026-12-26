//! `jsmath::fused` against `jsmath::chrome`: the same bits everywhere, and errors below what `fused` allows for.
//!
//! `cargo test --profile fast same_with_fma -- --ignored --nocapture` compares for FUSED_SECONDS (100) seconds on two
//! threads and prints how often the short way was enough and how close the errors came to their bounds.

use super::chrome::{self, Dd, over, plus, times};
use super::fused;
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};

struct Random(u64);

impl Random {
    fn bits(&mut self) -> u64 {
        // splitmix64
        self.0 = self.0.wrapping_add(0x9e3779b97f4a7c15);
        let z = (self.0 ^ self.0 >> 30).wrapping_mul(0xbf58476d1ce4e5b9);
        let z = (z ^ z >> 27).wrapping_mul(0x94d049bb133111eb);
        z ^ z >> 31
    }

    fn below(&mut self, n: u64) -> u64 { self.bits() % n }

    /// From 0 to 1.
    fn part(&mut self) -> f64 { (self.bits() >> 11) as f64 / (1u64 << 53) as f64 }

    /// One of the thousand numbers on each side of `x` and on it.
    fn near(&mut self, x: f64) -> f64 { f64::from_bits(x.to_bits().wrapping_add(self.below(2001)).wrapping_sub(1000)) }
}

struct Function {
    name: &'static str,
    short: fn(f64) -> f64,
    long: fn(f64) -> f64,
    /// A border between two intervals of the tables, or a place where the result is close to 0.
    border: fn(&mut Random) -> f64,
    /// Exponents of 2 of the arguments that take the short way.
    from: i64,
    to: i64,
    /// hi, lo and the bound of the error, for those arguments.
    parts: Option<(fn(f64) -> (f64, f64, f64), fn(f64) -> Dd)>,
}

macro_rules! function {
    ($name:ident, $border:expr, $from:expr, $to:expr, $parts:expr) => {{
        #[cfg_attr(target_arch = "x86_64", target_feature(enable = "fma,avx2"))]
        fn short_with_fma(x: f64) -> f64 { fused::$name(x) }
        // SAFETY: only called when `fused::usable`.
        #[allow(unused_unsafe)]
        fn short(x: f64) -> f64 { unsafe { short_with_fma(x) } }
        Function { name: stringify!($name), short, long: chrome::$name, border: $border, from: $from, to: $to, parts: $parts }
    }};
}

fn functions() -> Vec<Function> {
    fn ten(x: f64) -> f64 { chrome::pow(10.0, x) }
    fn ten_short(x: f64) -> f64 {
        #[cfg_attr(target_arch = "x86_64", target_feature(enable = "fma,avx2"))]
        fn with_fma(x: f64) -> f64 { fused::pow(10.0, x) }
        // SAFETY: as above.
        #[allow(unused_unsafe)]
        unsafe { with_fma(x) }
    }
    const PI: f64 = std::f64::consts::PI;
    let angle = |r: &mut Random| r.below(200_000) as f64 * (PI / 256.0);
    vec![
        function!(exp, |r| (r.below(200_000) as f64 - 100_000.0) * (std::f64::consts::LN_2 / 256.0), -60, 8, Some((exp_parts, exact_exp))),
        function!(ln, ln_border, -1022, 1024, Some((fused::ln_parts, exact_ln))),
        function!(log10, ln_border, -1022, 1024, Some((fused::log10_parts, |x| times(exact_ln(x), PER_LN_10)))),
        function!(atan, |r| f64::from_bits(((1023 - 7) << 52) + (r.below(2 * 226) << 47)), -26, 7, Some((atan_parts, exact_atan))),
        function!(sin, angle, -26, 11, Some((|x| fused::sine_parts(x, 0), |x| exact_sine(x, 0)))),
        function!(cos, angle, -60, 11, Some((|x| fused::sine_parts(x, 1), |x| exact_sine(x, 1)))),
        Function {
            name: "10^",
            short: ten_short,
            long: ten,
            border: |r| (r.below(80_000) as f64 - 40_000.0) * (std::f64::consts::LOG10_2 / 256.0),
            from: -52,
            to: 7,
            parts: None,
        },
    ]
}

/// A border between intervals of the table, or a number around 1.
fn ln_border(r: &mut Random) -> f64 {
    if r.below(4) == 0 {
        return 1.0 + (r.part() - 0.5) * f64::powi(0.5, r.below(50) as i32);
    }
    f64::from_bits(0x3fe6955500000000 + (r.below(128) << 45)) * f64::powi(2.0, r.below(40) as i32 - 20)
}

fn exp_parts(x: f64) -> (f64, f64, f64) {
    let (scale, r, p, e) = fused::exp_parts(x);
    // As exp_impl adds them, but without the rounding, which the bound has to have room for.
    let sum = times(Dd { hi: scale, lo: 0.0 }, plus(Dd { hi: r, lo: 0.0 }, Dd { hi: p, lo: 0.0 }));
    (scale, sum.hi, e)
}

fn atan_parts(x: f64) -> (f64, f64, f64) {
    let (hi, lo, e) = fused::atan_parts(x.abs());
    (hi.copysign(x), if x < 0.0 { -lo } else { lo }, e)
}

/// An argument as people use them, or one that is hard in some way.
fn argument(f: &Function, r: &mut Random) -> f64 {
    let sign = if r.below(2) == 0 { 1.0 } else { -1.0 };
    let x = match r.below(8) {
        0 => return f64::from_bits(r.bits()),
        1 | 2 => f64::from_bits(((1022 + f.from + r.below((f.to - f.from + 2) as u64) as i64).max(0) as u64) << 52 | r.bits() >> 12),
        3 => r.part() * 10.0,
        4 => r.part() * 1000.0,
        5 => r.below(100_000) as f64 / [1.0, 10.0, 100.0, 1000.0, 20.0, 180.0 / std::f64::consts::PI][r.below(6) as usize],
        _ => {
            let border = (f.border)(r);
            r.near(border)
        }
    };
    x * sign
}

const ONE: Dd = Dd { hi: 1.0, lo: 0.0 };
const PER_LN_10: Dd = Dd { hi: std::f64::consts::LOG10_E, lo: f64::from_bits(0x3c695355baaafad3) };

const fn whole(hi: f64) -> Dd { Dd { hi, lo: 0.0 } }

/// x - n * (c0 + c1 + c2) for a whole n.
fn less(x: f64, n: f64, c: [u64; 3]) -> Dd {
    c.iter().fold(whole(x), |x, &c| plus(x, times(whole(-n), whole(f64::from_bits(c)))))
}

/// 1 + t / first * (1 + t / (first + 1) * ...), or with the signs and steps of sine and cosine.
fn series(t: Dd, count: u32, below: impl Fn(f64) -> f64) -> Dd {
    (1..=count).rev().fold(ONE, |p, n| plus(ONE, over(times(t, p), whole(below(n as f64)))))
}

fn exact_exp(x: f64) -> Dd {
    let n = (x / std::f64::consts::LN_2).round();
    let r = less(x, n, [0x3fe62e42fefa39ef, 0x3c7abc9e3b39803f, 0x3907b57a079a1934]);
    let small = Dd { hi: r.hi / 256.0, lo: r.lo / 256.0 };
    let e = (0..8).fold(series(small, 16, |n| n), |e, _| times(e, e));
    let scale = f64::from_bits(((1023 + n as i64) as u64) << 52);
    Dd { hi: e.hi * scale, lo: e.lo * scale }
}

fn exact_ln(x: f64) -> Dd {
    let e = (x.to_bits() >> 52) as i64 - 1023;
    let m = f64::from_bits(x.to_bits().wrapping_sub((e as u64) << 52));
    // m goes with the nearer power of 2.
    let (m, e) = if m > 1.4 { (m / 2.0, e + 1) } else { (m, e) };
    // One step of Newton's: ln(m) = y + ln(m / e^y), and that quotient is next to 1.
    let y = m.ln();
    let z = plus(times(whole(m), exact_exp(-y)), whole(-1.0));
    let ln = plus(whole(y), plus(z, whole(-0.5 * z.hi * z.hi)));
    plus(times(whole(e as f64), Dd { hi: std::f64::consts::LN_2, lo: f64::from_bits(0x3c7abc9e3b39803f) }), ln)
}

fn exact_atan(x: f64) -> Dd {
    let (hi, lo) = chrome::precise_atan(x.abs());
    Dd { hi: hi.copysign(x), lo: if x < 0.0 { -lo } else { lo } }
}

fn exact_sine(x: f64, quarters: i64) -> Dd {
    let n = (x / std::f64::consts::FRAC_PI_2).round();
    let t = less(x, n, [0x3ff921fb54442d18, 0x3c91a62633145c07, 0xb91f1976b7ed8fbc]);
    let w = times(t, t);
    let k = n as i64 + quarters;
    let r = if k % 2 == 0 { times(t, series(w, 14, |n| -2.0 * n * (2.0 * n + 1.0))) } else { series(w, 14, |n| -2.0 * n * (2.0 * n - 1.0)) };
    if k & 2 == 0 { r } else { Dd { hi: -r.hi, lo: -r.lo } }
}

/// `count` arguments: panics at a difference; says how many of them were not decided the short way, and the largest
/// error seen of those as a part of its bound.
fn compare(f: &Function, r: &mut Random, count: u64, measure: bool) -> (u64, f64) {
    let (mut long, mut largest) = (0, 0f64);
    for i in 0..count {
        let x = argument(f, r);
        let (a, b) = ((f.short)(x), (f.long)(x));
        assert!(a.to_bits() == b.to_bits() || a.is_nan() && b.is_nan(), "{}({x:e} = {:#x}): {a:e}, not {b:e}", f.name, x.to_bits());
        let Some((parts, exact)) = f.parts else { continue };
        let usual = |x: f64| (f.from..f.to).contains(&((x.to_bits() >> 52 & 0x7ff) as i64 - 1023));
        if !usual(x) || x < 0.0 && f.name.starts_with('l') {
            continue;
        }
        let (hi, lo, e) = parts(x);
        long += (hi + (lo + e) != hi + (lo - e)) as u64;
        // Below that the reference itself is not exact enough.
        if measure && i % 16 == 0 && e.abs() > hi.abs().max(1.0) * f64::powi(0.5, 85) {
            let exact = exact(x);
            let off = plus(plus(exact, whole(-hi)), whole(-lo));
            largest = largest.max((off.hi / e).abs());
        }
    }
    (long, largest)
}

#[test]
fn the_same_with_fma() {
    if !fused::usable() {
        return;
    }
    let special = [0.0, 5e-324, 1e-310, f64::MIN_POSITIVE, 1e-300, 1e-17, f64::MAX, f64::INFINITY, f64::NAN, 709.782712893384, 745.1332191019412];
    for (i, f) in functions().iter().enumerate() {
        for x in special.into_iter().chain((0..100_000).map(|i| i as f64 / 1000.0)).flat_map(|x| [x, -x]) {
            let (a, b) = ((f.short)(x), (f.long)(x));
            assert!(a.to_bits() == b.to_bits() || a.is_nan() && b.is_nan(), "{}({x:e}): {a:e}, not {b:e}", f.name);
        }
        let (long, largest) = compare(f, &mut Random(i as u64), 300_000, true);
        assert!(long < 30_000, "{}: {long} of 300000 the long way", f.name);
        assert!(largest < 0.9, "{}: an error of {largest} times its bound", f.name);
    }
}

#[test]
#[ignore = "takes minutes"]
fn the_same_with_fma_for_long() {
    assert!(fused::usable());
    let seconds = std::env::var("FUSED_SECONDS").map_or(100, |s| s.parse().unwrap());
    let only = std::env::var("FUSED_ONLY").unwrap_or_default();
    let functions: Vec<_> = functions().into_iter().filter(|f| only.is_empty() || only.split(',').any(|o| o == f.name)).collect();
    let each = std::time::Duration::from_secs(seconds) / functions.len() as u32;
    let seed = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos() as u64;
    for f in &functions {
        let (compared, long, largest) = (AtomicU64::new(0), AtomicU64::new(0), AtomicU64::new(0));
        std::thread::scope(|scope| {
            for thread in 0..2u64 {
                let (compared, long, largest) = (&compared, &long, &largest);
                scope.spawn(move || {
                    let (mut r, start) = (Random(seed ^ thread << 60), std::time::Instant::now());
                    while start.elapsed() < each {
                        let (l, e) = compare(f, &mut r, 1 << 18, true);
                        compared.fetch_add(1 << 18, Relaxed);
                        long.fetch_add(l, Relaxed);
                        largest.fetch_max((e * 1e6) as u64, Relaxed);
                    }
                });
            }
        });
        let (compared, long) = (compared.into_inner(), long.into_inner());
        println!("{:5} {compared} the same, {:.3} % the long way, largest error {:.3} of its bound", f.name, long as f64 / compared as f64 * 100.0, largest.into_inner() as f64 / 1e6);
    }
}
