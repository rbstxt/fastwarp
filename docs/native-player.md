# FastWarp Native Player

A window that plays `.sb3` files on [FastWarp Native](../crates/rw-native-engine/README.md). It asks for a file when it
starts, plays it, and takes keys, mouse and typed answers. It does not edit projects, and there is no browser, V8 or
interface toolkit in it. It lives in `crates/rw-native-engine/player`, a package of its own: `fastwarp-run` is built
without any of its dependencies.

## Why it is built like this

Native's scripts are often done in a fraction of a frame. What is left to lose is everything around them: waiting for the
GPU, drawing on the CPU, copying, waking up for nothing. So:

| Choice | Reason |
| --- | --- |
| `winit` and `wgpu` directly (Metal, Vulkan, Direct3D 12) | No toolkit that lays out and paints an interface in every frame. The buttons are a few rectangles that the stage's own renderer draws |
| Scripts, drawing and the window each have a thread | Scripts never wait for the GPU, the display or a window that is being resized. Sound has the system's audio thread |
| The scripts' thread hands over plain numbers (`picture.rs`) | Pen lines go from the engine's memory into an instance buffer as they are. A picture nobody has drawn yet is replaced by the next one; only its pen commands are kept |
| The GPU draws, the CPU answers | `touching color` and the like stay in `render_cpu`, next to the scripts, so that no block waits for a GPU to hand pixels back. Without such a block the CPU renderer does not keep pen commands at all |
| Nothing changed: nothing drawn | An idle project, a menu or a paused game uses no GPU and next to no CPU. No timer runs faster than the project |
| Costumes are opened when they are first shown | Start-up time and memory depend on what a project uses, not on its size |

Results are those of Scratch: the player never skips frames of the scripts, changes their order or relaxes a rule for speed.
FastWarp Native's rules on options apply (Scratch's limits are on unless the user turns them off).

## Threads

```
main thread      winit events, file dialog, menus ──Input──▶ scripts     picture::Mailbox ──▶ drawing
scripts          NativeProject::step at the project's frame rate; StageRenderer answers questions on the CPU
drawing          owns the wgpu surface; takes the newest picture, draws it with the overlay, presents
sound            cpal's callback mixes; scripts send it commands without locks that the callback could wait for
```

`NativeProject` needs a deep stack (`STACK` in `bin/fastwarp-run.rs`), so the scripts' thread is made with one. Opening another project
ends the thread's work and starts over; an error in a project is shown in the window and never ends the app.

Frames are due at fixed times, counted from the last due time and not from the end of the last step. A project that is late does
not try to catch up. While the window cannot be seen the scripts go on (as sound may), but nothing is drawn.

## Parts

| File | What |
| --- | --- |
| `main.rs`, `window.rs` | window, events, file dialog, drag and drop, command line |
| `session.rs` | the scripts' thread: load, green flag, stop, pause, frame times, input, questions, monitors |
| `prefs.rs` | the options, and the file that keeps them |
| `picture.rs` | what goes from the scripts to the drawing thread |
| `stage.rs` | `StageRenderer`, the engine's `Renderer`: questions go to `CpuRenderer`, frames into the mailbox |
| `gpu/` | costumes as textures, pen layer, sprites with effects, bubbles, the overlay; also off screen for tests |
| `ui.rs` | the overlay: welcome, buttons, monitors, the question, messages |
| `sound/` | decoder, mixer and output; music and drums |

## Options

The button with the two sliders (or Cmd/Ctrl+`,`) opens them: frame rate (up to 250, or one typed in), volume, high quality pen, turbo mode, and Scratch's
limits on clones, the edges of the stage, sizes and lists. `prefs.rs` holds them. They go before what the project asks for in
TurboWarp's settings comment, take effect at once and are kept in `options.json` in the user's folder for settings. All are off
at first, so a project runs as in Scratch.

## Command line

`fastwarp-native-player [PROJECT.sb3]` plays a file without asking. `--shoot OUT.png --frames N PROJECT.sb3` plays N frames in made-up
time without a window and writes the picture the GPU made; the checks use it. `--fps N`, `--turbo` and
`--options` (starts with the options open) count for one start. `--timing` prints load time, frame times and memory at the end.

## Checks

`.github/workflows/native-player.yml` builds and tests on macOS, Windows and Linux and keeps the finished apps as artifacts.

## Release

Raise `version` in `player/Cargo.toml` (and `Cargo.lock`), merge, then start the workflow by hand on `main`. It publishes the
apps with the text of `player/RELEASE.md` as <https://github.com/rbstxt/fastwarp/releases/latest>, where the site's front page links to.
