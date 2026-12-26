//! FastWarp Native Player: asks for an .sb3 file and plays it on FastWarp Native. docs/native-player.md says how the
//! parts work together.
#![cfg_attr(windows, windows_subsystem = "windows")]

mod gpu;
mod picture;
mod stage;

use anyhow::{Context, Result, bail};
use gpu::{Overlay, Painter, Target};
use picture::{Mailbox, Picture};
use rw_native_engine::sb3::ProjectFiles;
use rw_native_engine::{NativeProject, Options, engine};
use stage::StageRenderer;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// Virtual clock start matching `rw_native_engine::play` (`engine/tools/ref/page.js`).
pub(crate) const VIRTUAL_START_MS: f64 = 1.7e12 + 1e6;
/// Deep stack for compiled Scratch custom blocks, matching `fastwarp-run`.
pub(crate) const STACK: usize = engine::WASM_STACK + (4 << 20);

fn main() -> Result<()> {
    let mut args: Vec<String> = std::env::args().skip(1).collect();
    if let Some(i) = args.iter().position(|a| a == "--shoot") {
        let out = args.get(i + 1).context("--shoot requires an output PNG path")?.clone();
        args.drain(i..i + 2);
        let frames = if let Some(f) = args.iter().position(|a| a == "--frames") {
            let n: u64 = args.get(f + 1).context("--frames requires a number")?.parse().context("--frames must be a non-negative integer")?;
            args.drain(f..f + 2);
            n
        } else {
            1
        };
        let dist = if let Some(e) = args.iter().position(|a| a == "--engine") {
            let dir = PathBuf::from(args.get(e + 1).context("--engine requires a directory")?);
            args.drain(e..e + 2);
            Some(dir)
        } else {
            None
        };
        let [project] = &args[..] else {
            bail!("usage: fastwarp-native-player --shoot OUT.png --frames N [--engine DIR] PROJECT.sb3");
        };
        let project = PathBuf::from(project);
        let out = PathBuf::from(out);
        return std::thread::Builder::new()
            .stack_size(STACK)
            .spawn(move || shoot_to_png(&project, &out, frames, dist.as_deref()))?
            .join()
            .map_err(|_| anyhow::anyhow!("shoot thread panicked"))?;
    }
    bail!("not finished")
}

/// Runs `project` for `frames` frames on a virtual clock (seed 1) through `StageRenderer` and an off-screen
/// `gpu::Painter`, returning `(width, height, rgba8)` from the GPU.
pub(crate) fn shoot_pixels(project: &Path, frames: u64, dist: Option<&Path>) -> Result<(u32, u32, Vec<u8>)> {
    let engine = engine::engine()?;
    let modules = match dist {
        Some(dir) => engine::modules(&engine, Some(dir))?,
        None => engine::modules(&engine, None).or_else(|_| engine::modules(&engine, Some(Path::new("engine/dist"))))?,
    };
    let mut files = ProjectFiles::open(project)?;
    let json = files.take_project_json();
    let files = Arc::new(files);

    let mailbox = Mailbox::default();
    let renderer = StageRenderer::new(mailbox.clone());
    let options = Options { seed: Some(1), virtual_clock: Some(VIRTUAL_START_MS), ..Options::default() };
    let mut p = NativeProject::load_once(&engine, modules, json, &options, &files, Box::new(renderer))?;
    p.store.data_mut().random = rw_native_engine::project::Random::made_up(1);

    let width = p.store.data().width.round().max(1.0) as u32;
    let height = p.store.data().height.round().max(1.0) as u32;
    let mut painter = Painter::new(Target::Offscreen { width, height })?;
    let overlay = Overlay::default();
    let mut drawn = Picture::default();
    let mut painted_any = false;

    p.green_flag()?;
    for _ in 0..frames {
        p.store.data().clock.next_frame();
        p.step()?;
        p.store.data().clock.end_frame();
        while mailbox.try_take(&mut drawn) {
            painter.paint(&drawn, &overlay)?;
            painted_any = true;
        }
    }
    if !painted_any {
        drawn.stage = [width as f32, height as f32];
        painter.paint(&drawn, &overlay)?;
    }
    painter.read_pixels()
}

fn shoot_to_png(project: &Path, out: &Path, frames: u64, dist: Option<&Path>) -> Result<()> {
    let (w, h, rgba) = shoot_pixels(project, frames, dist)?;
    let png = rw_native_engine::render_cpu::encode_png(w, h, &rgba)?;
    std::fs::write(out, png).with_context(|| format!("writing {}", out.display()))?;
    Ok(())
}
