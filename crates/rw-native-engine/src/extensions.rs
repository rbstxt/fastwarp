// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this file,
// You can obtain one at https://mozilla.org/MPL/2.0/.
//
// The blocks of Scratch's extensions, ported from TurboWarp/scratch-vm (src/extensions) by way of
// engine/web/host/extensions.js. Their numbers are given out in engine/compiler/front.blood.

//! Extension blocks. Without a loudspeaker, a voice or a camera: tunes keep their time, speech ends at once and
//! nothing moves in front of the camera.

use crate::host::{self, Cx, Handle, TargetId, at, mem, mem_mut};
use crate::values::{bool_bits, number_bits};
use wasmtime::{AsContextMut, Result};

/// The mark that "set pen color to" leaves for the Scratch 2 shade blocks.
const LEGACY_PEN_MARK: u32 = 0xA1;

/// The first of the kinds of "log", "warn" and "error", the blocks of TurboWarp's debugger.
const LOG: i32 = 48;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Level {
    Log,
    Warn,
    Error,
}

/// Gets what a project logs, at once and in the order in which it does.
pub type Sink = Box<dyn FnMut(Level, &str)>;

/// Per sprite, and copied to its clones.
#[derive(Clone, Debug, PartialEq)]
pub struct SpriteState {
    shade: f64,
}

impl Default for SpriteState {
    fn default() -> Self { SpriteState { shade: 50.0 } }
}

#[derive(Default)]
pub struct Extensions {
    tempo: f64,
    counter: f64,
    glide_to: Option<(f64, f64)>,
    /// Without one, what a project logs is lost.
    pub sink: Option<Sink>,
    /// Previous values of hats with an edge, which the green flag clears.
    pub edges: Vec<u32>,
}

impl Extensions {
    pub fn new(tempo: f64) -> Extensions { Extensions { tempo, ..Extensions::default() } }
}

fn wrap(v: f64, count: f64) -> f64 { v - ((v / count).floor() * count) }
/// `Math.min(b, Math.max(a, v))`, NaN and all.
fn clamp(v: f64, a: f64, b: f64) -> f64 { if v.is_nan() { v } else { v.max(a).min(b) } }

/// As scratch-vm's util/color.js does it.
fn pure_hue(degrees: f64) -> [f64; 3] {
    let h = ((degrees % 360.0) + 360.0) % 360.0;
    let i = (h / 60.0).floor();
    let f = (h / 60.0) - i;
    let (q, t) = (1.0 - f, 1.0 - (1.0 - f));
    match i as u32 {
        0 => [1.0, t, 0.0],
        1 => [q, 1.0, 0.0],
        2 => [0.0, 1.0, t],
        3 => [0.0, q, 1.0],
        4 => [t, 0.0, 1.0],
        _ => [1.0, 0.0, q],
    }
    .map(|x| (x * 255.0).floor())
}

fn to_hsv(rgb: [f64; 3]) -> [f64; 3] {
    let [r, g, b] = rgb.map(|x| x / 255.0);
    let (low, high) = (r.min(g).min(b), r.max(g).max(b));
    if low == high {
        return [0.0, 0.0, high];
    }
    let (f, i) = if r == low { (g - b, 3.0) } else if g == low { (b - r, 5.0) } else { (r - g, 1.0) };
    [((i - (f / (high - low))) * 60.0) % 360.0, (high - low) / high, high]
}

fn mix(a: [f64; 3], b: [f64; 3], share: f64) -> [f64; 3] { std::array::from_fn(|i| ((1.0 - share) * a[i]) + (share * b[i])) }

fn number(cx: &mut Cx, bits: i64) -> Result<f64> {
    let num = cx.data().wasm().num.clone();
    num.call(cx.as_context_mut(), bits)
}

pub fn undefined(cx: &mut Cx) -> Result<i64> {
    match cx.data().wasm().undefined.clone() {
        Some(undefined) => undefined.call(cx.as_context_mut(), ()),
        None => host::new_string(cx, "undefined"),
    }
}

/// A reporter block.
pub fn value(cx: &mut Cx, ptr: i32, kind: i32, a: i64, b: i64) -> Result<i64> {
    let position = |cx: &Cx, offset| host::target_at(cx, ptr).map_or(0.0, |t| host::f64_of(cx, t, offset));
    Ok(match kind {
        32 => number_bits(cx.data().extensions.tempo) as i64,
        33 => return host::new_string(cx, "English"),
        // Glide to a menu's place. Without such a sprite it goes nowhere, at once.
        34 => {
            let name = host::text(cx, a)?;
            let place = host::place_of(cx, &name);
            cx.data_mut().extensions.glide_to = place;
            if place.is_some() { b } else { 0 }
        }
        35 => number_bits(cx.data().extensions.glide_to.map_or_else(|| position(cx, at::X), |p| p.0)) as i64,
        36 => number_bits(cx.data().extensions.glide_to.map_or_else(|| position(cx, at::Y), |p| p.1)) as i64,
        37 => a,
        38 => number_bits(-1.0) as i64,
        39 => bool_bits(false) as i64,
        40 => number_bits(cx.data().extensions.counter) as i64,
        41 => return undefined(cx),
        _ => 0,
    })
}

/// A command block; the answer is a handle to wait for, or 0.
pub fn run(cx: &mut Cx, ptr: i32, kind: i32, a: i64, b: i64) -> Result<i32> {
    let Some(id) = host::target_at(cx, ptr) else { return Ok(0) };
    if kind >= LOG {
        if cx.data().extensions.sink.is_some() {
            let text = host::text(cx, a)?;
            if let Some(sink) = &mut cx.data_mut().extensions.sink {
                sink([Level::Log, Level::Warn, Level::Error][(kind - LOG).min(2) as usize], &text);
            }
        }
        return Ok(0);
    }
    let n = number(cx, a)?;
    match kind {
        0 => cx.data_mut().extensions.tempo = clamp(n, 20.0, 500.0),
        1 => {
            let tempo = &mut cx.data_mut().extensions.tempo;
            *tempo = clamp(*tempo + n, 20.0, 500.0);
        }
        4 | 5 => {
            take_pen_color(cx, id);
            legacy_pen(cx, id, n / 2.0, kind == 5)?;
        }
        6 | 7 => {
            take_pen_color(cx, id);
            if let Some(target) = cx.data_mut().targets.get_mut(id) {
                let before = if kind == 7 { target.extension.shade } else { 0.0 };
                target.extension.shade = wrap((before + n) % 200.0, 200.0);
            }
            host::effects_changed(cx, id);
            legacy_pen(cx, id, 0.0, true)?;
        }
        12 => cx.data_mut().extensions.counter += 1.0,
        13 => cx.data_mut().extensions.counter = 0.0,
        14 | 15 => {
            let name = host::text(cx, a)?;
            if let Some(which) = ["color", "saturation", "brightness", "transparency"].iter().position(|x| *x == name) {
                let value = number(cx, b)?;
                let wasm = cx.data().wasm();
                let set = if kind == 14 { wasm.pen_param.clone() } else { wasm.pen_param_change.clone() };
                set.call(cx.as_context_mut(), (ptr, which as i32, value))?;
            }
        }
        16 | 17 | 18 => {
            let beats = number(cx, b)?;
            let seconds = seconds(cx, beats);
            if kind == 18 && !(seconds != 0.0) {
                return Ok(0);
            }
            return Ok(rest(cx, seconds));
        }
        19 => {
            let seconds = seconds(cx, n);
            return Ok(rest(cx, seconds));
        }
        _ => {}
    }
    Ok(0)
}

fn seconds(cx: &Cx, beats: f64) -> f64 { 60.0 / cx.data().extensions.tempo * clamp(beats, 0.0, 100.0) }

/// Waits end between frames, up to a frame late. The next note then counts from when this one should have
/// ended, or a tune would drag; Scratch hides it by asking again and again.
fn rest(cx: &mut Cx, seconds: f64) -> i32 {
    let active = crate::scheduler::active(cx);
    let h = cx.data();
    let last = h.rests.iter().find(|r| Some(r.0) == active);
    let from = match last {
        Some(&(_, until, ended)) if ended == h.msecs && h.clock.is_real() => until,
        _ => h.now(),
    };
    host::new_handle(cx, Handle::Rest { until: from + (seconds * 1000.0), first: true })
}

/// scratch-vm stores brightness / 2 as the shade when "set pen color to" runs. `rt_pen_color` leaves that
/// color and a mark on the target instead.
fn take_pen_color(cx: &mut Cx, id: TargetId) {
    let Some(ptr) = cx.data().targets.get(id).map(|t| t.ptr) else { return };
    let word = mem(cx).u32(ptr + at::PEN_SET);
    if word >> 24 != LEGACY_PEN_MARK {
        return;
    }
    let brightest = (word >> 16 & 255).max(word >> 8 & 255).max(word & 255);
    mem_mut(cx).set_u32(ptr + at::PEN_SET, 0);
    if let Some(target) = cx.data_mut().targets.get_mut(id) {
        target.extension.shade = brightest as f64 / 255.0 * 100.0 / 2.0;
    }
    host::effects_changed(cx, id);
}

/// Scratch 2's pen hue and shade, which set saturation and brightness as well.
fn legacy_pen(cx: &mut Cx, id: TargetId, hue: f64, change: bool) -> Result<()> {
    let Some((ptr, shade)) = cx.data().targets.get(id).map(|t| (t.ptr, t.extension.shade)) else { return Ok(()) };
    let wasm = cx.data().wasm();
    let (set, alter) = (wasm.pen_param.clone(), wasm.pen_param_change.clone());
    // Besides the hue, this has the runtime work out the parameters if a color was set in between.
    alter.call(cx.as_context_mut(), (ptr as i32, 0, if change { hue } else { 0.0 }))?;
    if !change {
        set.call(cx.as_context_mut(), (ptr as i32, 0, hue))?;
        set.call(cx.as_context_mut(), (ptr as i32, 3, 0.0))?;
    }
    let shade = if shade > 100.0 { 200.0 - shade } else { shade };
    let pure = pure_hue(mem(cx).f64(ptr + at::PEN_COLOR) * 360.0 / 100.0);
    let mixed = if shade < 50.0 { mix([0.0; 3], pure, (10.0 + shade) / 60.0) } else { mix(pure, [255.0; 3], (shade - 50.0) / 60.0) };
    let [h, s, v] = to_hsv(mixed);
    set.call(cx.as_context_mut(), (ptr as i32, 0, 100.0 * h / 360.0))?;
    set.call(cx.as_context_mut(), (ptr as i32, 1, 100.0 * s))?;
    set.call(cx.as_context_mut(), (ptr as i32, 2, 100.0 * v))
}

