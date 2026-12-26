//! One loaded project: the runtime instance, the project's module and the host imports between them
//! (`compileProject` and `createHostImports` in `engine/web/host`).

use crate::compile::{Compiled, Compiler};
use crate::engine::{Code, Modules};
use crate::host::{self, Cx, Host, Settings, Wasm};
use crate::info::Info;
use crate::lazy::{Mode, Parts, Split};
use crate::render::{CostumeSpec, NullRenderer, Renderer};
use crate::tick::Source;
use crate::values::Mem;
use anyhow::{Context, Result};
use std::cell::Cell;
use std::sync::Arc;
use std::time::Instant;
use wasmtime::{AsContextMut, Engine, Instance, Linker, Module, Store};

/// How the host's clock and random numbers behave.
#[derive(Default)]
pub struct Options {
    /// Fixed seed for `Math.random` (xorshift128+, as V8 uses). `None`: seeded from the system clock.
    pub seed: Option<u64>,
    /// Virtual clock: starts at this many ms and moves 1 ms per pass over the scripts, and to the next frame
    /// (`play.rs`), so that a run can be repeated.
    pub virtual_clock: Option<f64>,
    /// For `replay.rs`: the clock starts at `virtual_clock` and only moves when it is told to.
    pub replay: bool,
    /// All of the project's code is compiled before it starts.
    pub whole: bool,
    pub settings: Settings,
}

pub enum Clock {
    Real { origin_ms: f64, start: Instant },
    /// The clock of `engine/tools/ref/page.js`: it stands still inside a pass, because engines look at it a
    /// different number of times. Only what looks at it without end sees it move.
    Virtual { origin_ms: f64, ms: Cell<f64>, looks: Cell<u32>, frame: Cell<f64> },
    /// A recording gives the time of each frame, and in a frame it stands still. `late`: how often a script asked in
    /// this frame whether it took too long.
    Replay { ms: Cell<f64>, late: Cell<u32> },
}

impl Clock {
    /// Starts like `page.js`, whose own count is short enough to add fractions of a millisecond to.
    pub fn made_up(start_ms: f64) -> Clock {
        let ms = start_ms.min(1e6);
        Clock::Virtual { origin_ms: start_ms - ms, ms: Cell::new(ms), looks: Cell::new(0), frame: Cell::new(ms) }
    }
    /// `Date.now()`.
    pub fn now(&self) -> f64 {
        match self {
            Clock::Real { origin_ms, start } => (origin_ms + start.elapsed().as_secs_f64() * 1000.0).floor(),
            Clock::Virtual { origin_ms, ms, looks, .. } => {
                looks.set(looks.get().saturating_add(1));
                if looks.get() > 100_000 {
                    ms.set(ms.get() + 1.0 / 128.0);
                }
                (origin_ms + ms.get()).floor()
            }
            Clock::Replay { ms, .. } => ms.get(),
        }
    }
    /// The answer to a script without screen refresh that wants to know whether half a second is over. In a replay the
    /// machine counts as infinitely fast, so what such a script waits for cannot come in this frame: it is over at once.
    pub fn late(&self) -> f64 {
        if let Clock::Replay { ms, late } = self {
            late.set(late.get() + 1);
            return ms.get() + 501.0 * late.get() as f64;
        }
        self.pass();
        self.now()
    }
    /// The time of the next frame of a recording.
    pub fn set(&self, to: f64) {
        if let Clock::Replay { ms, late } = self {
            ms.set(to);
            late.set(0);
        }
    }
    pub fn is_real(&self) -> bool { matches!(self, Clock::Real { .. }) }
    /// A pass over the scripts begins.
    pub fn pass(&self) {
        if let Clock::Virtual { ms, looks, .. } = self {
            ms.set(ms.get() + 1.0);
            looks.set(0);
        }
    }
    /// The next frame begins: a little fewer than 30 a second, so that none falls together with a wait.
    pub fn next_frame(&self) {
        if let Clock::Virtual { ms, frame, .. } = self {
            ms.set((ms.get() / 1000.0 * 29.7 + 1.0001).floor() * 1000.0 / 29.7);
            frame.set(ms.get());
        }
    }
    /// The frame is over. Engines end one early where nothing more can happen in it; what comes before the next
    /// sees the same time after all of them.
    pub fn end_frame(&self) {
        if let Clock::Virtual { ms, frame, .. } = self {
            ms.set(ms.get().max(frame.get() + 26.0));
        }
    }
}

/// V8's `Math.random`: xorshift128+ producing doubles in [0, 1) from the top 52 bits. Along with a made-up clock
/// the one of `engine/tools/ref/page.js`, and for replays the one that scratch-bench gives every runtime (sfc32).
pub enum Random {
    V8(u64, u64),
    MadeUp(u64),
    Replay([u32; 4]),
}

impl Random {
    pub fn new(seed: u64) -> Self {
        // MurmurHash3's finalizer, as V8 seeds its two states.
        let mix = |mut h: u64| {
            h ^= h >> 33;
            h = h.wrapping_mul(0xFF51AFD7ED558CCD);
            h ^= h >> 33;
            h = h.wrapping_mul(0xC4CEB9FE1A85EC53);
            h ^ (h >> 33)
        };
        let a = mix(seed);
        Random::V8(a, mix(!a).max(1))
    }
    pub fn made_up(seed: u64) -> Self { Random::MadeUp(seed % 2147483647) }
    pub fn replay(seed: u32) -> Self {
        let mut random = Random::Replay([0x9E37_79B9, 0x243F_6A88, 0xB7E1_5162, seed]);
        for _ in 0..16 {
            random.next();
        }
        random
    }
    pub fn next(&mut self) -> f64 {
        let (s0, s1) = match self {
            Random::V8(s0, s1) => (s0, s1),
            Random::MadeUp(state) => {
                *state = *state * 16807 % 2147483647;
                return *state as f64 / 2147483647.0;
            }
            Random::Replay([a, b, c, d]) => {
                let t = a.wrapping_add(*b).wrapping_add({ *d = d.wrapping_add(1); *d });
                *a = *b ^ (*b >> 9);
                *b = c.wrapping_add(*c << 3);
                *c = c.rotate_left(21).wrapping_add(t);
                return t as f64 / 4294967296.0;
            }
        };
        let (mut x, y) = (*s0, *s1);
        *s0 = y;
        x ^= x << 23;
        x ^= x >> 17;
        x ^= y;
        x ^= y >> 26;
        *s1 = x;
        f64::from_bits((*s0 >> 12) | 0x3FF0_0000_0000_0000) - 1.0
    }
}

pub struct NativeProject {
    pub store: Store<Host>,
    /// The compiler's info JSON.
    pub info: Vec<u8>,
    /// Blocks that the engine does not know.
    pub unsupported: Vec<String>,
    /// Whether the project may log something (`log_to`).
    pub logs: bool,
    pub image: (u32, u32),
    pub timing: Timing,
}

/// Where the time of a load went.
#[derive(Clone, Debug, Default)]
pub struct Timing {
    /// Instantiating `rt.wasm`.
    pub runtime_ms: f64,
    /// `bwc.wasm`: from project.json to the project's wasm.
    pub compile_ms: f64,
    /// Cranelift: from that wasm to machine code, as much as the start needs. The costumes are measured meanwhile.
    pub codegen_ms: f64,
    /// Linking and instantiating the project's module.
    pub instantiate_ms: f64,
}

fn ms(t: Instant) -> f64 { t.elapsed().as_secs_f64() * 1000.0 }

impl NativeProject {
    /// Loads project.json with an instantiated compiler and the runtime module.
    pub fn load(engine: &Engine, rt_module: &Module, compiler: &mut Compiler, project_json: &[u8], options: &Options) -> Result<NativeProject> {
        Self::load_with_assets(engine, rt_module, compiler, project_json, options, &NoAssets, Box::new(NullRenderer))
    }

    pub fn load_with_assets(engine: &Engine, rt_module: &Module, compiler: &mut Compiler, project_json: &[u8], options: &Options, assets: &dyn Assets, renderer: Box<dyn Renderer>) -> Result<NativeProject> {
        Self::load_with(engine, rt_module, options, assets, renderer, |place| {
            let (ctx, size) = compiler.parse(project_json)?;
            compiler.emit(ctx, place(size)?)
        })
    }

    /// As `load`, for a process that runs one project: the compiler, its memory and the text of project.json
    /// are gone before Cranelift starts, so that they do not add to the peak.
    pub fn load_once(engine: &Engine, modules: Modules, project_json: Vec<u8>, options: &Options, assets: &dyn Assets, renderer: Box<dyn Renderer>) -> Result<NativeProject> {
        let Modules { rt, bwc } = modules;
        Self::load_with(engine, &rt, options, assets, renderer, move |place| {
            let mut compiler = Compiler::new(engine, &bwc)?;
            let (ctx, size) = compiler.parse(&project_json)?;
            drop(project_json);
            let compiled = compiler.emit(ctx, place(size)?)?;
            drop(compiler);
            drop(bwc);
            crate::engine::release_compiler();
            Ok(compiled)
        })
    }

    /// `emit` is given a function that places the project's static image (of the size it passes) in the
    /// runtime's memory.
    fn load_with(engine: &Engine, rt_module: &Module, options: &Options, assets: &dyn Assets, renderer: Box<dyn Renderer>, emit: impl FnOnce(&mut dyn FnMut(u32) -> Result<u32>) -> Result<Compiled>) -> Result<NativeProject> {
        let t0 = Instant::now();
        let clock = match options.virtual_clock {
            Some(t) if options.replay => Clock::Replay { ms: Cell::new(t), late: Cell::new(0) },
            Some(t) => Clock::made_up(t),
            None => Clock::Real {
                origin_ms: std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_millis() as f64,
                start: Instant::now(),
            },
        };
        let seed = options.seed.unwrap_or_else(|| std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos() as u64).unwrap_or(1));
        let random = if clock.is_real() { Random::new(seed) } else { Random::made_up(seed) };
        let host = Host::new(random, clock, renderer);
        let mut store = Store::new(engine, host);
        let rt = Instance::new(&mut store, rt_module, &[])?;
        let wasm = exports(&mut store, &rt)?;
        let memory = wasm.memory;
        let alloc = wasm.alloc.clone();
        let address = |store: &mut Store<Host>, name: &str| -> Result<u32> { Ok(rt.get_typed_func::<(), i32>(&mut *store, name)?.call(&mut *store, ())? as u32) };
        if let Ok(init) = rt.get_typed_func::<(), ()>(&mut store, "rt_init") {
            init.call(&mut store, ())?;
        }
        // Texts lie in small chunks, and the runtime asks before it takes another one: gc.rs hears of it.
        if let Ok(chunks) = rt.get_typed_func::<i32, ()>(&mut store, "rt_chunks") {
            chunks.call(&mut store, if crate::gc::stress() { 1 << 16 } else { 1 << 20 })?;
        }
        let (io, cmd) = (address(&mut store, "rt_io")?, address(&mut store, "rt_cmd")?);
        let look = address(&mut store, "rt_look")?;
        store.data_mut().attach(wasm, io, cmd, look);
        let ctl = alloc.call(&mut store, crate::inject::ctl::END as i32)? as u32;
        store.data_mut().threads.ctl = ctl;
        // FASTWARP_CLOCK=counter or host: does without what comes before it, to test and to compare.
        let mut clock = Source::Host;
        if let Clock::Real { origin_ms, start } = store.data().clock {
            let wanted = std::env::var("FASTWARP_CLOCK").unwrap_or_default();
            if !["counter", "host"].contains(&&*wanted) {
                store.data_mut().ticker = crate::tick::Ticker::new(origin_ms, || start.elapsed());
            }
            clock = match store.data().ticker {
                Some(_) => Source::Memory,
                None if crate::direct::usable() && wanted != "host" => Source::Counter,
                None => Source::Host,
            };
        }
        if let Clock::Replay { .. } = store.data().clock {
            clock = Source::Recorded;
        }
        crate::imports::seed(&mut store.as_context_mut());
        let runtime_ms = ms(t0);

        let t1 = Instant::now();
        let mut base = 0;
        let Compiled { wasm, image, info: info_json } = emit(&mut |size| {
            base = alloc.call(&mut store, size as i32)? as u32;
            Ok(base)
        })?;
        memory.data_mut(&mut store)[base as usize..base as usize + image.len()].copy_from_slice(&image);
        let image = (base, base + image.len() as u32);
        store.data_mut().image = image;
        let compile_ms = ms(t1);

        let t2 = Instant::now();
        let places = crate::inject::Places { ctl, io, cmd, look, clock };
        let with_pass = crate::engine::spread(wasm.len(), || crate::inject::inject(&wasm, places))?;
        store.data_mut().threads.watcher = crate::watch::Watcher::new(&with_pass.wasm, with_pass.functions)?;
        if with_pass.asks_touching {
            store.data_mut().renderer.touching_is_asked();
        }
        if !with_pass.asks_colors {
            store.data_mut().renderer.colors_are_never_asked();
        }
        drop(wasm);
        let mut info = Info::parse(&info_json)?;
        // Large projects begin with a part of their code (lazy.rs).
        let (mode, mut wasm) = (if options.whole { Mode::Off } else { crate::lazy::mode() }, with_pass.wasm);
        let split = with_pass.lazy.and_then(|pass| Split::new(&mut wasm, pass, store.data().threads.watcher.functions()).ok()).map(Arc::new);
        let flags = info.scripts.iter().filter(|s| s.hat == "flag").map(|s| s.func as u32);
        let cached = split.as_ref().map(|split| crate::engine::cached_project(engine, split.size(), || split.whole())).transpose()?.flatten();
        let first = match &split {
            Some(split) if mode != Mode::Off && cached.is_none() => split.first_parts(flags, mode)?,
            _ => None,
        };
        let (mut there, mut whole) = (None, None);
        // Pictures are read and measured meanwhile.
        let (module, busy) = std::thread::scope(|scope| {
            let (split, there, whole) = (&split, &mut there, &mut whole);
            let compiled = scope.spawn(move || match (cached, first, split) {
                (Some(module), ..) => Ok((module, None)),
                (_, Some(first), Some(split)) => {
                    if mode != Mode::Never {
                        *whole = Some(crate::lazy::compile_whole(engine, split)?);
                    }
                    *there = Some(first.there);
                    let [once, busy] = first.codes;
                    let (once, busy) = crate::engine::compile_parts(engine, once, busy)?;
                    Ok((once.context("no first part")?, busy))
                }
                (_, _, Some(split)) => Ok((crate::engine::compile_project(engine, split.size(), false, || split.whole())?.0, None)),
                _ => Ok((crate::engine::compile_project(engine, wasm.len(), false, || Ok(Code { wasm, first_script: u32::MAX }))?.0, None)),
            });
            let costumes = load_costumes(&mut store, &rt, &info, assets);
            let compiled = compiled.join().unwrap_or_else(|panic| std::panic::resume_unwind(panic));
            costumes.and(compiled)
        })?;
        let codegen_ms = ms(t2);
        crate::engine::perf_map("rt", rt_module);
        crate::engine::perf_map("project", &module);

        let t3 = Instant::now();
        let mut linker: Linker<Host> = Linker::new(engine);
        linker.allow_shadowing(true);
        linker.instance(&mut store, "rt", rt)?;
        crate::imports::define(&mut linker)?;
        // Engines with rt_fix10 round sin, cos and tan in compiled code (exactly, as toFixed(10) does); older
        // ones leave the rounding of h.tan to the host.
        let unrounded = rt.get_func(&mut store, "rt_fix10").is_some();
        crate::direct::define_math(&mut linker, &mut store, unrounded)?;
        if let (Source::Counter, &Clock::Real { origin_ms, start }) = (clock, &store.data().clock) {
            crate::tick::define(&mut linker, &mut store, origin_ms, start)?;
        }
        let (memory, contains) = (store.data().wasm().memory, rt.get_func(&mut store, "rt_contains"));
        crate::text::define(&mut linker, &mut store, memory, contains)?;
        if let Some(split) = &split {
            crate::lazy::define(&mut linker, &mut store, split)?;
        }
        let instance = crate::lazy::link(&mut store.as_context_mut(), &mut linker, &module)?;
        if let Some(busy) = busy {
            crate::engine::perf_map("project", &busy);
            crate::lazy::link(&mut store.as_context_mut(), &mut linker, &busy)?;
        }
        if let (Some(there), Some(split)) = (there, split) {
            store.data_mut().parts = Some(Box::new(Parts { split, there, linker, whole, mode, frames: 0, extra: 0, arrived: None }));
        }
        // The one that holds the address of the IO block never changes.
        for i in 0..with_pass.globals {
            let value = instance.get_global(&mut store, &format!("g{i}")).and_then(|g| g.get(&mut store).i32());
            store.data_mut().threads.watcher.globals.push(value.filter(|v| *v as u32 == io).map(|v| v as u32 as u64));
        }
        crate::lazy::attach(&mut store.as_context_mut(), &instance)?;
        let unsupported = std::mem::take(&mut info.unsupported);
        let logs = info.logs;
        host::install(&mut store.as_context_mut(), info, &options.settings, &|name| assets.has(name))?;
        crate::gc::Gc::attach(&mut store, &rt)?;
        Ok(NativeProject { store, info: info_json, unsupported, logs, image, timing: Timing { runtime_ms, compile_ms, codegen_ms, instantiate_ms: ms(t3) } })
    }

    pub fn cx(&mut self) -> Cx<'_> { self.store.as_context_mut() }
    pub fn mem(&self) -> Mem<'_> { Mem(self.store.data().wasm().memory.data(&self.store)) }

    /// Where the lines of the debugger's "log", "warn" and "error" blocks go.
    pub fn log_to(&mut self, sink: crate::extensions::Sink) { self.store.data_mut().extensions.sink = Some(sink); }

    pub fn green_flag(&mut self) -> Result<()> { Ok(host::green_flag(&mut self.cx())?) }
    /// One frame.
    pub fn step(&mut self) -> Result<()> {
        crate::lazy::settle(&mut self.cx())?;
        Ok(host::step(&mut self.cx())?)
    }
    /// How many scripts run or wait.
    pub fn threads(&self) -> usize { crate::scheduler::count(self.mem().0, self.store.data()) }

    /// Text of any value, as `String(v)` in JavaScript.
    pub fn text(&mut self, bits: u64) -> Result<String> { Ok(host::text(&mut self.cx(), bits as i64)?) }

    /// The address of the first list with this name.
    pub fn list_named(&self, name: &str) -> Option<u32> { self.store.data().list_named(name) }
}

/// Files of the project by name.
pub trait Assets {
    fn read(&self, name: &str) -> Option<Vec<u8>>;
    fn has(&self, name: &str) -> bool;
    /// To read files later instead of keeping copies of them, where the files outlive the loading.
    fn later(&self) -> Option<Box<dyn Fn(&str) -> Option<Vec<u8>> + Send>> { None }
}

/// For projects that are nothing but a project.json.
pub struct NoAssets;

impl Assets for NoAssets {
    fn read(&self, _: &str) -> Option<Vec<u8>> { None }
    // Sounds then last as long as the project says.
    fn has(&self, _: &str) -> bool { true }
}

fn exports(store: &mut Store<Host>, rt: &Instance) -> Result<Wasm> {
    macro_rules! f {
        ($name:literal) => {
            rt.get_typed_func(&mut *store, $name).map_err(|e| anyhow::anyhow!("rt.wasm lacks {}: {e}", $name))?
        };
    }
    Ok(Wasm {
        memory: rt.get_memory(&mut *store, "memory").context("rt.wasm exports no memory")?,
        alloc: f!("rt_alloc"),
        free: f!("rt_free"),
        str_: f!("rt_str"),
        string: f!("rt_string"),
        num: f!("rt_num"),
        root_add: f!("rt_root_add"),
        root_remove: f!("rt_root_remove"),
        list_root: f!("rt_list_root"),
        list_copy: f!("rt_list_copy"),
        cmd_reset: f!("rt_cmd_reset"),
        gc_maybe: f!("rt_gc_maybe"),
        goto: f!("rt_goto"),
        goto_forced: f!("rt_goto_forced"),
        dir: f!("rt_dir"),
        costume: f!("rt_costume"),
        costume_index: f!("rt_costume_index"),
        effects_clear: f!("rt_effects_clear"),
        pen_param: f!("rt_pen_param"),
        pen_param_change: f!("rt_pen_param_change"),
        undefined: rt.get_typed_func(&mut *store, "rt_undefined").ok(),
        look_keep: rt.get_typed_func(&mut *store, "rt_look_keep").ok(),
        run: None,
        pass: None,
    })
}

/// Tells the runtime the names and sizes of all costumes.
fn load_costumes(store: &mut Store<Host>, rt: &Instance, info: &Info, assets: &dyn Assets) -> Result<()> {
    let count = info.targets.iter().map(|t| t.costumes.len()).sum::<usize>();
    if count == 0 {
        return Ok(());
    }
    let metrics = rt.get_typed_func::<i32, i32>(&mut *store, "rt_metrics")?.call(&mut *store, count as i32)? as u32;
    let names = rt.get_typed_func::<(i32, i32, i32), ()>(&mut *store, "rt_costume_names")?;
    let (alloc, root_add) = (store.data().wasm().alloc.clone(), store.data().wasm().root_add.clone());
    let (width, height) = (if info.config.width > 0.0 { info.config.width } else { 480.0 }, if info.config.height > 0.0 { info.config.height } else { 360.0 });
    store.data_mut().renderer.reset(width, height);
    if let Some(read) = assets.later() {
        let names: Vec<String> = info.targets.iter().flat_map(|t| t.costumes.iter().enumerate().map(|(i, c)| (t.costume_base as usize + i, &c.md5ext))).fold(vec![String::new(); count], |mut all, (id, name)| {
            all[id].clone_from(name);
            all
        });
        store.data_mut().renderer.read_later(Box::new(move |id| read(names.get(id as usize)?)));
    }
    for target in info.targets.iter().filter(|t| !t.costumes.is_empty()) {
        // The runtime keeps this array.
        let list = alloc.call(&mut *store, target.costumes.len() as i32 * 8)? as u32;
        root_add.call(&mut *store, (list as i32, target.costumes.len() as i32 * 8))?;
        for (i, costume) in target.costumes.iter().enumerate() {
            let mut cx = store.as_context_mut();
            let name = host::new_string(&mut cx, &costume.name)?;
            host::mem_mut(&mut cx).set_u64(list + i as u32 * 8, name as u64);
            let id = target.costume_base + i as u32;
            let bytes = assets.read(&costume.md5ext);
            let spec = CostumeSpec { bytes: bytes.as_deref(), format: &costume.format, cx: costume.cx, cy: costume.cy, res: costume.res };
            let size = cx.data_mut().renderer.add_costume(id, &spec);
            let mut m = host::mem_mut(&mut cx);
            for (n, value) in [size.width, size.height, size.center_x, size.center_y].into_iter().enumerate() {
                m.set_f64(metrics + id * 32 + n as u32 * 8, value);
            }
        }
        names.call(&mut *store, (target.costume_base as i32, target.costumes.len() as i32, list as i32))?;
    }
    Ok(())
}
