//! The wasmtime engine that every part of this crate shares, and the two modules that are the same for all
//! projects: `rt.wasm` (the runtime) and `bwc.wasm` (the project compiler).
//!
//! Compiling those two takes far longer than everything else a start does, so a release embeds them as
//! machine code. That takes two builds, so that no second copy of Cranelift has to be built for a build script:
//!
//! ```text
//! cargo build …                                   # compiles them at each start
//! fastwarp-run --engine engine/dist precompile    # writes engine/dist/native/<target>/
//! cargo build …                                   # build.rs finds that directory and embeds it
//! ```

use crate::order::Order;
use anyhow::{Context, Result};
use std::path::{Path, PathBuf};
pub use wasmtime::Engine;
use wasmtime::{Config, Module, OptLevel};

/// The triple this binary was built for, as build.rs names the directory of the precompiled modules.
pub const TARGET: &str = env!("FASTWARP_TARGET");

/// What a processor must have to run the embedded code (x86-64-v3, in practice any since 2013–2015). On an
/// older one the modules are compiled at the start instead. Only what Cranelift makes use of is listed.
#[cfg(target_arch = "x86_64")]
const ISA_FLAGS: &[&str] = &[
    "has_cmpxchg16b", "has_sse3", "has_ssse3", "has_sse41", "has_sse42", "has_popcnt", "has_avx", "has_avx2", "has_bmi1", "has_bmi2", "has_fma", "has_lzcnt",
];
#[cfg(not(target_arch = "x86_64"))]
const ISA_FLAGS: &[&str] = &[];

/// Settings that decide whether machine code fits an engine: the same for precompiled modules and projects.
/// How deep compiled code may go. Browsers stop at about one megabyte, official Scratch only when memory runs out.
pub const WASM_STACK: usize = 64 << 20;

fn config() -> Config {
    let mut config = Config::new();
    config.async_stack_size(WASM_STACK + (1 << 20));
    config.max_wasm_stack(WASM_STACK);
    config.cranelift_opt_level(OptLevel::Speed);
    // exnref.rs turns the project's `try` into these.
    config.wasm_exceptions(true);
    // The clock in memory (inject.rs) is read with atomic loads.
    config.wasm_threads(true);
    config.wasm_branch_hinting(true);
    // Nothing here reads wasm backtraces; without them no table from machine code to wasm offsets is made.
    config.generate_address_map(false);
    config.wasm_backtrace_max_frames(None);
    // Windows requires unwind information; elsewhere only outside debuggers and profilers would read it.
    config.native_unwind_info(cfg!(windows));
    config.concurrency_support(false);
    // Room for all that a memory can have is reserved at the start, so it grows in place. text.rs relies on it.
    config.memory_may_move(false);
    config
}

/// The engine that all modules of this crate are made for.
pub fn engine() -> Result<Engine> {
    let mut config = config();
    config.parallel_compilation(true);
    // A small loop runs at half speed where it lies across two lines of the cache. With this, at least where functions
    // happen to be in a module does not decide that.
    // SAFETY: changes where functions begin and nothing else.
    unsafe { config.cranelift_flag_set("log2_min_function_alignment", "6") };
    #[cfg(in_place)]
    config.with_custom_code_memory(Some(std::sync::Arc::new(in_place::Code)));
    Ok(Engine::new(&config)?)
}

/// Compiles a module on as many threads as its size is worth: each one costs about a megabyte of memory
/// while it lasts. They end here, and what the compiler freed goes back to the system soon after.
pub fn compile(engine: &Engine, wasm: &[u8]) -> Result<Module> { compile_in(pool(wasm.len())?, engine, wasm) }

fn pool(size: usize) -> Result<rayon::ThreadPool> { Ok(pool_builder(size).build()?) }

/// Does something whose parts may go to other threads, where there is enough to do for them.
pub fn spread<T: Send>(size: usize, work: impl FnOnce() -> Result<T> + Send) -> Result<T> { if size > 1 << 18 { pool(size)?.install(work) } else { work() } }

fn pool_builder(size: usize) -> rayon::ThreadPoolBuilder {
    let cores = std::thread::available_parallelism().map_or(1, |n| n.get());
    let threads = (1 + size / 0x1000).min(cores).min(8);
    rayon::ThreadPoolBuilder::new().num_threads(threads)
}

fn compile_in(pool: rayon::ThreadPool, engine: &Engine, wasm: &[u8]) -> Result<Module> {
    // Wasmtime spreads the functions over the pool that it is called from.
    let module = pool.install(|| thorough(engine, wasm));
    drop(pool);
    trim_later();
    module
}

/// An engine that takes less time to compile. What it makes is about half as fast.
fn quick() -> Option<&'static Engine> {
    static QUICK: std::sync::OnceLock<Option<Engine>> = std::sync::OnceLock::new();
    QUICK
        .get_or_init(|| {
            let mut config = config();
            config.parallel_compilation(true);
            config.cranelift_opt_level(OptLevel::None);
            config.cranelift_regalloc_algorithm(wasmtime::RegallocAlgorithm::SinglePass);
            Engine::new(&config).ok()
        })
        .as_ref()
}

/// Compiles a module in less time, to be used with `engine`.
fn draft(engine: &Engine, wasm: &[u8]) -> Result<Module> {
    let Some(quick) = quick() else { return Ok(Module::new(engine, wasm)?) };
    let compiled = quick.precompile_module(wasm)?;
    // SAFETY: just made, by an engine that differs in nothing but how hard it tries. Wasmtime checks everything else.
    Ok(unsafe { Module::deserialize(engine, &compiled)? })
}

/// Compiles a module as well as possible. The compiler stops where one of its own checks finds a mistake in what it has
/// made of a function. A project shall rather run slower than not at all; with FASTWARP_STRICT, as in tests, it does not.
fn thorough(engine: &Engine, wasm: &[u8]) -> Result<Module> {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| Module::new(engine, wasm))) {
        Ok(module) => Ok(module?),
        Err(panic) if std::env::var_os("FASTWARP_STRICT").is_some() => std::panic::resume_unwind(panic),
        Err(_) => {
            eprintln!("FastWarp: the optimizing compiler failed as shown above. The project runs with slower code.");
            draft(engine, wasm)
        }
    }
}

/// The code of a project as Cranelift shall get it.
fn prepare(code: &Code) -> Result<(Vec<u8>, Order)> { crate::hints::add(&crate::exnref::translate(&code.wasm)?, Some(code.first_script)) }

/// A module as lazy.rs makes it, and the number of its first function that comes from the project.
pub struct Code {
    pub wasm: Vec<u8>,
    pub first_script: u32,
}

/// Compiles what a project waits for: `drafts` in half the time to code that is about half as fast, for what runs seldom until
/// better code takes its place, and `rest` as well as possible.
pub fn compile_parts(engine: &Engine, drafts: Option<Code>, rest: Option<Code>) -> Result<(Option<Module>, Option<Module>)> {
    let size = [&drafts, &rest].into_iter().flatten().map(|code| code.wasm.len()).sum();
    let (drafts, rest) = pool(size)?.install(|| rayon::join(|| drafts.map(|code| draft(engine, &prepare(&code)?.0)).transpose(), || rest.map(|code| thorough(engine, &prepare(&code)?.0)).transpose()));
    Ok((drafts?, rest?))
}

/// Compiles all of a project, from the cache if there is one. `quietly`: while it runs already, which goes first where there are
/// fewer processors than threads. Also tells where its functions are now. `make` and all else is done on the threads for it.
pub fn compile_project(engine: &Engine, size: usize, quietly: bool, make: impl FnOnce() -> Result<Code> + Send) -> Result<(Module, Order)> {
    let pool = pool_builder(size).start_handler(move |_| if quietly { step_back() }).build()?;
    let (wasm, order) = pool.install(|| prepare(&make()?))?;
    if std::env::var_os("FASTWARP_PERF_MAP").is_some() {
        // The functions have other numbers here than in what the compiler made.
        let _ = std::fs::write(format!("/tmp/perf-{}.wasm", std::process::id()), &wasm);
    }
    match CODE_CACHE.get() {
        Some(dir) => compile_cached(pool, engine, &wasm, dir),
        None => compile_in(pool, engine, &wasm),
    }
    .map(|module| (module, order))
}

/// Lets other threads have most of the processor's time where both want it.
fn step_back() {
    // SAFETY: this only concerns the thread that calls it; on Linux "process" 0 is that thread.
    #[cfg(target_os = "linux")]
    unsafe {
        libc::setpriority(libc::PRIO_PROCESS, 0, 10);
    }
    // SAFETY: as above.
    #[cfg(target_os = "macos")]
    unsafe {
        libc::pthread_set_qos_class_self_np(libc::qos_class_t::QOS_CLASS_UTILITY, 0);
    }
}

/// Tells `perf` where a module's functions are, when FASTWARP_PERF_MAP is set: they have no symbols of their own.
pub fn perf_map(label: &str, module: &Module) {
    use std::fmt::Write;
    if std::env::var_os("FASTWARP_PERF_MAP").is_none() {
        return;
    }
    let (base, mut lines) = (module.text().as_ptr() as usize, String::new());
    for f in module.functions() {
        let _ = writeln!(lines, "{:x} {:x} {label}:{}", base + f.offset, f.len, f.name.unwrap_or_else(|| format!("f{}", f.index.as_u32())));
    }
    // The code itself too, for a disassembler: the process is gone when somebody looks at the samples.
    let _ = std::fs::write(format!("/tmp/perf-{}.{label}.{base:x}", std::process::id()), module.text());
    let path = format!("/tmp/perf-{}.map", std::process::id());
    let _ = std::fs::File::options().create(true).append(true).open(path).and_then(|mut file| std::io::Write::write_all(&mut file, lines.as_bytes()));
}

fn hash(f: &dyn Fn(&mut std::hash::DefaultHasher)) -> u64 {
    use std::hash::Hasher;
    let mut h = std::hash::DefaultHasher::new();
    f(&mut h);
    h.finish()
}

fn checksum(bytes: &[u8]) -> [u8; 8] { hash(&|h| std::hash::Hasher::write(h, bytes)).to_le_bytes() }

/// Where the machine code of a project is kept. The name also covers the version of wasmtime, its settings and the processor's
/// features.
fn cache_file(engine: &Engine, wasm: &[u8], dir: &Path) -> PathBuf {
    use std::hash::{Hash, Hasher};
    dir.join(format!("{:016x}.fwcode", hash(&|h| { engine.precompile_compatibility_hash().hash(h); h.write(wasm); })))
}

/// A file holds a checksum, the length of the wasm, the wasm and its machine code. The wasm is compared as a whole,
/// so two projects can never be mixed up; the checksum finds files cut short or damaged.
fn read_cache(engine: &Engine, wasm: &[u8], dir: &Path) -> Option<Module> {
    let path = cache_file(engine, wasm, dir);
    let file = std::fs::read(&path).ok()?;
    let (sum, rest) = file.split_first_chunk::<8>()?;
    let (len, body) = rest.split_first_chunk::<8>()?;
    let (stored, code) = body.split_at_checked(u64::from_le_bytes(*len) as usize)?;
    if checksum(rest) != *sum || stored != wasm {
        return None;
    }
    // SAFETY: `code` is what `compile_cached` got from `Module::serialize`, unchanged by the checksum. Whoever
    // can write to the user's cache directory on purpose can run code as that user anyway.
    let module = unsafe { Module::deserialize(engine, code) }.ok()?;
    // The time of last use, by which `evict` chooses.
    let _ = std::fs::File::options().append(true).open(&path).and_then(|f| f.set_modified(std::time::SystemTime::now()));
    Some(module)
}

/// As `compile`, but keeps the machine code in `dir` and takes it from there the next time.
fn compile_cached(pool: rayon::ThreadPool, engine: &Engine, wasm: &[u8], dir: &Path) -> Result<Module> {
    if let Some(module) = read_cache(engine, wasm, dir) {
        return Ok(module);
    }
    let path = cache_file(engine, wasm, dir);
    let module = compile_in(pool, engine, wasm)?;
    // A cache that cannot be written is no reason not to run.
    let write = || -> Result<()> {
        let code = module.serialize()?;
        let rest = [&(wasm.len() as u64).to_le_bytes()[..], wasm, &code].concat();
        std::fs::create_dir_all(dir)?;
        let part = path.with_extension(format!("{}.part", std::process::id()));
        std::fs::write(&part, [&checksum(&rest)[..], &rest].concat())?;
        // Other processes see the whole file or none.
        std::fs::rename(&part, &path)?;
        evict(dir)
    };
    let _ = write();
    Ok(module)
}

/// Keeps the files used last, 64 of them.
fn evict(dir: &Path) -> Result<()> {
    let mut files = Vec::new();
    for entry in std::fs::read_dir(dir)? {
        let path = entry?.path();
        if path.extension().is_some_and(|e| e == "fwcode") {
            files.push((path.metadata()?.modified()?, path));
        }
    }
    files.sort_by(|a, b| b.cmp(a));
    for (_, path) in files.iter().skip(64) {
        std::fs::remove_file(path)?;
    }
    Ok(())
}

static CODE_CACHE: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

/// From now on, keeps the machine code of projects in this directory. Off unless called.
pub fn set_code_cache(dir: PathBuf) { let _ = CODE_CACHE.set(dir); }

/// All of a project, if it is in the cache.
pub fn cached_project(engine: &Engine, size: usize, make: impl FnOnce() -> Result<Code> + Send) -> Result<Option<Module>> {
    let Some(dir) = CODE_CACHE.get() else { return Ok(None) };
    Ok(read_cache(engine, &pool(size)?.install(|| prepare(&make()?))?.0, dir))
}

/// Has the allocator return its free pages to the system; only glibc keeps enough of them to matter.
pub fn trim() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    {
        unsafe extern "C" {
            safe fn malloc_trim(pad: usize) -> i32;
        }
        malloc_trim(0);
    }
}

/// `trim` takes about a millisecond and stops other threads that allocate, so it waits until the project runs.
fn trim_later() {
    if cfg!(all(target_os = "linux", target_env = "gnu")) {
        std::thread::spawn(|| {
            std::thread::sleep(std::time::Duration::from_millis(100));
            trim();
            forget_own_code();
        });
    }
}

/// Most of this program is Cranelift, which has done its work once the project runs. Its pages stay in the file
/// cache; those that are needed again come back 16 at a time, in a microsecond or so.
fn forget_own_code() {
    #[cfg(target_os = "linux")]
    {
        // Every linker for Linux sets these around the headers, constants and code, none of which was written to.
        unsafe extern "C" {
            static __executable_start: u8;
            static etext: u8;
        }
        let page = crate::gc::page_size();
        let (from, to) = ((&raw const __executable_start) as usize, (&raw const etext) as usize / page * page);
        // SAFETY: a private mapping of the program's file; dropped pages are read again where they are touched.
        unsafe {
            libc::madvise(from as *mut _, to - from, libc::MADV_DONTNEED);
        }
    }
}

pub struct Modules {
    pub rt: Module,
    pub bwc: Module,
}

/// `rt.wasm` and `bwc.wasm`, ready to instantiate: those built into this binary, or those in `dir` if it is
/// given and holds other ones.
pub fn modules(engine: &Engine, dir: Option<&Path>) -> Result<Modules> {
    let load = |name: &str| -> Result<Module> {
        let embedded = embedded::get(name);
        let Some(dir) = dir else {
            let (wasm, code) = embedded.context("this build has no engine built in: give its directory with --engine")?;
            return Ok(match precompiled(engine, code) {
                Some(m) => m,
                None => compile(engine, &shorter(name, wasm)?)?,
            });
        };
        let path = dir.join(name);
        let wasm = std::fs::read(&path).with_context(|| path.display().to_string())?;
        if let Some((_, code)) = embedded.filter(|(w, _)| *w == wasm) {
            if let Some(m) = precompiled(engine, code) {
                return Ok(m);
            }
        }
        compile(engine, &shorter(name, &wasm)?)
    };
    Ok(Modules { rt: load("rt.wasm")?, bwc: load("bwc.wasm")? })
}

/// What is compiled of a module of the engine.
fn shorter<'a>(name: &str, wasm: &'a [u8]) -> Result<std::borrow::Cow<'a, [u8]>> { Ok(if name.starts_with("rt") { crate::inline::runtime(wasm)?.into() } else { wasm.into() }) }

/// `None` when this processor lacks something the code was compiled for.
fn precompiled(engine: &Engine, code: &'static [u8]) -> Option<Module> {
    // SAFETY: wasmtime asks that the bytes are the unchanged output of `Engine::precompile_module`, because it
    // runs the code in them unseen. They are: `precompile` below wrote them, the build put them into this
    // executable's read-only pages, and whoever could change those could change any other code of the program.
    // Wasmtime itself checks its version, the settings and the processor's features, and errs on a mismatch.
    #[cfg(in_place)]
    let module = unsafe {
        // Used in place, which adds that the bytes live and stay unchanged as long as the module: they are
        // 'static, and the pages are never made writable.
        Module::deserialize_raw(engine, std::ptr::NonNull::from(code))
    };
    #[cfg(not(in_place))]
    let module = unsafe { Module::deserialize(engine, code) };
    module.ok()
}

/// Gives back the pages of the project compiler's code, once no module uses them.
pub fn release_compiler() {
    // SAFETY: the pages are a private mapping of the executable that was never written to; touched again, they
    // are read from the file cache again.
    #[cfg(all(in_place, target_os = "linux"))]
    unsafe {
        let code = embedded::code::bwc();
        let _ = rustix::mm::madvise(code.as_ptr().cast_mut().cast(), code.len(), rustix::mm::Advice::LinuxDontNeed);
    }
}

/// Compiles the modules in `dir` for this binary's target and writes what build.rs looks for.
/// The wasm is written next to the code so that the two that get embedded always belong together.
pub fn precompile(dir: &Path, out: Option<&Path>) -> Result<PathBuf> {
    let out = out.map_or_else(|| dir.join("native").join(TARGET), Path::to_path_buf);
    let mut config = config();
    // A named target turns off the detection of this machine's features: the code has to run on others too.
    config.target(TARGET)?;
    for flag in ISA_FLAGS {
        // SAFETY: the engine that loads the code checks each of these against the processor it runs on.
        unsafe { config.cranelift_flag_enable(flag) };
    }
    let engine = Engine::new(&config)?;
    std::fs::create_dir_all(&out)?;
    for name in ["rt", "bwc"] {
        let wasm = std::fs::read(dir.join(name).with_extension("wasm")).with_context(|| format!("{name}.wasm"))?;
        std::fs::write(out.join(name).with_extension("cwasm"), engine.precompile_module(&shorter(name, &wasm)?)?)?;
        std::fs::write(out.join(name).with_extension("wasm"), wasm)?;
    }
    Ok(out)
}

/// Resident memory of this process in MB, now and at its peak; `None` where the system does not tell.
pub fn rss_mb() -> (Option<f64>, Option<f64>) {
    #[cfg(target_os = "macos")]
    {
        // SAFETY: a plain question; bytes here, unlike on Linux.
        let mut usage: libc::rusage = unsafe { std::mem::zeroed() };
        let known = unsafe { libc::getrusage(libc::RUSAGE_SELF, &mut usage) } == 0;
        return (None, known.then(|| usage.ru_maxrss as f64 / (1 << 20) as f64));
    }
    #[cfg(not(target_os = "macos"))]
    rss_from_proc()
}

#[cfg(not(target_os = "macos"))]
fn rss_from_proc() -> (Option<f64>, Option<f64>) {
    let status = std::fs::read_to_string("/proc/self/status").unwrap_or_default();
    let field = |name: &str| status.lines().find_map(|l| l.strip_prefix(name)?.trim().strip_suffix(" kB")?.parse::<f64>().ok()).map(|kb| kb / 1024.0);
    (field("VmRSS:"), field("VmHWM:"))
}

#[cfg(not(precompiled))]
mod embedded {
    pub fn get(_name: &str) -> Option<(&'static [u8], &'static [u8])> { None }
}

#[cfg(precompiled)]
mod embedded {
    macro_rules! dir { ($f:literal) => { concat!(env!("FASTWARP_PRECOMPILED_DIR"), "/", $f) }; }

    /// As a power of two, the largest that Linux has on the processor.
    #[cfg(all(in_place, target_os = "linux", target_arch = "x86_64"))]
    macro_rules! page { () => { "12" }; }
    #[cfg(all(in_place, target_os = "linux", not(target_arch = "x86_64")))]
    macro_rules! page { () => { "16" }; }

    /// The wasm and its machine code.
    pub fn get(name: &str) -> Option<(&'static [u8], &'static [u8])> {
        Some(match name {
            "rt.wasm" => (include_bytes!(dir!("rt.wasm")), code::rt()),
            "bwc.wasm" => (include_bytes!(dir!("bwc.wasm")), code::bwc()),
            _ => return None,
        })
    }

    /// On Linux and macOS the code lies page-aligned in a section that the loader maps readable and executable, so it
    /// runs where it is: no copy, and only pages that are used take memory, shared with the file cache.
    #[cfg(in_place)]
    pub mod code {
        // Pages of 16 KiB. To the linker all of it is one piece, whose parts stay where they are.
        #[cfg(target_os = "macos")]
        std::arch::global_asm!(
            concat!("/* ", env!("FASTWARP_PRECOMPILED_HASH"), " */"),
            ".section __TEXT,__fastwarp,regular",
            ".alt_entry _fastwarp_rt_start",
            ".alt_entry _fastwarp_rt_end",
            ".alt_entry _fastwarp_bwc_start",
            ".alt_entry _fastwarp_bwc_end",
            ".alt_entry _fastwarp_code_end",
            // Other parts of the crate name them too.
            ".private_extern _fastwarp_code_start",
            ".private_extern _fastwarp_rt_start",
            ".private_extern _fastwarp_rt_end",
            ".private_extern _fastwarp_bwc_start",
            ".private_extern _fastwarp_bwc_end",
            ".private_extern _fastwarp_code_end",
            ".p2align 14",
            "_fastwarp_code_start:",
            "_fastwarp_rt_start:",
            concat!(".incbin \"", dir!("rt.cwasm"), "\""),
            "_fastwarp_rt_end:",
            ".p2align 14",
            "_fastwarp_bwc_start:",
            concat!(".incbin \"", dir!("bwc.cwasm"), "\""),
            "_fastwarp_bwc_end:",
            ".p2align 14",
            "_fastwarp_code_end:",
            ".byte 0",
            ".section __TEXT,__text,regular,pure_instructions",
        );
        #[cfg(target_os = "linux")]
        std::arch::global_asm!(
            concat!("/* ", env!("FASTWARP_PRECOMPILED_HASH"), " */"),
            ".pushsection .fastwarp_code,\"ax\",@progbits",
            concat!(".p2align ", page!()),
            "fastwarp_code_start:",
            "fastwarp_rt_start:",
            concat!(".incbin \"", dir!("rt.cwasm"), "\""),
            "fastwarp_rt_end:",
            concat!(".p2align ", page!()),
            "fastwarp_bwc_start:",
            concat!(".incbin \"", dir!("bwc.cwasm"), "\""),
            "fastwarp_bwc_end:",
            concat!(".p2align ", page!()),
            "fastwarp_code_end:",
            ".popsection",
        );
        unsafe extern "C" {
            static fastwarp_code_start: u8;
            static fastwarp_code_end: u8;
            static fastwarp_rt_start: u8;
            static fastwarp_rt_end: u8;
            static fastwarp_bwc_start: u8;
            static fastwarp_bwc_end: u8;
        }
        macro_rules! range { ($a:ident, $b:ident) => {{
            let (a, b) = (&raw const $a, &raw const $b);
            // SAFETY: both labels bound the same bytes of the section above, which nothing writes to.
            unsafe { std::slice::from_raw_parts(a, b as usize - a as usize) }
        }}; }
        pub fn all() -> &'static [u8] { range!(fastwarp_code_start, fastwarp_code_end) }
        pub fn rt() -> &'static [u8] { range!(fastwarp_rt_start, fastwarp_rt_end) }
        pub fn bwc() -> &'static [u8] { range!(fastwarp_bwc_start, fastwarp_bwc_end) }
    }

    #[cfg(not(in_place))]
    pub mod code {
        pub fn rt() -> &'static [u8] { include_bytes!(dir!("rt.cwasm")) }
        pub fn bwc() -> &'static [u8] { include_bytes!(dir!("bwc.cwasm")) }
    }
}

#[cfg(in_place)]
mod in_place {
    use super::embedded::code;
    use rustix::mm::{MprotectFlags, mprotect};
    use wasmtime::CustomCodeMemory;
    use wasmtime_internal_jit_icache_coherence::{clear_cache, pipeline_flush_mt};

    /// Makes code executable as wasmtime does, except for the embedded code, which already is.
    pub struct Code;

    fn embedded(ptr: *const u8) -> bool { code::all().as_ptr_range().contains(&ptr) }

    impl CustomCodeMemory for Code {
        fn required_alignment(&self) -> usize { crate::gc::page_size() }
        fn publish_executable(&self, ptr: *const u8, len: usize) -> wasmtime::Result<()> {
            if !embedded(ptr) {
                // SAFETY: wasmtime passes the text of a module in a mapping it owns. Processors but x86 have to be
                // told that code was written there; both calls do nothing on that one.
                unsafe {
                    clear_cache(ptr.cast(), len)?;
                    mprotect(ptr.cast_mut().cast(), len, MprotectFlags::READ | MprotectFlags::EXEC)?;
                }
                pipeline_flush_mt()?;
            }
            Ok(())
        }
        fn unpublish_executable(&self, ptr: *const u8, len: usize) -> wasmtime::Result<()> {
            if !embedded(ptr) {
                // SAFETY: as above; wasmtime no longer runs this code.
                unsafe { mprotect(ptr.cast_mut().cast(), len, MprotectFlags::READ | MprotectFlags::WRITE)? };
            }
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use wasm_encoder::{BlockType, BranchHint, BranchHints, CodeSection, ExportKind, ExportSection, Function, FunctionSection, InstructionSink, MemArg, MemArgTarget, MemorySection, MemoryType, Module, TypeSection, ValType};

    const LOCALS: u32 = 8;
    /// The local that ends every loop at some time.
    const LEFT: u32 = LOCALS;
    /// Where a loop around a `br_table` goes on: an i32.
    const NEXT: u32 = LOCALS + 1;
    /// A place in a list: an i32.
    const PLACE: u32 = LOCALS + 2;
    const ITEM: MemArg = MemArg { offset: 0, align: 3, target: MemArgTarget::Memory(0), ordering: None };

    struct Maker {
        random: u64,
        code: Function,
        hints: Vec<BranchHint>,
        /// What can be left by a jump: how many blocks and loops are around.
        around: u32,
        size: u32,
    }

    impl Maker {
        fn below(&mut self, end: u32) -> u32 {
            self.random = self.random.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            (self.random >> 33) as u32 % end
        }

        fn put(&mut self) -> InstructionSink<'_> { self.code.instructions() }

        fn value(&mut self, depth: u32) {
            let (local, number) = (self.below(LOCALS), self.below(40) as i64);
            match self.below(if depth == 0 { 3 } else { 10 }) {
                0 | 1 => _ = self.put().local_get(local),
                2 => _ = self.put().i64_const(number),
                3 => {
                    self.value(depth - 1);
                    self.put().i64_const(31).i64_and().i32_wrap_i64().i32_const(3).i32_shl().i64_load(ITEM);
                }
                // From a list, 0 behind its end.
                9 => {
                    self.place(depth - 1);
                    self.put().if_(BlockType::Result(ValType::I64));
                    self.item();
                    self.put().i64_load(ITEM).else_().i64_const(0).end();
                }
                // Divided by a constant.
                4 => {
                    let by = [2, 3, 7, 10, 641, 7919, 100_000, 0x7FFF_FFFF, 0x8000_0001, u32::MAX][self.below(10) as usize];
                    self.value(depth - 1);
                    let rest = self.below(2) == 0;
                    let code = &mut self.put();
                    code.i32_wrap_i64().i32_const(by as i32);
                    if rest { code.i32_rem_u() } else { code.i32_div_u() }.i64_extend_i32_u();
                }
                kind => {
                    self.value(depth - 1);
                    self.value(depth - 1);
                    match kind {
                        5 | 6 => self.put().i64_add(),
                        7 => self.put().i64_sub(),
                        _ => self.put().i64_mul(),
                    };
                }
            }
        }

        /// Whether a place counted from 1 is within a list. With the signed comparison, place 0 is as well.
        fn place(&mut self, depth: u32) {
            self.value(depth);
            let (within, end, signed) = (self.below(2) == 0, [5, 16, 8000, 0x4000_0000][self.below(4) as usize], self.below(4) == 0);
            let code = &mut self.put();
            code.i64_const(if within { 15 } else { 0x1000_000F }).i64_and().i32_wrap_i64().i32_const(1).i32_sub().local_tee(PLACE).i32_const(if within { end } else { end.min(16) });
            if signed { code.i32_lt_s() } else { code.i32_lt_u() };
        }

        /// The address of what `place` has found.
        fn item(&mut self) { self.put().local_get(PLACE).i32_const(3).i32_shl().i32_const(128).i32_add(); }

        fn condition(&mut self) {
            self.value(1);
            self.value(1);
            match self.below(3) {
                0 => self.put().i64_lt_s(),
                1 => self.put().i64_ne(),
                _ => self.put().i64_eq(),
            };
            let hint = self.below(4);
            if hint < 2 {
                self.hints.push(BranchHint { branch_func_offset: self.code.byte_len() as u32, branch_hint_value: hint });
            }
        }

        fn some(&mut self, depth: u32) {
            for _ in 0..1 + self.below(4) {
                self.one(depth);
            }
        }

        fn one(&mut self, depth: u32) {
            self.size += 1;
            let kind = if depth == 0 || self.size > 120 { self.below(5) } else { self.below(13) };
            match kind {
                0 | 1 => {
                    self.value(2);
                    let local = self.below(LOCALS);
                    self.put().local_set(local);
                }
                2 => {
                    self.value(1);
                    self.put().i64_const(31).i64_and().i32_wrap_i64().i32_const(3).i32_shl();
                    self.value(1);
                    self.put().i64_store(ITEM);
                }
                3 => {
                    self.condition();
                    let to = self.below(self.around);
                    self.put().br_if(to);
                }
                4 => {
                    self.place(1);
                    self.put().if_(BlockType::Empty);
                    self.item();
                    self.value(0);
                    self.put().i64_store(ITEM).end();
                }
                5..=8 => {
                    self.condition();
                    self.put().if_(BlockType::Empty);
                    self.around += 1;
                    self.some(depth - 1);
                    if self.below(2) == 0 {
                        self.put().else_();
                        self.some(depth - 1);
                    }
                    self.around -= 1;
                    self.put().end();
                }
                9 => self.machine(depth),
                _ => {
                    self.put().block(BlockType::Empty).loop_(BlockType::Empty);
                    self.around += 2;
                    let all = self.around;
                    self.put().local_get(LEFT).i64_const(1).i64_sub().local_tee(LEFT).i64_eqz().br_if(all - 1);
                    self.some(depth - 1);
                    self.condition();
                    self.put().br_if(0);
                    self.around -= 2;
                    self.put().end().end();
                }
            }
        }
    }

    impl Maker {
        /// What the compiler makes of a script that can stop in the middle: parts that go on with each other by number.
        fn machine(&mut self, depth: u32) {
            const PARTS: u32 = 4;
            let first = self.below(PARTS) as i32;
            self.put().i32_const(first).local_set(NEXT).block(BlockType::Empty).loop_(BlockType::Empty);
            self.around += 2;
            let all = self.around;
            self.put().local_get(LEFT).i64_const(1).i64_sub().local_tee(LEFT).i64_eqz().br_if(all - 1);
            for _ in 0..PARTS {
                self.put().block(BlockType::Empty);
            }
            self.put().local_get(NEXT).br_table(0..PARTS, PARTS + 1);
            for left in (0..PARTS).rev() {
                self.put().end();
                self.around += left;
                self.some(depth - 1);
                if self.below(4) > 0 {
                    let (one, other) = (self.below(PARTS + 1) as i32, self.below(PARTS + 1) as i32);
                    self.condition();
                    self.put().if_(BlockType::Empty).i32_const(one).local_set(NEXT).br(left + 1).end();
                    if self.below(2) == 0 {
                        self.put().i32_const(other).local_set(NEXT).br(left);
                    }
                }
                self.around -= left;
            }
            self.around -= 2;
            self.put().end().end();
        }
    }

    /// A function of random loops, arms and jumps, some of them marked as cold.
    fn random_loops(seed: u64) -> Vec<u8> {
        let mut maker = Maker { random: seed, code: Function::new([(LOCALS + 1 - 2, ValType::I64), (2, ValType::I32)]), hints: Vec::new(), around: 1, size: 0 };
        maker.put().i64_const(3000).local_set(LEFT).block(BlockType::Empty);
        for _ in 0..3 {
            maker.some(4);
        }
        maker.put().end().local_get(0);
        for i in 1..=LEFT {
            maker.put().i64_const(31).i64_mul().local_get(i).i64_add();
        }
        for i in 0..32 {
            maker.put().i64_const(31).i64_mul().i32_const(i * 8).i64_load(ITEM).i64_add();
        }
        maker.put().end();
        let (mut types, mut functions, mut memories, mut exports, mut hints, mut code) = (TypeSection::new(), FunctionSection::new(), MemorySection::new(), ExportSection::new(), BranchHints::new(), CodeSection::new());
        types.ty().function([ValType::I64; 2], [ValType::I64]);
        functions.function(0);
        memories.memory(MemoryType { minimum: 1, maximum: None, memory64: false, shared: false, page_size_log2: None });
        exports.export("f", ExportKind::Func, 0);
        hints.function_hints(0, maker.hints);
        code.function(&maker.code);
        let mut module = Module::new();
        module.section(&types).section(&functions).section(&memories).section(&exports).section(&hints).section(&code);
        module.finish()
    }

    /// Loops whose cold arms get their own copy of the rest, and those around a `br_table` (superblock.rs in
    /// cranelift-codegen), come to the same, and so do divisions by constants and list positions.
    #[test]
    fn optimized_loops_come_to_the_same() {
        let of = |level| {
            let mut config = super::config();
            config.cranelift_opt_level(level).cranelift_debug_verifier(true);
            wasmtime::Engine::new(&config).unwrap()
        };
        let (plain, fast) = (of(wasmtime::OptLevel::None), of(wasmtime::OptLevel::Speed));
        let seeds = std::env::var("SEEDS").ok().and_then(|n| n.parse().ok()).unwrap_or(300);
        for seed in 0..seeds {
            let wasm = random_loops(seed);
            let run = |engine: &wasmtime::Engine| {
                let module = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| wasmtime::Module::new(engine, &wasm))).unwrap_or_else(|_| panic!("seed {seed} is not compiled"));
                let mut store = wasmtime::Store::new(engine, ());
                let instance = wasmtime::Instance::new(&mut store, &module.unwrap(), &[]).unwrap();
                let function = instance.get_typed_func::<(i64, i64), i64>(&mut store, "f").unwrap();
                [(0, 0), (1, 7), (-5, 12)].map(|args| function.call(&mut store, args).unwrap())
            };
            assert_eq!(run(&plain), run(&fast), "seed {seed}");
        }
    }
}
