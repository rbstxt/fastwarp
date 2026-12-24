# FastWarp Native

Runs Scratch projects as machine code, without a browser and without V8. It takes the engine's own WebAssembly
(`engine/dist/rt.wasm`, `bwc.wasm` and the module that `bwc.wasm` makes for a project), compiles it with Cranelift and
is, in Rust, the host that `engine/web/host` is in the browser. The contracts between them are in
`engine/docs/architecture.md`. What a project does must be what it does in official Scratch.

## Use

    cargo build --release --manifest-path crates/rw-native-engine/Cargo.toml
    crates/rw-native-engine/target/release/fastwarp-run precompile   # rt.wasm and bwc.wasm as machine code
    cargo build --release --manifest-path crates/rw-native-engine/Cargo.toml   # takes that into the binary
    crates/rw-native-engine/target/release/fastwarp-run run project.sb3

Without the second and third step every start compiles the engine first, which takes about half a second.
`run` prints what the project logs with the debugger's blocks, or else its list `output`, as `[PROJECT] text`.

## Where things are

| file | what |
|---|---|
| `engine.rs`, `compile.rs`, `project.rs` | wasmtime's settings, the precompiled engine, loading a project |
| `lazy.rs` | starts with the part of a project's code that the green flag needs; the rest follows (`FASTWARP_LAZY=off`: all at once) |
| `inject.rs`, `scheduler.rs`, `watch.rs`, `tick.rs` | the passes over the scripts: mostly inside compiled code, waiting scripts at rest, the clock |
| `hints.rs`, `direct.rs`, `text.rs`, `jsmath.rs`, `vendor/regalloc2`, `vendor/cranelift-codegen` | better machine code; `Math` to the last bit as in V8 |
| `gc.rs` | collects texts while a script runs |
| `host.rs`, `imports.rs`, `extensions.rs`, `input.rs`, `audio.rs` | sprites, clones, blocks that need the host |
| `render.rs`, `render_cpu/` | touching, colors and the pen without a GPU |
| `sb3.rs` | reads `.sb3` files |

## Tests

`cargo test --profile fast`, and against scratch-vm and TurboWarp (after `sh engine/tools/ref/setup.sh` and
`node engine/tools/ref/build-node.mjs`): `tools/native-bench/{own-projects,thread-cases,fuzz,fuzz-threads}.mjs`.
`tools/native-bench/scratchbench.mjs` measures ScratchBench's performance suite, startup and memory;
`.github/workflows/native.yml` runs all of this.

## Licenses

GPL-3.0 like FastWarp, except for what is ported or copied; each file names its source.

- `scheduler.rs`, `extensions.rs`: TurboWarp/scratch-vm, MPL-2.0. `render_cpu/`: TurboWarp/scratch-render, MPL-2.0.
- `jsmath.rs`: fdlibm (Sun's notice in the file) and LLVM's libc (Apache-2.0 WITH LLVM-exception).
- `vendor/regalloc2`: regalloc2 0.15.4 with changes, Apache-2.0 WITH LLVM-exception.
- `vendor/cranelift-codegen`: cranelift-codegen 0.139.1 with one change, without the backends for other processors, Apache-2.0 WITH LLVM-exception.
