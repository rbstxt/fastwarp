# Running projects on FastWarp's engine in the desktop app

Status: proposal, nothing here is implemented. Line numbers are those of `native/wasm-aot-proto` at `cece2586`.
`host.js` is `crates/rw-native-runtime/js/host.js`, `native_host.rs` is `crates/rw-app/src/native_host.rs` and
"the Web handoff" is `web/blood/index.js`.

The desktop app runs projects with TurboWarp's `scratch-vm` in an embedded V8 ([native.md](native.md)). This document
says how they can run on FastWarp's engine instead, through `crates/rw-native-engine`.

**Proposal.** Keep `scratch-vm` as the owner of the edited project, and let the engine run and draw it from the green flag
on, as the Web page has done since the engine was joined to the editor. The rules of the Web handoff are known to work,
so port them instead of inventing new ones. Afterwards start V8 only when somebody edits, saves or needs the old path;
the player then runs without it. Replacing `scratch-vm`'s editing model by Rust is not part of this.

## What runs today

| Part | Where | Role |
| --- | --- | --- |
| Interface | `rw-bridge/src/lib.rs:8` `Runtime` | `send(Command)`, `poll() -> Vec<Event>`, stage rectangle, input blocking |
| Desktop state | `native_host.rs:140` `DesktopRuntimeState` | Implements `Runtime` (`:2586`); files, restore points, cloud, libraries, uploads, monitors, drag state |
| VM | `rw-native-runtime` `NativeRuntime` | V8 isolate with the `scratch-vm` bundle and `host.js`; lives on the UI thread |
| Archive, guard, policy, restore, monitor layout | `rw-host-core` | No VM; independent of which engine runs |
| Stage | `rw-stage-render` `StageRenderer`, `GpuStageRenderer` | `scratch-render` in Rust; the VM feeds it through batched calls (`stage_bindings.rs:676`) |
| Sound | `rw-native-audio` | Decoder, mixer, CPAL output, microphone; stored in a slot of the isolate |
| Extensions | `rw-native-extensions` | Pen state, Music, Text to Speech, Translate, Video Sensing, Makey Makey |

One UI frame (`main.rs:157`): forward input, `tick_frame` (`native_host.rs:804`), draw the interface, draw the stage
into a texture (`:2928`), paint monitors over it (`:2671`). `tick_frame` steps the VM once when a frame time has passed.

Two properties of this path matter whatever engine runs:

- The frame time is counted from the **end** of the last step (`:798`, `:820-829`), so a step of 10 ms at 30 FPS repeats
  every 43 ms, not 33. The engine would inherit this. Fix it first by keeping the next due time.
- "Ask and wait" cannot finish: `host.js` does not forward `QUESTION`, and there is no question field on the desktop.

## What the interface calls, and who would answer

`rw-native-engine` today compiles a project with `bwc.wasm`, runs its flag scripts one after another
(`bin/fastwarp-run.rs`), and has 12 of the 47 `h.*` imports, namely mathematics, `random` and `now`
(`project.rs:236-248`). It defines the renderer contract (`render.rs:45`) with an implementation that only knows
costume sizes. It has no scheduler, clones, input, sound or drawing, and does not register roots for the collector
yet. Other native branches are adding these; the table lists what the app needs from the result.

| Interface | Path | While the engine runs | In `rw-native-engine` |
| --- | --- | --- | --- |
| Green flag, stop, turbo, frame rate, stage size, high-quality pen, runtime options | `send_command`, `native_host.rs:1846` | Engine; the VM hears of settings too | Missing |
| Keys, mouse | `post_key` `:893`, `post_pointer_with` `:914` | Both; the VM starts no scripts | Missing (rules in `engine/web/host/input.js`) |
| Sprite dragging, picking | `:945-1088`, `pick_target` | Engine picks, also clones; the VM gets the numbers | Contract only |
| Load, save, restore point, thumbnail | `:444`, `:667`, `:1106`, `:1168` | VM, after a full copy back; the picture comes from the engine | Not needed |
| Blocks, comments, costumes, sounds, sprites, toolbox | `Command::BlockEvent`, 29 names in `V8_RAW_METHODS` `:46` | VM; raises the revision | Not needed |
| Monitors: values | `MONITORS_UPDATE`, `host.js:422` | Engine memory, read in Rust each frame | Can read variables and lists (`values.rs`) |
| Monitors: slider, list edits, list import | `setStageMonitorValue`, `editStageMonitorList`, `setListMonitorValue` | VM first, then the new value is written into the engine | Can write numbers; needs `rt_list_clear`, `rt_list_push` |
| Monitors: position, mode, visibility | `updateStageMonitor` | VM | Not needed |
| Glow around running scripts | `SCRIPT_GLOW_ON`, `host.js:431` | Engine's running scripts, named by block id | Missing |
| Click on a stack or a single block | `stackclick` (`rw-blocks/src/input.rs:1283`) into `runtime.toggleScript` | A compiled hat: engine. Anything else: see "Single blocks" | Missing |
| Value bubble of a clicked reporter | `VISUAL_REPORT`, `host.js:435` | VM | Not needed |
| Sprite pane | `TARGETS_UPDATE` | VM, filled from the engine ten times a second | Can read target structs |
| Direct questions in JavaScript | nine `eval_json` calls in `native_host.rs` | Those about position and "draggable" (`:994`, `:1014`) go to the engine | Missing |

## The session

`DesktopRuntimeState` keeps `vm` and gets `engine: Option<EngineSession>`. On the Web the handoff has to replace methods of
`scratch-vm`, because the interface talks to it directly. Here everything passes through `send_command`,
`handle_raw_command`, `step_frame` and `poll_events`, so the session can be plain Rust. `host.js` gets a small module
for what only the VM knows:

| New call | Purpose |
| --- | --- |
| `project()` | `vm.toJSON(undefined, {allowOptimization: false})`, target ids in that order, `revision` |
| `apply(state, full)` | Writes positions, looks, and in full also variables, lists, effects and volume; raises no revision |
| `flush()` | Emits `TARGETS_UPDATE` and `MONITORS_UPDATE` if they are due. `scratch-vm` does this in `_step`, which does not run now, so ticking a monitor's box would otherwise do nothing |
| `hold(on)` | While a session exists `runtime.startHats` returns nothing, so that keys do not start scripts twice |
| `guests(state)` | Later: one pass over scripts only the VM can run |

`revision` counts `PROJECT_CHANGED` events that did not come from `apply`, as the Web does (`index.js:1038`, `quietly`
`:62`). The rules, with their lines in the Web handoff:

- **Green flag** (`:757`). Session of the same revision: start again. Otherwise stop, hand back, compile, attach, start.
  If compiling was refused at this revision, the VM runs it.
- **Editing while running** (`:691`). Scripts already running go on with the old code. When nothing runs any more
  the session ends and the VM shows the edit. The next flag compiles.
- **Handing back** (`detach`, `:314`): copy everything, order the layers, copy the pen layer, end the session.
- **Precompile** after loading, when the app is idle, so that the flag does not wait (`runtime.precompile`, `:987`).
- **Settings** are compared every frame and passed on (`follow`, `:523`); a new stage size ends the session.
- **Glow** (`:622-658`). The Web finds hats by their order in the project. Better: the compiler writes the hat's block
  id into the script's entry in the info JSON (`info.blood:229`). It must not be called `id`: the browser host would take
  that as the thread's key (`runtime.js:71`, `scheduler.js:29`), while restarting looks threads up by index (`:183`).
- **Single blocks.** The compiler compiles only stacks under hats (`front.blood:846`). A loose stack or reporter clicked
  while the project runs is run by the VM on the same numbers: copy all to the VM, one pass, write back what changed
  (`runGuests`, `:482`). Until this step is done, such a click is ignored while the engine runs, and works
  when nothing runs. That is a visible gap, so the engine should not become the default before it.

## When the old path runs

`EngineSession::prepare` returns a reason instead of a session, and the green flag goes to the VM. Reasons, all known
before the first step, and one that looks like a reason and is none (4):

1. The user chose the VM, or switched the compiler off in the settings.
2. The compiler failed, or `info.unsupported` is not empty (Translate's reporter, custom extensions, others).
3. **A hat the compiler does not know.** `hats` skips it without a word: a project with `makeymakey_whenMakeyKeyPressed`
   compiles to no script and an empty `unsupported` list. (Checked with the current `bwc.wasm`; also
   `makeymakey_whenCodePressed` and `event_whentouchingobject`, the latter added by the open PR #48.) The engine would
   run such a project with scripts missing, and the Web page does so today. The right fix is one line in `front.blood`;
   until then the host has to look at the top-level blocks itself.
4. Not a reason: "the host lacks an import". `NativeProject::load` answers unknown calls with 0 and counts them
   (`project.rs:184-201`), and every module names all imports whether it uses them or not (`wasm.blood:248`), so the
   need cannot be seen before the start. The app therefore requires all 47, checked once in a test.
5. A costume or sound file is missing, as on the Web (`index.js:189`).

Custom extensions are refused on the desktop in either case (`native_host.rs:1798`).

An error inside a running script stops that thread and is logged, as in the browser. The session does not change to the VM
in the middle of a run.

**Switch.** `engine = "auto" | "vm"` in `settings.json`, `--engine=vm` on the command line. `auto` means the rules above.
The compile option in the settings keeps its meaning. The log names the engine in use and the
reason for the VM, in the words the Web uses (`status`, `index.js:932`). Both paths stay in the program until V8 is no
longer needed for editing, so the switch costs nothing to keep.

## Drawing

The engine leaves targets as 256-byte structs in linear memory and pen commands in the buffer at `rt_cmd()`
(`engine/docs/architecture.md`). Two stages:

**First, a second `StageRenderer`** behind the `Renderer` trait. Costumes become skins by global id, each target pointer a
drawable, the order of the pointers the draw order, with the pen skin between backdrop and sprites. A stamp's 16 numbers
fill one spare drawable and call `pen_stamp`. Everything about touching, colors, bounds and picking exists there and is
tested against `scratch-render`. Three details:

- A pen line in the buffer is already offset and premultiplied. `PenSkin::draw_line` (`skin.rs:677`) wants the raw form,
  so it needs an entrance for the finished ten numbers, which have the layout of `PenLineInstance` (`skin.rs:54`) except
  for the sign of y.
- `GpuStageRenderer` keeps textures by skin id and revision (`renderer.rs:1739-1757`). Two stages use the same ids,
  so the presenter needs one `GpuStageRenderer` for each, or old costumes appear after a change.
- Speech bubbles need `NativeTextRasterizer`, which is private to `rw-native-runtime` (`text_bubble.rs:11`). Move it to
  `rw-stage-render`, so that the engine does not depend on V8 for text.

**Then the pen on the GPU.** `StageRenderer` draws the pen on the CPU, pixel by pixel in `f64` (`skin.rs:745-790`,
`renderer.rs:1128-1186`), and each change creates a new texture and uploads the whole layer (`renderer.rs:1759-1792`). Every
sprite creates a uniform buffer and a bind group per frame (`:1899-1911`). For pen movies and pen 3D, the projects the
engine is made for, this will cost more than the scripts. The line array can go into an instance buffer unchanged, runs
give the order, and sprites and stamps become instances as in `engine/web/render`. Projects that read colors keep the CPU
copy; `loader.js:223` lists the blocks that show it.

Drawing happens only when a target's `dirty`, the pen or a bubble changed. The rule is `needsDraw` (`runtime.js:454`) and
replaces `stage.dirty` in the presenter. `rt_cmd_reset` must follow each draw.

Found on the way: `PenSkin` also collects every line in `pending_gpu_lines` (`skin.rs:713`) and nothing takes them out
(`drain_gpu_lines` has no caller). A project that draws without erasing loses 40 bytes per line on the desktop today.

## Sound and input

- **Sound.** One `NativeAudioEngine`, the VM's (`audio_engine_mut`, `rw-native-runtime/src/lib.rs:188`). Samples are
  behind an `Arc` (`decode.rs:26`), so the session registers the decoded sounds under its own names without a copy. A sound
  has one voice for a sprite and all its clones and starts again when played again; `play_sound` does not do that, the
  caller does (`shims.js:924-944`). `h.sound` handles are finished when `is_voice_playing` is false. Music notes come
  from `rw-native-extensions`, speech and camera from the providers in `native_media`.
- **Keys** arrive with DOM names (`egui_key_to_scratch_key`, `native_host.rs:3272`); `domKeyToScratch` and `keyIndex`
  (`input.js:23-60`) translate them. Losing the window's focus releases them (`:2790`).
- **Pointer.** `mouseCanvas` (`input.js:125`) has the rounding and clamping. The editor's drag state machine stays where it
  is; it only asks the engine what was hit. That can be a clone, which is then the one dragged, while the VM and the
  interface know only its original.
- **Questions.** `h.ask` needs a text field over the stage. Building it for both paths also repairs "ask and wait" for the
  VM.
- **Interpolation.** Nothing calls `scratch-vm`'s interpolation on the desktop, so the option has no effect there. The
  engine brings its own rules (`interpolate.js`); port them last.

## Memory and start-up

Measured on a shared, busy four-core Linux machine, five runs each, ScratchBench's suite (365 KB of JSON, one costume);
the V8 example in the `dev` profile, the runner in `fast`:

| | V8 path (`examples/bench`, load only) | `fastwarp-run compile` |
| --- | ---: | ---: |
| Peak resident memory | 73 MB | 31 MB |
| Ready after | 0.34 to 0.49 s (V8 and VM 0.14 to 0.22 s, project 0.15 to 0.26 s) | 0.87 to 1.35 s, of which `rt.wasm` and `bwc.wasm` 0.76 to 1.16 s |
| Program, stripped | 58 MB | 11 MB |

They are not equal amounts of work: the runner has no renderer, sound or scheduler. What follows:

- `rt.wasm` and `bwc.wasm` have to be shipped as machine code (`Engine::precompile_module`, `Module::deserialize`). What is
  left for this project is 6 to 13 ms for `bwc` and 70 to 130 ms for Cranelift on its module.
- While both live, memory **grows**: Wasmtime, the runtime's memory, a second set of skins, copies of lists during a full
  copy. The gain comes only with a player that never starts V8. Free the VM's skins when the engine attaches, or accept
  the cost in the editor.
- V8 today starts before the window (`main.rs:106`). Starting it on entering the editor, on saving, or on falling
  back saves its 0.2 s and most of its memory in the player. SB2 projects need it too, because the engine's compiler
  reads SB3 only.

## Steps

Each step is its own pull request. Up to step 7 the VM stays the default and nothing changes for users.

| | Step | Check |
| --- | --- | --- |
| 0 | Due time in `tick_frame`; unknown hats into `unsupported`; drop the unused pen queue | Unit test with a fake clock; compile a Makey Makey project |
| 1 | Complete host in `rw-native-engine`: scheduler, clones, input, imports, roots (in progress elsewhere) | `engine/tests/projects` against their `expected.json`; `tools/native-bench/fuzz.mjs` |
| 2 | Optional dependency and `engine` feature in `rw-app`; the wasm files as precompiled modules | `rust.yml` checks `rw-app` with and without the feature |
| 3 | `EngineSession` without window or sound: flag, stop, step, copy back, fallback | `run_smoke_sb3` (`native_host.rs:3040`) with both engines gives equal reports; every fallback reason has a test |
| 4 | Drawing through the second `StageRenderer` | `tools/native-parity` with the engine as a third backend, within the existing ceilings |
| 5 | Sound, input, dragging, monitors, question field | The cases of `web/tests/blood.mjs` as headless Rust tests |
| 6 | Editor: glow, `stackclick` on hats, edits while running, saving, restore points, cloud variables | Save while running and compare with the VM's file; edit, stop, edit, flag |
| 7 | Loose stacks while running, then `auto` as default | Paper Minecraft example (`examples/paper_minecraft.rs`) on both; the corpus with `auto` and `vm`, same final state |
| 8 | V8 only on demand | Peak memory and time to first frame in the player, before and after |
| 9 | Pen and instances on the GPU | Parity again; frame times on the pen and 3D projects of `tools/corpus/projects.json` |

Step 9 can move before 7 if step 4 shows that the pen is the limit, which I expect. It touches only the renderer.

## Risks

- **Two owners of one project.** Each value has to be copied in the right direction at the right time; a mistake loses
  edits. The Web rules are small and tested, so differences from them need a reason. Saving always copies in full.
- **Two code generators in one process.** V8 and Wasmtime both map executable memory, and Wasmtime installs signal handlers
  for traps. The bundle runs no wasm in V8, so I expect no conflict, but it is untested. macOS with hardened runtime needs
  the JIT entitlement for both. Test early on all three systems (step 2).
- **One thread.** The engine runs on the UI thread, as the VM does. A warp script without redraws can hold the window until
  the watchdog stops it. `NativeProject` could live on its own thread later; the copy to the VM is the only tie.
- **Large lists.** A full copy turns every item into JSON for V8. The Web limits its per-frame copies to 20,000 items
  (`index.js:32`). Measure with the list projects of the corpus before step 6 is accepted.
- **Lock file.** The crate is outside the workspace so that the editor's builds stay as they are (`Cargo.toml:4-5`). As a
  dependency of `rw-app`, even an optional one, its packages enter the workspace's `Cargo.lock`.

## Open for the lead

1. Hybrid first with `scratch-vm` as the owner of the project, as on the Web, or directly a player without V8?
2. The hat's block id in the info JSON, and unknown hats in `unsupported`: accepted, and by whom?
3. How do release builds get the wasm files? `engine/dist` is not in the repository. Proposal: `rw-app`'s build script
   takes a directory from an environment variable and precompiles; without it the feature is off.
4. Wasmtime in the workspace's lock file, or a second program for the player that shares only the crate?
5. Who owns the renderer behind the trait? A renderer for `wgpu` in `rw-stage-render` serves the app; the headless
   runner needs one without a GPU. Two implementations of one trait are fine if both pass `tools/native-parity`.
