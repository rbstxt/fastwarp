//! `extern "C"` wrappers around the engine's own `jsmath.rs` (included by path, not copied), for the C host of
//! the wasm2c backend. The profile follows `FASTWARP_MATH` unless `fw_math_set_legacy` is called first.

#[allow(dead_code)]
#[path = "../../../../../crates/rw-native-engine/src/jsmath.rs"]
mod jsmath;

#[unsafe(no_mangle)]
pub extern "C" fn fw_math_set_legacy(legacy: i32) {
    jsmath::set_profile(if legacy != 0 { jsmath::Profile::Legacy } else { jsmath::Profile::Chrome });
}

macro_rules! export {
    ($($c:ident = $f:ident($($a:ident),*);)*) => {$(
        #[unsafe(no_mangle)]
        pub extern "C" fn $c($($a: f64),*) -> f64 { jsmath::$f($($a),*) }
    )*};
}
export! {
    fw_sin = sin(x);
    fw_cos = cos(x);
    fw_tan = scratch_tan(x);
    fw_asin = asin(x);
    fw_acos = acos(x);
    fw_atan = atan(x);
    fw_ln = ln(x);
    fw_log10 = log10(x);
    fw_exp = exp(x);
    fw_pow = pow(x, y);
}
