//! Plays a project in made-up time with keys, clicks and answers at given frames, and tells what its sprites hold
//! afterwards: how FastWarp Native is compared with Scratch (`tools/native-bench/virtual.mjs` plays the same in
//! scratch-vm). The clock and the random numbers are those of `engine/tools/ref/page.js`.

use crate::host::{self, Settings, at};
use crate::project::{Assets, NoAssets};
use crate::render_cpu::CpuRenderer;
use crate::sb3::ProjectFiles;
use crate::values::Value;
use crate::{Compiler, NativeProject, Options, input};
use anyhow::Result;
use serde::Deserialize;
use serde_json::value::RawValue;
use serde_json::{Value as Json, json};
use std::time::Instant;
use wasmtime::{Engine, Module};

/// What `page.js` says the time is when a project has been loaded.
const START_MS: f64 = 1.7e12 + 1e6;
/// Of the seven graphic effects in the target struct.
const EFFECTS: u32 = 40;

impl Assets for ProjectFiles {
    fn read(&self, name: &str) -> Option<Vec<u8>> { self.asset(name).map(|bytes| bytes.into_owned()) }
    fn has(&self, name: &str) -> bool { self.asset(name).is_some() }
}

impl Assets for std::sync::Arc<ProjectFiles> {
    fn read(&self, name: &str) -> Option<Vec<u8>> { (**self).read(name) }
    fn has(&self, name: &str) -> bool { (**self).has(name) }
    fn later(&self) -> Option<Box<dyn Fn(&str) -> Option<Vec<u8>> + Send>> {
        let files = self.clone();
        Some(Box::new(move |name| files.read(name)))
    }
}

/// What to play. The flag is clicked before the first frame and before any action.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Spec<'a> {
    /// A project.json, or the path of an .sb3 or of a folder. Kept as text: the order of the blocks in it counts.
    #[serde(borrow)]
    project: &'a RawValue,
    frames: u64,
    #[serde(default = "one")]
    seed: u64,
    /// A list whose length after each frame is reported.
    trace: Option<String>,
    #[serde(default)]
    actions: Vec<Action>,
    #[serde(default)]
    turbo: bool,
    /// By the real clock, as projects run, but frames have plenty of time: for projects that do not look at it.
    #[serde(default)]
    still: bool,
    /// Without it lists do not end at 200,000 items, as they do in Scratch.
    #[serde(default = "yes")]
    list_limit: bool,
    /// Numbers of frames after which the state is wanted too.
    #[serde(default)]
    checkpoints: Vec<u64>,
    /// Real projects have lists of millions: with it a list is told as its length and its first items.
    list_items: Option<u32>,
    /// Stops after the frame in which this much real time has passed.
    limit_ms: Option<f64>,
}

/// `at` is the number of frames that ran before it.
#[derive(Deserialize)]
struct Action {
    #[serde(default)]
    at: u64,
    #[serde(flatten)]
    what: What,
    /// For keys and the mouse.
    down: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum What {
    /// As a browser names it.
    Key(String),
    /// Where on the stage.
    Mouse([f64; 2]),
    Answer(String),
    Broadcast(String),
    #[allow(dead_code)] // true, whatever it says
    Flag(bool),
    #[allow(dead_code)]
    Stop(bool),
}

fn one() -> u64 { 1 }
fn yes() -> bool { true }

pub fn play(engine: &Engine, rt: &Module, compiler: &mut Compiler, spec: &Spec) -> Result<Json> {
    let begun = Instant::now();
    let settings = Settings { turbo: spec.turbo, list_limit: spec.list_limit, ..Settings::default() };
    let options = Options { seed: Some(spec.seed), virtual_clock: (!spec.still).then_some(START_MS), settings, ..Options::default() };
    let files;
    let (json, assets): (&[u8], &dyn Assets) = match serde_json::from_str::<String>(spec.project.get()) {
        Ok(path) => {
            files = ProjectFiles::open(path)?;
            (files.project_json(), &files)
        }
        Err(_) => (spec.project.get().as_bytes(), &NoAssets),
    };
    let mut p = NativeProject::load_with_assets(engine, rt, compiler, json, &options, assets, Box::new(CpuRenderer::default()))?;
    let trace = spec.trace.as_deref().and_then(|name| p.list_named(name));
    if spec.still {
        // A busy machine may take a while before the first frame has its code.
        p.store.data_mut().step_ms = 2000.0;
    }
    // `page.js` begins its random numbers anew with the flag.
    p.store.data_mut().random = crate::project::Random::made_up(spec.seed);
    p.green_flag()?;
    let (load_ms, started) = (begun.elapsed().as_secs_f64() * 1000.0, Instant::now());
    let (mut lengths, mut took, mut states) = (Vec::new(), Vec::new(), serde_json::Map::new());
    for frame in 0..spec.frames {
        for action in spec.actions.iter().filter(|a| a.at == frame) {
            act(&mut p, action)?;
        }
        p.store.data().clock.next_frame();
        let step = Instant::now();
        p.step()?;
        took.push((step.elapsed().as_secs_f64() * 1e6).round() / 1e3);
        p.store.data().clock.end_frame();
        if spec.checkpoints.contains(&(frame + 1)) {
            states.insert((frame + 1).to_string(), state(&mut p, spec.list_items)?);
        }
        if let Some(list) = trace {
            lengths.push(p.mem().list(list).1);
        }
        if spec.limit_ms.is_some_and(|limit| started.elapsed().as_secs_f64() * 1000.0 > limit) {
            break;
        }
    }
    let host = p.store.data();
    let (errors, missing) = (host.errors.clone(), host.missing.clone());
    let gc = &host.gc;
    let memory = json!({ "peak_rss_mb": crate::engine::rss_mb().1, "collections": gc.count, "collections_ms": gc.nanos as f64 / 1e6 });
    Ok(json!({ "state": state(&mut p, spec.list_items)?, "states": states, "trace": lengths, "threads": p.threads(), "errors": errors, "missing": missing,
        "unsupported": p.unsupported, "ms": took, "load_ms": load_ms, "memory": memory }))
}

fn act(p: &mut NativeProject, action: &Action) -> Result<()> {
    let mut cx = p.cx();
    match &action.what {
        What::Key(key) => input::key(&mut cx, key, action.down.unwrap_or(true))?,
        What::Mouse([x, y]) => input::mouse(&mut cx, *x, *y, action.down)?,
        What::Answer(text) => host::answer(&mut cx, text)?,
        What::Broadcast(message) => {
            if let Some(starts) = cx.data().hat_named(host::Hat::Broadcast, message) {
                crate::scheduler::start(&mut cx, starts, None, None)?;
            }
        }
        What::Flag(_) => host::green_flag(&mut cx)?,
        What::Stop(_) => host::stop_all(&mut cx)?,
    }
    Ok(())
}

/// Every sprite and clone in the order they came in, with its variables and lists.
fn state(p: &mut NativeProject, list_items: Option<u32>) -> Result<Json> {
    let mut out = Vec::new();
    for id in host::in_order(p.mem(), p.store.data()) {
        let host = p.store.data();
        let Some(target) = host.targets.get(id) else { continue };
        let sprite = &host.sprites[target.sprite as usize];
        let (ptr, clone) = (target.ptr, !target.is_original);
        let place = |addr: u32| target.vars.wrapping_add(addr.wrapping_sub(sprite.vars));
        let variables: Vec<_> = sprite.variables.iter().map(|(name, addr)| (name.clone(), place(*addr))).collect();
        let lists: Vec<_> = sprite.list_names.iter().cloned().zip(sprite.lists.iter().map(|offset| target.vars.wrapping_add(*offset))).collect();
        let name = sprite.name.clone();
        let m = p.mem();
        let number = |offset| encode_number(m.f64(ptr + offset));
        let mut t = json!({ "name": name, "clone": clone, "x": number(at::X), "y": number(at::Y), "direction": number(at::DIRECTION), "size": number(at::SIZE),
            "costume": m.i32(ptr + at::COSTUME), "visible": m.i32(ptr + at::VISIBLE) != 0, "effects": (0..7).map(|i| number(EFFECTS + i * 8)).collect::<Vec<_>>() });
        let mut pairs = Vec::new();
        for (name, addr) in variables {
            let bits = p.mem().u64(addr);
            pairs.push(json!([name, encode(p, bits)]));
        }
        t["vars"] = pairs.into();
        let mut pairs = Vec::new();
        for (name, addr) in lists {
            let (data, len, _, _) = p.mem().list(addr);
            let items: Vec<Json> = (0..len.min(list_items.unwrap_or(len))).map(|i| encode(p, p.mem().u64(data + i * 8))).collect();
            pairs.push(if list_items.is_some() { json!([name, len, items]) } else { json!([name, items]) });
        }
        t["lists"] = pairs.into();
        out.push(t);
    }
    Ok(out.into())
}

/// As its IEEE bits, so that -0 and NaN survive.
fn encode_number(n: f64) -> Json { json!({ "n": format!("{:016x}", n.to_bits()) }) }

/// A value that JSON made by serde can carry.
pub fn encode(p: &NativeProject, bits: u64) -> Json {
    match Value::from_bits(bits) {
        Value::Number(n) => encode_number(n),
        Value::Bool(b) => b.into(),
        // Not half a surrogate pair (letter 1 of an emoji): such text goes as its units.
        Value::Str(ptr) => {
            let units = p.mem().units(ptr);
            String::from_utf16(&units).map_or_else(|_| json!({ "u": units }), |text| text.into())
        }
    }
}
