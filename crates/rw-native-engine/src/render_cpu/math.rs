//! Boxes and matrices, rounded where scratch-render's `Float32Array`s round (Drawable.js, Rectangle.js,
//! twgl's `m4.inverse`; MPL-2.0 parts of TurboWarp/scratch-render). Tests on texel borders depend on it.

use crate::jsmath::{cos, sin};
use crate::render::Bounds;

#[inline(always)]
pub fn fround(x: f64) -> f64 { x as f32 as f64 }

/// Assignment to a `Uint8ClampedArray`: halves go to the even neighbour, NaN is 0.
#[inline(always)]
pub fn clamp_u8(v: f64) -> u8 {
    if !(v > 0.0) {
        0
    } else if v >= 255.0 {
        255
    } else {
        // Adding 1.5 * 2^52 leaves the rounded integer in the low bits.
        (v + 6755399441055744.0).to_bits() as u8
    }
}

/// `Math.floor` as an integer. NaN gives 0; the callers look for it where that matters.
#[inline(always)]
pub fn floor_i32(v: f64) -> i32 {
    let t = v as i32;
    t - (t as f64 > v) as i32
}

/// `f64::floor` is a call on x86-64 without SSE4.1; this is not. (-0 may come out as 0.)
#[inline(always)]
pub fn floor(v: f64) -> f64 {
    if v.abs() < 1e15 {
        let t = v as i64 as f64;
        if t > v { t - 1.0 } else { t }
    } else {
        v
    }
}

#[inline(always)]
pub fn ceil(v: f64) -> f64 { -floor(-v) }

/// `Math.round`: halves go up.
#[inline(always)]
fn round(v: f64) -> f64 {
    let r = ceil(v);
    if r - 0.5 > v { r - 1.0 } else { r }
}

pub fn snap(b: Bounds) -> Bounds {
    Bounds { left: floor(b.left), right: ceil(b.right), top: ceil(b.top), bottom: floor(b.bottom) }
}

/// `Rectangle.clamp`
pub fn clamp(b: Bounds, w: f64, h: f64) -> Bounds {
    Bounds {
        left: b.left.max(-w).min(w),
        right: b.right.min(w).max(-w),
        bottom: b.bottom.max(-h).min(h),
        top: b.top.min(h).max(-h),
    }
}

/// Boxes that only share an edge meet, as in `Rectangle.intersects`.
#[inline]
pub fn meets(a: &Bounds, b: &Bounds) -> bool {
    a.left <= b.right && b.left <= a.right && a.top >= b.bottom && b.top >= a.bottom
}

pub fn intersection(a: &Bounds, b: &Bounds) -> Bounds {
    Bounds { left: a.left.max(b.left), right: a.right.min(b.right), top: a.top.min(b.top), bottom: a.bottom.max(b.bottom) }
}

pub fn union(a: &Bounds, b: &Bounds) -> Bounds {
    Bounds { left: a.left.min(b.left), right: a.right.max(b.right), top: a.top.max(b.top), bottom: a.bottom.min(b.bottom) }
}

/// `u_modelMatrix` and its inverse, without the entries that are always 0 or 1. All values are `f32`s.
#[derive(Clone, Copy, Debug, Default)]
pub struct Affine {
    pub m0: f64, pub m1: f64, pub m4: f64, pub m5: f64, pub m12: f64, pub m13: f64,
    pub i0: f64, pub i1: f64, pub i4: f64, pub i5: f64, pub i12: f64, pub i13: f64,
    offset_x: f64, offset_y: f64,
}

/// What `Drawable._calculateTransform` reads besides the position.
pub struct Pose {
    pub direction: f64,
    pub scale: [f64; 2],
    pub size: [f64; 2],
    pub center: [f64; 2],
}

impl Affine {
    pub fn new(x: f64, y: f64, pose: &Pose, exact: bool) -> Affine {
        let rotation = (270.0 - pose.direction) * std::f64::consts::PI / 180.0;
        let (c, s) = (cos(rotation), sin(rotation));
        let (r00, r01, r10, r11) = (fround(c), fround(s), fround(-s), fround(c));
        let (sx, sy) = (fround(pose.scale[0]), fround(pose.scale[1]));
        let a0 = fround((pose.center[0] - pose.size[0] / 2.0) * sx / 100.0);
        let a1 = fround(((pose.center[1] - pose.size[1] / 2.0) * sy / 100.0) * -1.0);
        let (s0, s1) = (fround(pose.size[0] * sx / 100.0), fround(pose.size[1] * sy / 100.0));
        let mut m = Affine {
            m0: fround(s0 * r00),
            m1: fround(s0 * r01),
            m4: fround(s1 * r10),
            m5: fround(s1 * r11),
            offset_x: r00 * a0 + r10 * a1,
            offset_y: r01 * a0 + r11 * a1,
            ..Default::default()
        };
        m.place(x, y, exact);
        m
    }

    /// The same as `new` when only the position changed. `exact`: high quality pen, which keeps fractions.
    pub fn place(&mut self, x: f64, y: f64, exact: bool) {
        let (x, y) = if exact { (x, y) } else { (round(x), round(y)) };
        self.m12 = fround(self.offset_x + fround(x));
        self.m13 = fround(self.offset_y + fround(y));
        // twgl's m4.inverse after leaving out what is 0 or 1; products of two f32 are exact in f64.
        let d = 1.0 / (self.m0 * self.m5 + self.m4 * -self.m1);
        self.i0 = fround(d * self.m5);
        self.i1 = fround(d * -self.m1);
        self.i4 = fround(d * -self.m4);
        self.i5 = fround(d * self.m0);
        self.i12 = fround(d * (self.m4 * self.m13 - self.m12 * self.m5));
        self.i13 = fround(d * (self.m12 * self.m1 - self.m0 * self.m13));
    }

    /// `Rectangle.initFromModelMatrix`
    pub fn aabb(&self) -> Bounds {
        let x = (0.5 * self.m0).abs() + (0.5 * self.m4).abs();
        let y = (0.5 * self.m1).abs() + (0.5 * self.m5).abs();
        Bounds { left: -x + self.m12, right: x + self.m12, top: y + self.m13, bottom: -y + self.m13 }
    }

    /// `getLocalPosition` before any effect. Texture x runs against stage x.
    #[inline(always)]
    pub fn local(&self, x: f64, y: f64) -> [f32; 2] {
        let tidy = |v: f32| if (v as f64).abs() < 1e-6 { 0.0 } else { v };
        [
            tidy((0.5 - (x * self.i0 + y * self.i4 + self.i12)) as f32),
            tidy((x * self.i1 + y * self.i5 + self.i13 + 0.5) as f32),
        ]
    }

    /// From texture coordinates to the stage.
    pub fn stage(&self, u: f64, v: f64) -> (f64, f64) {
        let (px, py) = (0.5 - u, v - 0.5);
        (self.m0 * px + self.m4 * py + self.m12, self.m1 * px + self.m5 * py + self.m13)
    }

    pub fn is_finite(&self) -> bool {
        [self.i0, self.i1, self.i4, self.i5, self.i12, self.i13].iter().all(|v| v.is_finite())
    }
}
