//! Every `h.*` function that compiled projects import (`engine/web/host/imports.js`).

use crate::host::{self, Cx, Handle, Hat, Host, Promise, TargetId, at, mem_mut, new_string, split, text, units};
use crate::input::{KeyArg, key_arg_to_scratch};
use crate::jsmath::{self, js_round};
use crate::values::{MemMut, STRING_TAG, TAG_MASK, Value, number_bits};
use crate::{extensions, scheduler};
use wasmtime::{AsContextMut, Caller, Linker, Result};

/// `Math.min(b, Math.max(a, v))`, NaN and all.
fn clamp(v: f64, a: f64, b: f64) -> f64 { if v.is_nan() { v } else { v.max(a).min(b) } }

fn wrap_clamp(n: f64, min: f64, max: f64) -> f64 {
    let range = max - min + 1.0;
    min + ((((n - min) % range) + range) % range)
}

/// `parseInt(text, 10)`.
fn parse_int(text: &str) -> Option<f64> {
    let text = text.trim_start_matches(|c: char| c.is_whitespace() || c == '\u{FEFF}');
    let (sign, digits) = match text.as_bytes().first() {
        Some(b'-') => (-1.0, &text[1..]),
        Some(b'+') => (1.0, &text[1..]),
        _ => (1.0, text),
    };
    let end = digits.find(|c: char| !c.is_ascii_digit()).unwrap_or(digits.len());
    digits[..end].parse::<f64>().ok().map(|n| sign * n)
}

/// By name or, failing that, by number.
fn sound_index(h: &Host, id: TargetId, name: Option<&str>, number: Option<f64>) -> Option<usize> {
    let sounds = &h.sprites[h.targets.get(id)?.sprite as usize].sounds;
    if sounds.is_empty() {
        return None;
    }
    if let Some(i) = name.and_then(|name| sounds.iter().position(|s| s.name == name)) {
        return Some(i);
    }
    // parseInt sees the text of a number. `sound` gives that for tiny ones; otherwise it only differs for numbers that
    // no list of sounds is as long as.
    let n = number.map(f64::trunc).filter(|n| n.is_finite()).or_else(|| name.and_then(parse_int))?;
    Some(wrap_clamp(n - 1.0, 0.0, sounds.len() as f64 - 1.0) as usize)
}

fn broadcast(cx: &mut Cx, message: i64, wait: i32) -> Result<i32> {
    let from = scheduler::take_from(cx);
    let Some(starts) = host::message(cx, message)? else { return Ok(0) };
    let done = start_and_wait(cx, starts, wait, from)?;
    if host::own_text(cx, message).is_some() {
        scheduler::know(cx, message, starts);
    }
    Ok(done)
}

fn start_and_wait(cx: &mut Cx, starts: u32, wait: i32, from: u32) -> Result<i32> {
    if wait == 0 {
        scheduler::start_from(cx, starts, None, from, None)?;
        return Ok(0);
    }
    let mut threads = scheduler::started_before(cx, from);
    scheduler::start_from(cx, starts, None, from, Some(&mut threads))?;
    if threads.is_empty() { Ok(0) } else { scheduler::wait_for(cx, &threads) }
}

fn clone(cx: &mut Cx, ptr: i32, name: i64) -> Result<()> {
    let Some(this) = host::target_at(cx, ptr) else { return Ok(()) };
    match host::to_clone(cx, this, name)? {
        Some(source) => host::make_clone(cx, source),
        None => Ok(()),
    }
}

/// "Create clone of" a sprite that the compiler already knows, by its number in the project.
fn clone_at(cx: &mut Cx, index: i32) -> Result<()> {
    let h = cx.data();
    let source = h.sprites.get(index as usize).and_then(|sprite| h.target_named(&sprite.name));
    source.map_or(Ok(()), |source| host::make_clone(cx, source))
}

fn delete_clone(cx: &mut Cx, ptr: i32) -> Result<i32> {
    let Some(id) = host::target_at(cx, ptr).filter(|t| cx.data().targets.get(*t).is_some_and(|t| !t.is_original)) else { return Ok(0) };
    let active = scheduler::active(cx);
    host::dispose(cx, id, active)?;
    // A script that has restarted itself is no longer among those that end here: it goes on to where it stops next.
    Ok(!scheduler::was_replaced(cx) as i32)
}

fn distance(cx: &mut Cx, ptr: i32, name: i64) -> Result<f64> {
    let Some(id) = host::target_at(cx, ptr).filter(|t| cx.data().targets.get(*t).is_some_and(|t| !t.is_stage)) else { return Ok(10000.0) };
    let name = host::name(cx, name)?;
    // "random position" is no place here.
    let Some((x, y)) = (if &*name == "_random_" { named_place(cx, &name) } else { host::place_of(cx, &name) }) else { return Ok(10000.0) };
    let (dx, dy) = (host::f64_of(cx, id, at::X) - x, host::f64_of(cx, id, at::Y) - y);
    Ok((dx * dx + dy * dy).sqrt())
}

fn named_place(cx: &Cx, name: &str) -> Option<(f64, f64)> { cx.data().target_named(name).map(|t| (host::f64_of(cx, t, at::X), host::f64_of(cx, t, at::Y))) }

fn goto(cx: &mut Cx, ptr: i32, name: i64) -> Result<()> {
    if host::target_at(cx, ptr).is_none() {
        return Ok(());
    }
    let name = host::name(cx, name)?;
    let Some((x, y)) = host::place_of(cx, &name) else { return Ok(()) };
    let goto = cx.data().wasm().goto.clone();
    goto.call(cx.as_context_mut(), (ptr, x, y))
}

fn towards(cx: &mut Cx, ptr: i32, name: i64) -> Result<()> {
    let Some(id) = host::target_at(cx, ptr) else { return Ok(()) };
    let name = host::name(cx, name)?;
    let direction = if &*name == "_random_" {
        js_round(cx.data_mut().random.next() * 360.0) - 180.0
    } else {
        let Some((x, y)) = host::place_of(cx, &name) else { return Ok(()) };
        let (dx, dy) = (x - host::f64_of(cx, id, at::X), y - host::f64_of(cx, id, at::Y));
        90.0 - jsmath::atan2(dy, dx) * 180.0 / std::f64::consts::PI
    };
    let dir = cx.data().wasm().dir.clone();
    dir.call(cx.as_context_mut(), (ptr, direction))
}

fn backdrop(cx: &mut Cx, value: i64, wait: i32) -> Result<i32> {
    let stage = cx.data().stage;
    let Some((ptr, sprite)) = cx.data().targets.get(stage).map(|t| (t.ptr as i32, t.sprite)) else { return Ok(0) };
    let wasm = cx.data().wasm();
    let (by_value, by_index) = (wasm.costume.clone(), wasm.costume_index.clone());
    let mut index = None;
    if value as u64 & TAG_MASK == STRING_TAG {
        let name = host::name(cx, value)?;
        let costumes = &cx.data().sprites[sprite as usize].costumes;
        if !costumes.iter().any(|c| **c == *name) {
            let count = costumes.len() as f64;
            let now = host::i32_of(cx, stage, at::COSTUME) as f64;
            index = match &*name {
                "next backdrop" => Some(now + 1.0),
                "previous backdrop" => Some(now - 1.0),
                "random backdrop" if count > 1.0 => {
                    let i = (cx.data_mut().random.next() * (count - 1.0)).floor();
                    Some(if i >= now { i + 1.0 } else { i })
                }
                // Those are for sprites: here they are names that the stage does not have.
                "next costume" | "previous costume" => None,
                _ => {
                    by_value.call(cx.as_context_mut(), (ptr, value))?;
                    None
                }
            };
        } else {
            by_value.call(cx.as_context_mut(), (ptr, value))?;
        }
    } else {
        by_value.call(cx.as_context_mut(), (ptr, value))?;
    }
    // The runtime asks for a redraw where there is one: a name that nothing has changes nothing.
    if let Some(index) = index {
        by_index.call(cx.as_context_mut(), (ptr, index))?;
    }
    let name = host::costume_name(cx, stage);
    let starts = cx.data().hat_named(Hat::Backdrop, &name);
    starts.map_or(Ok(0), |starts| start_and_wait(cx, starts, wait, 0))
}

fn sound(cx: &mut Cx, ptr: i32, value: i64, wait: i32) -> Result<i32> {
    let Some(id) = host::target_at(cx, ptr) else { return Ok(0) };
    // A block with a name of its own means the same sound each time.
    let own = host::own_text(cx, value);
    let sprite = cx.data().targets.get(id).unwrap().sprite as usize;
    if let Some(&known) = own.and_then(|text| cx.data().sprites[sprite].sound_names.get(&text)) {
        return play(cx, id, known, wait);
    }
    let (name, number) = match Value::from_bits(value as u64) {
        // A sound's number is read from the text of the number: "2e-7" is 2.
        Value::Number(n) if n != 0.0 && n.abs() < 1e-6 => (Some(text(cx, value)?), None),
        Value::Number(n) => (None, Some(n)),
        Value::Bool(_) => (None, None),
        Value::Str(_) => (Some(text(cx, value)?), None),
    };
    let h = cx.data_mut();
    let index = sound_index(h, id, name.as_deref(), number);
    if let Some(text) = own {
        h.sprites[sprite].sound_names.insert(text, index);
    }
    play(cx, id, index, wait)
}

fn play(cx: &mut Cx, id: TargetId, index: Option<usize>, wait: i32) -> Result<i32> {
    let Some(index) = index else { return Ok(0) };
    let (m, h) = split(cx);
    let target = h.targets.get(id).unwrap();
    let sound = &h.sprites[target.sprite as usize].sounds[index];
    if !sound.there {
        return Ok(0);
    }
    let (sprite, seconds, pitch, pan) = (target.sprite, sound.seconds, target.pitch, target.pan);
    let volume = crate::values::Mem(m).f64(target.ptr + at::VOLUME);
    let now = h.clock.now();
    let player = h.audio.play(id, (sprite, index as u32), seconds, pitch, pan, volume, wait != 0, now);
    host::know(cx, id);
    Ok(if wait != 0 { host::new_handle(cx, Handle::Promise(Promise::Sound(player))) } else { 0 })
}

fn sound_effect(cx: &mut Cx, ptr: i32, which: i32, value: f64, change: i32) -> i32 {
    let limit = if cx.data_mut().has_misc_limits() { 360.0 } else { 1000.0 };
    let Some(id) = host::target_at(cx, ptr) else { return 0 };
    let (m, h) = split(cx);
    let Some(target) = h.targets.get_mut(id) else { return 0 };
    let (effect, limit) = if which == 0 { (&mut target.pitch, limit) } else { (&mut target.pan, 100.0) };
    *effect = clamp(value + if change != 0 { *effect } else { 0.0 }, -limit, limit);
    let (pitch, pan, vol) = (target.pitch, target.pan, crate::values::Mem(m).f64(target.ptr + at::VOLUME));
    if which == 0 {
        h.audio.set_pitch(id, pitch, h.clock.now());
    }
    h.audio.set_effects(id, pitch, pan, vol);
    host::effects_changed(cx, id);
    host::next_frame(cx)
}

fn volume(cx: &mut Cx, ptr: i32, value: f64, change: i32) -> i32 {
    let Some(id) = host::target_at(cx, ptr) else { return 0 };
    let before = if change != 0 { host::f64_of(cx, id, at::VOLUME) } else { 0.0 };
    let vol = clamp(before + value, 0.0, 100.0);
    mem_mut(cx).set_f64(ptr as u32 + at::VOLUME, vol);
    let h = cx.data_mut();
    if let Some(target) = h.targets.get(id) {
        let (pitch, pan) = (target.pitch, target.pan);
        h.audio.set_effects(id, pitch, pan, vol);
    }
    host::next_frame(cx)
}

/// "[x position] of [Sprite1]".
fn of(cx: &mut Cx, object: i64, property: i64) -> Result<i64> {
    let object = host::name(cx, object)?;
    let property = host::name(cx, property)?;
    let h = cx.data();
    let Some(id) = (if &*object == "_stage_" { Some(h.stage) } else { h.target_named(&object) }) else { return Ok(0) };
    let Some(target) = h.targets.get(id) else { return Ok(0) };
    let field = |offset| host::f64_of(cx, id, offset);
    let costume = || host::i32_of(cx, id, at::COSTUME) as f64 + 1.0;
    let n = match (target.is_stage, &*property) {
        (true, "background #" | "backdrop #") | (false, "costume #") => costume(),
        (true, "backdrop name") | (false, "costume name") => {
            let name = host::costume_name(cx, id);
            return new_string(cx, &name);
        }
        (_, "volume") => field(at::VOLUME),
        (false, "x position") => field(at::X),
        (false, "y position") => field(at::Y),
        (false, "direction") => field(at::DIRECTION),
        (false, "size") => field(at::SIZE),
        _ => return Ok(host::variable(h, id, &property).map_or(0, |addr| host::mem(cx).u64(addr) as i64)),
    };
    Ok(number_bits(n) as i64)
}

fn key(cx: &mut Cx, value: i64) -> Result<i32> {
    let key = match Value::from_bits(value as u64) {
        Value::Number(n) => key_arg_to_scratch(KeyArg::Number(n)),
        _ => key_arg_to_scratch(KeyArg::Text(&units(cx, value)?)),
    };
    Ok(cx.data().input.is_down(key) as i32)
}

fn say(cx: &mut Cx, ptr: i32, value: i64, think: i32) -> Result<()> {
    let text = said(cx, value)?;
    if let Some(target) = host::target_at(cx, ptr) {
        host::say(cx, target, &text, think != 0);
    }
    Ok(())
}

fn said(cx: &mut Cx, value: i64) -> Result<String> {
    if let Value::Number(n) = Value::from_bits(value as u64)
        && n.abs() >= 0.01
        && n % 1.0 != 0.0
        && n.is_finite()
    {
        return Ok(format!("{n:.2}"));
    }
    Ok(host::bubble_text(&units(cx, value)?))
}

/// The parts of the local time, as the "current [year]" block numbers them.
fn current(ms: f64, which: i32) -> f64 {
    let t = crate::local_time::local(ms);
    match which {
        0 => t.year as f64,
        1 => t.month as f64,
        2 => t.day as f64,
        3 => t.weekday as f64 + 1.0,
        4 => t.hour as f64,
        5 => t.minute as f64,
        6 => t.second as f64,
        _ => 0.0,
    }
}

pub fn define(linker: &mut Linker<Host>) -> Result<()> {
    macro_rules! h {
        ($name:literal, |$cx:ident $(, $arg:ident : $ty:ty)*| -> $out:ty $body:block) => {
            linker.func_wrap("h", $name, |mut caller: Caller<'_, Host> $(, $arg: $ty)*| -> Result<$out> {
                #[allow(unused_mut)]
                let mut $cx = caller.as_context_mut();
                $body
            })?;
        };
    }
    linker.func_wrap("h", "sin", jsmath::sin)?;
    linker.func_wrap("h", "cos", jsmath::cos)?;
    linker.func_wrap("h", "tan", jsmath::scratch_tan)?;
    linker.func_wrap("h", "asin", jsmath::asin)?;
    linker.func_wrap("h", "acos", jsmath::acos)?;
    linker.func_wrap("h", "atan", jsmath::atan)?;
    linker.func_wrap("h", "ln", jsmath::ln)?;
    linker.func_wrap("h", "log10", jsmath::log10)?;
    linker.func_wrap("h", "exp", jsmath::exp)?;
    linker.func_wrap("h", "pow", jsmath::pow)?;
    linker.func_wrap("h", "random", |mut c: Caller<'_, Host>| c.data_mut().random.next())?;
    linker.func_wrap("h", "now", |mut c: Caller<'_, Host>| {
        // Not asked by a script but between two passes or for a script without screen refresh that may have run for
        // too long: a made-up clock moves on, as `Timer.timeElapsed` makes it do in page.js.
        if !c.data().clock.is_real() {
            let cx = &mut c.as_context_mut();
            let (m, h) = split(cx);
            let late = h.threads.ctl + crate::inject::ctl::LATE;
            if MemMut(m).u32(late) != 0 || scheduler::active(cx).is_none() {
                mem_mut(cx).set_u32(late, 0);
                return cx.data().clock.late();
            }
        }
        c.data().now()
    })?;
    linker.func_wrap("h", "days", |c: Caller<'_, Host>| crate::tick::days(c.data().now()))?;
    linker.func_wrap("h", "current", |c: Caller<'_, Host>, which: i32| current(c.data().now(), which))?;
    linker.func_wrap("h", "loudness", || -1.0f64)?;
    linker.func_wrap("h", "online", || 1i32)?;

    h!("busy", |cx, handle: i32| -> i32 { Ok(host::busy(&mut cx, handle)) });
    h!("broadcast", |cx, _t: i32, message: i64, wait: i32| -> i32 { broadcast(&mut cx, message, wait) });
    h!("clone", |cx, t: i32, name: i64| -> () { clone(&mut cx, t, name) });
    h!("clone_myself", |cx, t: i32| -> () {
        let this = host::target_at(&cx, t);
        this.map_or(Ok(()), |this| host::make_clone(&mut cx, this))
    });
    h!("clone_at", |cx, index: i32| -> () { clone_at(&mut cx, index) });
    h!("delete_clone", |cx, t: i32| -> i32 { delete_clone(&mut cx, t) });
    h!("stop_others", |cx, t: i32| -> () {
        let (target, active) = (host::target_at(&cx, t), scheduler::active(&cx));
        target.map_or(Ok(()), |t| host::stop_scripts_of(&mut cx, t, active))
    });
    h!("stop_all", |cx| -> () { host::stop_all(&mut cx) });
    h!("key", |cx, value: i64| -> i32 { key(&mut cx, value) });
    h!("ask", |cx, t: i32, question: i64| -> i32 {
        let Some(target) = host::target_at(&cx, t) else { return Ok(0) };
        let question = text(&mut cx, question)?;
        Ok(host::ask(&mut cx, target, question))
    });
    h!("touching", |cx, t: i32, object: i64| -> i32 {
        let Some(target) = host::target_at(&cx, t) else { return Ok(0) };
        let touches = host::touching(&mut cx, target, object)?;
        crate::ahead::forget_if_changed(&mut cx);
        Ok(touches as i32)
    });
    h!("touching_color", |cx, t: i32| -> i32 { Ok(host::touching_color(&mut cx, t)? as i32) });
    h!("distance", |cx, t: i32, name: i64| -> f64 { distance(&mut cx, t, name) });
    h!("goto", |cx, t: i32, name: i64| -> () { goto(&mut cx, t, name) });
    h!("towards", |cx, t: i32, name: i64| -> () { towards(&mut cx, t, name) });
    h!("backdrop", |cx, _t: i32, value: i64, wait: i32| -> i32 { backdrop(&mut cx, value, wait) });
    h!("sound", |cx, t: i32, value: i64, wait: i32| -> i32 { sound(&mut cx, t, value, wait) });
    h!("sound_stop", |cx| -> () {
        cx.data_mut().audio.stop_all();
        Ok(())
    });
    h!("sound_effect", |cx, t: i32, which: i32, value: f64, change: i32| -> i32 { Ok(sound_effect(&mut cx, t, which, value, change)) });
    h!("sound_effects_clear", |cx, t: i32| -> () {
        let id = host::target_at(&cx, t);
        let (m, h) = split(&mut cx);
        if let Some(id) = id
            && let Some(target) = h.targets.get_mut(id)
        {
            (target.pitch, target.pan) = (0.0, 0.0);
            let vol = crate::values::Mem(m).f64(target.ptr + at::VOLUME);
            h.audio.set_pitch(id, 0.0, h.clock.now());
            h.audio.set_effects(id, 0.0, 0.0, vol);
            host::effects_changed(&mut cx, id);
        }
        Ok(())
    });
    h!("volume", |cx, t: i32, value: f64, change: i32| -> i32 { Ok(volume(&mut cx, t, value, change)) });
    h!("of", |cx, object: i64, property: i64, _t: i32| -> i64 { of(&mut cx, object, property) });
    h!("layer", |cx, t: i32, mode: i32, amount: f64| -> () {
        if let Some(target) = host::target_at(&cx, t) {
            host::layer(&mut cx, target, mode, amount);
        }
        Ok(())
    });
    h!("monitor", |cx, _t: i32, id: i64, visible: i32| -> () {
        let id = text(&mut cx, id)?;
        cx.data_mut().set_monitor_visible(id, visible != 0);
        Ok(())
    });
    h!("say", |cx, t: i32, value: i64, think: i32| -> () { say(&mut cx, t, value, think) });
    // The end of "say for 2 seconds": `sleep` has seen to it.
    linker.func_wrap("h", "unsay", |_t: i32, _value: i64| {})?;
    h!("drag", |cx, t: i32, draggable: i32| -> () {
        let mut m = mem_mut(&mut cx);
        let word = t as u32 + at::DRAGGABLE;
        m.set_i32(word, m.i32(word) & 2 | (draggable != 0) as i32);
        Ok(())
    });
    h!("timer_reset", |cx| -> () {
        host::reset_timer(&mut cx);
        Ok(())
    });
    // Only "say for 2 seconds" and its like sleep, right after they said it.
    h!("sleep", |cx, seconds: f64| -> i32 {
        // Math.max(0, NaN) is NaN, and no time is before that: such a wait ends when it is looked at again.
        let until = cx.data().now() + if seconds.is_nan() { f64::NEG_INFINITY } else { (seconds * 1000.0).max(0.0) };
        if let Some(target) = scheduler::active_target(&cx) {
            host::say_until(cx.data_mut(), target, until);
        }
        Ok(host::new_handle(&mut cx, Handle::Promise(Promise::Time(until))))
    });
    h!("last_key", |cx| -> i64 {
        let name = cx.data().input.last.map(|k| k.to_string()).unwrap_or_default();
        new_string(&mut cx, &name)
    });
    h!("user_id", |cx| -> i64 { extensions::undefined(&mut cx) });
    h!("ext", |cx, t: i32, kind: i32, a: i64, b: i64| -> i64 { extensions::value(&mut cx, t, kind, a, b) });
    h!("ext_do", |cx, t: i32, kind: i32, a: i64, b: i64| -> i32 { extensions::run(&mut cx, t, kind, a, b) });
    linker.func_wrap("rt", "rt_bounce", |mut caller: Caller<'_, Host>, t: i32| -> Result<()> {
        let mut cx = caller.as_context_mut();
        host::target_at(&cx, t).map_or(Ok(()), |t| host::bounce(&mut cx, t))?;
        crate::ahead::forget_if_changed(&mut cx);
        Ok(())
    })?;
    Ok(())
}

/// Sets the runtime's random state, as loader.js seeds it.
pub fn seed(cx: &mut Cx) {
    let (m, h) = split(cx);
    let mut m = MemMut(m);
    m.set_u32(1024 + 40, (h.random.next() * 4294967296.0) as u32 | 1);
    m.set_u32(1024 + 44, (h.random.next() * 4294967296.0) as u32);
}
