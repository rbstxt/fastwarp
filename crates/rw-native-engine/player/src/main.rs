//! FastWarp Native Player: asks for an .sb3 file and plays it on FastWarp Native.
//! `docs/native-player.md` describes how the threads and modules work together.
#![cfg_attr(windows, windows_subsystem = "windows")]

mod gpu;
mod overlay;
mod picture;
mod prefs;
mod present;
mod session;
mod sound;
mod stage;
mod ui;
mod window;

use anyhow::{Context, Result, bail};
use gpu::{Overlay, Painter, Target};
use picture::{Mailbox, Picture};
use rw_native_engine::sb3::ProjectFiles;
use rw_native_engine::{NativeProject, Options, engine};
use session::STACK;
use stage::StageRenderer;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// Virtual clock start matching `rw_native_engine::play` (`engine/tools/ref/page.js`).
pub(crate) const VIRTUAL_START_MS: f64 = 1.7e12 + 1e6;

#[derive(Debug, Default, PartialEq)]
struct Cli {
    file: Option<PathBuf>,
    engine: Option<PathBuf>,
    timing: bool,
    turbo: bool,
    options: bool,
    fps: Option<f64>,
    shoot: Option<PathBuf>,
    frames: u64,
}

fn parse_args<I>(args: I) -> Result<Cli>
where
    I: IntoIterator<Item = String>,
{
    let mut cli = Cli {
        frames: 1,
        ..Cli::default()
    };
    let mut iter = args.into_iter();
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--timing" => cli.timing = true,
            "--turbo" => cli.turbo = true,
            "--options" => cli.options = true,
            "--fps" => {
                let val = iter
                    .next()
                    .ok_or_else(|| anyhow::anyhow!("--fps requires a number"))?;
                let fps = val
                    .parse::<f64>()
                    .map_err(|_| anyhow::anyhow!("invalid --fps value: {val}"))?;
                if !fps.is_finite() || fps < 0.0 {
                    bail!("invalid --fps value: {val}");
                }
                cli.fps = Some(fps);
            }
            "--engine" => {
                let dir = iter
                    .next()
                    .ok_or_else(|| anyhow::anyhow!("--engine requires a directory"))?;
                cli.engine = Some(PathBuf::from(dir));
            }
            "--shoot" => {
                let out = iter
                    .next()
                    .ok_or_else(|| anyhow::anyhow!("--shoot requires an output PNG path"))?;
                cli.shoot = Some(PathBuf::from(out));
            }
            "--frames" => {
                let val = iter
                    .next()
                    .ok_or_else(|| anyhow::anyhow!("--frames requires a number"))?;
                cli.frames = val
                    .parse::<u64>()
                    .map_err(|_| anyhow::anyhow!("invalid --frames value: {val}"))?;
            }
            // macOS launches Finder-opened apps with `-psn_...` which must be ignored.
            s if s.starts_with("-psn_") => {}
            s if s.starts_with('-') => bail!("unknown option: {s}"),
            path => {
                if cli.file.is_none() {
                    cli.file = Some(PathBuf::from(path));
                }
            }
        }
    }
    Ok(cli)
}

fn main() -> Result<()> {
    // Keep glibc arenas bounded so compilation threads do not inflate peak RSS, matching `bin/fastwarp-run.rs`.
    // SAFETY: called once before spawning threads.
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    unsafe {
        libc::mallopt(libc::M_ARENA_MAX, 4);
    }

    let cli = parse_args(std::env::args().skip(1))?;
    if let Some(out) = cli.shoot {
        let project = cli.file.context("--shoot needs a project")?;
        return std::thread::Builder::new()
            .stack_size(STACK)
            .spawn(move || shoot_to_png(&project, &out, cli.frames, cli.engine.as_deref()))?
            .join()
            .map_err(|_| anyhow::anyhow!("shoot thread panicked"))?;
    }

    window::run(window::Launch {
        initial_file: cli.file,
        engine_dir: cli.engine,
        timing: cli.timing,
        turbo: cli.turbo,
        options: cli.options,
        fps: cli.fps,
    })
}

/// Runs `project` for `frames` frames on a virtual clock (seed 1) through `StageRenderer` and an off-screen
/// `gpu::Painter`, returning `(width, height, rgba8)` from the GPU.
pub(crate) fn shoot_pixels(
    project: &Path,
    frames: u64,
    dist: Option<&Path>,
) -> Result<(u32, u32, Vec<u8>)> {
    let engine = engine::engine()?;
    let modules = match dist {
        Some(dir) => engine::modules(&engine, Some(dir))?,
        None => engine::modules(&engine, None)
            .or_else(|_| engine::modules(&engine, Some(Path::new("engine/dist"))))?,
    };
    let mut files = ProjectFiles::open(project)?;
    let json = files.take_project_json();
    let files = Arc::new(files);

    let mailbox = Mailbox::default();
    let renderer = StageRenderer::new(mailbox.clone());
    let options = Options {
        seed: Some(1),
        virtual_clock: Some(VIRTUAL_START_MS),
        ..Options::default()
    };
    let mut p =
        NativeProject::load_once(&engine, modules, json, &options, &files, Box::new(renderer))?;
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cli_parses_paths_and_flags() {
        let cli = parse_args(
            ["--timing", "--turbo", "--engine", "engine/dist", "demo.sb3"].map(String::from),
        )
        .unwrap();
        assert!(cli.timing && cli.turbo);
        assert_eq!(cli.engine, Some(PathBuf::from("engine/dist")));
        assert_eq!(cli.file, Some(PathBuf::from("demo.sb3")));

        let mac = parse_args(["-psn_0_12345", "game.sb3"].map(String::from)).unwrap();
        assert_eq!(mac.file, Some(PathBuf::from("game.sb3")));

        let shoot =
            parse_args(["--shoot", "out.png", "--frames", "30", "test.sb3"].map(String::from))
                .unwrap();
        assert_eq!(shoot.shoot, Some(PathBuf::from("out.png")));
        assert_eq!(shoot.frames, 30);
    }
}
