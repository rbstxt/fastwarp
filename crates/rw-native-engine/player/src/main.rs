//! FastWarp Native Player: asks for an .sb3 file and plays it on FastWarp Native.
//! `docs/native-player.md` describes how the threads and modules work together.
#![cfg_attr(windows, windows_subsystem = "windows")]

mod gpu;
mod overlay;
mod picture;
mod session;
mod ui;
mod window;

use anyhow::{Result, bail};
use std::path::PathBuf;

#[derive(Debug, Default, PartialEq)]
struct Cli {
    file: Option<PathBuf>,
    engine: Option<PathBuf>,
    timing: bool,
    turbo: bool,
    fps: Option<f64>,
    shoot: Option<PathBuf>,
    frames: u64,
}

fn parse_args<I>(args: I) -> Result<Cli>
where
    I: IntoIterator<Item = String>,
{
    let mut cli = Cli { frames: 1, ..Cli::default() };
    let mut iter = args.into_iter();
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--timing" => cli.timing = true,
            "--turbo" => cli.turbo = true,
            "--fps" => {
                let val = iter.next().ok_or_else(|| anyhow::anyhow!("--fps requires a number"))?;
                let fps = val.parse::<f64>().map_err(|_| anyhow::anyhow!("invalid --fps value: {val}"))?;
                if !fps.is_finite() || fps < 0.0 {
                    bail!("invalid --fps value: {val}");
                }
                cli.fps = Some(fps);
            }
            "--engine" => {
                let dir = iter.next().ok_or_else(|| anyhow::anyhow!("--engine requires a directory"))?;
                cli.engine = Some(PathBuf::from(dir));
            }
            "--shoot" => {
                let out = iter.next().ok_or_else(|| anyhow::anyhow!("--shoot requires an output PNG path"))?;
                cli.shoot = Some(PathBuf::from(out));
            }
            "--frames" => {
                let val = iter.next().ok_or_else(|| anyhow::anyhow!("--frames requires a number"))?;
                cli.frames = val.parse::<u64>().map_err(|_| anyhow::anyhow!("invalid --frames value: {val}"))?;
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
    if cli.shoot.is_some() {
        bail!("--shoot requires the GPU renderer (branch player/gpu)");
    }

    window::run(window::Launch {
        initial_file: cli.file,
        engine_dir: cli.engine,
        timing: cli.timing,
        turbo: cli.turbo,
        fps: cli.fps,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cli_parses_paths_and_flags() {
        let cli = parse_args(["--timing", "--turbo", "--engine", "engine/dist", "demo.sb3"].map(String::from)).unwrap();
        assert!(cli.timing && cli.turbo);
        assert_eq!(cli.engine, Some(PathBuf::from("engine/dist")));
        assert_eq!(cli.file, Some(PathBuf::from("demo.sb3")));

        let mac = parse_args(["-psn_0_12345", "game.sb3"].map(String::from)).unwrap();
        assert_eq!(mac.file, Some(PathBuf::from("game.sb3")));

        let shoot = parse_args(["--shoot", "out.png", "--frames", "30", "test.sb3"].map(String::from)).unwrap();
        assert_eq!(shoot.shoot, Some(PathBuf::from("out.png")));
        assert_eq!(shoot.frames, 30);
    }
}
