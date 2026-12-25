//! Replays a recorded play of a project, frame by frame and as fast as it goes, and tells how long its scripts took and
//! what its sprites held at some of the frames: the protocol of scratch-bench's `projects/REPLAY.md`, by which
//! runtimes are compared on real projects. `engine/tools/conform/replay-page.js` does the same in a browser.
//!
//! Threads that paint or decode beside the scripts get the rest of each frame's time, as they would in a play at its real
//! speed, and that counts as drawing. Scripts that need more, or that ask before it is done, wait for them as always.
//!
//! In a replay time stands still while a frame runs, a frame makes as many passes over the scripts as were recorded,
//! random numbers are the same each time and sounds are off. TurboWarp is what the state is compared with, so lists have
//! no limit, as there.

use crate::host::{self, Cx, Hat, Settings, TargetId, at};
use crate::project::{Assets, Random};
use crate::render_cpu::CpuRenderer;
use crate::sb3::ProjectFiles;
use crate::values::{Mem, Value, number_bits};
use crate::{NativeProject, Options, input, jsmath, scheduler};
use anyhow::{Context, Result};
use serde::Deserialize;
use serde_json::Value as Json;
use std::fmt::Write;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use wasmtime::AsContextMut;

/// 2025-01-01T12:00:00Z
const EPOCH_MS: f64 = 1_735_732_800_000.0;
/// Frames after which the time and the state are noted, besides the last one.
const CHECKPOINTS: [usize; 15] = [1, 2, 3, 5, 8, 13, 20, 30, 50, 80, 120, 200, 300, 500, 800];
/// A frame that still runs so long after the budget is over is cut.
const GRACE: Duration = Duration::from_secs(3);
/// A sprite is dragged once the pointer has moved so far, or the button was held for so long.
const DRAG_DISTANCE: f64 = 3.0;
const DRAG_HOLD_MS: f64 = 400.0;
/// Of longer lists only some items count.
const LONG_LIST: u32 = 10_000;
const LIST_SAMPLES: u32 = 1000;
/// Of the seven graphic effects in the target struct.
const EFFECTS: u32 = 40;

#[derive(Deserialize)]
pub struct Recording {
    #[serde(default)]
    framerate: f64,
    frames: usize,
    passes: Vec<u32>,
    #[serde(default)]
    inputs: Vec<Event>,
}

/// Something that happened before `frame`.
#[derive(Deserialize)]
struct Event {
    frame: usize,
    #[serde(flatten)]
    what: What,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum What {
    GreenFlag,
    Stop,
    Turbo,
    Key { key: String, down: bool },
    Mouse { x: f64, y: f64, down: Option<bool>, #[serde(default)] button: u32 },
    Wheel { #[serde(default)] dy: f64 },
    Answer { text: Json },
    Variable { target: Option<String>, id: String, value: Json },
}

/// Sounds are off: a block that plays one goes on at once.
struct Silent(Arc<ProjectFiles>);

impl Assets for Silent {
    fn read(&self, name: &str) -> Option<Vec<u8>> { self.0.read(name) }
    fn has(&self, _: &str) -> bool { false }
    fn later(&self) -> Option<Box<dyn Fn(&str) -> Option<Vec<u8>> + Send>> { self.0.later() }
}

/// What there is to tell so far; the thread that cuts a frame reads it.
#[derive(Default)]
struct Progress {
    done: bool,
    frames: usize,
    drifted: usize,
    script_ms: f64,
    /// What the frames had left of their time and work beside the scripts took: painting pen lines, decoding pictures.
    draw_ms: f64,
    /// Real time without what looking at the state took.
    frame_ms: f64,
    marks: Vec<String>,
}

impl Progress {
    fn line(&self, id: &str, recorded: usize, state: &str) -> String {
        format!("{id} | {:.1} | {:.1} | {:.1} | {}/{recorded} | {} | {state} | {}", self.script_ms, self.draw_ms, self.frame_ms, self.frames, self.drifted, self.marks.join(","))
    }
}

/// Answers the line about the replay. `detail`: what each checkpoint's state is made of goes there too, for looking at differences.
pub fn replay(engine: &wasmtime::Engine, modules: crate::engine::Modules, path: &str, recording: &Recording, id: &str, budget: Duration, mut detail: Option<&mut dyn FnMut(usize, &str)>) -> Result<String> {
    let interval = 1000.0 / if recording.framerate > 0.0 { recording.framerate } else { 30.0 };
    let mut files = ProjectFiles::open(path)?;
    let json = files.take_project_json();
    let settings = Settings { turbo: true, list_limit: false, ..Settings::default() };
    let options = Options { seed: Some(1), virtual_clock: Some(EPOCH_MS), replay: true, whole: true, settings };
    let mut p = NativeProject::load_once(engine, modules, json, &options, &Silent(Arc::new(files)), Box::new(CpuRenderer::default()))?;
    for name in &p.unsupported {
        eprintln!("unknown block: {name}");
    }
    p.store.data_mut().step_ms = interval;
    p.store.data_mut().random = Random::replay(1);
    // The pointer begins in the middle of the stage.
    input::mouse(&mut p.cx(), 0.0, 0.0, None)?;
    crate::engine::trim();

    let first = std::env::var("FASTWARP_FRAMES").ok().and_then(|n| n.parse::<usize>().ok());
    let total = recording.frames.min(recording.passes.len()).min(first.unwrap_or(usize::MAX));
    let progress = Arc::new(Mutex::new(Progress::default()));
    let started = Instant::now();
    std::thread::spawn({
        let (progress, id) = (progress.clone(), id.to_owned());
        move || {
            std::thread::sleep(budget + GRACE);
            let mut p = progress.lock().unwrap();
            if !p.done {
                // It would have finished this frame, or any later one, no sooner.
                let bound = format!("{}:{:.1}", p.frames + 1, p.script_ms + GRACE.as_secs_f64() * 1000.0);
                p.marks.push(bound);
                println!("[PROJECT] {}\nDONE", p.line(&id, total, "unfinished"));
                std::process::exit(0);
            }
        }
    });

    let mut player = Player { hold: (DRAG_HOLD_MS / interval).ceil() as usize, ..Player::default() };
    let (mut next, mut looking, mut last) = (0, Duration::ZERO, String::new());
    let mut frame = 0;
    while frame < total && started.elapsed() < budget {
        p.store.data().clock.set(EPOCH_MS + frame as f64 * interval);
        let times = if frame >= 8 { std::env::var("FASTWARP_TIMES").ok().and_then(|n| n.parse::<u32>().ok()).unwrap_or(1) } else { 1 };
        p.store.data_mut().passes = Some((recording.passes[frame] * times, 0));
        let begun = Instant::now();
        host::update_msecs(&mut p.cx());
        while let Some(event) = recording.inputs.get(next).filter(|event| event.frame <= frame) {
            player.act(&mut p, &event.what, frame)?;
            next += 1;
        }
        player.hold(&mut p.cx(), frame);
        p.step()?;
        let script_ms = begun.elapsed().as_secs_f64() * 1000.0;
        // The next frame would only begin when this one's time is over. Other threads have that long for what they do.
        p.store.data_mut().renderer.rest(begun + Duration::from_secs_f64(interval / 1000.0));
        let draw_ms = begun.elapsed().as_secs_f64() * 1000.0 - script_ms;
        let made = p.store.data().passes.map_or(0, |passes| passes.1);
        if first.is_some() {
            let h = p.store.data();
            eprintln!("FRAME {frame} wanted {} made {made} ms {script_ms:.2} gc {} {:.2}", recording.passes[frame], h.gc.count, h.gc.nanos as f64 / 1e6);
        }
        frame += 1;
        let mut progress = progress.lock().unwrap();
        progress.script_ms += script_ms;
        progress.draw_ms += draw_ms;
        progress.frames = frame;
        progress.drifted += (made != recording.passes[frame - 1]) as usize;
        progress.frame_ms = (started.elapsed() - looking).as_secs_f64() * 1000.0;
        if (CHECKPOINTS.contains(&frame) && first.is_none()) || frame == total || started.elapsed() >= budget {
            let begun = Instant::now();
            let text = state(&mut p)?;
            last = format!("{:08x}", fnv1a(text.as_bytes()));
            if let Some(detail) = &mut detail {
                detail(frame, &text);
            }
            let mark = format!("{frame}:{:.1}:{last}", progress.script_ms);
            progress.marks.push(mark);
            looking += begun.elapsed();
        }
    }
    let mut progress = progress.lock().unwrap();
    progress.done = true;
    let h = p.store.data();
    for error in &h.errors {
        eprintln!("error: {error}");
    }
    if !h.missing.is_empty() {
        eprintln!("not implemented: {:?}", h.missing);
    }
    let t = &p.timing;
    eprintln!("compile {:.0} ms, codegen {:.0} ms, {} collections in {:.1} ms, peak {:.0} MB", t.compile_ms, t.codegen_ms, h.gc.count, h.gc.nanos as f64 / 1e6, crate::engine::rss_mb().1.unwrap_or(0.0));
    Ok(progress.line(id, total, &last))
}

/// The person at the mouse.
#[derive(Default)]
struct Player {
    /// Where and before which frame the button went down, until it is clear whether this drags something.
    press: Option<(f64, f64, usize)>,
    /// What is dragged, and where the pointer and the sprite were at first.
    drag: Option<(TargetId, (f64, f64), (f64, f64))>,
    /// So many frames are long enough.
    hold: usize,
}

impl Player {
    fn act(&mut self, p: &mut NativeProject, what: &What, frame: usize) -> Result<()> {
        if let What::Variable { target, id, value } = what {
            return slide(p, target.as_deref(), id, value);
        }
        let mut cx = p.cx();
        match what {
            What::GreenFlag => host::green_flag(&mut cx)?,
            What::Stop => host::stop_all(&mut cx)?,
            What::Key { key, down } => input::key(&mut cx, key, *down)?,
            What::Wheel { dy } if *dy != 0.0 => {
                if let Some(starts) = cx.data().hat_named(Hat::Key, if *dy < 0.0 { "up arrow" } else { "down arrow" }) {
                    scheduler::start(&mut cx, starts, None, None)?;
                }
            }
            What::Answer { text } => host::answer(&mut cx, &text.as_str().map_or_else(|| text.to_string(), str::to_owned))?,
            What::Mouse { x, y, down, button } => self.mouse(&mut cx, *x, *y, *down, *button, frame)?,
            What::Turbo | What::Wheel { .. } | What::Variable { .. } => {}
        }
        Ok(())
    }

    fn mouse(&mut self, cx: &mut Cx, x: f64, y: f64, down: Option<bool>, button: u32, frame: usize) -> Result<()> {
        input::mouse(cx, x, y, None)?;
        let Some(down) = down else {
            if let Some((from_x, from_y, _)) = self.press.filter(|_| self.drag.is_none()) {
                if (x - from_x).hypot(y - from_y) > DRAG_DISTANCE {
                    self.grab(cx, x, y);
                }
            } else if let Some((id, from, sprite)) = self.drag
                && let Some(ptr) = cx.data().targets.get(id).map(|t| t.ptr)
            {
                let goto = cx.data().wasm().goto_forced.clone();
                goto.call(cx.as_context_mut(), (ptr as i32, x - from.0 + sprite.0, y - from.1 + sprite.1))?;
            }
            return Ok(());
        };
        if down && button == 0 {
            self.press = Some((x, y, frame));
        }
        let (half_width, half_height) = (cx.data().width / 2.0, cx.data().height / 2.0);
        let new = input::button(cx, down);
        if new && self.drag.is_none() && x.abs() < half_width && y.abs() < half_height {
            input::click(cx, down)?;
        }
        if !down {
            self.press = None;
            if let Some((id, ..)) = self.drag.take() {
                input::set_dragging(cx, id, false);
            }
        }
        Ok(())
    }

    fn grab(&mut self, cx: &mut Cx, x: f64, y: f64) {
        self.press = None;
        if let Some(id) = input::grab(cx) {
            self.drag = Some((id, (x, y), (host::f64_of(cx, id, at::X), host::f64_of(cx, id, at::Y))));
        }
    }

    fn hold(&mut self, cx: &mut Cx, frame: usize) {
        if let Some((x, y, since)) = self.press.filter(|_| self.drag.is_none())
            && frame - since >= self.hold
        {
            self.grab(cx, x, y);
        }
    }
}

/// A slider set a variable of the stage or of the sprite with this name.
fn slide(p: &mut NativeProject, target: Option<&str>, id: &str, value: &Json) -> Result<()> {
    let info: Json = serde_json::from_slice(&p.info)?;
    let of = |t: &&Json| target.map_or(t["isStage"] == true, |name| t["isStage"] != true && t["name"] == name);
    let variables = info["targets"].as_array().and_then(|all| all.iter().find(of)).and_then(|t| t["variables"].as_array());
    let Some(address) = variables.and_then(|all| all.iter().find(|v| v["id"] == id)).and_then(|v| v["addr"].as_u64()) else { return Ok(()) };
    let bits = match value {
        Json::Number(n) => number_bits(n.as_f64().context("a number")?),
        other => host::new_string(&mut p.cx(), &other.as_str().map_or_else(|| other.to_string(), str::to_owned))? as u64,
    };
    host::mem_mut(&mut p.cx()).set_u64(address as u32, bits);
    Ok(())
}

/// Every sprite as text, by the rules of the protocol ("State").
fn state(p: &mut NativeProject) -> Result<String> {
    let (m, h) = (p.mem(), p.store.data());
    // How many sprites and clones besides the stage are behind one.
    let layers: Vec<u32> = host::from_front(p.mem(), h).filter(|body| h.targets.get(h.stage).is_none_or(|stage| stage.body != *body)).collect();
    let place = |body: u32| layers.iter().rev().position(|other| *other == body).unwrap_or(0);
    let (mut stage, mut sprites) = (Vec::new(), Vec::new());
    for id in host::in_order(p.mem(), h) {
        let Some(target) = h.targets.get(id) else { continue };
        let (sprite, ptr) = (&h.sprites[target.sprite as usize], target.ptr);
        let mut fields = vec![if target.is_stage { "stage" } else if target.is_original { "sprite" } else { "clone" }.to_owned()];
        if target.is_stage {
            fields.push("Stage".into());
        } else {
            fields.push(sprite.name.clone());
            fields.extend([at::X, at::Y, at::DIRECTION, at::SIZE].map(|offset| number(m.f64(ptr + offset))));
            fields.push((m.i32(ptr + at::VISIBLE) != 0).to_string());
            fields.push(["all around", "left-right", "don't rotate"].get(m.i32(ptr + at::ROTATION_STYLE) as usize).unwrap_or(&"all around").to_string());
            fields.push((m.i32(ptr + at::DRAGGABLE) & 1 != 0).to_string());
            fields.push(place(target.body).to_string());
        }
        fields.push(m.i32(ptr + at::COSTUME).to_string());
        fields.extend((0..7).map(|i| number(m.f64(ptr + EFFECTS + i * 8))));
        let mut named: Vec<_> = sprite.variables.iter().map(|(name, address)| format!("{name}={}", value(&m, m.u64(target.vars.wrapping_add(address.wrapping_sub(sprite.vars)))))).collect();
        named.sort();
        fields.append(&mut named);
        let mut named: Vec<_> = sprite.list_names.iter().zip(&sprite.lists).map(|(name, offset)| {
            let (data, len, ..) = m.list(target.vars.wrapping_add(*offset));
            let mut text = format!("{name}#{len}#");
            let count = if len <= LONG_LIST { len } else { LIST_SAMPLES };
            for i in 0..count {
                let index = if len <= LONG_LIST { i } else { (i as f64 * (len as f64 / LIST_SAMPLES as f64)) as u32 };
                if i > 0 {
                    text.push('\x1e');
                }
                text += &value(&m, m.u64(data + index * 8));
            }
            text
        }).collect();
        named.sort();
        fields.append(&mut named);
        if target.is_stage { &mut stage } else { &mut sprites }.push(fields.join("\x1f"));
    }
    // UTF-8 sorts as its code points do.
    sprites.sort();
    stage.append(&mut sprites);
    Ok(stage.join("\x1d"))
}

fn value(m: &Mem, bits: u64) -> String {
    match Value::from_bits(bits) {
        Value::Number(n) => number(n),
        Value::Bool(b) => b.to_string(),
        Value::Str(ptr) => {
            let text = m.string(ptr);
            // Text that is a number just as that is written counts as it.
            match text.parse::<f64>() {
                Ok(n) if text.starts_with(|c: char| c.is_ascii_digit() || c == '-') && text_of(n) == text => number(n),
                _ => text,
            }
        }
    }
}

/// To three decimals.
fn number(n: f64) -> String { text_of(if n.abs() < 1e15 { jsmath::js_round(n * 1000.0) / 1000.0 } else { n }) }

/// `String(n)`.
fn text_of(n: f64) -> String {
    if n == 0.0 {
        return "0".into();
    }
    if !n.is_finite() {
        return if n.is_nan() { "NaN" } else if n > 0.0 { "Infinity" } else { "-Infinity" }.into();
    }
    let shortest = format!("{:e}", n.abs());
    let (digits, exponent) = shortest.split_once('e').expect("an exponent");
    let (mut digits, exponent) = (digits.replace('.', ""), exponent.parse::<i32>().expect("a number"));
    // Where two shortest texts are as near, JavaScript takes the one with the even last digit.
    if digits.len() >= 15 && digits.as_bytes()[digits.len() - 1] % 2 == 1 {
        let exact = format!("{:.*e}", 800, n.abs()).replace('.', "");
        let (kept, rest) = exact.split_once('e').expect("an exponent").0.split_at(digits.len());
        if rest.starts_with('5') && rest[1..].bytes().all(|b| b == b'0') && kept != digits {
            digits = kept.into();
        }
    }
    let (count, point) = (digits.len() as i32, exponent + 1);
    let mut out = String::from(if n < 0.0 { "-" } else { "" });
    if count <= point && point <= 21 {
        out += &digits;
        out.extend(std::iter::repeat_n('0', (point - count) as usize));
    } else if 0 < point && point <= 21 {
        let _ = write!(out, "{}.{}", &digits[..point as usize], &digits[point as usize..]);
    } else if -6 < point && point <= 0 {
        out += "0.";
        out.extend(std::iter::repeat_n('0', -point as usize));
        out += &digits;
    } else {
        out += &digits[..1];
        if count > 1 {
            let _ = write!(out, ".{}", &digits[1..]);
        }
        let _ = write!(out, "e{}{}", if exponent < 0 { '-' } else { '+' }, exponent.abs());
    }
    out
}

fn fnv1a(bytes: &[u8]) -> u32 { bytes.iter().fold(0x811C_9DC5, |hash, byte| (hash ^ *byte as u32).wrapping_mul(0x0100_0193)) }

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_are_written_as_in_javascript() {
        for (n, text) in [(0.0, "0"), (-0.0, "0"), (12.0, "12"), (-1.5, "-1.5"), (1e21, "1e+21"), (123456789012345680000.0, "123456789012345680000"), (1.5e300, "1.5e+300"), (0.000001, "0.000001"), (1.25e-7, "1.25e-7"), (f64::NAN, "NaN"), (f64::NEG_INFINITY, "-Infinity"), (-199999999904234.625, "-199999999904234.62"), (199999999904234.375, "199999999904234.38"), (0.3, "0.3")] {
            assert_eq!(text_of(n), text);
        }
        assert_eq!([number(0.12349), number(-0.0001), number(2.5e15)], ["0.123", "0", "2500000000000000"]);
    }

    /// The first numbers of `BenchReplay.random` after `seed(1)`, by node.
    #[test]
    fn random_numbers_are_those_of_the_protocol() {
        let mut random = Random::replay(1);
        let first: Vec<u32> = (0..4).map(|_| (random.next() * 4294967296.0) as u32).collect();
        assert_eq!(first, FIRST);
    }
    const FIRST: [u32; 4] = [2815966088, 4104533337, 4205701635, 2850365592];

    #[test]
    fn hash() { assert_eq!((fnv1a(b""), fnv1a(b"a")), (0x811C_9DC5, 0xE40C_292C)); }
}
