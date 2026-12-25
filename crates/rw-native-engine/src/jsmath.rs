//! The `Math` functions that compiled projects import as `h.*`. They have to give the same bits as V8's
//! (`engine/docs/architecture.md`: "they match TurboWarp to the last bit").
//!
//! V8 has changed its `Math` more than once, so "V8's bits" depend on the version. Three profiles are kept:
//!
//! * [`Profile::Chrome`] (the default): V8 15.2 and later (current Chrome, Edge and Electron; Node 27).
//!   `src/base/ieee754.cc` forwards everything to LLVM libc (`third_party/llvm-libc`, `LIBC_NAMESPACE::shared`),
//!   built for baseline x86-64 (no FMA) with `LIBC_MATH_NO_ERRNO | NO_EXCEPT | ASSUME_ROUND_NEAREST_ONLY`.
//!   - `cos`, `asin`, `acos`, `exp`, `log`, `log10` (`src/__support/math/{cos,asin,acos,exp,log,log10}.h`) are
//!     correctly rounded, and so are `sin` and `tan` (`sin.h`, `tan.h`) except below 2^-26 / 2^-27, where they
//!     return `x ∓ x·2^-54` with a separate multiply and add (1 ulp off for some |x| < 2^-968); that branch is
//!     copied here. A correctly rounded result is unique, so it is computed with the `pxfm` crate (BSD-3-Clause
//!     OR Apache-2.0, correctly rounded for these functions).
//!   - `atan`, `atan2` are *not* correctly rounded in llvm-libc (and `atan2(-tiny, x)` is +0 there), so they are
//!     ported line by line from `src/__support/math/atan.h`, `atan2.h`, `atan_utils.h` and
//!     `FPUtil/double_double.h` (the no-FMA branches).
//!   - `pow`: V8 `src/numbers/ieee754.cc` `math::pow` (NaN for ±1 ** ±Infinity, `x * x` for `** 2`, `sqrt` for
//!     `** 0.5`), then, because `--use-std-math-pow` defaults to true (since V8 13.x), the C library's
//!     `std::pow`. That is the operating system's, so Chrome's `Math.pow` differs between Linux, macOS and
//!     Windows. Here it is glibc's (Linux), see `aor_pow`.
//! * [`Profile::Node24`]: V8 13.6 (Node 24): everything as in `Legacy` except `pow`, which is `Chrome`'s.
//! * [`Profile::Legacy`]: V8 12.4 as built without `v8_use_libm_trig_functions` (Node 22). `src/base/ieee754.cc`
//!   there is fdlibm, ported
//!   line by line in `legacy` (`sin`, `cos`, `tan`, `__kernel_*`, `__ieee754_rem_pio2`, `__kernel_rem_pio2`,
//!   `asin`, `acos`, `atan`, `atan2`, `exp`, `log`, `log10`, `pow`). Chrome's own clang builds of those versions
//!   took `sin`/`cos` from `third_party/glibc` instead.
//!
//! On processors with FMA, compiled code calls shorter versions of `Chrome`'s functions that give the same: `fused`.
//!
//! Checked bit for bit with `tools/native-bench/jsmath-check.mjs` and `src/bin/jsmath-check.rs`.
//!
//! Licences. The fdlibm code carries this notice, which must be kept:
//!
//! ====================================================
//! Copyright (C) 1993 by Sun Microsystems, Inc. All rights reserved.
//!
//! Developed at SunSoft, a Sun Microsystems, Inc. business.
//! Permission to use, copy, modify, and distribute this
//! software is freely granted, provided that this notice
//! is preserved.
//! ====================================================
//!
//! (V8: "The original source code covered by the above license above has been modified significantly by
//! Google Inc. Copyright 2016 the V8 project authors.") The LLVM libc parts: "Part of the LLVM Project, under the
//! Apache License v2.0 with LLVM Exceptions. SPDX-License-Identifier: Apache-2.0 WITH LLVM-exception". The
//! optimized-routines part: "Copyright (c) 2018-2026, Arm Limited. SPDX-License-Identifier: MIT OR Apache-2.0
//! WITH LLVM-exception". All of them may be combined into this GPL-3.0-only crate.

use std::sync::atomic::{AtomicU8, Ordering};

/// Which V8 the `Math` functions follow. See the module documentation.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Profile {
    /// V8 15.2+ (current Chrome, Node 27): LLVM libc, glibc's `pow`.
    Chrome,
    /// V8 13.6 (Node 24): `Legacy` with glibc's `pow`.
    Node24,
    /// V8 12.4 fdlibm (Node 22).
    Legacy,
}

impl Profile {
    /// "legacy" and "node24" (any case) name those profiles; anything else is [`Profile::Chrome`].
    pub fn from_name(name: &str) -> Profile {
        if name.eq_ignore_ascii_case("legacy") {
            Profile::Legacy
        } else if name.eq_ignore_ascii_case("node24") {
            Profile::Node24
        } else {
            Profile::Chrome
        }
    }
}

/// 0: not read yet, else a [`Profile`] plus one; from `NODE24` up everything but `pow` is fdlibm's.
static PROFILE: AtomicU8 = AtomicU8::new(0);
const NODE24: u8 = Profile::Node24 as u8 + 1;
const LEGACY: u8 = Profile::Legacy as u8 + 1;

/// Chooses the profile for every later call. Until it is called, `FASTWARP_MATH` in the environment does
/// ([`Profile::from_name`]; unset is [`Profile::Chrome`]). Compiled code keeps the functions that a project was loaded
/// with ([`fused::usable`]).
pub fn set_profile(p: Profile) {
    PROFILE.store(p as u8 + 1, Ordering::Relaxed);
}

#[cold]
fn init_profile() -> u8 {
    set_profile(Profile::from_name(&std::env::var("FASTWARP_MATH").unwrap_or_default()));
    PROFILE.load(Ordering::Relaxed)
}

#[inline(always)]
fn profile_byte() -> u8 {
    let v = PROFILE.load(Ordering::Relaxed);
    if v == 0 { init_profile() } else { v }
}

#[inline(always)]
fn is_fdlibm() -> bool {
    profile_byte() >= NODE24
}

pub fn profile() -> Profile {
    match profile_byte() {
        LEGACY => Profile::Legacy,
        NODE24 => Profile::Node24,
        _ => Profile::Chrome,
    }
}

/// Without the feature at compile time, `mul_add` calls the C library, so code that uses it is compiled apart.
#[cfg(target_arch = "x86_64")]
#[inline(always)]
fn has_fma() -> bool { std::is_x86_feature_detected!("fma") && std::is_x86_feature_detected!("avx2") }

macro_rules! dispatch {
    ($($(#[$m:meta])* $name:ident($($a:ident),*);)*) => {$(
        $(#[$m])*
        #[inline]
        pub fn $name($($a: f64),*) -> f64 {
            if is_fdlibm() { legacy::$name($($a),*) } else { chrome::$name($($a),*) }
        }
    )*};
}
dispatch! {
    /// `Math.sin`
    sin(x);
    /// `Math.cos`
    cos(x);
    /// `Math.asin`
    asin(x);
    /// `Math.acos`
    acos(x);
    /// `Math.atan`
    atan(x);
    /// `Math.atan2`
    atan2(y, x);
    /// `Math.log`
    ln(x);
    /// `Math.log10`
    log10(x);
    /// `Math.exp`
    exp(x);
}

/// `Math.pow` / `**`: the one function whose switch from fdlibm came earlier than the others'.
#[inline]
pub fn pow(x: f64, y: f64) -> f64 {
    if profile_byte() == LEGACY { legacy::pow(x, y) } else { chrome::pow(x, y) }
}

/// `Math.tan` (radians).
#[inline]
pub fn tan_raw(x: f64) -> f64 {
    if is_fdlibm() { legacy::tan(x) } else { chrome::tan(x) }
}

/// JavaScript's `Math.round`: halves go up, -0.5 <= x < 0 gives -0.
pub fn js_round(x: f64) -> f64 {
    // V8's Float64Round: ceil, then step back if that went up by more than a half.
    let r = x.ceil();
    if r - 0.5 > x { r - 1.0 } else { r }
}

/// scratch-vm's `MathUtil.tan` before rounding: degrees, exact infinities at the poles. The angle has to be
/// reduced *before* it becomes radians: for a large one `Math.PI * angle / 180` has already lost the digits.
pub fn scratch_tan_unrounded(angle: f64) -> f64 {
    // The remainder of a smaller one is itself, and working it out takes longer than the tangent.
    let a = if angle.abs() < 360.0 { angle } else { angle % 360.0 };
    if a == -270.0 || a == 90.0 {
        return f64::INFINITY;
    }
    if a == -90.0 || a == 270.0 {
        return f64::NEG_INFINITY;
    }
    tan_raw(std::f64::consts::PI * a / 180.0)
}

/// TurboWarp's `MathUtil.tan`: [`scratch_tan_unrounded`] rounded to 10 places.
pub fn scratch_tan(angle: f64) -> f64 {
    js_round(scratch_tan_unrounded(angle) * 1e10) / 1e10
}

// ---------------------------------------------------------------------------------------------------------------
// Profile::Chrome: V8 >= 15.2, LLVM libc
// ---------------------------------------------------------------------------------------------------------------

pub mod chrome {
    const TWO_M54: f64 = f64::from_bits(0x3c90_0000_0000_0000);

    #[inline(always)]
    const fn biased_exp(x: f64) -> u64 {
        (x.to_bits() >> 52) & 0x7ff
    }

    /// llvm-libc `sin.h`; for |x| < 2^-26 it returns `multiply_add(x, -0x1.0p-54, x)` (no FMA: two roundings).
    pub fn sin(x: f64) -> f64 {
        if biased_exp(x) < 1023 - 26 {
            if x == 0.0 {
                return x + x;
            }
            return x * -TWO_M54 + x;
        }
        pxfm::f_sin(x)
    }

    /// llvm-libc `cos.h` (correctly rounded).
    pub fn cos(x: f64) -> f64 {
        pxfm::f_cos(x)
    }

    /// llvm-libc `tan.h`; for |x| < 2^-27 it returns `multiply_add(x, 0x1.0p-54, x)`.
    pub fn tan(x: f64) -> f64 {
        if biased_exp(x) < 1023 - 27 {
            if x == 0.0 {
                return x + x;
            }
            return x * TWO_M54 + x;
        }
        pxfm::f_tan(x)
    }

    /// llvm-libc `asin.h` (correctly rounded).
    pub fn asin(x: f64) -> f64 {
        pxfm::f_asin(x)
    }

    /// llvm-libc `acos.h` (correctly rounded).
    pub fn acos(x: f64) -> f64 {
        pxfm::f_acos(x)
    }

    /// llvm-libc `log.h` (correctly rounded).
    pub fn ln(x: f64) -> f64 {
        pxfm::f_log(x)
    }

    /// llvm-libc `log10.h` (correctly rounded).
    pub fn log10(x: f64) -> f64 {
        pxfm::f_log10(x)
    }

    /// llvm-libc `exp.h` (correctly rounded).
    pub fn exp(x: f64) -> f64 {
        pxfm::f_exp(x)
    }

    /// V8 `src/numbers/ieee754.cc` `math::pow` with `--use-std-math-pow` (the default): glibc's `pow`.
    pub fn pow(x: f64, y: f64) -> f64 {
        if y.is_nan() {
            return f64::NAN;
        }
        if y.is_infinite() && (x == 1.0 || x == -1.0) {
            return f64::NAN;
        }
        let x = if x.is_nan() { f64::NAN } else { x };
        if y == 2.0 {
            return x * x;
        }
        if y == 0.5 {
            return if x.is_infinite() { f64::INFINITY } else { (x + 0.0).sqrt() };
        }
        super::aor_pow::pow(x, y)
    }

    // --- llvm-libc FPUtil/double_double.h and multiply_add.h, no-FMA branches ---

    #[derive(Clone, Copy)]
    pub(super) struct Dd {
        pub lo: f64,
        pub hi: f64,
    }

    #[inline(always)]
    fn exact_add(a: f64, b: f64) -> Dd {
        let hi = a + b;
        let t = hi - a;
        Dd { hi, lo: b - t }
    }

    #[inline(always)]
    fn add(a: Dd, b: Dd) -> Dd {
        let r = exact_add(a.hi, b.hi);
        let lo = a.lo + b.lo;
        exact_add(r.hi, r.lo + lo)
    }

    #[inline(always)]
    const fn split(a: f64) -> Dd {
        const C: f64 = (1u64 << 27) as f64 + 1.0;
        let t1 = C * a;
        let t2 = a - t1;
        let hi = t1 + t2;
        Dd { hi, lo: a - hi }
    }

    /// With `F` by one FMA, which gives the same: the error of a product is a number of its own (away from
    /// underflow, which `atan`'s reduced arguments are).
    #[inline(always)]
    const fn exact_mult<const F: bool>(a: f64, b: f64) -> Dd {
        if F {
            let hi = a * b;
            return Dd { hi, lo: a.mul_add(b, -hi) };
        }
        let as_ = split(a);
        let bs = split(b);
        let hi = a * b;
        let t1 = as_.hi * bs.hi - hi;
        let t2 = as_.hi * bs.lo + t1;
        let t3 = as_.lo * bs.hi + t2;
        Dd { hi, lo: as_.lo * bs.lo + t3 }
    }

    #[inline(always)]
    fn div<const F: bool>(a: Dd, b: Dd) -> Dd {
        let q = 1.0 / b.hi;
        let hi = a.hi * q;
        let b_hi_r_hi = exact_mult::<F>(b.hi, -hi);
        let b_lo_r_hi = exact_mult::<F>(b.lo, -hi);
        let e_hi = (a.hi + b_hi_r_hi.hi) + b_hi_r_hi.lo;
        let e_lo = (a.lo + b_lo_r_hi.hi) + b_lo_r_hi.lo;
        Dd { hi, lo: q * (e_hi + e_lo) }
    }

    /// `fputil::multiply_add` without FMA.
    #[inline(always)]
    fn mla(x: f64, y: f64, z: f64) -> f64 {
        x * y + z
    }

    // --- llvm-libc math/atan_utils.h ---

    /// `ATAN_I`: atan(i/64) as (lo, hi) bits.
    #[rustfmt::skip]
    const ATAN_I: [(u64, u64); 65] = [
        (0x0000000000000000, 0x0000000000000000),
        (0xbc2220c39d4dff50, 0x3f8fff555bbb729b),
        (0xbc35ec431444912c, 0x3f9ffd55bba97625),
        (0xbc086ef8f794f105, 0x3fa7fb818430da2a),
        (0xbc3c934d86d23f1d, 0x3faff55bb72cfdea),
        (0x3c5ac4ce285df847, 0x3fb3f59f0e7c559d),
        (0xbc5cfb654c0c3d98, 0x3fb7ee182602f10f),
        (0x3c5f7b8f29a05987, 0x3fbbe39ebe6f07c3),
        (0xbc4cd37686760c17, 0x3fbfd5ba9aac2f6e),
        (0xbc4b485914dacf8c, 0x3fc1e1fafb043727),
        (0x3c661a3b0ce9281b, 0x3fc3d6eee8c6626c),
        (0xbc5054ab2c010f3d, 0x3fc5c9811e3ec26a),
        (0x3c5347b0b4f881ca, 0x3fc7b97b4bce5b02),
        (0x3c4cf601e7b4348e, 0x3fc9a6a8e96c8626),
        (0x3c217b10d2e0e5ab, 0x3fcb90d7529260a2),
        (0x3c6c648d1534597e, 0x3fcd77d5df205736),
        (0x3c68ab6e3cf7afbd, 0x3fcf5b75f92c80dd),
        (0x3c762e47390cb865, 0x3fd09dc597d86362),
        (0x3c630ca4748b1bf9, 0x3fd18bf5a30bf178),
        (0xbc7077cdd36dfc81, 0x3fd278372057ef46),
        (0xbc6963a544b672d8, 0x3fd362773707ebcc),
        (0xbc75d5e43c55b3ba, 0x3fd44aa436c2af0a),
        (0xbc62566480884082, 0x3fd530ad9951cd4a),
        (0xbc7a725715711f00, 0x3fd614840309cfe2),
        (0xbc7c63aae6f6e918, 0x3fd6f61941e4def1),
        (0x3c769c885c2b249a, 0x3fd7d5604b63b3f7),
        (0x3c7b6d0ba3748fa8, 0x3fd8b24d394a1b25),
        (0x3c79e6c988fd0a77, 0x3fd98cd5454d6b18),
        (0xbc724dec1b50b7ff, 0x3fda64eec3cc23fd),
        (0x3c7ae187b1ca5040, 0x3fdb3a911da65c6c),
        (0xbc7cc1ce70934c34, 0x3fdc0db4c94ec9f0),
        (0xbc7a2cfa4418f1ad, 0x3fdcde53432c1351),
        (0x3c7a2b7f222f65e2, 0x3fddac670561bb4f),
        (0x3c70e53dc1bf3435, 0x3fde77eb7f175a34),
        (0xbc6a3992dc382a23, 0x3fdf40dd0b541418),
        (0xbc8b32c949c9d593, 0x3fe0039c73c1a40c),
        (0xbc7d5b495f6349e6, 0x3fe0657e94db30d0),
        (0x3c5974fa13b5404f, 0x3fe0c6145b5b43da),
        (0xbc52bdaee1c0ee35, 0x3fe1255d9bfbd2a9),
        (0x3c8c621cec00c301, 0x3fe1835a88be7c13),
        (0xbc5928df287a668f, 0x3fe1e00babdefeb4),
        (0x3c6c421c9f38224e, 0x3fe23b71e2cc9e6a),
        (0xbc709e73b0c6c087, 0x3fe2958e59308e31),
        (0x3c8c5d5e9ff0cf8d, 0x3fe2ee628406cbca),
        (0x3c81021137c71102, 0x3fe345f01cce37bb),
        (0xbc82304331d8bf46, 0x3fe39c391cd4171a),
        (0x3c7ecf8b492644f0, 0x3fe3f13fb89e96f4),
        (0xbc7f76d0163f79c8, 0x3fe445065b795b56),
        (0x3c72419a87f2a458, 0x3fe4978fa3269ee1),
        (0x3c84a33dbeb3796c, 0x3fe4e8de5bb6ec04),
        (0xbc81bb74abda520c, 0x3fe538f57b89061f),
        (0xbc75e5c9d8c5a950, 0x3fe587d81f732fbb),
        (0x3c60028e4bc5e7ca, 0x3fe5d58987169b18),
        (0xbc62b785350ee8c1, 0x3fe6220d115d7b8e),
        (0xbc76ea6febe8bbba, 0x3fe66d663923e087),
        (0xbc8a80386188c50e, 0x3fe6b798920b3d99),
        (0xbc78c34d25aadef6, 0x3fe700a7c5784634),
        (0x3c47b2a6165884a1, 0x3fe748978fba8e0f),
        (0x3c8406a089803740, 0x3fe78f6bbd5d315e),
        (0x3c8560821e2f3aa9, 0x3fe7d528289fa093),
        (0xbc7bf76229d3b917, 0x3fe819d0b7158a4d),
        (0x3c66b66e7fc8b8c3, 0x3fe85d69576cc2c5),
        (0xbc855b9a5e177a1b, 0x3fe89ff5ff57f1f8),
        (0xbc7ec182ab042f61, 0x3fe8e17aa99cc05e),
        (0x3c81a62633145c07, 0x3fe921fb54442d18),
    ];

    #[inline(always)]
    fn atan_i(i: usize) -> Dd {
        Dd { lo: f64::from_bits(ATAN_I[i].0), hi: f64::from_bits(ATAN_I[i].1) }
    }

    /// The whole number nearest to `x`, which is from 0 to 64 (halves go to the even one), as an index and as itself.
    /// Next to 2^52 numbers are whole and have that number in their lowest bits; `round` and `as` take longer.
    #[inline(always)]
    pub(super) fn nearest(x: f64) -> (usize, f64) {
        const WHOLE: f64 = (1u64 << 52) as f64;
        let sum = x + WHOLE;
        ((sum.to_bits() & 127) as usize, sum - WHOLE)
    }

    #[inline(always)]
    fn atan_eval(x: Dd) -> Dd {
        let x_hi_sq = x.hi * x.hi;
        // c0 ~ x_hi^2 * 1/5 - 1/3, c1 ~ x_hi^2 * 1/9 - 1/7
        let c0 = mla(x_hi_sq, f64::from_bits(0x3fc9_9999_9999_999a), -f64::from_bits(0x3fd5_5555_5555_5555));
        let c1 = mla(x_hi_sq, f64::from_bits(0x3fbc_71c7_1c71_c71c), -f64::from_bits(0x3fc2_4924_9249_2492));
        let x_hi_3 = x_hi_sq * x.hi;
        let x_hi_4 = x_hi_sq * x_hi_sq;
        let d0 = mla(x_hi_4, c1, c0);
        let d1 = mla(x_hi_4 - x_hi_sq, x.lo, x.lo);
        Dd { hi: x.hi, lo: mla(x_hi_3, d0, d1) }
    }

    const PI_OVER_2: Dd = Dd { lo: f64::from_bits(0x3c91_a626_3314_5c07), hi: f64::from_bits(0x3ff9_21fb_5444_2d18) };
    const MPI_OVER_2: Dd = Dd { lo: -PI_OVER_2.lo, hi: -PI_OVER_2.hi };

    // --- Double-doubles while this is compiled, for the tables of `fused` ---

    /// a * b within 2^-102 or so.
    pub(super) const fn times(a: Dd, b: Dd) -> Dd {
        let p = exact_mult::<false>(a.hi, b.hi);
        two_sum(p.hi, p.lo + (a.hi * b.lo + a.lo * b.hi))
    }

    /// `exact_add`, for any a and b.
    const fn two_sum(a: f64, b: f64) -> Dd {
        let hi = a + b;
        let t = hi - a;
        Dd { hi, lo: (a - (hi - t)) + (b - t) }
    }

    pub(super) const fn plus(a: Dd, b: Dd) -> Dd {
        let (hi, lo) = (two_sum(a.hi, b.hi), two_sum(a.lo, b.lo));
        let s = two_sum(hi.hi, hi.lo + lo.hi);
        two_sum(s.hi, s.lo + lo.lo)
    }

    pub(super) const fn over(a: Dd, b: Dd) -> Dd {
        // Three steps of long division.
        let mut q = Dd { hi: a.hi / b.hi, lo: 0.0 };
        let mut i = 0;
        while i < 3 {
            let left = plus(a, times(q, Dd { hi: -b.hi, lo: -b.lo }));
            q = plus(q, Dd { hi: left.hi / b.hi, lo: 0.0 });
            i += 1;
        }
        q
    }

    /// atan(c), c > 0, as (hi, lo) with an error of some 2^-100.
    pub(super) const fn precise_atan(c: f64) -> (f64, f64) {
        const ONE: Dd = Dd { hi: 1.0, lo: 0.0 };
        let c = Dd { hi: c, lo: 0.0 };
        let x = if c.hi > 1.0 { over(ONE, c) } else { c };
        let i = (x.hi * 64.0 + 0.5) as usize;
        let k = i as f64 / 64.0;
        let t = over(plus(x, Dd { hi: -k, lo: 0.0 }), plus(ONE, times(x, Dd { hi: k, lo: 0.0 })));
        let (w, mut p, mut n) = (times(t, t), Dd { hi: 0.0, lo: 0.0 }, 17.0);
        while n > 0.0 {
            // 1/n - w * p
            let wp = times(w, p);
            p = plus(over(ONE, Dd { hi: n, lo: 0.0 }), Dd { hi: -wp.hi, lo: -wp.lo });
            n -= 2.0;
        }
        let a = plus(Dd { lo: f64::from_bits(ATAN_I[i].0), hi: f64::from_bits(ATAN_I[i].1) }, times(t, p));
        let a = if c.hi > 1.0 { plus(PI_OVER_2, Dd { hi: -a.hi, lo: -a.lo }) } else { a };
        (a.hi, a.lo)
    }

    /// sin(k * pi / 128), 0 <= k < 256, as (hi, lo) with an error of some 2^-100.
    pub(super) const fn precise_sin(k: usize) -> (f64, f64) {
        let (sign, k) = if k < 128 { (1.0, k) } else { (-1.0, k - 128) };
        let k = if k > 64 { 128 - k } else { k };
        // By the series of the sine up to pi / 4, then by that of the cosine: 1 - t^2 / (n (n - 1)) * (1 - ...).
        let (near, mut n) = if k <= 32 { (k, 27.0) } else { (64 - k, 26.0) };
        let t = times(PI_OVER_2, Dd { hi: near as f64 / 64.0, lo: 0.0 });
        let w = times(t, t);
        let mut p = Dd { hi: 1.0, lo: 0.0 };
        while n > 1.0 {
            let term = over(times(w, p), Dd { hi: -n * (n - 1.0), lo: 0.0 });
            p = plus(Dd { hi: 1.0, lo: 0.0 }, term);
            n -= 2.0;
        }
        let r = if k <= 32 { times(t, p) } else { p };
        (sign * r.hi, sign * r.lo)
    }

    /// llvm-libc `math/atan.h`.
    pub fn atan(x: f64) -> f64 {
        #[cfg(target_arch = "x86_64")]
        if super::has_fma() {
            #[target_feature(enable = "fma,avx2")]
            fn with_fma(x: f64) -> f64 { atan_impl::<true>(x) }
            // SAFETY: the processor has both.
            return unsafe { with_fma(x) };
        }
        atan_impl::<{ cfg!(target_arch = "aarch64") }>(x)
    }

    #[cfg(test)]
    pub fn atan_without_fma(x: f64) -> f64 { atan_impl::<false>(x) }

    #[inline(always)]
    fn atan_impl<const F: bool>(x: f64) -> f64 {
        const IS_NEG: [f64; 2] = [1.0, -1.0];
        let bits = x.to_bits();
        let x_sign = (bits >> 63) as usize;
        let x_abs = bits & !(1u64 << 63);
        let x_exp = (x_abs >> 52) as i32 - 1023;
        if x_exp < 0 {
            if x_exp < -26 {
                if x == 0.0 {
                    return x;
                }
                return mla(-TWO_M54, x, x);
            }
            let x_d = f64::from_bits(x_abs);
            let (idx, k) = nearest(64.0 * x_d);
            let k = k * (1.0 / 64.0);
            let num = Dd { lo: 0.0, hi: x_d - k };
            let den_hi = mla(x_d, k, 1.0);
            let prod = exact_mult::<F>(x_d, k);
            let den = Dd { hi: den_hi, lo: ((1.0 - den_hi) + prod.hi) + prod.lo };
            let x_r = div::<F>(num, den);
            let p = atan_eval(x_r);
            let c0 = exact_add(atan_i(idx).hi, p.hi);
            let c1 = c0.lo + (atan_i(idx).lo + p.lo);
            return IS_NEG[x_sign] * (c0.hi + c1);
        }
        if x_exp >= 53 {
            if x.is_nan() {
                return x;
            }
            return mla(IS_NEG[x_sign], PI_OVER_2.hi, IS_NEG[x_sign] * PI_OVER_2.lo);
        }
        let x_d = f64::from_bits(x_abs);
        let y = 1.0 / x_d;
        let (idx, k) = nearest(64.0 * y);
        let k = k * (1.0 / 64.0);
        let den = exact_add(x_d, k);
        let num_hi = mla(-x_d, k, 1.0);
        let prod = exact_mult::<F>(x_d, k);
        let num = Dd { hi: num_hi, lo: ((1.0 - num_hi) - prod.hi) - prod.lo };
        let x_r = div::<F>(num, den);
        let p = atan_eval(x_r);
        let c0 = exact_add(MPI_OVER_2.hi, atan_i(idx).hi);
        let c1 = exact_add(c0.hi, p.hi);
        let c2 = c1.lo + (c0.lo + p.lo) + (atan_i(idx).lo + MPI_OVER_2.lo);
        IS_NEG[1 - x_sign] * (c1.hi + c2)
    }

    /// llvm-libc `math/atan2.h`.
    pub fn atan2(y: f64, x: f64) -> f64 {
        const IS_NEG: [f64; 2] = [1.0, -1.0];
        const ZERO: Dd = Dd { lo: 0.0, hi: 0.0 };
        const MZERO: Dd = Dd { lo: -0.0, hi: -0.0 };
        const PI: Dd = Dd { lo: f64::from_bits(0x3ca1_a626_3314_5c07), hi: f64::from_bits(0x4009_21fb_5444_2d18) };
        const MPI: Dd = Dd { lo: -PI.lo, hi: -PI.hi };
        const PI_OVER_4: Dd =
            Dd { lo: f64::from_bits(0x3c81_a626_3314_5c07), hi: f64::from_bits(0x3fe9_21fb_5444_2d18) };
        const THREE_PI_OVER_4: Dd =
            Dd { lo: f64::from_bits(0x3c9a_7939_4c9e_8a0a), hi: f64::from_bits(0x4002_d97c_7f33_21d2) };
        // CONST_ADJ[x_sign][y_sign][recip]
        const CONST_ADJ: [[[Dd; 2]; 2]; 2] =
            [[[ZERO, MPI_OVER_2], [MZERO, MPI_OVER_2]], [[MPI, PI_OVER_2], [MPI, PI_OVER_2]]];
        // EXCEPTS[y_except][x_except][x_is_neg], with 0: zero, 1: finite non-zero, 2: infinity
        const EXCEPTS: [[[Dd; 2]; 3]; 3] = [
            [[ZERO, PI], [ZERO, PI], [ZERO, PI]],
            [[PI_OVER_2, PI_OVER_2], [ZERO, ZERO], [ZERO, PI]],
            [[PI_OVER_2, PI_OVER_2], [PI_OVER_2, PI_OVER_2], [PI_OVER_4, THREE_PI_OVER_4]],
        ];

        let (xb, yb) = (x.to_bits(), y.to_bits());
        let x_sign = (xb >> 63) as usize;
        let y_sign = (yb >> 63) as usize;
        let x_abs = xb & !(1u64 << 63);
        let y_abs = yb & !(1u64 << 63);
        let recip = x_abs < y_abs;
        let min_abs = if recip { x_abs } else { y_abs };
        let max_abs = if !recip { x_abs } else { y_abs };
        let mut min_exp = (min_abs >> 52) as u32;
        let mut max_exp = (max_abs >> 52) as u32;
        let mut num = f64::from_bits(min_abs);
        let mut den = f64::from_bits(max_abs);

        if max_exp > 0x7ff - 128 || min_exp < 128 {
            if x.is_nan() || y.is_nan() {
                return f64::NAN;
            }
            let x_except = if x == 0.0 { 0 } else if f64::from_bits(x_abs).is_infinite() { 2 } else { 1 };
            let y_except = if y == 0.0 { 0 } else if f64::from_bits(y_abs).is_infinite() { 2 } else { 1 };
            if x_except != 1 || y_except != 1 {
                let r = EXCEPTS[y_except][x_except][x_sign];
                return mla(IS_NEG[y_sign], r.hi, IS_NEG[y_sign] * r.lo);
            }
            let scale_up = min_exp < 128;
            let scale_down = max_exp > 0x7ff - 128;
            // At least one input is denormal or huge: scale both by a power of 2.
            if scale_up {
                num *= f64::from_bits(0x43f0_0000_0000_0000); // 2^64
                if !scale_down {
                    den *= f64::from_bits(0x43f0_0000_0000_0000);
                }
            } else if scale_down {
                den *= f64::from_bits(0x3bf0_0000_0000_0000); // 2^-64
                if !scale_up {
                    num *= f64::from_bits(0x3bf0_0000_0000_0000);
                }
            }
            min_exp = (num.to_bits() >> 52) as u32;
            max_exp = (den.to_bits() >> 52) as u32;
        }

        let final_sign = IS_NEG[((x_sign != y_sign) != recip) as usize];
        let const_term = CONST_ADJ[x_sign][y_sign][recip as usize];
        let exp_diff = max_exp.wrapping_sub(min_exp);
        if exp_diff > 54 {
            return mla(final_sign, const_term.hi, final_sign * (const_term.lo + num / den));
        }
        let k = (64.0 * num / den).round_ties_even();
        let idx = k as usize;
        let k = k * (1.0 / 64.0);
        let num_k = exact_mult::<false>(num, k);
        let den_k = exact_mult::<false>(den, k);
        let num_dd = exact_add(num - den_k.hi, -den_k.lo);
        let mut den_dd = exact_add(den, num_k.hi);
        den_dd.lo += num_k.lo;
        let q = div::<false>(num_dd, den_dd);
        let p = atan_eval(q);
        let r = add(const_term, add(atan_i(idx), p));
        r.hi * final_sign + r.lo * final_sign
    }
}

// ---------------------------------------------------------------------------------------------------------------
// glibc's pow (Profile::Chrome on Linux)
// ---------------------------------------------------------------------------------------------------------------

mod aor_pow {
    //! ARM optimized-routines `math/scalar/ha/pow.c` (Copyright (c) 2018-2026, Arm Limited,
    //! SPDX-License-Identifier: MIT OR Apache-2.0 WITH LLVM-exception), which is glibc's
    //! `sysdeps/ieee754/dbl-64/e_pow.c`. glibc's x86-64 ifunc runs `__pow_fma` (built with `-mfma -mavx2`, so GCC
    //! fuses the multiply-adds marked `fma` below, as read from the disassembly of glibc 2.39's libm) on CPUs with
    //! FMA and AVX2, and the plain SSE2 build otherwise. Tables: `pow_log_data.c` and `exp_data.c` (N = 128).

    pub(super) const OFF: u64 = 0x3fe6955500000000;
    pub(super) const LN2HI: f64 = f64::from_bits(0x3fe62e42fefa3800);
    pub(super) const LN2LO: f64 = f64::from_bits(0x3d2ef35793c76730);
    const A: [f64; 7] = [
        f64::from_bits(0xbfe0000000000000),
        f64::from_bits(0xbfe5555555555560),
        f64::from_bits(0x3fe0000000000006),
        f64::from_bits(0x3fe999999959554e),
        f64::from_bits(0xbfe555555529a47a),
        f64::from_bits(0xbff2495b9b4845e9),
        f64::from_bits(0x3ff0002b8b263fc3),
    ];
    pub(super) const INV_LN2N: f64 = f64::from_bits(0x40671547652b82fe);
    pub(super) const SHIFT: f64 = f64::from_bits(0x4338000000000000);
    const NEG_LN2HIN: f64 = f64::from_bits(0xbf762e42fefa0000);
    const NEG_LN2LON: f64 = f64::from_bits(0xbd0cf79abc9e3b3a);
    pub(super) const C2: f64 = f64::from_bits(0x3fdffffffffffdbd);
    pub(super) const C3: f64 = f64::from_bits(0x3fc555555555543c);
    pub(super) const C4: f64 = f64::from_bits(0x3fa55555cf172b91);
    pub(super) const C5: f64 = f64::from_bits(0x3f81111167a4d017);
    const SIGN_BIAS: u64 = 0x800 << 7;
    const ONE_BITS: u64 = 0x3ff0000000000000;
    const INF_BITS: u64 = 0x7ff0000000000000;

    /// `__exp_data.tab` (N = 128): pairs of (tail bits, scale bits) for 2^(k/N).
    #[rustfmt::skip]
    pub(super) const EXP_TAB: [u64; 256] = [
        0x0000000000000000, 0x3ff0000000000000, 0x3c9b3b4f1a88bf6e, 0x3feff63da9fb3335,
        0xbc7160139cd8dc5d, 0x3fefec9a3e778061, 0xbc905e7a108766d1, 0x3fefe315e86e7f85,
        0x3c8cd2523567f613, 0x3fefd9b0d3158574, 0xbc8bce8023f98efa, 0x3fefd06b29ddf6de,
        0x3c60f74e61e6c861, 0x3fefc74518759bc8, 0x3c90a3e45b33d399, 0x3fefbe3ecac6f383,
        0x3c979aa65d837b6d, 0x3fefb5586cf9890f, 0x3c8eb51a92fdeffc, 0x3fefac922b7247f7,
        0x3c3ebe3d702f9cd1, 0x3fefa3ec32d3d1a2, 0xbc6a033489906e0b, 0x3fef9b66affed31b,
        0xbc9556522a2fbd0e, 0x3fef9301d0125b51, 0xbc5080ef8c4eea55, 0x3fef8abdc06c31cc,
        0xbc91c923b9d5f416, 0x3fef829aaea92de0, 0x3c80d3e3e95c55af, 0x3fef7a98c8a58e51,
        0xbc801b15eaa59348, 0x3fef72b83c7d517b, 0xbc8f1ff055de323d, 0x3fef6af9388c8dea,
        0x3c8b898c3f1353bf, 0x3fef635beb6fcb75, 0xbc96d99c7611eb26, 0x3fef5be084045cd4,
        0x3c9aecf73e3a2f60, 0x3fef54873168b9aa, 0xbc8fe782cb86389d, 0x3fef4d5022fcd91d,
        0x3c8a6f4144a6c38d, 0x3fef463b88628cd6, 0x3c807a05b0e4047d, 0x3fef3f49917ddc96,
        0x3c968efde3a8a894, 0x3fef387a6e756238, 0x3c875e18f274487d, 0x3fef31ce4fb2a63f,
        0x3c80472b981fe7f2, 0x3fef2b4565e27cdd, 0xbc96b87b3f71085e, 0x3fef24dfe1f56381,
        0x3c82f7e16d09ab31, 0x3fef1e9df51fdee1, 0xbc3d219b1a6fbffa, 0x3fef187fd0dad990,
        0x3c8b3782720c0ab4, 0x3fef1285a6e4030b, 0x3c6e149289cecb8f, 0x3fef0cafa93e2f56,
        0x3c834d754db0abb6, 0x3fef06fe0a31b715, 0x3c864201e2ac744c, 0x3fef0170fc4cd831,
        0x3c8fdd395dd3f84a, 0x3feefc08b26416ff, 0xbc86a3803b8e5b04, 0x3feef6c55f929ff1,
        0xbc924aedcc4b5068, 0x3feef1a7373aa9cb, 0xbc9907f81b512d8e, 0x3feeecae6d05d866,
        0xbc71d1e83e9436d2, 0x3feee7db34e59ff7, 0xbc991919b3ce1b15, 0x3feee32dc313a8e5,
        0x3c859f48a72a4c6d, 0x3feedea64c123422, 0xbc9312607a28698a, 0x3feeda4504ac801c,
        0xbc58a78f4817895b, 0x3feed60a21f72e2a, 0xbc7c2c9b67499a1b, 0x3feed1f5d950a897,
        0x3c4363ed60c2ac11, 0x3feece086061892d, 0x3c9666093b0664ef, 0x3feeca41ed1d0057,
        0x3c6ecce1daa10379, 0x3feec6a2b5c13cd0, 0x3c93ff8e3f0f1230, 0x3feec32af0d7d3de,
        0x3c7690cebb7aafb0, 0x3feebfdad5362a27, 0x3c931dbdeb54e077, 0x3feebcb299fddd0d,
        0xbc8f94340071a38e, 0x3feeb9b2769d2ca7, 0xbc87deccdc93a349, 0x3feeb6daa2cf6642,
        0xbc78dec6bd0f385f, 0x3feeb42b569d4f82, 0xbc861246ec7b5cf6, 0x3feeb1a4ca5d920f,
        0x3c93350518fdd78e, 0x3feeaf4736b527da, 0x3c7b98b72f8a9b05, 0x3feead12d497c7fd,
        0x3c9063e1e21c5409, 0x3feeab07dd485429, 0x3c34c7855019c6ea, 0x3feea9268a5946b7,
        0x3c9432e62b64c035, 0x3feea76f15ad2148, 0xbc8ce44a6199769f, 0x3feea5e1b976dc09,
        0xbc8c33c53bef4da8, 0x3feea47eb03a5585, 0xbc845378892be9ae, 0x3feea34634ccc320,
        0xbc93cedd78565858, 0x3feea23882552225, 0x3c5710aa807e1964, 0x3feea155d44ca973,
        0xbc93b3efbf5e2228, 0x3feea09e667f3bcd, 0xbc6a12ad8734b982, 0x3feea012750bdabf,
        0xbc6367efb86da9ee, 0x3fee9fb23c651a2f, 0xbc80dc3d54e08851, 0x3fee9f7df9519484,
        0xbc781f647e5a3ecf, 0x3fee9f75e8ec5f74, 0xbc86ee4ac08b7db0, 0x3fee9f9a48a58174,
        0xbc8619321e55e68a, 0x3fee9feb564267c9, 0x3c909ccb5e09d4d3, 0x3feea0694fde5d3f,
        0xbc7b32dcb94da51d, 0x3feea11473eb0187, 0x3c94ecfd5467c06b, 0x3feea1ed0130c132,
        0x3c65ebe1abd66c55, 0x3feea2f336cf4e62, 0xbc88a1c52fb3cf42, 0x3feea427543e1a12,
        0xbc9369b6f13b3734, 0x3feea589994cce13, 0xbc805e843a19ff1e, 0x3feea71a4623c7ad,
        0xbc94d450d872576e, 0x3feea8d99b4492ed, 0x3c90ad675b0e8a00, 0x3feeaac7d98a6699,
        0x3c8db72fc1f0eab4, 0x3feeace5422aa0db, 0xbc65b6609cc5e7ff, 0x3feeaf3216b5448c,
        0x3c7bf68359f35f44, 0x3feeb1ae99157736, 0xbc93091fa71e3d83, 0x3feeb45b0b91ffc6,
        0xbc5da9b88b6c1e29, 0x3feeb737b0cdc5e5, 0xbc6c23f97c90b959, 0x3feeba44cbc8520f,
        0xbc92434322f4f9aa, 0x3feebd829fde4e50, 0xbc85ca6cd7668e4b, 0x3feec0f170ca07ba,
        0x3c71affc2b91ce27, 0x3feec49182a3f090, 0x3c6dd235e10a73bb, 0x3feec86319e32323,
        0xbc87c50422622263, 0x3feecc667b5de565, 0x3c8b1c86e3e231d5, 0x3feed09bec4a2d33,
        0xbc91bbd1d3bcbb15, 0x3feed503b23e255d, 0x3c90cc319cee31d2, 0x3feed99e1330b358,
        0x3c8469846e735ab3, 0x3feede6b5579fdbf, 0xbc82dfcd978e9db4, 0x3feee36bbfd3f37a,
        0x3c8c1a7792cb3387, 0x3feee89f995ad3ad, 0xbc907b8f4ad1d9fa, 0x3feeee07298db666,
        0xbc55c3d956dcaeba, 0x3feef3a2b84f15fb, 0xbc90a40e3da6f640, 0x3feef9728de5593a,
        0xbc68d6f438ad9334, 0x3feeff76f2fb5e47, 0xbc91eee26b588a35, 0x3fef05b030a1064a,
        0x3c74ffd70a5fddcd, 0x3fef0c1e904bc1d2, 0xbc91bdfbfa9298ac, 0x3fef12c25bd71e09,
        0x3c736eae30af0cb3, 0x3fef199bdd85529c, 0x3c8ee3325c9ffd94, 0x3fef20ab5fffd07a,
        0x3c84e08fd10959ac, 0x3fef27f12e57d14b, 0x3c63cdaf384e1a67, 0x3fef2f6d9406e7b5,
        0x3c676b2c6c921968, 0x3fef3720dcef9069, 0xbc808a1883ccb5d2, 0x3fef3f0b555dc3fa,
        0xbc8fad5d3ffffa6f, 0x3fef472d4a07897c, 0xbc900dae3875a949, 0x3fef4f87080d89f2,
        0x3c74a385a63d07a7, 0x3fef5818dcfba487, 0xbc82919e2040220f, 0x3fef60e316c98398,
        0x3c8e5a50d5c192ac, 0x3fef69e603db3285, 0x3c843a59ac016b4b, 0x3fef7321f301b460,
        0xbc82d52107b43e1f, 0x3fef7c97337b9b5f, 0xbc892ab93b470dc9, 0x3fef864614f5a129,
        0x3c74b604603a88d3, 0x3fef902ee78b3ff6, 0x3c83c5ec519d7271, 0x3fef9a51fbc74c83,
        0xbc8ff7128fd391f0, 0x3fefa4afa2a490da, 0xbc8dae98e223747d, 0x3fefaf482d8e67f1,
        0x3c8ec3bc41aa2008, 0x3fefba1bee615a27, 0x3c842b94c3a9eb32, 0x3fefc52b376bba97,
        0x3c8a64a931d185ee, 0x3fefd0765b6e4540, 0xbc8e37bae43be3ed, 0x3fefdbfdad9cbe14,
        0x3c77893b4d91cd9d, 0x3fefe7c1819e90d8, 0x3c5305c14160cc89, 0x3feff3c22b8f71f1,
    ];
    /// `__pow_log_data.tab` (N = 128): (invc, logc, logctail) bits.
    #[rustfmt::skip]
    pub(super) const LOG_TAB: [[u64; 3]; 128] = [
        [0x3ff6a00000000000, 0xbfd62c82f2b9c800, 0x3cfab42428375680],
        [0x3ff6800000000000, 0xbfd5d1bdbf580800, 0xbd1ca508d8e0f720],
        [0x3ff6600000000000, 0xbfd5767717455800, 0xbd2362a4d5b6506d],
        [0x3ff6400000000000, 0xbfd51aad872df800, 0xbce684e49eb067d5],
        [0x3ff6200000000000, 0xbfd4be5f95777800, 0xbd041b6993293ee0],
        [0x3ff6000000000000, 0xbfd4618bc21c6000, 0x3d13d82f484c84cc],
        [0x3ff5e00000000000, 0xbfd404308686a800, 0x3cdc42f3ed820b3a],
        [0x3ff5c00000000000, 0xbfd3a64c55694800, 0x3d20b1c686519460],
        [0x3ff5a00000000000, 0xbfd347dd9a988000, 0x3d25594dd4c58092],
        [0x3ff5800000000000, 0xbfd2e8e2bae12000, 0x3d267b1e99b72bd8],
        [0x3ff5600000000000, 0xbfd2895a13de8800, 0x3d15ca14b6cfb03f],
        [0x3ff5600000000000, 0xbfd2895a13de8800, 0x3d15ca14b6cfb03f],
        [0x3ff5400000000000, 0xbfd22941fbcf7800, 0xbd165a242853da76],
        [0x3ff5200000000000, 0xbfd1c898c1699800, 0xbd1fafbc68e75404],
        [0x3ff5000000000000, 0xbfd1675cababa800, 0x3d1f1fc63382a8f0],
        [0x3ff4e00000000000, 0xbfd1058bf9ae4800, 0xbd26a8c4fd055a66],
        [0x3ff4c00000000000, 0xbfd0a324e2739000, 0xbd0c6bee7ef4030e],
        [0x3ff4a00000000000, 0xbfd0402594b4d000, 0xbcf036b89ef42d7f],
        [0x3ff4a00000000000, 0xbfd0402594b4d000, 0xbcf036b89ef42d7f],
        [0x3ff4800000000000, 0xbfcfb9186d5e4000, 0x3d0d572aab993c87],
        [0x3ff4600000000000, 0xbfcef0adcbdc6000, 0x3d2b26b79c86af24],
        [0x3ff4400000000000, 0xbfce27076e2af000, 0xbd172f4f543fff10],
        [0x3ff4200000000000, 0xbfcd5c216b4fc000, 0x3d21ba91bbca681b],
        [0x3ff4000000000000, 0xbfcc8ff7c79aa000, 0x3d27794f689f8434],
        [0x3ff4000000000000, 0xbfcc8ff7c79aa000, 0x3d27794f689f8434],
        [0x3ff3e00000000000, 0xbfcbc286742d9000, 0x3d194eb0318bb78f],
        [0x3ff3c00000000000, 0xbfcaf3c94e80c000, 0x3cba4e633fcd9066],
        [0x3ff3a00000000000, 0xbfca23bc1fe2b000, 0xbd258c64dc46c1ea],
        [0x3ff3a00000000000, 0xbfca23bc1fe2b000, 0xbd258c64dc46c1ea],
        [0x3ff3800000000000, 0xbfc9525a9cf45000, 0xbd2ad1d904c1d4e3],
        [0x3ff3600000000000, 0xbfc87fa06520d000, 0x3d2bbdbf7fdbfa09],
        [0x3ff3400000000000, 0xbfc7ab890210e000, 0x3d2bdb9072534a58],
        [0x3ff3400000000000, 0xbfc7ab890210e000, 0x3d2bdb9072534a58],
        [0x3ff3200000000000, 0xbfc6d60fe719d000, 0xbd10e46aa3b2e266],
        [0x3ff3000000000000, 0xbfc5ff3070a79000, 0xbd1e9e439f105039],
        [0x3ff3000000000000, 0xbfc5ff3070a79000, 0xbd1e9e439f105039],
        [0x3ff2e00000000000, 0xbfc526e5e3a1b000, 0xbd20de8b90075b8f],
        [0x3ff2c00000000000, 0xbfc44d2b6ccb8000, 0x3d170cc16135783c],
        [0x3ff2c00000000000, 0xbfc44d2b6ccb8000, 0x3d170cc16135783c],
        [0x3ff2a00000000000, 0xbfc371fc201e9000, 0x3cf178864d27543a],
        [0x3ff2800000000000, 0xbfc29552f81ff000, 0xbd248d301771c408],
        [0x3ff2600000000000, 0xbfc1b72ad52f6000, 0xbd2e80a41811a396],
        [0x3ff2600000000000, 0xbfc1b72ad52f6000, 0xbd2e80a41811a396],
        [0x3ff2400000000000, 0xbfc0d77e7cd09000, 0x3d0a699688e85bf4],
        [0x3ff2400000000000, 0xbfc0d77e7cd09000, 0x3d0a699688e85bf4],
        [0x3ff2200000000000, 0xbfbfec9131dbe000, 0xbd2575545ca333f2],
        [0x3ff2000000000000, 0xbfbe27076e2b0000, 0x3d2a342c2af0003c],
        [0x3ff2000000000000, 0xbfbe27076e2b0000, 0x3d2a342c2af0003c],
        [0x3ff1e00000000000, 0xbfbc5e548f5bc000, 0xbd1d0c57585fbe06],
        [0x3ff1c00000000000, 0xbfba926d3a4ae000, 0x3d253935e85baac8],
        [0x3ff1c00000000000, 0xbfba926d3a4ae000, 0x3d253935e85baac8],
        [0x3ff1a00000000000, 0xbfb8c345d631a000, 0x3d137c294d2f5668],
        [0x3ff1a00000000000, 0xbfb8c345d631a000, 0x3d137c294d2f5668],
        [0x3ff1800000000000, 0xbfb6f0d28ae56000, 0xbd269737c93373da],
        [0x3ff1600000000000, 0xbfb51b073f062000, 0x3d1f025b61c65e57],
        [0x3ff1600000000000, 0xbfb51b073f062000, 0x3d1f025b61c65e57],
        [0x3ff1400000000000, 0xbfb341d7961be000, 0x3d2c5edaccf913df],
        [0x3ff1400000000000, 0xbfb341d7961be000, 0x3d2c5edaccf913df],
        [0x3ff1200000000000, 0xbfb16536eea38000, 0x3d147c5e768fa309],
        [0x3ff1000000000000, 0xbfaf0a30c0118000, 0x3d2d599e83368e91],
        [0x3ff1000000000000, 0xbfaf0a30c0118000, 0x3d2d599e83368e91],
        [0x3ff0e00000000000, 0xbfab42dd71198000, 0x3d1c827ae5d6704c],
        [0x3ff0e00000000000, 0xbfab42dd71198000, 0x3d1c827ae5d6704c],
        [0x3ff0c00000000000, 0xbfa77458f632c000, 0xbd2cfc4634f2a1ee],
        [0x3ff0c00000000000, 0xbfa77458f632c000, 0xbd2cfc4634f2a1ee],
        [0x3ff0a00000000000, 0xbfa39e87b9fec000, 0x3cf502b7f526feaa],
        [0x3ff0a00000000000, 0xbfa39e87b9fec000, 0x3cf502b7f526feaa],
        [0x3ff0800000000000, 0xbf9f829b0e780000, 0xbd2980267c7e09e4],
        [0x3ff0800000000000, 0xbf9f829b0e780000, 0xbd2980267c7e09e4],
        [0x3ff0600000000000, 0xbf97b91b07d58000, 0xbd288d5493faa639],
        [0x3ff0400000000000, 0xbf8fc0a8b0fc0000, 0xbcdf1e7cf6d3a69c],
        [0x3ff0400000000000, 0xbf8fc0a8b0fc0000, 0xbcdf1e7cf6d3a69c],
        [0x3ff0200000000000, 0xbf7fe02a6b100000, 0xbd19e23f0dda40e4],
        [0x3ff0200000000000, 0xbf7fe02a6b100000, 0xbd19e23f0dda40e4],
        [0x3ff0000000000000, 0x0000000000000000, 0x0000000000000000],
        [0x3ff0000000000000, 0x0000000000000000, 0x0000000000000000],
        [0x3fefc00000000000, 0x3f80101575890000, 0xbd10c76b999d2be8],
        [0x3fef800000000000, 0x3f90205658938000, 0xbd23dc5b06e2f7d2],
        [0x3fef400000000000, 0x3f98492528c90000, 0xbd2aa0ba325a0c34],
        [0x3fef000000000000, 0x3fa0415d89e74000, 0x3d0111c05cf1d753],
        [0x3feec00000000000, 0x3fa466aed42e0000, 0xbd2c167375bdfd28],
        [0x3fee800000000000, 0x3fa894aa149fc000, 0xbd197995d05a267d],
        [0x3fee400000000000, 0x3faccb73cdddc000, 0xbd1a68f247d82807],
        [0x3fee200000000000, 0x3faeea31c006c000, 0xbd0e113e4fc93b7b],
        [0x3fede00000000000, 0x3fb1973bd1466000, 0xbd25325d560d9e9b],
        [0x3feda00000000000, 0x3fb3bdf5a7d1e000, 0x3d2cc85ea5db4ed7],
        [0x3fed600000000000, 0x3fb5e95a4d97a000, 0xbd2c69063c5d1d1e],
        [0x3fed400000000000, 0x3fb700d30aeac000, 0x3cec1e8da99ded32],
        [0x3fed000000000000, 0x3fb9335e5d594000, 0x3d23115c3abd47da],
        [0x3fecc00000000000, 0x3fbb6ac88dad6000, 0xbd1390802bf768e5],
        [0x3feca00000000000, 0x3fbc885801bc4000, 0x3d2646d1c65aacd3],
        [0x3fec600000000000, 0x3fbec739830a2000, 0xbd2dc068afe645e0],
        [0x3fec400000000000, 0x3fbfe89139dbe000, 0xbd2534d64fa10afd],
        [0x3fec000000000000, 0x3fc1178e8227e000, 0x3d21ef78ce2d07f2],
        [0x3febe00000000000, 0x3fc1aa2b7e23f000, 0x3d2ca78e44389934],
        [0x3feba00000000000, 0x3fc2d1610c868000, 0x3d039d6ccb81b4a1],
        [0x3feb800000000000, 0x3fc365fcb0159000, 0x3cc62fa8234b7289],
        [0x3feb400000000000, 0x3fc4913d8333b000, 0x3d25837954fdb678],
        [0x3feb200000000000, 0x3fc527e5e4a1b000, 0x3d2633e8e5697dc7],
        [0x3feae00000000000, 0x3fc6574ebe8c1000, 0x3d19cf8b2c3c2e78],
        [0x3feac00000000000, 0x3fc6f0128b757000, 0xbd25118de59c21e1],
        [0x3feaa00000000000, 0x3fc7898d85445000, 0xbd1c661070914305],
        [0x3fea600000000000, 0x3fc8beafeb390000, 0xbd073d54aae92cd1],
        [0x3fea400000000000, 0x3fc95a5adcf70000, 0x3d07f22858a0ff6f],
        [0x3fea000000000000, 0x3fca93ed3c8ae000, 0xbd28724350562169],
        [0x3fe9e00000000000, 0x3fcb31d8575bd000, 0xbd0c358d4eace1aa],
        [0x3fe9c00000000000, 0x3fcbd087383be000, 0xbd2d4bc4595412b6],
        [0x3fe9a00000000000, 0x3fcc6ffbc6f01000, 0xbcf1ec72c5962bd2],
        [0x3fe9600000000000, 0x3fcdb13db0d49000, 0xbd2aff2af715b035],
        [0x3fe9400000000000, 0x3fce530effe71000, 0x3cc212276041f430],
        [0x3fe9200000000000, 0x3fcef5ade4dd0000, 0xbcca211565bb8e11],
        [0x3fe9000000000000, 0x3fcf991c6cb3b000, 0x3d1bcbecca0cdf30],
        [0x3fe8c00000000000, 0x3fd07138604d5800, 0x3cf89cdb16ed4e91],
        [0x3fe8a00000000000, 0x3fd0c42d67616000, 0x3d27188b163ceae9],
        [0x3fe8800000000000, 0x3fd1178e8227e800, 0xbd2c210e63a5f01c],
        [0x3fe8600000000000, 0x3fd16b5ccbacf800, 0x3d2b9acdf7a51681],
        [0x3fe8400000000000, 0x3fd1bf99635a6800, 0x3d2ca6ed5147bdb7],
        [0x3fe8200000000000, 0x3fd214456d0eb800, 0x3d0a87deba46baea],
        [0x3fe7e00000000000, 0x3fd2bef07cdc9000, 0x3d2a9cfa4a5004f4],
        [0x3fe7c00000000000, 0x3fd314f1e1d36000, 0xbd28e27ad3213cb8],
        [0x3fe7a00000000000, 0x3fd36b6776be1000, 0x3d116ecdb0f177c8],
        [0x3fe7800000000000, 0x3fd3c25277333000, 0x3d183b54b606bd5c],
        [0x3fe7600000000000, 0x3fd419b423d5e800, 0x3d08e436ec90e09d],
        [0x3fe7400000000000, 0x3fd4718dc271c800, 0xbd2f27ce0967d675],
        [0x3fe7200000000000, 0x3fd4c9e09e173000, 0xbd2e20891b0ad8a4],
        [0x3fe7000000000000, 0x3fd522ae0738a000, 0x3d2ebe708164c759],
        [0x3fe6e00000000000, 0x3fd57bf753c8d000, 0x3d1fadedee5d40ef],
        [0x3fe6c00000000000, 0x3fd5d5bddf596000, 0xbd0a0b2a08a465dc],
    ];

    #[inline(always)]
    fn top12(x: f64) -> u32 {
        (x.to_bits() >> 52) as u32
    }

    /// glibc picks `__pow_fma` when the CPU has FMA and AVX2.
    pub fn pow(x: f64, y: f64) -> f64 {
        #[cfg(target_arch = "x86_64")]
        if super::has_fma() {
            #[target_feature(enable = "fma,avx2")]
            fn with_fma(x: f64, y: f64) -> f64 { pow_impl::<true>(x, y) }
            // The "10 ^" block: the logarithm, which is half of the work, is worked out when this is compiled.
            #[target_feature(enable = "fma,avx2")]
            fn of_ten(y: f64) -> f64 { pow_impl::<true>(10.0, y) }
            // SAFETY: the processor has both.
            return unsafe { if x == 10.0 { of_ten(y) } else { with_fma(x, y) } };
        }
        if x == 10.0 {
            return pow_impl::<{ cfg!(target_arch = "aarch64") }>(10.0, y);
        }
        pow_impl::<{ cfg!(target_arch = "aarch64") }>(x, y)
    }

    /// Without the way for ten.
    #[cfg(test)]
    pub fn general(x: f64, y: f64) -> f64 {
        #[cfg(target_arch = "x86_64")]
        if super::has_fma() {
            return pow_impl::<true>(x, y);
        }
        pow_impl::<{ cfg!(target_arch = "aarch64") }>(x, y)
    }

    #[inline(always)]
    fn log_inline<const F: bool>(ix: u64) -> (f64, f64) {
        let tmp = ix.wrapping_sub(OFF);
        let i = ((tmp >> 45) % 128) as usize;
        let k = (tmp as i64 >> 52) as i32;
        let iz = ix.wrapping_sub(tmp & (0xfffu64 << 52));
        let z = f64::from_bits(iz);
        let kd = k as f64;
        let invc = f64::from_bits(LOG_TAB[i][0]);
        let logc = f64::from_bits(LOG_TAB[i][1]);
        let logctail = f64::from_bits(LOG_TAB[i][2]);
        let (hi, lo);
        if F {
            let r = z.mul_add(invc, -1.0);
            let t1 = kd.mul_add(LN2HI, logc); // fma
            let t2 = t1 + r;
            let lo1 = kd.mul_add(LN2LO, logctail); // fma
            let lo2 = t1 - t2 + r;
            let ar = A[0] * r;
            let ar2 = r * ar;
            let ar3 = r * ar2;
            hi = t2 + ar2;
            let lo3 = ar.mul_add(r, -ar2);
            let lo4 = t2 - hi + ar2;
            // fma throughout
            let q = ar2.mul_add(ar2.mul_add(r.mul_add(A[6], A[5]), r.mul_add(A[4], A[3])), r.mul_add(A[2], A[1]));
            lo = ar3.mul_add(q, lo1 + lo2 + lo3 + lo4);
        } else {
            let zhi = f64::from_bits(iz.wrapping_add(1u64 << 31) & (u64::MAX << 32));
            let zlo = z - zhi;
            let rhi = zhi * invc - 1.0;
            let rlo = zlo * invc;
            let r = rhi + rlo;
            let t1 = kd * LN2HI + logc;
            let t2 = t1 + r;
            let lo1 = kd * LN2LO + logctail;
            let lo2 = t1 - t2 + r;
            let ar = A[0] * r;
            let ar2 = r * ar;
            let ar3 = r * ar2;
            let arhi = A[0] * rhi;
            let arhi2 = rhi * arhi;
            hi = t2 + arhi2;
            let lo3 = rlo * (ar + arhi);
            let lo4 = t2 - hi + arhi2;
            let p = ar3 * (A[1] + r * A[2] + ar2 * (A[3] + r * A[4] + ar2 * (A[5] + r * A[6])));
            lo = lo1 + lo2 + lo3 + lo4 + p;
        }
        let y = hi + lo;
        (y, hi - y + lo)
    }

    #[inline(always)]
    fn oflow(neg: bool) -> f64 {
        if neg { f64::NEG_INFINITY } else { f64::INFINITY }
    }
    #[inline(always)]
    fn uflow(neg: bool) -> f64 {
        if neg { -0.0 } else { 0.0 }
    }

    #[cold]
    fn specialcase<const F: bool>(tmp: f64, sbits: u64, ki: u64) -> f64 {
        if ki & 0x80000000 == 0 {
            let scale = f64::from_bits(sbits.wrapping_sub(1009u64 << 52));
            let y = if F { scale.mul_add(tmp, scale) } else { scale + scale * tmp };
            return y * f64::from_bits(0x7f00000000000000); // 0x1p1009
        }
        let sbits = sbits.wrapping_add(1022u64 << 52);
        let scale = f64::from_bits(sbits);
        let st = scale * tmp;
        let mut y = scale + st;
        if y.abs() < 1.0 {
            let one = if y < 0.0 { -1.0 } else { 1.0 };
            let mut lo = scale - y + st;
            let hi = one + y;
            lo = one - hi + y + lo;
            y = (hi + lo) - one;
            if y == 0.0 {
                y = f64::from_bits(sbits & 0x8000000000000000);
            }
        }
        f64::from_bits(0x0010000000000000) * y // 0x1p-1022
    }

    #[inline(always)]
    fn exp_inline<const F: bool>(x: f64, xtail: f64, sign_bias: u64) -> f64 {
        let mut abstop = top12(x) & 0x7ff;
        if abstop.wrapping_sub(0x3c9) >= 0x408 - 0x3c9 {
            if abstop.wrapping_sub(0x3c9) >= 0x80000000 {
                let one = 1.0 + x;
                return if sign_bias != 0 { -one } else { one };
            }
            if abstop >= 0x409 {
                return if x.to_bits() >> 63 != 0 { uflow(sign_bias != 0) } else { oflow(sign_bias != 0) };
            }
            abstop = 0;
        }
        let (tmp, sbits, ki) = exp_core::<F>(x, xtail, sign_bias);
        if abstop == 0 {
            return specialcase::<F>(tmp, sbits, ki);
        }
        scaled::<F>(tmp, sbits)
    }

    /// The part of `exp_inline` that calculates: e^(x + xtail) is the number with the bits `sbits` times 1 + tmp.
    #[inline(always)]
    fn exp_core<const F: bool>(x: f64, xtail: f64, sign_bias: u64) -> (f64, u64, u64) {
        let (kd, ki);
        if F {
            let k = x.mul_add(INV_LN2N, SHIFT); // fma
            ki = k.to_bits();
            kd = k - SHIFT;
        } else {
            let z = INV_LN2N * x;
            let k = z + SHIFT;
            ki = k.to_bits();
            kd = k - SHIFT;
        }
        let mut r = if F { kd.mul_add(NEG_LN2LON, kd.mul_add(NEG_LN2HIN, x)) } else { x + kd * NEG_LN2HIN + kd * NEG_LN2LON };
        r += xtail;
        let idx = 2 * (ki % 128) as usize;
        let top = ki.wrapping_add(sign_bias) << 45;
        let tail = f64::from_bits(EXP_TAB[idx]);
        let sbits = EXP_TAB[idx + 1].wrapping_add(top);
        let r2 = r * r;
        let tmp = if F {
            (r2 * r2).mul_add(r.mul_add(C5, C4), r2.mul_add(r.mul_add(C3, C2), tail + r))
        } else {
            tail + r + r2 * (C2 + r * C3) + r2 * r2 * (C4 + r * C5)
        };
        (tmp, sbits, ki)
    }

    #[inline(always)]
    fn scaled<const F: bool>(tmp: f64, sbits: u64) -> f64 {
        let scale = f64::from_bits(sbits);
        if F { scale.mul_add(tmp, scale) } else { scale + scale * tmp }
    }

    /// `pow` of 10 for y with 2^-52 <= |y| < 2^7: neither y nor y * ln(10) is a special case then.
    /// The logarithm, which is half of the work, is worked out when this is compiled.
    #[inline(always)]
    pub(super) fn ten_to<const F: bool>(y: f64) -> f64 {
        let (ehi, elo) = times_log::<F>(y, log_inline::<F>(10f64.to_bits()));
        let (tmp, sbits, _) = exp_core::<F>(ehi, elo, 0);
        scaled::<F>(tmp, sbits)
    }

    /// y * (hi + lo).
    #[inline(always)]
    fn times_log<const F: bool>(y: f64, (hi, lo): (f64, f64)) -> (f64, f64) {
        if F {
            let ehi = y * hi;
            (ehi, y.mul_add(lo, y.mul_add(hi, -ehi))) // fma
        } else {
            let yhi = f64::from_bits(y.to_bits() & (u64::MAX << 27));
            let ylo = y - yhi;
            let lhi = f64::from_bits(hi.to_bits() & (u64::MAX << 27));
            let llo = hi - lhi + lo;
            (yhi * lhi, ylo * lhi + y * llo)
        }
    }

    /// 0: not an integer, 1: odd, 2: even.
    #[inline(always)]
    fn checkint(iy: u64) -> i32 {
        let e = (iy >> 52 & 0x7ff) as i32;
        if e < 0x3ff {
            return 0;
        }
        if e > 0x3ff + 52 {
            return 2;
        }
        if iy & ((1u64 << (0x3ff + 52 - e)) - 1) != 0 {
            return 0;
        }
        if iy & (1u64 << (0x3ff + 52 - e)) != 0 {
            return 1;
        }
        2
    }

    #[inline(always)]
    fn zeroinfnan(i: u64) -> bool {
        (i << 1).wrapping_sub(1) >= 2 * INF_BITS - 1
    }

    #[inline(always)]
    fn pow_impl<const F: bool>(x: f64, y: f64) -> f64 {
        let mut sign_bias = 0u64;
        let mut ix = x.to_bits();
        let iy = y.to_bits();
        let mut topx = top12(x);
        let topy = top12(y);
        if topx.wrapping_sub(0x001) >= 0x7ff - 0x001 || (topy & 0x7ff).wrapping_sub(0x3be) >= 0x43e - 0x3be {
            if zeroinfnan(iy) {
                if iy << 1 == 0 {
                    return 1.0;
                }
                if ix == ONE_BITS {
                    return 1.0;
                }
                if ix << 1 > 2 * INF_BITS || iy << 1 > 2 * INF_BITS {
                    return x + y;
                }
                if ix << 1 == 2 * ONE_BITS {
                    return 1.0;
                }
                if (ix << 1 < 2 * ONE_BITS) == (iy >> 63 == 0) {
                    return 0.0;
                }
                return y * y;
            }
            if zeroinfnan(ix) {
                let mut x2 = x * x;
                if ix >> 63 != 0 && checkint(iy) == 1 {
                    x2 = -x2;
                }
                return if iy >> 63 != 0 { 1.0 / x2 } else { x2 };
            }
            if ix >> 63 != 0 {
                let yint = checkint(iy);
                if yint == 0 {
                    return f64::NAN;
                }
                if yint == 1 {
                    sign_bias = SIGN_BIAS;
                }
                ix &= 0x7fffffffffffffff;
                topx &= 0x7ff;
            }
            if (topy & 0x7ff).wrapping_sub(0x3be) >= 0x43e - 0x3be {
                if ix == ONE_BITS {
                    return 1.0;
                }
                if (topy & 0x7ff) < 0x3be {
                    return if ix > ONE_BITS { 1.0 + y } else { 1.0 - y };
                }
                return if (ix > ONE_BITS) == (topy < 0x800) { oflow(false) } else { uflow(false) };
            }
            if topx == 0 {
                ix = (x * f64::from_bits(0x4330000000000000)).to_bits(); // 0x1p52
                ix &= 0x7fffffffffffffff;
                ix = ix.wrapping_sub(52u64 << 52);
            }
        }
        let (ehi, elo) = times_log::<F>(y, log_inline::<F>(ix));
        exp_inline::<F>(ehi, elo, sign_bias)
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Profile::Chrome with FMA: a short way first
// ---------------------------------------------------------------------------------------------------------------

/// `chrome`'s functions with fused multiply-adds: the same results, sooner. direct.rs hands them to compiled code.
///
/// Ziv's test: the result is worked out as hi + lo, a little more exactly than an `f64` holds, together with a bound e
/// of what may be wrong with it. If hi + (lo - e) and hi + (lo + e) round to the same `f64`, everything in between does,
/// and so the exact result: that is what `chrome`'s correctly rounded functions return. If not (one argument in 60 to
/// 500), and for unusual arguments, `chrome` is asked.
///
/// The bounds are sums of what every single step can be off by, given below, and are at least 1.15 times that. u is
/// 2^-53, the largest error of one operation as a part of its result. jsmath_tests.rs compares errors and results.
/// All of it follows from IEEE 754, so it holds on every processor with fused operations.
pub mod fused {
    use super::aor_pow::{C2, C3, C4, C5, EXP_TAB, INV_LN2N, LN2HI, LN2LO, LOG_TAB, OFF, SHIFT};
    use super::chrome;
    use std::f64::consts::LN_2;

    /// Whether these are the functions to call: for [`Profile::Chrome`](super::Profile) on a processor with FMA.
    pub fn usable() -> bool {
        #[cfg(target_arch = "x86_64")]
        let has_fma = super::has_fma();
        #[cfg(not(target_arch = "x86_64"))]
        let has_fma = cfg!(target_arch = "aarch64");
        has_fma && super::profile() == super::Profile::Chrome
    }

    /// Not inlined, to keep it out of the way of the short code.
    #[cold]
    #[inline(never)]
    fn ask(function: impl Fn(f64) -> f64, x: f64) -> f64 { function(x) }

    /// hi + lo as an `f64` if an error of e makes no difference, else `function(x)`.
    #[inline(always)]
    fn rounded((hi, lo, e): (f64, f64, f64), function: impl Fn(f64) -> f64, x: f64) -> f64 {
        let (up, down) = (hi + (lo + e), hi + (lo - e));
        if up > down { ask(function, x) } else { up }
    }

    const fn power_of_two(e: i64) -> f64 {
        f64::from_bits(((1023 + e) as u64) << 52)
    }

    /// e^x for |x| < 2^8 as scale * (1 + r + p), and e.
    ///
    /// x = k * ln(2) / 128 + r + (what `small` has of it); scale * (1 + its tail) = 2^(k / 128), from glibc's table.
    /// r is exact: a multiple of 2^-60 or of x's last place, below 2^-8.5. Off by, in parts of scale * 2^-62:
    /// 1.39 for each of the two roundings of scale * (r + p), 0.10 for the polynomial (1.555 * 2^-66 as glibc says),
    /// 0.14 for small * r^2 / 2, 0.01 for the roundings in p. Together 0.76 * 2^-60.
    #[inline(always)]
    pub(super) fn exp_parts(x: f64) -> (f64, f64, f64, f64) {
        // ln(2) / 128 = STEP + STEP_LO
        const STEP: f64 = LN_2 / 128.0;
        const STEP_LO: f64 = f64::from_bits(0x3c7abc9e3b39803f) / 128.0;
        let k = x.mul_add(INV_LN2N, SHIFT);
        let ki = k.to_bits();
        let kd = k - SHIFT;
        let r = kd.mul_add(-STEP, x);
        let at = 2 * (ki % 128) as usize;
        let scale = f64::from_bits(EXP_TAB[at + 1].wrapping_add(ki << 45));
        let small = kd.mul_add(-STEP_LO, f64::from_bits(EXP_TAB[at]));
        let r2 = r * r;
        let p = r2.mul_add(r2.mul_add(r.mul_add(C5, C4), r.mul_add(C3, C2)), small.mul_add(r, small));
        (scale, r, p, scale * (0.875 * power_of_two(-60)))
    }

    #[inline(always)]
    pub(super) fn exp_impl(x: f64) -> f64 {
        if x.to_bits() >> 52 & 0x7ff >= 1023 + 8 {
            return ask(chrome::exp, x);
        }
        let (scale, r, p, e) = exp_parts(x);
        let (up, down) = (scale + scale.mul_add(p, scale.mul_add(r, e)), scale + scale.mul_add(p, scale.mul_add(r, -e)));
        if up > down { ask(chrome::exp, x) } else { up }
    }

    /// ln(x) for a normal positive x as (hi, lo, e).
    ///
    /// x = 2^k * z, z * invc = 1 + r with |r| < 2^-7.4, ln(x) = k * ln(2) - ln(invc) + ln(1 + r), with glibc's table for
    /// `pow`. r, t and hi + (t - hi + r) are exact. Off by, in parts of u * r^2: 1.55 for the polynomial (2^-52.37), 0.5
    /// each for r2, r * q - 0.5, the sum with lo and that with e. Together 2^-51.1; and by 2^-84.8 for the roundings
    /// of what belongs to t (nothing for t = 0, near x = 1).
    #[inline(always)]
    pub(super) fn ln_parts(x: f64) -> (f64, f64, f64) {
        // (ln(1 + r) - r + r^2 / 2) / r^3
        const B: [f64; 5] = [
            f64::from_bits(0x3fd5555555555560),
            f64::from_bits(0xbfcfffffffdfeb3e),
            f64::from_bits(0x3fc999999952a769),
            f64::from_bits(0xbfc55585650383c0),
            f64::from_bits(0x3fc2495fbbe882dc),
        ];
        let ix = x.to_bits();
        let from = ix.wrapping_sub(OFF);
        let i = ((from >> 45) % 128) as usize;
        let kd = (from as i64 >> 52) as f64;
        let z = f64::from_bits(ix.wrapping_sub(from & (0xfffu64 << 52)));
        let [invc, logc, logc_lo] = LOG_TAB[i].map(f64::from_bits);
        let r = z.mul_add(invc, -1.0);
        let t = kd.mul_add(LN2HI, logc);
        let hi = t + r;
        let lo = kd.mul_add(LN2LO, logc_lo) + (t - hi + r);
        let r2 = r * r;
        let q = r2.mul_add(r2.mul_add(B[4], r.mul_add(B[3], B[2])), r.mul_add(B[1], B[0]));
        (hi, r2.mul_add(r.mul_add(q, -0.5), lo), r2.mul_add(power_of_two(-50), power_of_two(-84)))
    }

    #[inline(always)]
    pub(super) fn ln_impl(x: f64) -> f64 {
        if (x.to_bits() >> 52).wrapping_sub(1) >= 0x7fe {
            return ask(chrome::ln, x);
        }
        rounded(ln_parts(x), chrome::ln, x)
    }

    /// log10(x) as `ln_parts` has ln(x): that divided by ln(10), with 0.5 u * r^2 and 2^-87 more to be off by.
    #[inline(always)]
    pub(super) fn log10_parts(x: f64) -> (f64, f64, f64) {
        // 1 / ln(10) = PER + PER_LO
        const PER: f64 = std::f64::consts::LOG10_E;
        const PER_LO: f64 = f64::from_bits(0x3c695355baaafad3);
        let (ln, ln_lo, e) = ln_parts(x);
        let hi = ln * PER;
        (hi, ln_lo.mul_add(PER, ln.mul_add(PER_LO, ln.mul_add(PER, -hi))), e * PER)
    }

    #[inline(always)]
    pub(super) fn log10_impl(x: f64) -> f64 {
        if (x.to_bits() >> 52).wrapping_sub(1) >= 0x7fe {
            return ask(chrome::log10, x);
        }
        rounded(log10_parts(x), chrome::log10, x)
    }

    /// The "10 ^" block is the one that uses `pow`. glibc's is not correctly rounded, so these are its own steps, without
    /// asking for special cases again and again. 10^2 and 10^0.5 are what `chrome::pow` makes of them.
    #[inline(always)]
    pub(super) fn pow_impl(x: f64, y: f64) -> f64 {
        if x == 10.0 && (y.to_bits() >> 52 & 0x7ff).wrapping_sub(1023 - 52) < 52 + 7 {
            return super::aor_pow::ten_to::<true>(y);
        }
        chrome::pow(x, y)
    }

    // --- atan ---

    /// The numbers c that `atan` starts from as (c, atan(c) as hi, lo): 0, then 16 from each power of two to the next,
    /// 2^-7 to 2^7.
    static ATAN_AT: [[f64; 3]; 226] = atan_table();

    /// Bits of 2^-7, and of a step in the table.
    const ATAN_FIRST: u64 = (1023 - 7) << 52;
    const ATAN_STEP: u64 = 1 << 48;

    const fn atan_table() -> [[f64; 3]; 226] {
        let mut table = [[0.0; 3]; 226];
        let mut i = 1;
        while i < 226 {
            let c = f64::from_bits(ATAN_FIRST + (i as u64 - 1) * ATAN_STEP);
            let (hi, lo) = chrome::precise_atan(c);
            table[i] = [c, hi, lo];
            i += 1;
        }
        table
    }

    /// atan(a) for a from 2^-26 to 2^7 as (hi, lo, e).
    ///
    /// atan(a) = atan(c) + atan(t) with t = (a - c) / (1 + a * c) < 2^-6, less than 2^-7 where c = 0. Off by, as parts of
    /// hi: 2^-64.4 for roundings of t^3 / 3 (1.7 u t^3), for the square of t being taken without its low part (3.5) and
    /// for the sums (0.7), and 2^-69 for the end of the series. `chrome`'s atan is not correctly rounded, but its last
    /// step rounds a sum that is itself off by no more than 2^-65.7 (2^-66.7 is the most seen in 60 million).
    /// Together 2^-63.9, so everything between the two ends rounds to what it returns.
    #[inline(always)]
    pub(super) fn atan_parts(a: f64) -> (f64, f64, f64) {
        const START: u64 = ATAN_FIRST - ATAN_STEP - ATAN_STEP / 2;
        let at = (a.to_bits().max(START) - START) / ATAN_STEP;
        let [c, at_hi, at_lo] = ATAN_AT[at as usize];
        let num = a - c;
        let den = a.mul_add(c, 1.0);
        let den_lo = a.mul_add(c, 1.0 - den);
        let y = 1.0 / den;
        let t = num * y;
        let left = t.mul_add(-den_lo, t.mul_add(-den, num));
        let w = t * t;
        let p = (w * w).mul_add(w.mul_add(1.0 / 9.0, -1.0 / 7.0), w.mul_add(1.0 / 5.0, -1.0 / 3.0));
        let hi = at_hi + t;
        let lo = (at_hi - hi + t + at_lo) + y.mul_add(left, t * w * p);
        (hi, lo, hi * power_of_two(-62))
    }

    #[inline(always)]
    pub(super) fn atan_impl(x: f64) -> f64 {
        if (x.to_bits() >> 52 & 0x7ff).wrapping_sub(1023 - 26) >= 26 + 7 {
            return ask(chrome::atan, x);
        }
        rounded(atan_parts(x.abs()), chrome::atan, x.abs()).copysign(x)
    }

    // --- sin, cos ---

    /// sin(k * pi / 128) as hi, lo.
    static SINES: [[f64; 2]; 256] = sine_table();

    const fn sine_table() -> [[f64; 2]; 256] {
        let mut table = [[0.0; 2]; 256];
        let mut k = 0;
        while k < 256 {
            let (hi, lo) = chrome::precise_sin(k);
            table[k] = [hi, lo];
            k += 1;
        }
        table
    }

    /// sin(x + quarters * pi / 2) for |x| < 2^11 as (hi, lo, e).
    ///
    /// `far` is exact, as in `exp_parts`. |y| < 2^-6.3. Off by, as parts of s: 2^-64.4 for five roundings of
    /// cos(y) - 1, 2^-65.7 for leaving out s * y * y_lo and 2^-66 for the end of its series; the parts that belong to c
    /// are far smaller. hi is at least half of s: together 2^-62.4 of hi. And by 2^-96 for the angle itself.
    #[inline(always)]
    pub(super) fn sine_parts(x: f64, quarters: u64) -> (f64, f64, f64) {
        // pi / 128 = STEP + STEP_LO. x = k * pi / 128 + y + y_lo
        const STEP: f64 = std::f64::consts::PI / 128.0;
        const STEP_LO: f64 = f64::from_bits(0x3c31a62633145c07);
        let k = x.mul_add(128.0 / std::f64::consts::PI, SHIFT);
        let kd = k - SHIFT;
        let far = kd.mul_add(-STEP, x);
        let y = kd.mul_add(-STEP_LO, far);
        let y_lo = kd.mul_add(-STEP_LO, far - y);
        let w = y * y;
        let sin = w.mul_add(w.mul_add(-1.0 / 5040.0, 1.0 / 120.0), -1.0 / 6.0);
        let cos = w.mul_add(w.mul_add(-1.0 / 720.0, 1.0 / 24.0), -0.5);
        // sin(y + y_lo) - y and cos(y) - 1
        let (sin, cos) = ((y * w).mul_add(sin, y_lo), w * cos);
        let k = k.to_bits() + 64 * quarters;
        let [s, s_lo] = SINES[(k % 256) as usize];
        let [c, c_lo] = SINES[((k + 64) % 256) as usize];
        // (s + s_lo) * (1 + cos) + (c + c_lo) * (y + sin)
        let p = c * y;
        let hi = s + p;
        let exact = c.mul_add(y, -p) + (s - hi + p);
        let lo = s.mul_add(cos, c.mul_add(sin, exact + c_lo.mul_add(y, s_lo)));
        (hi, lo, hi.abs().mul_add(1.5 * power_of_two(-62), power_of_two(-88)))
    }

    #[inline(always)]
    pub(super) fn sin_impl(x: f64) -> f64 {
        if (x.to_bits() >> 52 & 0x7ff).wrapping_sub(1023 - 26) >= 26 + 11 {
            return ask(chrome::sin, x);
        }
        rounded(sine_parts(x, 0), chrome::sin, x)
    }

    #[inline(always)]
    pub(super) fn cos_impl(x: f64) -> f64 {
        if x.to_bits() >> 52 & 0x7ff >= 1023 + 11 {
            return ask(chrome::cos, x);
        }
        rounded(sine_parts(x, 1), chrome::cos, x)
    }

    macro_rules! compiled_with_fma {
        ($($name:ident = $body:ident($($x:ident),+);)*) => {$(
            #[inline]
            #[cfg_attr(target_arch = "x86_64", target_feature(enable = "fma,avx2"))]
            pub fn $name($($x: f64),+) -> f64 { $body($($x),+) }
        )*};
    }
    compiled_with_fma! {
        exp = exp_impl(x);
        ln = ln_impl(x);
        pow = pow_impl(x, y);
        atan = atan_impl(x);
        sin = sin_impl(x);
        cos = cos_impl(x);
        log10 = log10_impl(x);
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Profile::Legacy: V8 12.4 src/base/ieee754.cc (fdlibm)
// ---------------------------------------------------------------------------------------------------------------

pub mod legacy {
    #[inline(always)]
    fn hi(x: f64) -> i32 {
        (x.to_bits() >> 32) as u32 as i32
    }
    #[inline(always)]
    fn lo(x: f64) -> u32 {
        x.to_bits() as u32
    }
    #[inline(always)]
    fn words(h: u32, l: u32) -> f64 {
        f64::from_bits((h as u64) << 32 | l as u64)
    }
    #[inline(always)]
    fn with_hi(x: f64, h: u32) -> f64 {
        words(h, lo(x))
    }
    #[inline(always)]
    fn with_lo(x: f64, l: u32) -> f64 {
        words(hi(x) as u32, l)
    }
    /// C's `static_cast<int32_t>(d)` (truncation) for the values that occur here.
    #[inline(always)]
    fn trunc_i32(d: f64) -> i32 {
        d as i32
    }

    /// 2/pi, 24 bits per entry.
    #[rustfmt::skip]
    const TWO_OVER_PI: [i32; 66] = [
        0xA2F983, 0x6E4E44, 0x1529FC, 0x2757D1, 0xF534DD, 0xC0DB62, 0x95993C, 0x439041, 0xFE5163, 0xABDEBB,
        0xC561B7, 0x246E3A, 0x424DD2, 0xE00649, 0x2EEA09, 0xD1921C, 0xFE1DEB, 0x1CB129, 0xA73EE8, 0x8235F5,
        0x2EBB44, 0x84E99C, 0x7026B4, 0x5F7E41, 0x3991D6, 0x398353, 0x39F49C, 0x845F8B, 0xBDF928, 0x3B1FF8,
        0x97FFDE, 0x05980F, 0xEF2F11, 0x8B5A0A, 0x6D1F6D, 0x367ECF, 0x27CB09, 0xB74F46, 0x3F669E, 0x5FEA2D,
        0x7527BA, 0xC7EBE5, 0xF17B3D, 0x0739F7, 0x8A5292, 0xEA6BFB, 0x5FB11F, 0x8D5D08, 0x560330, 0x46FC7B,
        0x6BABF0, 0xCFBC20, 0x9AF436, 0x1DA9E3, 0x91615E, 0xE61B08, 0x659985, 0x5F14A0, 0x68408D, 0xFFD880,
        0x4D7327, 0x310606, 0x1556CA, 0x73A8C9, 0x60E27B, 0xC08C6B,
    ];
    #[rustfmt::skip]
    const NPIO2_HW: [i32; 32] = [
        0x3FF921FB, 0x400921FB, 0x4012D97C, 0x401921FB, 0x401F6A7A, 0x4022D97C, 0x4025FDBB, 0x402921FB,
        0x402C463A, 0x402F6A7A, 0x4031475C, 0x4032D97C, 0x40346B9C, 0x4035FDBB, 0x40378FDB, 0x403921FB,
        0x403AB41B, 0x403C463A, 0x403DD85A, 0x403F6A7A, 0x40407E4C, 0x4041475C, 0x4042106C, 0x4042D97C,
        0x4043A28C, 0x40446B9C, 0x404534AC, 0x4045FDBB, 0x4046C6CB, 0x40478FDB, 0x404858EB, 0x404921FB,
    ];

    /// `__ieee754_rem_pio2`
    fn rem_pio2(x: f64, y: &mut [f64; 2]) -> i32 {
        const HALF: f64 = 0.5;
        const TWO24: f64 = f64::from_bits(0x4170000000000000);
        const INVPIO2: f64 = f64::from_bits(0x3FE45F306DC9C883);
        const PIO2_1: f64 = f64::from_bits(0x3FF921FB54400000);
        const PIO2_1T: f64 = f64::from_bits(0x3DD0B4611A626331);
        const PIO2_2: f64 = f64::from_bits(0x3DD0B4611A600000);
        const PIO2_2T: f64 = f64::from_bits(0x3BA3198A2E037073);
        const PIO2_3: f64 = f64::from_bits(0x3BA3198A2E000000);
        const PIO2_3T: f64 = f64::from_bits(0x397B839A252049C1);
        let hx = hi(x);
        let ix = hx & 0x7FFFFFFF;
        if ix <= 0x3FE921FB {
            // |x| ~<= pi/4, no need for reduction
            y[0] = x;
            y[1] = 0.0;
            return 0;
        }
        if ix < 0x4002D97C {
            // |x| < 3pi/4, special case with n=+-1
            if hx > 0 {
                let mut z = x - PIO2_1;
                if ix != 0x3FF921FB {
                    y[0] = z - PIO2_1T;
                    y[1] = (z - y[0]) - PIO2_1T;
                } else {
                    z -= PIO2_2;
                    y[0] = z - PIO2_2T;
                    y[1] = (z - y[0]) - PIO2_2T;
                }
                return 1;
            }
            let mut z = x + PIO2_1;
            if ix != 0x3FF921FB {
                y[0] = z + PIO2_1T;
                y[1] = (z - y[0]) + PIO2_1T;
            } else {
                z += PIO2_2;
                y[0] = z + PIO2_2T;
                y[1] = (z - y[0]) + PIO2_2T;
            }
            return -1;
        }
        if ix <= 0x413921FB {
            // |x| ~<= 2^19*(pi/2), medium size
            let mut t = x.abs();
            let n = trunc_i32(t * INVPIO2 + HALF);
            let fn_ = n as f64;
            let mut r = t - fn_ * PIO2_1;
            let mut w = fn_ * PIO2_1T; // 1st round good to 85 bit
            if n < 32 && ix != NPIO2_HW[(n - 1) as usize] {
                y[0] = r - w; // quick check no cancellation
            } else {
                let j = ix >> 20;
                y[0] = r - w;
                let mut i = j - ((hi(y[0]) as u32 >> 20) & 0x7FF) as i32;
                if i > 16 {
                    // 2nd iteration needed, good to 118
                    t = r;
                    w = fn_ * PIO2_2;
                    r = t - w;
                    w = fn_ * PIO2_2T - ((t - r) - w);
                    y[0] = r - w;
                    i = j - ((hi(y[0]) as u32 >> 20) & 0x7FF) as i32;
                    if i > 49 {
                        // 3rd iteration need, 151 bits acc
                        t = r;
                        w = fn_ * PIO2_3;
                        r = t - w;
                        w = fn_ * PIO2_3T - ((t - r) - w);
                        y[0] = r - w;
                    }
                }
            }
            y[1] = (r - y[0]) - w;
            if hx < 0 {
                y[0] = -y[0];
                y[1] = -y[1];
                return -n;
            }
            return n;
        }
        if ix >= 0x7FF00000 {
            // x is inf or NaN
            y[0] = x - x;
            y[1] = y[0];
            return 0;
        }
        // set z = scalbn(|x|, ilogb(x) - 23)
        let e0 = (ix >> 20) - 1046;
        let mut z = words((ix as u32).wrapping_sub((e0 as u32) << 20), lo(x));
        let mut tx = [0.0f64; 3];
        for t in tx.iter_mut().take(2) {
            *t = trunc_i32(z) as f64;
            z = (z - *t) * TWO24;
        }
        tx[2] = z;
        let mut nx = 3;
        while tx[nx - 1] == 0.0 {
            nx -= 1; // skip zero term
        }
        let n = kernel_rem_pio2(&tx[..nx], y, e0);
        if hx < 0 {
            y[0] = -y[0];
            y[1] = -y[1];
            return -n;
        }
        n
    }

    /// `__kernel_rem_pio2` with `prec` = 2, the only one `rem_pio2` uses.
    fn kernel_rem_pio2(x: &[f64], y: &mut [f64; 2], e0: i32) -> i32 {
        #[rustfmt::skip]
        const PIO2: [f64; 8] = [
            f64::from_bits(0x3FF921FB40000000), f64::from_bits(0x3E74442D00000000),
            f64::from_bits(0x3CF8469880000000), f64::from_bits(0x3B78CC5160000000),
            f64::from_bits(0x39F01B8380000000), f64::from_bits(0x387A252040000000),
            f64::from_bits(0x36E3822280000000), f64::from_bits(0x3569F31D00000000),
        ];
        const TWO24: f64 = f64::from_bits(0x4170000000000000);
        const TWON24: f64 = f64::from_bits(0x3E70000000000000);
        let ipio2 = &TWO_OVER_PI;
        let nx = x.len() as i32;
        let jk = 4; // init_jk[prec]
        let jp = jk;
        // determine jx, jv, q0; note that 3 > q0
        let jx = nx - 1;
        let jv = ((e0 - 3) / 24).max(0);
        let mut q0 = e0 - 24 * (jv + 1);
        let mut f = [0.0f64; 20];
        let mut q = [0.0f64; 20];
        let mut fq = [0.0f64; 20];
        let mut iq = [0i32; 20];
        // set up f[0] to f[jx+jk] where f[jx+jk] = ipio2[jv+jk]
        let mut j = jv - jx;
        for i in 0..=(jx + jk) {
            f[i as usize] = if j < 0 { 0.0 } else { ipio2[j as usize] as f64 };
            j += 1;
        }
        // compute q[0],q[1],...q[jk]
        for i in 0..=jk {
            let mut fw = 0.0;
            for j in 0..=jx {
                fw += x[j as usize] * f[(jx + i - j) as usize];
            }
            q[i as usize] = fw;
        }
        let mut jz = jk;
        let (mut z, mut n, mut ih);
        loop {
            // recompute: distill q[] into iq[] reversingly
            let mut i = 0usize;
            let mut j = jz;
            z = q[jz as usize];
            while j > 0 {
                let fw = trunc_i32(TWON24 * z) as f64;
                iq[i] = trunc_i32(z - TWO24 * fw);
                z = q[(j - 1) as usize] + fw;
                i += 1;
                j -= 1;
            }
            // compute n
            z = libm::scalbn(z, q0); // actual value of z
            z -= 8.0 * (z * 0.125).floor(); // trim off integer >= 8
            n = trunc_i32(z);
            z -= n as f64;
            ih = 0;
            let top = (jz - 1) as usize;
            if q0 > 0 {
                // need iq[jz-1] to determine n
                let i = iq[top] >> (24 - q0);
                n += i;
                iq[top] -= i << (24 - q0);
                ih = iq[top] >> (23 - q0);
            } else if q0 == 0 {
                ih = iq[top] >> 23;
            } else if z >= 0.5 {
                ih = 2;
            }
            if ih > 0 {
                // q > 0.5
                n += 1;
                let mut carry = 0;
                for v in iq.iter_mut().take(jz as usize) {
                    // compute 1-q
                    let j = *v;
                    if carry == 0 {
                        if j != 0 {
                            carry = 1;
                            *v = 0x1000000 - j;
                        }
                    } else {
                        *v = 0xFFFFFF - j;
                    }
                }
                match q0 {
                    // rare case: chance is 1 in 12
                    1 => iq[top] &= 0x7FFFFF,
                    2 => iq[top] &= 0x3FFFFF,
                    _ => {}
                }
                if ih == 2 {
                    z = 1.0 - z;
                    if carry != 0 {
                        z -= libm::scalbn(1.0, q0);
                    }
                }
            }
            // check if recomputation is needed
            if z == 0.0 {
                let mut j = 0;
                let mut i = jz - 1;
                while i >= jk {
                    j |= iq[i as usize];
                    i -= 1;
                }
                if j == 0 {
                    // need recomputation
                    let mut k = 1;
                    while jk >= k && iq[(jk - k) as usize] == 0 {
                        k += 1; // k = no. of terms needed
                    }
                    for i in jz + 1..=jz + k {
                        // add q[jz+1] to q[jz+k]
                        f[(jx + i) as usize] = ipio2[(jv + i) as usize] as f64;
                        let mut fw = 0.0;
                        for j in 0..=jx {
                            fw += x[j as usize] * f[(jx + i - j) as usize];
                        }
                        q[i as usize] = fw;
                    }
                    jz += k;
                    continue;
                }
            }
            break;
        }
        // chop off zero terms
        if z == 0.0 {
            jz -= 1;
            q0 -= 24;
            while iq[jz as usize] == 0 {
                jz -= 1;
                q0 -= 24;
            }
        } else {
            // break z into 24-bit if necessary
            z = libm::scalbn(z, -q0);
            if z >= TWO24 {
                let fw = trunc_i32(TWON24 * z) as f64;
                iq[jz as usize] = trunc_i32(z - TWO24 * fw);
                jz += 1;
                q0 += 24;
                iq[jz as usize] = trunc_i32(fw);
            } else {
                iq[jz as usize] = trunc_i32(z);
            }
        }
        // convert integer "bit" chunk to floating-point value
        let mut fw = libm::scalbn(1.0, q0);
        for i in (0..=jz as usize).rev() {
            q[i] = fw * iq[i] as f64;
            fw *= TWON24;
        }
        // compute PIo2[0,...,jp]*q[jz,...,0]
        for i in (0..=jz).rev() {
            let mut fw = 0.0;
            let mut k = 0;
            while k <= jp && k <= jz - i {
                fw += PIO2[k as usize] * q[(i + k) as usize];
                k += 1;
            }
            fq[(jz - i) as usize] = fw;
        }
        // compress fq[] into y[]
        let mut fw = 0.0;
        for i in (0..=jz as usize).rev() {
            fw += fq[i];
        }
        y[0] = if ih == 0 { fw } else { -fw };
        fw = fq[0] - fw;
        for v in fq.iter().take(jz as usize + 1).skip(1) {
            fw += *v;
        }
        y[1] = if ih == 0 { fw } else { -fw };
        n & 7
    }

    /// `__kernel_cos`
    fn kernel_cos(x: f64, y: f64) -> f64 {
        const C1: f64 = f64::from_bits(0x3FA555555555554C);
        const C2: f64 = f64::from_bits(0xBF56C16C16C15177);
        const C3: f64 = f64::from_bits(0x3EFA01A019CB1590);
        const C4: f64 = f64::from_bits(0xBE927E4F809C52AD);
        const C5: f64 = f64::from_bits(0x3E21EE9EBDB4B1C4);
        const C6: f64 = f64::from_bits(0xBDA8FAE9BE8838D4);
        let ix = hi(x) & 0x7FFFFFFF;
        if ix < 0x3E400000 && trunc_i32(x) == 0 {
            return 1.0; // |x| < 2**-27
        }
        let z = x * x;
        let r = z * (C1 + z * (C2 + z * (C3 + z * (C4 + z * (C5 + z * C6)))));
        if ix < 0x3FD33333 {
            // |x| < 0.3
            return 1.0 - (0.5 * z - (z * r - x * y));
        }
        let qx = if ix > 0x3FE90000 { 0.28125 } else { words((ix - 0x00200000) as u32, 0) }; // x/4
        let iz = 0.5 * z - qx;
        let a = 1.0 - qx;
        a - (iz - (z * r - x * y))
    }

    /// `__kernel_sin`
    fn kernel_sin(x: f64, y: f64, iy: i32) -> f64 {
        const S1: f64 = f64::from_bits(0xBFC5555555555549);
        const S2: f64 = f64::from_bits(0x3F8111111110F8A6);
        const S3: f64 = f64::from_bits(0xBF2A01A019C161D5);
        const S4: f64 = f64::from_bits(0x3EC71DE357B1FE7D);
        const S5: f64 = f64::from_bits(0xBE5AE5E68A2B9CEB);
        const S6: f64 = f64::from_bits(0x3DE5D93A5ACFD57C);
        let ix = hi(x) & 0x7FFFFFFF;
        if ix < 0x3E400000 && trunc_i32(x) == 0 {
            return x; // |x| < 2**-27
        }
        let z = x * x;
        let v = z * x;
        let r = S2 + z * (S3 + z * (S4 + z * (S5 + z * S6)));
        if iy == 0 { x + v * (S1 + z * r) } else { x - ((z * (0.5 * y - v * r) - y) - v * S1) }
    }

    /// `__kernel_tan`
    fn kernel_tan(mut x: f64, mut y: f64, iy: i32) -> f64 {
        #[rustfmt::skip]
        const T: [f64; 13] = [
            f64::from_bits(0x3FD5555555555563), f64::from_bits(0x3FC111111110FE7A),
            f64::from_bits(0x3FABA1BA1BB341FE), f64::from_bits(0x3F9664F48406D637),
            f64::from_bits(0x3F8226E3E96E8493), f64::from_bits(0x3F6D6D22C9560328),
            f64::from_bits(0x3F57DBC8FEE08315), f64::from_bits(0x3F4344D8F2F26501),
            f64::from_bits(0x3F3026F71A8D1068), f64::from_bits(0x3F147E88A03792A6),
            f64::from_bits(0x3F12B80F32F0A7E9), f64::from_bits(0xBEF375CBDB605373),
            f64::from_bits(0x3EFB2A7074BF7AD4),
        ];
        const PIO4: f64 = f64::from_bits(0x3FE921FB54442D18);
        const PIO4LO: f64 = f64::from_bits(0x3C81A62633145C07);
        let hx = hi(x);
        let ix = hx & 0x7FFFFFFF;
        if ix < 0x3E300000 && trunc_i32(x) == 0 {
            // x < 2**-28
            if ((ix as u32 | lo(x)) | (iy + 1) as u32) == 0 {
                return 1.0 / x.abs();
            }
            if iy == 1 {
                return x;
            }
            // compute -1 / (x+y) carefully
            let w = x + y;
            let z = with_lo(w, 0);
            let v = y - (z - x);
            let a = -1.0 / w;
            let t = with_lo(a, 0);
            let s = 1.0 + t * z;
            return t + a * (s + t * v);
        }
        if ix >= 0x3FE59428 {
            // |x| >= 0.6744
            if hx < 0 {
                x = -x;
                y = -y;
            }
            let z = PIO4 - x;
            let w = PIO4LO - y;
            x = z + w;
            y = 0.0;
        }
        let z = x * x;
        let w = z * z;
        let mut r = T[1] + w * (T[3] + w * (T[5] + w * (T[7] + w * (T[9] + w * T[11]))));
        let v = z * (T[2] + w * (T[4] + w * (T[6] + w * (T[8] + w * (T[10] + w * T[12])))));
        let s = z * x;
        r = y + z * (s * (r + v) + y);
        r += T[0] * s;
        let w = x + r;
        if ix >= 0x3FE59428 {
            let v = iy as f64;
            return (1 - ((hx >> 30) & 2)) as f64 * (v - 2.0 * (x - (w * w / (w + v) - r)));
        }
        if iy == 1 {
            return w;
        }
        // compute -1.0 / (x+r) accurately
        let z = with_lo(w, 0);
        let v = r - (z - x);
        let a = -1.0 / w;
        let t = with_lo(a, 0);
        let s = 1.0 + t * z;
        t + a * (s + t * v)
    }

    pub fn sin(x: f64) -> f64 {
        let ix = hi(x) & 0x7FFFFFFF;
        if ix <= 0x3FE921FB {
            return kernel_sin(x, 0.0, 0);
        }
        if ix >= 0x7FF00000 {
            return x - x;
        }
        let mut y = [0.0; 2];
        match rem_pio2(x, &mut y) & 3 {
            0 => kernel_sin(y[0], y[1], 1),
            1 => kernel_cos(y[0], y[1]),
            2 => -kernel_sin(y[0], y[1], 1),
            _ => -kernel_cos(y[0], y[1]),
        }
    }

    pub fn cos(x: f64) -> f64 {
        let ix = hi(x) & 0x7FFFFFFF;
        if ix <= 0x3FE921FB {
            return kernel_cos(x, 0.0);
        }
        if ix >= 0x7FF00000 {
            return x - x;
        }
        let mut y = [0.0; 2];
        match rem_pio2(x, &mut y) & 3 {
            0 => kernel_cos(y[0], y[1]),
            1 => -kernel_sin(y[0], y[1], 1),
            2 => -kernel_cos(y[0], y[1]),
            _ => kernel_sin(y[0], y[1], 1),
        }
    }

    pub fn tan(x: f64) -> f64 {
        let ix = hi(x) & 0x7FFFFFFF;
        if ix <= 0x3FE921FB {
            return kernel_tan(x, 0.0, 1);
        }
        if ix >= 0x7FF00000 {
            return x - x;
        }
        let mut y = [0.0; 2];
        let n = rem_pio2(x, &mut y);
        kernel_tan(y[0], y[1], 1 - ((n & 1) << 1))
    }

    const PS0: f64 = f64::from_bits(0x3FC5555555555555);
    const PS1: f64 = f64::from_bits(0xBFD4D61203EB6F7D);
    const PS2: f64 = f64::from_bits(0x3FC9C1550E884455);
    const PS3: f64 = f64::from_bits(0xBFA48228B5688F3B);
    const PS4: f64 = f64::from_bits(0x3F49EFE07501B288);
    const PS5: f64 = f64::from_bits(0x3F023DE10DFDF709);
    const QS1: f64 = f64::from_bits(0xC0033A271C8A2D4B);
    const QS2: f64 = f64::from_bits(0x40002AE59C598AC8);
    const QS3: f64 = f64::from_bits(0xBFE6066C1B8D0159);
    const QS4: f64 = f64::from_bits(0x3FB3B8C5B12E9282);
    const PIO2_HI: f64 = f64::from_bits(0x3FF921FB54442D18);
    const PIO2_LO: f64 = f64::from_bits(0x3C91A62633145C07);

    #[inline(always)]
    fn pq(z: f64) -> (f64, f64) {
        let p = z * (PS0 + z * (PS1 + z * (PS2 + z * (PS3 + z * (PS4 + z * PS5)))));
        let q = 1.0 + z * (QS1 + z * (QS2 + z * (QS3 + z * QS4)));
        (p, q)
    }

    pub fn acos(x: f64) -> f64 {
        const PI: f64 = f64::from_bits(0x400921FB54442D18);
        let hx = hi(x);
        let ix = hx & 0x7FFFFFFF;
        if ix >= 0x3FF00000 {
            if ((ix - 0x3FF00000) as u32 | lo(x)) == 0 {
                return if hx > 0 { 0.0 } else { PI + 2.0 * PIO2_LO };
            }
            return f64::NAN; // acos(|x|>1) is NaN
        }
        if ix < 0x3FE00000 {
            // |x| < 0.5
            if ix <= 0x3C600000 {
                return PIO2_HI + PIO2_LO;
            }
            let z = x * x;
            let (p, q) = pq(z);
            let r = p / q;
            return PIO2_HI - (x - (PIO2_LO - x * r));
        }
        if hx < 0 {
            // x < -0.5
            let z = (1.0 + x) * 0.5;
            let (p, q) = pq(z);
            let s = z.sqrt();
            let r = p / q;
            let w = r * s - PIO2_LO;
            return PI - 2.0 * (s + w);
        }
        // x > 0.5
        let z = (1.0 - x) * 0.5;
        let s = z.sqrt();
        let df = with_lo(s, 0);
        let c = (z - df * df) / (s + df);
        let (p, q) = pq(z);
        let r = p / q;
        let w = r * s + c;
        2.0 * (df + w)
    }

    pub fn asin(x: f64) -> f64 {
        const HUGE: f64 = 1.000e+300;
        const PIO4_HI: f64 = f64::from_bits(0x3FE921FB54442D18);
        let hx = hi(x);
        let ix = hx & 0x7FFFFFFF;
        if ix >= 0x3FF00000 {
            if ((ix - 0x3FF00000) as u32 | lo(x)) == 0 {
                return x * PIO2_HI + x * PIO2_LO; // asin(1)=+-pi/2
            }
            return f64::NAN; // asin(|x|>1) is NaN
        }
        if ix < 0x3FE00000 {
            // |x| < 0.5
            let mut t = 0.0;
            if ix < 0x3E400000 {
                if HUGE + x > 1.0 {
                    return x;
                }
            } else {
                t = x * x;
            }
            let (p, q) = pq(t);
            let w = p / q;
            return x + x * w;
        }
        // 1 > |x| >= 0.5
        let w = 1.0 - x.abs();
        let mut t = w * 0.5;
        let (p, q) = pq(t);
        let s = t.sqrt();
        if ix >= 0x3FEF3333 {
            // |x| > 0.975
            let w = p / q;
            t = PIO2_HI - (2.0 * (s + s * w) - PIO2_LO);
        } else {
            let w = with_lo(s, 0);
            let c = (t - w * w) / (s + w);
            let r = p / q;
            let p = 2.0 * s * r - (PIO2_LO - 2.0 * c);
            let q = PIO4_HI - 2.0 * w;
            t = PIO4_HI - (p - q);
        }
        if hx > 0 { t } else { -t }
    }

    const ATANHI: [f64; 4] = [
        f64::from_bits(0x3FDDAC670561BB4F),
        f64::from_bits(0x3FE921FB54442D18),
        f64::from_bits(0x3FEF730BD281F69B),
        f64::from_bits(0x3FF921FB54442D18),
    ];
    const ATANLO: [f64; 4] = [
        f64::from_bits(0x3C7A2B7F222F65E2),
        f64::from_bits(0x3C81A62633145C07),
        f64::from_bits(0x3C7007887AF0CBBD),
        f64::from_bits(0x3C91A62633145C07),
    ];
    #[rustfmt::skip]
    const AT: [f64; 11] = [
        f64::from_bits(0x3FD555555555550D), f64::from_bits(0xBFC999999998EBC4), f64::from_bits(0x3FC24924920083FF),
        f64::from_bits(0xBFBC71C6FE231671), f64::from_bits(0x3FB745CDC54C206E), f64::from_bits(0xBFB3B0F2AF749A6D),
        f64::from_bits(0x3FB10D66A0D03D51), f64::from_bits(0xBFADDE2D52DEFD9A), f64::from_bits(0x3FA97B4B24760DEB),
        f64::from_bits(0xBFA2B4442C6A6C2F), f64::from_bits(0x3F90AD3AE322DA11),
    ];

    pub fn atan(mut x: f64) -> f64 {
        const HUGE: f64 = 1.0e300;
        let hx = hi(x);
        let ix = hx & 0x7FFFFFFF;
        if ix >= 0x44100000 {
            // |x| >= 2^66
            if ix > 0x7FF00000 || (ix == 0x7FF00000 && lo(x) != 0) {
                return x + x; // NaN
            }
            return if hx > 0 { ATANHI[3] + ATANLO[3] } else { -ATANHI[3] - ATANLO[3] };
        }
        let id: i32;
        if ix < 0x3FDC0000 {
            // |x| < 0.4375
            if ix < 0x3E400000 && HUGE + x > 1.0 {
                return x; // |x| < 2^-27
            }
            id = -1;
        } else {
            x = x.abs();
            if ix < 0x3FF30000 {
                // |x| < 1.1875
                if ix < 0x3FE60000 {
                    // 7/16 <= |x| < 11/16
                    id = 0;
                    x = (2.0 * x - 1.0) / (2.0 + x);
                } else {
                    // 11/16 <= |x| < 19/16
                    id = 1;
                    x = (x - 1.0) / (x + 1.0);
                }
            } else if ix < 0x40038000 {
                // |x| < 2.4375
                id = 2;
                x = (x - 1.5) / (1.0 + 1.5 * x);
            } else {
                // 2.4375 <= |x| < 2^66
                id = 3;
                x = -1.0 / x;
            }
        }
        let z = x * x;
        let w = z * z;
        let s1 = z * (AT[0] + w * (AT[2] + w * (AT[4] + w * (AT[6] + w * (AT[8] + w * AT[10])))));
        let s2 = w * (AT[1] + w * (AT[3] + w * (AT[5] + w * (AT[7] + w * AT[9]))));
        if id < 0 {
            return x - x * (s1 + s2);
        }
        let id = id as usize;
        let z = ATANHI[id] - ((x * (s1 + s2) - ATANLO[id]) - x);
        if hx < 0 { -z } else { z }
    }

    pub fn atan2(y: f64, x: f64) -> f64 {
        const TINY: f64 = 1.0e-300;
        const PI_O_4: f64 = f64::from_bits(0x3FE921FB54442D18);
        const PI_O_2: f64 = f64::from_bits(0x3FF921FB54442D18);
        const PI: f64 = f64::from_bits(0x400921FB54442D18);
        const PI_LO: f64 = f64::from_bits(0x3CA1A62633145C07);
        let (hx, lx) = (hi(x), lo(x));
        let ix = hx & 0x7FFFFFFF;
        let (hy, ly) = (hi(y), lo(y));
        let iy = hy & 0x7FFFFFFF;
        if (ix as u32 | ((lx | lx.wrapping_neg()) >> 31)) > 0x7FF00000
            || (iy as u32 | ((ly | ly.wrapping_neg()) >> 31)) > 0x7FF00000
        {
            return x + y; // x or y is NaN
        }
        if (hx.wrapping_sub(0x3FF00000) as u32 | lx) == 0 {
            return atan(y); // x = 1.0
        }
        let mut m = ((hy >> 31) & 1) | ((hx >> 30) & 2); // 2*sign(x)+sign(y)
        if (iy as u32 | ly) == 0 {
            // when y = 0
            return match m {
                0 | 1 => y,
                2 => PI + TINY,
                _ => -PI - TINY,
            };
        }
        if (ix as u32 | lx) == 0 {
            // when x = 0
            return if hy < 0 { -PI_O_2 - TINY } else { PI_O_2 + TINY };
        }
        if ix == 0x7FF00000 {
            // when x is INF
            return if iy == 0x7FF00000 {
                match m {
                    0 => PI_O_4 + TINY,
                    1 => -PI_O_4 - TINY,
                    2 => 3.0 * PI_O_4 + TINY,
                    _ => -3.0 * PI_O_4 - TINY,
                }
            } else {
                match m {
                    0 => 0.0,
                    1 => -0.0,
                    2 => PI + TINY,
                    _ => -PI - TINY,
                }
            };
        }
        if iy == 0x7FF00000 {
            // when y is INF
            return if hy < 0 { -PI_O_2 - TINY } else { PI_O_2 + TINY };
        }
        // compute y/x
        let k = (iy - ix) >> 20;
        let z = if k > 60 {
            // |y/x| > 2**60
            m &= 1;
            PI_O_2 + 0.5 * PI_LO
        } else if hx < 0 && k < -60 {
            0.0 // 0 > |y|/x > -2**-60
        } else {
            atan((y / x).abs()) // safe to do y/x
        };
        match m {
            0 => z,
            1 => -z,
            2 => PI - (z - PI_LO),
            _ => (z - PI_LO) - PI,
        }
    }

    pub fn exp(mut x: f64) -> f64 {
        const HALF: [f64; 2] = [0.5, -0.5];
        const O_THRESHOLD: f64 = f64::from_bits(0x40862E42FEFA39EF);
        const U_THRESHOLD: f64 = f64::from_bits(0xC0874910D52D3051);
        const LN2HI: [f64; 2] = [f64::from_bits(0x3FE62E42FEE00000), f64::from_bits(0xBFE62E42FEE00000)];
        const LN2LO: [f64; 2] = [f64::from_bits(0x3DEA39EF35793C76), f64::from_bits(0xBDEA39EF35793C76)];
        const INVLN2: f64 = f64::from_bits(0x3FF71547652B82FE);
        const P1: f64 = f64::from_bits(0x3FC555555555553E);
        const P2: f64 = f64::from_bits(0xBF66C16C16BEBD93);
        const P3: f64 = f64::from_bits(0x3F11566AAF25DE2C);
        const P4: f64 = f64::from_bits(0xBEBBBD41C5D26BF1);
        const P5: f64 = f64::from_bits(0x3E66376972BEA4D0);
        const E: f64 = f64::from_bits(0x4005BF0A8B145769);
        const HUGE: f64 = 1.0e+300;
        const TWOM1000: f64 = f64::from_bits(0x0170000000000000);
        const TWO1023: f64 = f64::from_bits(0x7FE0000000000000);
        let (mut hi_, mut lo_) = (0.0, 0.0);
        let mut k: i32 = 0;
        let mut hx = hi(x) as u32;
        let xsb = ((hx >> 31) & 1) as usize; // sign bit of x
        hx &= 0x7FFFFFFF; // high word of |x|
        // filter out non-finite argument
        if hx >= 0x40862E42 {
            // |x| >= 709.78...
            if hx >= 0x7FF00000 {
                if ((hx & 0xFFFFF) | lo(x)) != 0 {
                    return x + x; // NaN
                }
                return if xsb == 0 { x } else { 0.0 }; // exp(+-inf)={inf,0}
            }
            if x > O_THRESHOLD {
                return HUGE * HUGE; // overflow
            }
            if x < U_THRESHOLD {
                return TWOM1000 * TWOM1000; // underflow
            }
        }
        // argument reduction
        if hx > 0x3FD62E42 {
            // |x| > 0.5 ln2
            if hx < 0x3FF0A2B2 {
                // and |x| < 1.5 ln2
                if x == 1.0 {
                    return E;
                }
                hi_ = x - LN2HI[xsb];
                lo_ = LN2LO[xsb];
                k = 1 - xsb as i32 - xsb as i32;
            } else {
                k = trunc_i32(INVLN2 * x + HALF[xsb]);
                let t = k as f64;
                hi_ = x - t * LN2HI[0]; // t*ln2HI is exact here
                lo_ = t * LN2LO[0];
            }
            x = hi_ - lo_;
        } else if hx < 0x3E300000 {
            // |x| < 2**-28
            if HUGE + x > 1.0 {
                return 1.0 + x;
            }
        } else {
            k = 0;
        }
        // x is now in primary range
        let t = x * x;
        let twopk = if k >= -1021 {
            words(0x3FF00000u32.wrapping_add((k as u32) << 20), 0)
        } else {
            words(0x3FF00000u32.wrapping_add(((k + 1000) as u32) << 20), 0)
        };
        let c = x - t * (P1 + t * (P2 + t * (P3 + t * (P4 + t * P5))));
        if k == 0 {
            return 1.0 - ((x * c) / (c - 2.0) - x);
        }
        let y = 1.0 - ((lo_ - (x * c) / (2.0 - c)) - hi_);
        if k >= -1021 {
            if k == 1024 {
                return y * 2.0 * TWO1023;
            }
            return y * twopk;
        }
        y * twopk * TWOM1000
    }

    pub fn ln(mut x: f64) -> f64 {
        const LN2_HI: f64 = f64::from_bits(0x3fe62e42fee00000);
        const LN2_LO: f64 = f64::from_bits(0x3dea39ef35793c76);
        const TWO54: f64 = f64::from_bits(0x4350000000000000);
        const LG1: f64 = f64::from_bits(0x3FE5555555555593);
        const LG2: f64 = f64::from_bits(0x3FD999999997FA04);
        const LG3: f64 = f64::from_bits(0x3FD2492494229359);
        const LG4: f64 = f64::from_bits(0x3FCC71C51D8E78AF);
        const LG5: f64 = f64::from_bits(0x3FC7466496CB03DE);
        const LG6: f64 = f64::from_bits(0x3FC39A09D078C69F);
        const LG7: f64 = f64::from_bits(0x3FC2F112DF3E5244);
        let mut hx = hi(x);
        let lx = lo(x);
        let mut k: i32 = 0;
        if hx < 0x00100000 {
            // x < 2**-1022
            if ((hx & 0x7FFFFFFF) as u32 | lx) == 0 {
                return f64::NEG_INFINITY; // log(+-0)=-inf
            }
            if hx < 0 {
                return f64::NAN; // log(-#) = NaN
            }
            k -= 54;
            x *= TWO54; // subnormal number, scale up x
            hx = hi(x);
        }
        if hx >= 0x7FF00000 {
            return x + x;
        }
        k += (hx >> 20) - 1023;
        hx &= 0x000FFFFF;
        let i = (hx + 0x95F64) & 0x100000;
        x = with_hi(x, (hx | (i ^ 0x3FF00000)) as u32); // normalize x or x/2
        k += i >> 20;
        let f = x - 1.0;
        if (0x000FFFFF & (2 + hx)) < 3 {
            // -2**-20 <= f < 2**-20
            if f == 0.0 {
                if k == 0 {
                    return 0.0;
                }
                let dk = k as f64;
                return dk * LN2_HI + dk * LN2_LO;
            }
            let r = f * f * (0.5 - 0.33333333333333333 * f);
            if k == 0 {
                return f - r;
            }
            let dk = k as f64;
            return dk * LN2_HI - ((r - dk * LN2_LO) - f);
        }
        let s = f / (2.0 + f);
        let dk = k as f64;
        let z = s * s;
        let mut i = hx - 0x6147A;
        let w = z * z;
        let j = 0x6B851 - hx;
        let t1 = w * (LG2 + w * (LG4 + w * LG6));
        let t2 = z * (LG1 + w * (LG3 + w * (LG5 + w * LG7)));
        i |= j;
        let r = t2 + t1;
        if i > 0 {
            let hfsq = 0.5 * f * f;
            if k == 0 {
                return f - (hfsq - s * (hfsq + r));
            }
            return dk * LN2_HI - ((hfsq - (s * (hfsq + r) + dk * LN2_LO)) - f);
        }
        if k == 0 {
            return f - s * (f - r);
        }
        dk * LN2_HI - ((s * (f - r) - dk * LN2_LO) - f)
    }

    pub fn log10(mut x: f64) -> f64 {
        const TWO54: f64 = f64::from_bits(0x4350000000000000);
        const IVLN10: f64 = 4.34294481903251816668e-01;
        const LOG10_2HI: f64 = f64::from_bits(0x3FD34413509F6000);
        const LOG10_2LO: f64 = f64::from_bits(0x3D59FEF311F12B36);
        let mut hx = hi(x);
        let mut lx = lo(x);
        let mut k: i32 = 0;
        if hx < 0x00100000 {
            // x < 2**-1022
            if ((hx & 0x7FFFFFFF) as u32 | lx) == 0 {
                return f64::NEG_INFINITY;
            }
            if hx < 0 {
                return f64::NAN;
            }
            k -= 54;
            x *= TWO54;
            hx = hi(x);
            lx = lo(x);
        }
        if hx >= 0x7FF00000 {
            return x + x;
        }
        if hx == 0x3FF00000 && lx == 0 {
            return 0.0; // log(1) = +0
        }
        k += (hx >> 20) - 1023;
        let i = ((k as u32 & 0x80000000) >> 31) as i32;
        hx = (hx & 0x000FFFFF) | ((0x3FF - i) << 20);
        let y = (k + i) as f64;
        x = words(hx as u32, lx);
        let z = y * LOG10_2LO + IVLN10 * ln(x);
        z + y * LOG10_2HI
    }

    pub fn pow(x: f64, y: f64) -> f64 {
        const BP: [f64; 2] = [1.0, 1.5];
        const DP_H: [f64; 2] = [0.0, f64::from_bits(0x3FE2B80340000000)];
        const DP_L: [f64; 2] = [0.0, f64::from_bits(0x3E4CFDEB43CFD006)];
        const TWO53: f64 = f64::from_bits(0x4340000000000000);
        const HUGE: f64 = 1.0e300;
        const TINY: f64 = 1.0e-300;
        // poly coefs for (3/2)*(log(x)-2s-2/3*s**3
        const L1: f64 = f64::from_bits(0x3FE3333333333303);
        const L2: f64 = f64::from_bits(0x3FDB6DB6DB6FABFF);
        const L3: f64 = f64::from_bits(0x3FD55555518F264D);
        const L4: f64 = f64::from_bits(0x3FD17460A91D4101);
        const L5: f64 = f64::from_bits(0x3FCD864A93C9DB65);
        const L6: f64 = f64::from_bits(0x3FCA7E284A454EEF);
        const P1: f64 = f64::from_bits(0x3FC555555555553E);
        const P2: f64 = f64::from_bits(0xBF66C16C16BEBD93);
        const P3: f64 = f64::from_bits(0x3F11566AAF25DE2C);
        const P4: f64 = f64::from_bits(0xBEBBBD41C5D26BF1);
        const P5: f64 = f64::from_bits(0x3E66376972BEA4D0);
        const LG2: f64 = f64::from_bits(0x3FE62E42FEFA39EF);
        const LG2_H: f64 = f64::from_bits(0x3FE62E4300000000);
        const LG2_L: f64 = f64::from_bits(0xBE205C610CA86C39);
        const OVT: f64 = 8.0085662595372944372e-0017; // -(1024-log2(ovfl+.5ulp))
        const CP: f64 = f64::from_bits(0x3FEEC709DC3A03FD);
        const CP_H: f64 = f64::from_bits(0x3FEEC709E0000000);
        const CP_L: f64 = f64::from_bits(0xBE3E2FE0145B01F5);
        const IVLN2: f64 = f64::from_bits(0x3FF71547652B82FE);
        const IVLN2_H: f64 = f64::from_bits(0x3FF7154760000000);
        const IVLN2_L: f64 = f64::from_bits(0x3E54AE0BF85DDF44);

        let (hx, lx) = (hi(x), lo(x));
        let (hy, ly) = (hi(y), lo(y));
        let mut ix = hx & 0x7fffffff;
        let iy = hy & 0x7fffffff;

        // y==zero: x**0 = 1
        if (iy as u32 | ly) == 0 {
            return 1.0;
        }
        // +-NaN return x+y
        if ix > 0x7ff00000 || (ix == 0x7ff00000 && lx != 0) || iy > 0x7ff00000 || (iy == 0x7ff00000 && ly != 0) {
            return x + y;
        }
        // yisint = 0: y is not an integer, 1: odd, 2: even (only when x < 0)
        let mut yisint = 0;
        if hx < 0 {
            if iy >= 0x43400000 {
                yisint = 2;
            } else if iy >= 0x3ff00000 {
                let k = (iy >> 20) - 0x3ff;
                if k > 20 {
                    let j = ly >> (52 - k);
                    if (j << (52 - k)) == ly {
                        yisint = 2 - (j & 1) as i32;
                    }
                } else if ly == 0 {
                    let j = iy >> (20 - k);
                    if (j << (20 - k)) == iy {
                        yisint = 2 - (j & 1);
                    }
                }
            }
        }
        // special value of y
        if ly == 0 {
            if iy == 0x7ff00000 {
                // y is +-inf
                if ((ix - 0x3ff00000) as u32 | lx) == 0 {
                    return y - y; // inf**+-1 is NaN
                }
                if ix >= 0x3ff00000 {
                    return if hy >= 0 { y } else { 0.0 };
                }
                return if hy < 0 { -y } else { 0.0 };
            }
            if iy == 0x3ff00000 {
                return if hy < 0 { 1.0 / x } else { x };
            }
            if hy == 0x40000000 {
                return x * x;
            }
            if hy == 0x3fe00000 && hx >= 0 {
                return x.sqrt();
            }
        }
        let mut ax = x.abs();
        // special value of x
        if lx == 0 && (ix == 0x7ff00000 || ix == 0 || ix == 0x3ff00000) {
            let mut z = ax; // x is +-0,+-inf,+-1
            if hy < 0 {
                z = 1.0 / z;
            }
            if hx < 0 {
                if ((ix - 0x3ff00000) | yisint) == 0 {
                    z = f64::NAN; // (-1)**non-int is NaN
                } else if yisint == 1 {
                    z = -z;
                }
            }
            return z;
        }
        let mut n = (hx >> 31) + 1;
        // (x<0)**(non-int) is NaN
        if (n | yisint) == 0 {
            return f64::NAN;
        }
        let s = if (n | (yisint - 1)) == 0 { -1.0 } else { 1.0 }; // (-ve)**(odd int)
        let (t1, t2);
        if iy > 0x41e00000 {
            // |y| > 2**31
            if iy > 0x43f00000 {
                // |y| > 2**64, must o/uflow
                if ix <= 0x3fefffff {
                    return if hy < 0 { HUGE * HUGE } else { TINY * TINY };
                }
                if ix >= 0x3ff00000 {
                    return if hy > 0 { HUGE * HUGE } else { TINY * TINY };
                }
            }
            // over/underflow if x is not close to one
            if ix < 0x3fefffff {
                return if hy < 0 { s * HUGE * HUGE } else { s * TINY * TINY };
            }
            if ix > 0x3ff00000 {
                return if hy > 0 { s * HUGE * HUGE } else { s * TINY * TINY };
            }
            // |1-x| is tiny <= 2**-20: log(x) by x-x^2/2+x^3/3-x^4/4
            let t = ax - 1.0;
            let w = (t * t) * (0.5 - t * (0.3333333333333333333333 - t * 0.25));
            let u = IVLN2_H * t;
            let v = t * IVLN2_L - w * IVLN2;
            t1 = with_lo(u + v, 0);
            t2 = v - (t1 - u);
        } else {
            n = 0;
            // take care subnormal number
            if ix < 0x00100000 {
                ax *= TWO53;
                n -= 53;
                ix = hi(ax);
            }
            n += (ix >> 20) - 0x3ff;
            let j = ix & 0x000fffff;
            // determine interval
            ix = j | 0x3ff00000; // normalize ix
            let k: usize = if j <= 0x3988E {
                0 // |x|<sqrt(3/2)
            } else if j < 0xBB67A {
                1 // |x|<sqrt(3)
            } else {
                n += 1;
                ix -= 0x00100000;
                0
            };
            ax = with_hi(ax, ix as u32);
            // compute ss = s_h+s_l = (x-1)/(x+1) or (x-1.5)/(x+1.5)
            let u = ax - BP[k];
            let v = 1.0 / (ax + BP[k]);
            let ss = u * v;
            let s_h = with_lo(ss, 0);
            // t_h=ax+bp[k] High
            let t_h = words((((ix >> 1) | 0x20000000) + 0x00080000 + ((k as i32) << 18)) as u32, 0);
            let t_l = ax - (t_h - BP[k]);
            let s_l = v * ((u - s_h * t_h) - s_h * t_l);
            // compute log(ax)
            let mut s2 = ss * ss;
            let mut r = s2 * s2 * (L1 + s2 * (L2 + s2 * (L3 + s2 * (L4 + s2 * (L5 + s2 * L6)))));
            r += s_l * (s_h + ss);
            s2 = s_h * s_h;
            let t_h = with_lo(3.0 + s2 + r, 0);
            let t_l = r - ((t_h - 3.0) - s2);
            // u+v = ss*(1+...)
            let u = s_h * t_h;
            let v = s_l * t_h + t_l * ss;
            // 2/(3log2)*(ss+...)
            let p_h = with_lo(u + v, 0);
            let p_l = v - (p_h - u);
            let z_h = CP_H * p_h; // cp_h+cp_l = 2/(3*log2)
            let z_l = CP_L * p_h + p_l * CP + DP_L[k];
            // log2(ax) = (ss+..)*2/(3*log2) = n + dp_h + z_h + z_l
            let t = n as f64;
            t1 = with_lo(((z_h + z_l) + DP_H[k]) + t, 0);
            t2 = z_l - (((t1 - t) - DP_H[k]) - z_h);
        }
        // split up y into y1+y2 and compute (y1+y2)*(t1+t2)
        let y1 = with_lo(y, 0);
        let p_l = (y - y1) * t1 + y * t2;
        let mut p_h = y1 * t1;
        let mut z = p_l + p_h;
        let mut j = hi(z);
        let i = lo(z);
        if j >= 0x40900000 {
            // z >= 1024
            if ((j - 0x40900000) as u32 | i) != 0 || p_l + OVT > z - p_h {
                return s * HUGE * HUGE; // overflow
            }
        } else if (j & 0x7fffffff) >= 0x4090cc00 {
            // z <= -1075
            if ((j as u32).wrapping_sub(0xc090cc00) | i) != 0 || p_l <= z - p_h {
                return s * TINY * TINY; // underflow
            }
        }
        // compute 2**(p_h+p_l)
        let i = j & 0x7fffffff;
        let mut k = (i >> 20) - 0x3ff;
        n = 0;
        if i > 0x3fe00000 {
            // if |z| > 0.5, set n = [z+0.5]
            n = j.wrapping_add(0x00100000 >> (k + 1));
            k = ((n & 0x7fffffff) >> 20) - 0x3ff; // new k for n
            let t = words((n & !(0x000fffff >> k)) as u32, 0);
            n = ((n & 0x000fffff) | 0x00100000) >> (20 - k);
            if j < 0 {
                n = -n;
            }
            p_h -= t;
        }
        let t = with_lo(p_l + p_h, 0);
        let u = t * LG2_H;
        let v = (p_l - (t - p_h)) * LG2 + t * LG2_L;
        z = u + v;
        let w = v - (z - u);
        let t = z * z;
        let t1 = z - t * (P1 + t * (P2 + t * (P3 + t * (P4 + t * P5))));
        let r = (z * t1) / ((t1 - 2.0) - (w + z * w));
        z = 1.0 - (r - z);
        j = hi(z).wrapping_add(((n as u32) << 20) as i32);
        if (j >> 20) <= 0 {
            z = libm::scalbn(z, n); // subnormal output
        } else {
            z = with_hi(z, hi(z).wrapping_add(((n as u32) << 20) as i32) as u32);
        }
        s * z
    }
}

#[cfg(test)]
#[path = "jsmath_tests.rs"]
mod fused_tests;

#[cfg(test)]
mod tests {
    #[test]
    fn powers_of_ten_are_any_other_powers() {
        let mut seed = 1u64;
        for i in 0..400_000 {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            let y = match i % 4 {
                0 => f64::from_bits(seed),
                1 => (seed >> 40) as f64 / 65536.0 - 128.0,
                2 => (seed >> 54) as f64 - 512.0,
                _ => (seed >> 40) as f64 / 20.0,
            };
            let (ten, general) = (super::aor_pow::pow(10.0, y), super::aor_pow::general(std::hint::black_box(10.0), y));
            assert!(ten.to_bits() == general.to_bits() || ten.is_nan() && general.is_nan(), "10^{y}: {ten} {general}");
        }
    }

    #[test]
    fn nearest_is_what_round_and_as_give() {
        for i in 0..=64u32 << 14 {
            let x = i as f64 / 16384.0;
            for x in [x, x.next_up(), x.next_down()] {
                if (0.0..=64.0).contains(&x) {
                    let k = x.round_ties_even();
                    assert_eq!(super::chrome::nearest(x), (k as usize, k), "{x}");
                }
            }
        }
    }

    #[test]
    #[cfg(target_arch = "x86_64")]
    fn atan_is_the_same_with_fma() {
        if !super::has_fma() {
            return;
        }
        let mut state = 1u64;
        for i in 0..20_000_000u64 {
            state = state.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            // All mantissas with exponents from 2^-30 to 2^56, then any bits at all.
            let bits = if i % 8 == 0 { state } else { (state & 0x800F_FFFF_FFFF_FFFF) | (993 + (state >> 52) % 86) << 52 };
            let x = f64::from_bits(bits);
            let (a, b) = (super::chrome::atan(x), super::chrome::atan_without_fma(x));
            assert!(a.to_bits() == b.to_bits() || a.is_nan() && b.is_nan(), "{x:e}: {a:e} {b:e}");
        }
    }
}
