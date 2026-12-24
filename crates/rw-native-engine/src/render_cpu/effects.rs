//! Graphic effects on the CPU: ports of scratch-render's ShaderManager.js, EffectTransform.js and
//! util/color-conversions.js for questions, and of shaders/sprite.frag for stamps (all MPL-2.0).

use super::math::clamp_u8;
use crate::jsmath::{cos, js_round, pow, sin};

pub const COLOR: u32 = 1;
pub const FISHEYE: u32 = 2;
pub const WHIRL: u32 = 4;
pub const PIXELATE: u32 = 8;
pub const MOSAIC: u32 = 16;
pub const BRIGHTNESS: u32 = 32;
pub const GHOST: u32 = 64;
/// Effects that move the texels of a costume.
pub const SHAPE: u32 = FISHEYE | WHIRL | PIXELATE | MOSAIC;

/// The uniforms for the raw values of a target, and the bits of those in use.
pub fn convert(raw: &[f64; 7]) -> ([f64; 7], u32) {
    let max = |a: f64, b: f64| if a.is_nan() || b.is_nan() { f64::NAN } else { a.max(b) };
    let min = |a: f64, b: f64| if a.is_nan() || b.is_nan() { f64::NAN } else { a.min(b) };
    let mask = raw.iter().enumerate().fold(0, |m, (i, v)| if *v != 0.0 && !v.is_nan() { m | 1 << i } else { m });
    let fx = [
        (raw[0] / 200.0) % 1.0,
        max(0.0, (raw[1] + 100.0) / 100.0),
        -raw[2] * std::f64::consts::PI / 180.0,
        raw[3].abs() / 10.0,
        max(1.0, min(js_round((raw[4].abs() + 10.0) / 10.0), 512.0)),
        max(-100.0, min(raw[5], 100.0)) / 100.0,
        1.0 - max(0.0, min(raw[6], 100.0)) / 100.0,
    ];
    (fx, mask)
}

/// `EffectTransform.transformPoint`. The original keeps the point in a `Float32Array` between the steps.
pub fn transform_point(fx: &[f64; 7], mask: u32, size: [f64; 2], p: [f32; 2]) -> [f32; 2] {
    let [mut x, mut y] = p;
    if mask & MOSAIC != 0 {
        x = ((fx[4] * x as f64) % 1.0) as f32;
        y = ((fx[4] * y as f64) % 1.0) as f32;
    }
    if mask & PIXELATE != 0 {
        let (tx, ty) = (size[0] / fx[3], size[1] / fx[3]);
        x = (((x as f64 * tx).floor() + 0.5) / tx) as f32;
        y = (((y as f64 * ty).floor() + 0.5) / ty) as f32;
    }
    if mask & WHIRL != 0 {
        let (ox, oy) = (x as f64 - 0.5, y as f64 - 0.5);
        let factor = (1.0 - (ox * ox + oy * oy).sqrt() / 0.5).max(0.0);
        let angle = fx[2] * factor * factor;
        let (s, c) = (sin(angle), cos(angle));
        x = (c * ox + s * oy + 0.5) as f32;
        y = (-s * ox + c * oy + 0.5) as f32;
    }
    if mask & FISHEYE != 0 {
        let (vx, vy) = ((x as f64 - 0.5) / 0.5, (y as f64 - 0.5) / 0.5);
        let length = (vx * vx + vy * vy).sqrt();
        let r = pow(length.min(1.0), fx[1]) * length.max(1.0);
        // The very middle divides by 0; NaN then touches nothing, as in the original.
        x = (0.5 + r * (vx / length) * 0.5) as f32;
        y = (0.5 + r * (vy / length) * 0.5) as f32;
    }
    [x, y]
}

/// `EffectTransform.transformColor`: every step is rounded, because the original works in a `Uint8ClampedArray`.
pub fn transform_color(fx: &[f64; 7], mask: u32, c: [u8; 4]) -> [u8; 4] {
    if c[3] == 0 {
        return c;
    }
    let [mut r, mut g, mut b, mut a] = c;
    if mask & (COLOR | BRIGHTNESS) != 0 {
        let alpha = a as f64 / 255.0;
        [r, g, b] = [r, g, b].map(|v| clamp_u8(v as f64 / alpha));
        if mask & COLOR != 0 {
            let mut hsv = rgb_to_hsv([r, g, b]);
            if hsv[2] < 0.11 / 2.0 {
                hsv = [0.0, 1.0, 0.11 / 2.0];
            } else if hsv[1] < 0.09 {
                hsv = [0.0, 0.09, hsv[2]];
            }
            hsv[0] = fx[0] + hsv[0] + 1.0;
            [r, g, b] = hsv_to_rgb(hsv);
        }
        if mask & BRIGHTNESS != 0 {
            let add = fx[5] * 255.0;
            [r, g, b] = [r, g, b].map(|v| clamp_u8(v as f64 + add));
        }
        [r, g, b] = [r, g, b].map(|v| clamp_u8(v as f64 * alpha));
    }
    if mask & GHOST != 0 {
        [r, g, b, a] = [r, g, b, a].map(|v| clamp_u8(v as f64 * fx[6]));
    }
    [r, g, b, a]
}

fn rgb_to_hsv(rgb: [u8; 3]) -> [f64; 3] {
    let [mut r, mut g, mut b] = rgb.map(|v| v as f64 / 255.0);
    let mut k = 0.0;
    if g < b {
        (g, b) = (b, g);
        k = -1.0;
    }
    if r < g {
        (r, g) = (g, r);
        k = (-2.0 / 6.0) - k;
    }
    let chroma = r - g.min(b);
    [(k + (g - b) / (6.0 * chroma + f64::EPSILON)).abs(), chroma / (r + f64::EPSILON), r]
}

fn hsv_to_rgb([h, s, v]: [f64; 3]) -> [u8; 3] {
    if s == 0.0 {
        return [clamp_u8(v * 255.0 + 0.5); 3];
    }
    let h = h % 1.0;
    let i = (h * 6.0) as i32;
    let f = h * 6.0 - i as f64;
    let (p, q, t) = (v * (1.0 - s), v * (1.0 - s * f), v * (1.0 - s * (1.0 - f)));
    let rgb = match i {
        0 => [v, t, p],
        1 => [q, v, p],
        2 => [p, v, t],
        3 => [p, q, v],
        4 => [t, p, v],
        5 => [v, p, q],
        _ => [0.0; 3],
    };
    rgb.map(|v| clamp_u8(v * 255.0 + 0.5))
}

/// GLSL's clamp to 0..1 as GPUs do it: NaN becomes 0.
fn unit(x: f32) -> f32 { if x > 0.0 { x.min(1.0) } else { 0.0 } }

/// Where the shader reads the texture for `at`.
pub fn shader_point(fx: &[f64; 7], mask: u32, size: [f64; 2], at: [f64; 2]) -> [f64; 2] {
    let [mut x, mut y] = at;
    if mask & MOSAIC != 0 {
        (x, y) = ((fx[4] * x).rem_euclid(1.0), (fx[4] * y).rem_euclid(1.0));
    }
    if mask & PIXELATE != 0 {
        let (tx, ty) = (size[0] / fx[3], size[1] / fx[3]);
        (x, y) = (((x * tx).floor() + 0.5) / tx, ((y * ty).floor() + 0.5) / ty);
    }
    if mask & WHIRL != 0 {
        let (ox, oy) = (x - 0.5, y - 0.5);
        let factor = (1.0 - (ox * ox + oy * oy).sqrt() / 0.5).max(0.0);
        let (s, c) = (fx[2] * factor * factor).sin_cos();
        (x, y) = (c * ox + s * oy + 0.5, -s * ox + c * oy + 0.5);
    }
    if mask & FISHEYE != 0 {
        let (vx, vy) = ((x - 0.5) * 2.0, (y - 0.5) * 2.0);
        let length = (vx * vx + vy * vy).sqrt();
        let r = length.min(1.0).powf(fx[1]) * length.max(1.0);
        (x, y) = (0.5 + r * (vx / length) * 0.5, 0.5 + r * (vy / length) * 0.5);
    }
    [x, y]
}

/// The color the shader makes of a premultiplied texture color (0 to 1).
pub fn shader_color(fx: &[f64; 7], mask: u32, c: [f32; 4]) -> [f32; 4] {
    const E: f32 = 1e-3;
    let [mut r, mut g, mut b, a] = c;
    if mask & (COLOR | BRIGHTNESS) != 0 {
        [r, g, b] = [r, g, b].map(|v| unit(v / (a + E)));
        if mask & COLOR != 0 {
            let blue = b > g;
            let (top, second) = if blue { (b, g) } else { (g, b) };
            let red = r > top;
            let (v0, last) = if red { (r, top) } else { (top, r) };
            let offset = match (red, blue) { (true, true) => -1.0, (true, false) => 0.0, (false, true) => 2.0 / 3.0, _ => -1.0 / 3.0 };
            let chroma = v0 - second.min(last);
            let (mut hue, mut s, mut v) = ((offset + (last - second) / (6.0 * chroma + E)).abs(), chroma / (v0 + E), v0);
            if v < 0.055 {
                (hue, s, v) = (0.0, 1.0, 0.055);
            } else if s < 0.09 {
                (hue, s) = (0.0, 0.09);
            }
            hue += fx[0] as f32;
            hue -= hue.floor();
            let k = v * s;
            r = unit((hue * 6.0 - 3.0).abs() - 1.0) * k + v - k;
            g = unit(2.0 - (hue * 6.0 - 2.0).abs()) * k + v - k;
            b = unit(2.0 - (hue * 6.0 - 4.0).abs()) * k + v - k;
        }
        if mask & BRIGHTNESS != 0 {
            [r, g, b] = [r, g, b].map(|v| unit(v + fx[5] as f32));
        }
        [r, g, b] = [r, g, b].map(|v| v * (a + E));
    }
    let ghost = if mask & GHOST != 0 { fx[6] as f32 } else { 1.0 };
    [r * ghost, g * ghost, b * ghost, a * ghost]
}
