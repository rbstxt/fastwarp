//! Plays a project in made-up time with keys, clicks and answers at given frames, and tells what its sprites hold
//! afterwards: how FastWarp Native is compared with Scratch (`tools/native-bench/virtual.mjs` plays the same in
//! scratch-vm). The clock and the random numbers are those of `engine/tools/ref/page.js`.

use crate::host::{self, Settings, at};
use crate::project::{Assets, NoAssets};
use crate::render_cpu::CpuRenderer;
use crate::sb3::ProjectFiles;
use crate::values::Value;
use crate::{Compiler, NativeProject, Options, input};
use anyhow::{Context, Result, bail};
use serde_json::{Value as Json, json};
use wasmtime::{Engine, Module};

/// What `page.js` says the time is when a project has been loaded.
const START_MS: f64 = 1.7e12 + 1e6;
/// Of the seven graphic effects in the target struct.
const EFFECTS: u32 = 40;

impl Assets for ProjectFiles {
    fn read(&self, name: &str) -> Option<Vec<u8>> { self.asset(name).map(|bytes| bytes.into_owned()) }
    fn has(&self, name: &str) -> bool { self.asset(name).is_some() }
}

/// `spec`: `{project, frames, seed, trace, actions, turbo, listLimit}`.
///
/// `project` is a project.json, or the path of an .sb3 or of a folder. `trace` names a list whose length after each
/// frame is reported. An action has `at`, the number of frames that ran before it, and one of `key` (a DOM name, with
/// `down`), `mouse` (`[x, y]` on the stage, with `down`), `answer`, `broadcast`, `flag` and `stop`. The flag is
/// clicked before the first frame and before any action. Without `listLimit: false` lists end at 200,000 items, as in Scratch.
pub fn play(engine: &Engine, rt: &Module, compiler: &mut Compiler, spec: &Json) -> Result<Json> {
    let seed = spec["seed"].as_u64().unwrap_or(1);
    let option = |name: &str, usual| spec[name].as_bool().unwrap_or(usual);
    let settings = Settings { turbo: option("turbo", false), list_limit: option("listLimit", true), ..Settings::default() };
    let options = Options { seed: Some(seed), virtual_clock: Some(START_MS), settings };
    let files;
    let owned;
    let (json, assets): (&[u8], &dyn Assets) = match &spec["project"] {
        Json::String(path) => {
            files = ProjectFiles::open(path)?;
            (files.project_json(), &files)
        }
        Json::Null => bail!("no project"),
        project => {
            owned = serde_json::to_vec(project)?;
            (&owned, &NoAssets)
        }
    };
    let mut p = NativeProject::load_with_assets(engine, rt, compiler, json, &options, assets, Box::new(CpuRenderer::default()))?;
    let trace = spec["trace"].as_str().and_then(|name| p.list_named(name));
    let actions = spec["actions"].as_array().map_or(&[][..], |a| a);
    // `page.js` begins its random numbers anew with the flag.
    p.store.data_mut().random = crate::project::Random::made_up(seed);
    p.green_flag()?;
    let mut lengths = Vec::new();
    for frame in 0..spec["frames"].as_u64().context("how many frames?")? {
        for action in actions.iter().filter(|a| a["at"].as_u64().unwrap_or(0) == frame) {
            act(&mut p, action)?;
        }
        p.store.data().clock.next_frame();
        p.step()?;
        if let Some(list) = trace {
            lengths.push(p.mem().list(list).1);
        }
    }
    let host = p.store.data();
    let (errors, missing) = (host.errors.clone(), host.missing.clone());
    Ok(json!({ "state": state(&mut p)?, "trace": lengths, "threads": p.threads(), "errors": errors, "missing": missing, "unsupported": p.unsupported }))
}

fn act(p: &mut NativeProject, action: &Json) -> Result<()> {
    let mut cx = p.cx();
    let down = action["down"].as_bool();
    if let Some(key) = action["key"].as_str() {
        input::key(&mut cx, key, down.unwrap_or(true))?;
    } else if let Some([x, y]) = action["mouse"].as_array().map(|a| &a[..]) {
        input::mouse(&mut cx, x.as_f64().unwrap_or(0.0), y.as_f64().unwrap_or(0.0), down)?;
    } else if let Some(text) = action["answer"].as_str() {
        host::answer(&mut cx, text)?;
    } else if let Some(message) = action["broadcast"].as_str() {
        if let Some(starts) = cx.data().hat_named(host::Hat::Broadcast, message) {
            crate::scheduler::start(&mut cx, starts, None, None)?;
        }
    } else if action["flag"].as_bool() == Some(true) {
        host::green_flag(&mut cx)?;
    } else if action["stop"].as_bool() == Some(true) {
        host::stop_all(&mut cx)?;
    } else {
        bail!("unknown action {action}");
    }
    Ok(())
}

/// Every sprite and clone in the order they came in, with its variables and lists.
fn state(p: &mut NativeProject) -> Result<Json> {
    let mut out = Vec::new();
    for id in p.store.data().in_order().to_vec() {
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
            let items: Vec<Json> = (0..len).map(|i| encode(p, p.mem().u64(data + i * 8))).collect();
            pairs.push(json!([name, items]));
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
