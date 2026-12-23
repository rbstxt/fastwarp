//! The `Math` functions that compiled projects import as `h.*`. They have to give the same bits as V8's
//! (`engine/docs/architecture.md`: "they match TurboWarp to the last bit").

pub fn sin(x: f64) -> f64 { libm::sin(x) }
pub fn cos(x: f64) -> f64 { libm::cos(x) }
pub fn tan_raw(x: f64) -> f64 { libm::tan(x) }
pub fn asin(x: f64) -> f64 { libm::asin(x) }
pub fn acos(x: f64) -> f64 { libm::acos(x) }
pub fn atan(x: f64) -> f64 { libm::atan(x) }
pub fn atan2(y: f64, x: f64) -> f64 { libm::atan2(y, x) }
pub fn ln(x: f64) -> f64 { libm::log(x) }
pub fn log10(x: f64) -> f64 { libm::log10(x) }
pub fn exp(x: f64) -> f64 { libm::exp(x) }
pub fn pow(x: f64, y: f64) -> f64 { libm::pow(x, y) }

/// JavaScript's `Math.round`: halves go up, -0.5 < x < 0 gives -0.
pub fn js_round(x: f64) -> f64 {
    if !x.is_finite() {
        return x;
    }
    let r = (x + 0.5).floor();
    if r == 0.0 && x < 0.0 { -0.0 } else if x.abs() >= 4503599627370496.0 { x } else { r }
}

/// `h.tan` in `engine/web/host/imports.js`: degrees, exact infinities at the poles, rounded to 10 places.
pub fn scratch_tan(angle: f64) -> f64 {
    let a = angle % 360.0;
    if a == -270.0 || a == 90.0 {
        return f64::INFINITY;
    }
    if a == -90.0 || a == 270.0 {
        return f64::NEG_INFINITY;
    }
    js_round(tan_raw(std::f64::consts::PI * angle / 180.0) * 1e10) / 1e10
}
