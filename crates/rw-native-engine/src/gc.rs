//! Takes back the memory of dead texts while a script is still running.
//!
//! `rt.wasm` collects garbage between frames only, because it cannot see which texts the machine code that
//! is running holds in registers and on the stack. A script that joins texts in a loop without a screen
//! refresh can make hundreds of megabytes of them within one frame. The host can look at that stack: when the
//! runtime asks for more memory (wasmtime lets the host decide about that) and enough texts were made since
//! the last time, this marks everything in use and hands the runtime back the chunks that hold nothing else.
//!
//! Words on the stack are taken for addresses if they could be one. What they lead to never moves: a wrong
//! guess only keeps too much, the whole chunk at first and the second time only what it leads to. Variables
//! and lists are read exactly, so the few texts that only they lead to in a chunk full of garbage move
//! together (this is Bartlett's "mostly copying" collection).
//! What this relies on is the layout in `engine/rt/rt.blood`, which `attach` checks against the live runtime:
//! where it differs, the collector stays off and all is as before.
//!
//! `FASTWARP_GC=stress` collects every few hundred bytes and looks whether variables and lists lead to nothing that
//! was thrown away: a text that is missed then shows in the smallest project. (`Gc::ladder` says how.)

use crate::host::Host;
use anyhow::Result;
use std::collections::{HashMap, HashSet};
use std::time::Instant;
use wasmtime::{Instance, ResourceLimiter, Store};

pub use rt::LIST_ROOTS;

/// Fixed addresses and offsets in `rt.blood`.
mod rt {
    /// Its stack grows down to scratch space that never holds an address while memory is asked for.
    pub const STACK: (u32, u32) = (8192, 1 << 20);
    pub const CTRL: u32 = 1024;
    pub const MAGIC: u32 = 0x51AC_1234;
    pub const STR_SPACE: u32 = CTRL + 12;
    pub const STR_BUMP: u32 = CTRL + 16;
    pub const ROOTS: u32 = CTRL + 60;
    pub const LIST_ROOTS: u32 = CTRL + 64;
    pub const CHUNKS: u32 = CTRL + 72;
    pub const FREE_CHUNKS: u32 = CTRL + 76;
    pub const STR_END: u32 = CTRL + 80;
    pub const PAGES: u32 = CTRL + 84;
    pub const ONES: u32 = CTRL + 88;
    pub const COLORS: u32 = CTRL + 92;
    /// How long the chunks are that it asks for. Texts of more than a quarter get one of their own.
    pub const CHUNK_SIZE: u32 = CTRL + 172;
    pub const ALLOCATED: u32 = CTRL + 96;
    pub const THRESHOLD: u32 = CTRL + 104;
    pub const SPELLED: u32 = CTRL + 120;
    pub const JOINS: u32 = CTRL + 124;
    pub const NAMED: u32 = CTRL + 128;
    pub const LOOK: u32 = CTRL + 132;
    /// The text that only the variable now being appended to holds, or 0.
    pub const OWN: u32 = CTRL + 140;
    /// Whether the words before this hold the last letter that was asked for, with its text by address.
    pub const LETTER_KNOWN: u32 = CTRL + 168;
    /// The last long text that was joined, and the last one joined many times, by the addresses of the parts.
    pub const LAST_JOIN: u32 = CTRL + 184;
    pub const LAST_RUN: u32 = CTRL + 224;
    /// Tables by the address of a text, which a collection empties, and their sizes.
    pub const CACHES: [(u32, u32); 3] = [(SPELLED, 131_072), (JOINS, 65536), (NAMED, 16384)];
    /// In the header of a block from `rt_alloc` that is in use, 12 bytes before what it holds.
    pub const BLOCK: u32 = 0x5AC3_0001;
    /// Flag of a text whose units are in a shared buffer: at +16 where they start, at +20 the buffer.
    pub const VIEW: u32 = 0x100;
    /// What else such a text can have set: what it is known to be as a number, and "undefined".
    pub const VIEW_FLAGS: u32 = 0x40FF;
    /// At +4 of an object that moved, whose new address is at +0.
    pub const FORWARD: u32 = u32::MAX;
    pub const TAG_STR: u64 = 0xFFFA_0000_0000_0000;
    pub const ALL_NUMBERS: u32 = 1;
}

const PAGE: usize = 1 << 16;
/// How long the runtime takes its chunks to be under stress. They have a page of 64 KiB each all the same.
const SMALL: u32 = 128;

/// `FASTWARP_GC=stress`.
pub fn stress() -> bool {
    static STRESS: std::sync::LazyLock<bool> = std::sync::LazyLock::new(|| std::env::var_os("FASTWARP_GC").is_some_and(|v| v == "stress"));
    *STRESS
}

/// The runtime's memory while no code that uses it runs.
#[derive(Clone, Copy)]
struct Raw {
    base: *mut u8,
    len: usize,
}

impl Raw {
    #[inline]
    fn u32(self, p: u32) -> u32 {
        // SAFETY: inside the memory, which outlives this; wasm has no alignment to keep.
        if p as usize + 4 <= self.len { unsafe { self.base.add(p as usize).cast::<u32>().read_unaligned() } } else { 0 }
    }
    #[inline]
    fn u64(self, p: u32) -> u64 {
        // SAFETY: as above.
        if p as usize + 8 <= self.len { unsafe { self.base.add(p as usize).cast::<u64>().read_unaligned() } } else { 0 }
    }
    fn set(self, p: u32, v: u32) {
        if p as usize + 4 <= self.len {
            // SAFETY: as above, and nothing else looks at the memory meanwhile.
            unsafe { self.base.add(p as usize).cast::<u32>().write_unaligned(v) }
        }
    }
    fn set_u64(self, p: u32, v: u64) {
        self.set(p, v as u32);
        self.set(p + 4, (v >> 32) as u32);
    }
    fn mark_page(self, p: u32, space: u8) {
        let at = self.u32(rt::PAGES) as usize + (p >> 16) as usize;
        if at < self.len {
            // SAFETY: as above.
            unsafe { self.base.add(at).write(space) }
        }
    }
    /// How much memory a chunk has, whatever it says of itself.
    fn chunk_size(self, c: u32) -> u32 { self.u32(c + 4).max(PAGE as u32) }
    fn zero(self, p: u32, bytes: u32) {
        if p as usize + bytes as usize <= self.len {
            // SAFETY: as above.
            unsafe { self.base.add(p as usize).write_bytes(0, bytes as usize) }
        }
    }
    /// Gives whole pages inside the range back to the system. They read as zero afterwards.
    fn give_back(self, from: u32, to: u32) {
        #[cfg(unix)]
        {
            let page = page_size();
            let (a, b) = ((from as usize).next_multiple_of(page), to as usize / page * page);
            if a < b && b <= self.len {
                // SAFETY: private anonymous pages of the runtime's memory that hold nothing in use.
                #[cfg(target_os = "linux")]
                unsafe {
                    libc::madvise(self.base.add(a).cast(), b - a, libc::MADV_DONTNEED);
                }
                // SAFETY: as above. Elsewhere MADV_DONTNEED promises nothing, a new mapping does (as in wasmtime).
                #[cfg(not(target_os = "linux"))]
                unsafe {
                    libc::mmap(self.base.add(a).cast(), b - a, libc::PROT_READ | libc::PROT_WRITE, libc::MAP_FIXED | libc::MAP_PRIVATE | libc::MAP_ANON, -1, 0);
                }
            }
        }
        #[cfg(windows)]
        {
            let (a, b) = ((from as usize).next_multiple_of(4096), to as usize / 4096 * 4096);
            if a < b && b <= self.len {
                // SAFETY: as above. What is committed anew reads as zero.
                unsafe {
                    let at = self.base.add(a).cast();
                    // Fails where the range spans several allocations, and changes nothing then.
                    if windows::VirtualFree(at, b - a, windows::MEM_DECOMMIT) != 0 {
                        let again = windows::VirtualAlloc(at, b - a, windows::MEM_COMMIT, windows::PAGE_READWRITE);
                        assert!(!again.is_null(), "out of memory");
                    }
                }
            }
        }
        #[cfg(not(any(unix, windows)))]
        let _ = (from, to);
    }
}

#[cfg(windows)]
mod windows {
    use std::ffi::c_void;
    pub const MEM_COMMIT: u32 = 0x1000;
    pub const MEM_DECOMMIT: u32 = 0x4000;
    pub const PAGE_READWRITE: u32 = 4;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        pub fn VirtualAlloc(address: *mut c_void, size: usize, kind: u32, protect: u32) -> *mut c_void;
        pub fn VirtualFree(address: *mut c_void, size: usize, kind: u32) -> i32;
        pub safe fn GetCurrentThreadStackLimits(low: &mut usize, high: &mut usize);
    }
}

#[cfg(unix)]
pub(crate) fn page_size() -> usize {
    static SIZE: std::sync::OnceLock<usize> = std::sync::OnceLock::new();
    // SAFETY: a plain question.
    *SIZE.get_or_init(|| unsafe { libc::sysconf(libc::_SC_PAGESIZE) }.max(4096) as usize)
}

/// Where the stack of this thread starts (its highest address); `None` where nobody has looked that up yet, or
/// when this runs on some other stack.
fn stack_top() -> Option<usize> {
    thread_local!(static STACK: Option<(usize, usize)> = find_stack());
    let local = 0u8;
    let here = std::hint::black_box(&raw const local) as usize;
    STACK.with(|stack| *stack).filter(|(low, high)| (*low..*high).contains(&here)).map(|(_, high)| high)
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn find_stack() -> Option<(usize, usize)> {
    // SAFETY: the attributes are written before they are read, and released.
    unsafe {
        let mut attr = std::mem::MaybeUninit::<libc::pthread_attr_t>::uninit();
        if libc::pthread_getattr_np(libc::pthread_self(), attr.as_mut_ptr()) != 0 {
            return None;
        }
        let (mut low, mut size) = (std::ptr::null_mut(), 0);
        let found = libc::pthread_attr_getstack(attr.as_ptr(), &mut low, &mut size) == 0;
        libc::pthread_attr_destroy(attr.as_mut_ptr());
        found.then(|| (low as usize, low as usize + size))
    }
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
fn find_stack() -> Option<(usize, usize)> {
    // SAFETY: plain questions.
    let (high, size) = unsafe { (libc::pthread_get_stackaddr_np(libc::pthread_self()) as usize, libc::pthread_get_stacksize_np(libc::pthread_self())) };
    Some((high - size, high))
}

#[cfg(windows)]
fn find_stack() -> Option<(usize, usize)> {
    let (mut low, mut high) = (0, 0);
    windows::GetCurrentThreadStackLimits(&mut low, &mut high);
    (high != 0).then_some((low, high))
}

#[cfg(not(any(target_os = "linux", target_os = "android", target_os = "macos", target_os = "ios", windows)))]
fn find_stack() -> Option<(usize, usize)> { None }

/// The registers that a function has to keep for its caller. Compiled code saves all others itself before it calls
/// anything.
#[inline(always)]
fn registers() -> [u64; 20] {
    let mut saved = [0u64; 20];
    #[cfg(target_arch = "x86_64")]
    // SAFETY: only stores registers into the array.
    unsafe {
        std::arch::asm!("mov [{0}], rbx", "mov [{0} + 8], rbp", "mov [{0} + 16], r12", "mov [{0} + 24], r13", "mov [{0} + 32], r14", "mov [{0} + 40], r15", "mov [{0} + 48], rsi", "mov [{0} + 56], rdi",
            in(reg) saved.as_mut_ptr(), options(nostack, preserves_flags));
    }
    #[cfg(target_arch = "aarch64")]
    // SAFETY: only stores registers into the array.
    unsafe {
        std::arch::asm!("stp x19, x20, [{0}]", "stp x21, x22, [{0}, #16]", "stp x23, x24, [{0}, #32]", "stp x25, x26, [{0}, #48]", "stp x27, x28, [{0}, #64]", "str x29, [{0}, #80]",
            // Numbers and texts alike may be kept as numbers.
            "stp d8, d9, [{0}, #96]", "stp d10, d11, [{0}, #112]", "stp d12, d13, [{0}, #128]", "stp d14, d15, [{0}, #144]",
            in(reg) saved.as_mut_ptr(), options(nostack, preserves_flags));
    }
    saved
}

/// Calls `f` with every word of this thread's stack from `from`, which lies on it, to `top`.
fn stack_words(from: *const u64, top: usize, f: &mut dyn FnMut(u64)) {
    let mut p = from;
    while (p as usize) < top {
        // SAFETY: between here and the start of this thread's stack everything is mapped. The words may be
        // anything; they are only compared.
        f(unsafe { p.read_volatile() });
        p = p.wrapping_add(1);
    }
}

/// Zeroes the stack that calls from here have used, so that the next collection does not take what they left
/// there for texts in use.
#[inline(never)]
fn wipe_stack() {
    let mut used = std::mem::MaybeUninit::<[u64; 4096]>::uninit();
    // SAFETY: the array is this function's own.
    unsafe { std::hint::black_box(&mut used).as_mut_ptr().write_bytes(0, 1) };
    std::hint::black_box(&used);
}

/// A piece of memory that the runtime fills with texts from front to back.
struct Chunk {
    addr: u32,
    size: u32,
    /// What may be addresses leads here.
    hits: Vec<u32>,
    /// It stays whatever `live` says.
    pinned: bool,
    /// Bytes of the texts that variables and lists lead to.
    live: u32,
    /// Where those start, one bit for 16 bytes. Empty before the first.
    starts: Vec<u64>,
}

/// Pieces of a chunk that hold something, in order. All else in it was given back.
type Ranges = Vec<(u32, u32)>;

#[derive(Default)]
struct Marks {
    /// By page of 64 KiB: the chunk it belongs to, counted from 1.
    page: Vec<u16>,
    chunks: Vec<Chunk>,
    /// Blocks of `rt_alloc` that are read exactly or need not be read, in order.
    known: Vec<u32>,
    /// Which of the marked objects are views.
    views: Vec<u32>,
    /// Other blocks that something leads to: frames of custom blocks that have not waited yet.
    found: HashSet<u32>,
    todo: Vec<u32>,
    scanned: u64,
}

impl Marks {
    #[inline]
    fn chunk_at(&self, p: u32) -> Option<usize> { self.page.get(p as usize >> 16).and_then(|n| (*n as usize).checked_sub(1)) }

    /// Something that may be an address: into a text, a buffer, or a frame.
    #[inline]
    fn maybe(&mut self, m: Raw, p: u32) {
        if (p as usize) < PAGE || p as usize >= m.len {
            return;
        }
        if let Some(i) = self.chunk_at(p) {
            // The first text starts behind the header, whose address many things have reason to know.
            if p == self.chunks[i].addr {
                return;
            }
            self.chunks[i].hits.push(p);
            // If it is a view, or lies in one, its buffer stays too.
            for view in [p & !15, (p & !15) - 16] {
                let (data, buffer) = (m.u32(view + 16), m.u32(view + 20));
                // Not so if it is the middle of a text whose letters look like that.
                if m.u32(view + 4) & rt::VIEW != 0
                    && looks_shared(data, buffer)
                    && (data - buffer - 16) as u64 <= m.u32(buffer) as u64 * 2
                    && let Some(i) = self.chunk_at(buffer)
                {
                    self.chunks[i].hits.push(buffer);
                }
            }
        } else if p & 15 == 0 && m.u32(p - 12) == rt::BLOCK && self.known.binary_search(&p).is_err() && self.found.insert(p) {
            self.todo.push(p);
        }
    }

    fn maybe_range(&mut self, m: Raw, from: u32, to: u32) {
        self.scanned += to.saturating_sub(from) as u64;
        for block in (from..to).step_by(128) {
            // Most of the runtime's stack was never used.
            if (0..16).fold(0, |any, i| any | m.u64(block + i * 8)) != 0 {
                for p in (block..to.min(block + 128)).step_by(4) {
                    self.maybe(m, m.u32(p));
                }
            }
        }
    }

    /// Blocks that only the stack or other frames lead to, and those that they lead to.
    fn follow(&mut self, m: Raw) {
        while let Some(p) = self.todo.pop() {
            self.maybe_range(m, p, p + block_size(m.u32(p - 16)) - 16);
        }
    }

    /// A value in a variable or list.
    #[inline]
    fn value(&mut self, m: Raw, v: u64) {
        if v >= rt::TAG_STR {
            self.object(m, v as u32, false);
        }
    }

    fn object(&mut self, m: Raw, p: u32, buffer: bool) {
        let Some(i) = self.chunk_at(p) else { return };
        let c = &mut self.chunks[i];
        let at = (p - c.addr) as usize / 16;
        if c.starts.is_empty() {
            c.starts = vec![0; c.size as usize / 1024];
        }
        if c.starts[at / 64] >> (at % 64) & 1 != 0 {
            return;
        }
        c.starts[at / 64] |= 1 << (at % 64);
        let view = !buffer && m.u32(p + 4) & rt::VIEW != 0;
        c.live += if view { 32 } else { extent(m, p) };
        if view {
            self.views.push(p);
            self.object(m, m.u32(p + 20), true);
        }
    }
}

/// How many bytes an object has that is no view. Texts have their length at +0, buffers what fits in and at +4
/// what is used; both begin 16 bytes in.
fn extent(m: Raw, p: u32) -> u32 { ((16 + m.u32(p) as u64 * 2).max(32).next_multiple_of(16)).min(1 << 31) as u32 }

/// Whether a text at `data` could lie in a buffer at `buffer`.
fn looks_shared(data: u32, buffer: u32) -> bool { buffer & 15 == 0 && data & 1 == 0 && buffer as u64 + 16 <= data as u64 }

/// Whether something of which only the place is known is a view. The buffer of a dead one may be long gone.
/// `None` where that cannot be told: a text that grew at its front starts anywhere in its buffer, and the letters
/// in a buffer can look like that.
fn is_view(m: Raw, p: u32) -> Option<bool> {
    let (data, buffer) = (m.u32(p + 16), m.u32(p + 20));
    match m.u32(p + 4) & !rt::VIEW_FLAGS == rt::VIEW && looks_shared(data, buffer) {
        true => (data == buffer + 16).then_some(true),
        false => Some(false),
    }
}

/// Four sizes for each power of two, as `block_alloc` numbers them.
fn block_size(class: u32) -> u32 {
    if class == 0 || class > 108 {
        return 32;
    }
    let base = 32u64 << ((class - 1) / 4);
    (base + ((class - 1) % 4 + 1) as u64 * (base / 4)).next_multiple_of(16) as u32
}

#[derive(Default)]
pub struct Gc {
    /// Address of the runtime's memory, which does not move while it grows (its whole range is reserved); 0 while the collector is off.
    base: usize,
    chunk: u32,
    /// The least that is made between two collections.
    least: u64,
    space: u32,
    /// The first free chunk after the last frame, and since when it has been the same; `None` once the free
    /// ones were given back.
    first: u32,
    quiet: Option<Instant>,
    /// Bytes of texts that the runtime's last collection kept.
    live: u64,
    /// Free chunks that the runtime does not know of. Their pages are given back.
    reserve: Vec<u32>,
    /// The same for those of a single long text, with their sizes.
    long: Vec<(u32, u32)>,
    /// Chunks that the last collection found something on the stack to lead to.
    pinned: Vec<u32>,
    /// What is left in chunks of which parts were given back.
    parts: HashMap<u32, Ranges>,
    /// An address on the stack above all that a frame of the project calls; 0 between two frames. What lies beyond
    /// belongs to the program that plays the project, and can hold no text: they move at the end of each frame.
    pub bottom: usize,
    stress: bool,
    /// Bytes of the runtime's memory. Growth of any other one, like that of exceptions, starts elsewhere.
    len: usize,
    /// How often this ran, and how long.
    pub count: u32,
    pub nanos: u64,
}

impl Gc {
    /// Looks whether the runtime is laid out as this file believes, and starts to watch it if so.
    pub fn attach(store: &mut Store<Host>, runtime: &Instance) -> Result<()> {
        let (Some(memory), Some(_)) = (runtime.get_memory(&mut *store, "memory"), stack_top()) else { return Ok(()) };
        let (Ok(text), Ok(join), Ok(alloc), Ok(free)) = (
            runtime.get_typed_func::<i32, i64>(&mut *store, "rt_str"),
            runtime.get_typed_func::<(i64, i64), i64>(&mut *store, "rt_join"),
            runtime.get_typed_func::<i32, i32>(&mut *store, "rt_alloc"),
            runtime.get_typed_func::<i32, ()>(&mut *store, "rt_free"),
        ) else {
            return Ok(());
        };
        let raw = |store: &Store<Host>| Raw { base: memory.data_ptr(store), len: memory.data_size(store) };
        let m = raw(store);
        let look = m.u32(rt::LOOK);
        let caches_fit = rt::CACHES.iter().zip([rt::JOINS, rt::NAMED, rt::COLORS]).all(|(&(table, size), next)| (size..size + 64).contains(&m.u32(next).wrapping_sub(m.u32(table))));
        let last_root = m.u32(rt::ROOTS);
        if m.u32(rt::CTRL) != rt::MAGIC || !caches_fit || look != store.data().look() || last_root == 0 {
            return Ok(());
        }
        // A frame, a long text and what comes of appending to it.
        let block = alloc.call(&mut *store, 1000)? as u32;
        let (a, b) = (text.call(&mut *store, 60)?, text.call(&mut *store, 4)?);
        for (value, units) in [(a, 60), (b, 4)] {
            let m = raw(store);
            (0..units).for_each(|i| m.set(value as u32 + 16 + i / 2 * 4, 0x0061_0061));
        }
        let joined = join.call(&mut *store, (a, b))?;
        let m = raw(store);
        let tagged = [a, joined].iter().all(|v| *v as u64 >> 32 == rt::TAG_STR >> 32);
        let (a, view, buffer) = (a as u32, joined as u32, m.u32(joined as u32 + 20));
        let chunk = m.u32(rt::CHUNKS);
        let size = m.u32(chunk + 4);
        let fits = m.u32(block - 12) == rt::BLOCK
            && block_size(m.u32(block - 16)) == 1024
            && tagged
            && m.u32(a) == 60
            && m.u32(a + 4) & rt::VIEW == 0
            && m.u32(view) == 64
            && m.u32(view + 4) == rt::VIEW
            && m.u32(view + 16) == buffer + 16
            && m.u32(buffer) >= 64
            && m.u32(buffer + 4) == 64
            && extent(m, buffer) == view - buffer
            && m.u32(rt::STR_BUMP) == view + 32
            && m.u32(rt::STR_END) == chunk + size
            && chunk as usize % PAGE == 0
            && size.is_power_of_two()
            && (chunk..chunk + size).contains(&a)
            && m.u32(m.u32(rt::PAGES) + (chunk >> 16)) & 0xFF == m.u32(rt::STR_SPACE) + 1
            && m.u64(rt::ALLOCATED) >= 32
            && m.u64(rt::THRESHOLD) >= m.u64(rt::ALLOCATED);
        free.call(&mut *store, block as i32)?;
        if fits {
            let m = raw(store);
            let gc = &mut store.data_mut().gc;
            (gc.base, gc.len, gc.chunk, gc.space) = (m.base as usize, m.len, size, m.u32(rt::STR_SPACE));
            // With chunks of 1 MB less is enough than what the runtime waits for: 4 MB.
            gc.least = m.u64(rt::THRESHOLD).min(size as u64 * 4);
            m.set_u64(rt::THRESHOLD, gc.least);
            store.limiter(|host| &mut host.gc);
            if stress() {
                // Something to begin with. Each of these texts has a chunk of its own.
                for _ in 0..512 {
                    text.call(&mut *store, size as i32 / 4)?;
                }
                let m = raw(store);
                store.data_mut().gc.stress = true;
                store.data_mut().gc.least = 0;
                m.set(rt::CHUNK_SIZE, SMALL);
                m.set(rt::STR_BUMP, 0);
                m.set(rt::STR_END, 0);
            }
        }
        Ok(())
    }

    /// How many free chunks the runtime gets beside those it needs until the next collection. Each collection
    /// lets the memory grow by one chunk of addresses, so projects that need many get more at a time.
    fn extra(&self, m: Raw) -> usize { if m.len > 2 << 30 { usize::MAX / 2 } else { m.len.saturating_sub(1 << 30) / self.chunk as usize / 8 } }

    /// Between two frames. If the runtime has collected: keeps what the next frames are likely to need and
    /// gives the rest back.
    pub fn settle(&mut self, memory: &mut [u8]) {
        if self.base == 0 {
            return;
        }
        let m = Raw { base: memory.as_mut_ptr(), len: memory.len() };
        (self.base, self.len) = (m.base as usize, m.len);
        if m.u32(rt::STR_SPACE) == self.space {
            let first = m.u32(rt::FREE_CHUNKS);
            if first != self.first {
                (self.first, self.quiet) = (first, Some(Instant::now()));
            } else if self.quiet.is_some_and(|since| since.elapsed().as_secs_f64() > 1.0) {
                // No chunk was needed for a while: the pages can come back when one is. If enough texts were made
                // before, the runtime collects after the next frame, and this comes round again.
                self.quiet = None;
                if m.u64(rt::ALLOCATED) > self.live + self.chunk as u64 {
                    m.set_u64(rt::THRESHOLD, 0);
                }
                let mut c = first;
                while c != 0 {
                    m.give_back(c + 16, c + m.u32(c + 4));
                    c = m.u32(c);
                }
            }
            return;
        }
        self.space = m.u32(rt::STR_SPACE);
        if self.stress {
            self.mark_chunks(m);
        }
        // The runtime forgets this only when a loop begins.
        m.set(rt::OWN, 0);
        self.live = m.u64(rt::ALLOCATED);
        m.set_u64(rt::THRESHOLD, self.live + if self.stress { 0 } else { self.least.max(self.live * 2) });
        self.pinned.clear();
        self.parts.clear();
        self.hand_out(m, Vec::new(), 3);
        self.check(m);
    }

    /// Instead of whole chunks the runtime gets one of each size from 128 bytes to 32 KiB under stress, so that it
    /// asks again after one or two texts whatever their length. Each is a page of its own with nothing behind.
    fn ladder(&mut self, m: Raw, warm: Vec<u32>) {
        for &c in &warm {
            m.zero(c, self.chunk);
        }
        self.reserve.extend(warm);
        let mut sizes: Vec<u32> = (0..9).rev().map(|i| SMALL << i).collect();
        let (first, mut c) = (m.u32(rt::FREE_CHUNKS), m.u32(rt::FREE_CHUNKS));
        while c != 0 {
            sizes.retain(|&size| size != m.u32(c + 4));
            c = m.u32(c);
        }
        let mut head = first;
        for size in sizes {
            let Some(c) = self.reserve.pop() else { break };
            m.set(c, head);
            m.set(c + 4, size);
            // The runtime does so only for whole pages.
            m.mark_page(c, m.u32(rt::STR_SPACE) as u8 + 1);
            head = c;
        }
        m.set(rt::FREE_CHUNKS, head);
        // It must never make a small one itself, which would share its page with other things: before none are
        // left it takes whole ones.
        m.set(rt::CHUNK_SIZE, if self.reserve.len() < 64 { self.chunk } else { SMALL });
    }

    /// Under stress: the pages of the chunks in use, of which the runtime only knows whole ones.
    fn mark_chunks(&self, m: Raw) {
        let mut c = m.u32(rt::CHUNKS);
        while c != 0 {
            m.mark_page(c, m.u32(rt::STR_SPACE) as u8 + 1);
            c = m.u32(c);
        }
    }

    /// Under stress: stops if a variable or list leads to memory that holds nothing any more.
    fn check(&self, m: Raw) {
        if !self.stress {
            return;
        }
        let mut free: HashSet<u32> = self.reserve.iter().copied().chain(self.long.iter().flat_map(|&(c, size)| (c..c + size).step_by(PAGE))).collect();
        let mut c = m.u32(rt::FREE_CHUNKS);
        while c != 0 {
            free.extend((c..c + m.chunk_size(c)).step_by(PAGE));
            c = m.u32(c);
        }
        let look = |what: &str, from: u32, words: u32| {
            for i in 0..words {
                let v = m.u64(from + i * 8);
                assert!(v < rt::TAG_STR || !free.contains(&(v as u32 & !0xFFFF)), "after collection {}: word {i} of the {what} at {from:#x} leads to {:#x}, where no text is any more", self.count, v as u32);
            }
        };
        let mut node = m.u32(rt::ROOTS);
        while node != 0 {
            look("variables", m.u32(node + 4), m.u32(node + 8) / 8);
            node = m.u32(node);
        }
        let mut node = m.u32(rt::LIST_ROOTS);
        while node != 0 {
            let l = m.u32(node + 4);
            if m.u32(l + 12) & rt::ALL_NUMBERS == 0 {
                look("list", m.u32(l), m.u32(l + 4));
            }
            node = m.u32(node);
        }
    }

    /// Makes the runtime's list of free chunks out of `warm`, what is on it now and the reserve.
    ///
    /// Of those for long texts it gets one of each size: it asks only when it finds none that fits, and with all of
    /// them it could make many times the texts that a collection is due after.
    fn hand_out(&mut self, m: Raw, mut warm: Vec<u32>, count: usize) {
        let count = if self.stress { 0 } else { count.saturating_add(self.extra(m)) };
        let (mut head, mut c) = (0, m.u32(rt::FREE_CHUNKS));
        let mut link = |c: u32, size: u32| {
            m.set(c, head);
            m.set(c + 4, size);
            head = c;
        };
        while c != 0 {
            let (next, size) = (m.u32(c), m.chunk_size(c));
            if size == self.chunk {
                warm.push(c);
            } else {
                m.give_back(c, c + size);
                self.long.push((c, size));
            }
            c = next;
        }
        self.long.sort_unstable_by_key(|&(c, size)| (size, c));
        let mut last = 0;
        self.long.retain(|&(c, size)| {
            let again = size == last;
            if !again {
                link(c, size);
            }
            last = size;
            again
        });
        if self.stress {
            m.set(rt::FREE_CHUNKS, head);
            return self.ladder(m, warm);
        }
        for &c in warm.iter().skip(count) {
            m.give_back(c, c + self.chunk);
        }
        self.reserve.splice(0..0, warm.drain(count.min(warm.len())..));
        while warm.len() < count
            && let Some(c) = self.reserve.pop()
        {
            warm.push(c);
        }
        // The first is the first to be used.
        warm.iter().rev().for_each(|&c| link(c, self.chunk));
        m.set(rt::FREE_CHUNKS, head);
    }

    /// `from`: where the stack begins that belongs to whoever asked for memory. What the collector itself has below
    /// is full of addresses that say nothing.
    #[inline(never)]
    fn collect(&mut self, m: Raw, growing: bool, from: *const u64) {
        let Some(top) = stack_top() else { return };
        let top = if (from as usize..top).contains(&self.bottom) { self.bottom } else { top };
        let start = Instant::now();
        let mut marks = Marks { page: vec![0; m.len >> 16], ..Marks::default() };
        let mut c = m.u32(rt::CHUNKS);
        while c != 0 {
            let size = m.chunk_size(c);
            marks.chunks.push(Chunk { addr: c, size, hits: Vec::new(), pinned: false, live: 0, starts: Vec::new() });
            marks.page[c as usize >> 16..(c + size) as usize >> 16].fill(marks.chunks.len() as u16);
            c = m.u32(c);
        }

        // Variables, and lists that are not all numbers.
        let mut node = m.u32(rt::ROOTS);
        let mut roots = Vec::new();
        while node != 0 {
            roots.push((m.u32(node + 4), m.u32(node + 8)));
            node = m.u32(node);
        }
        let mut node = m.u32(rt::LIST_ROOTS);
        let mut lists = Vec::new();
        while node != 0 {
            let l = m.u32(node + 4);
            let (data, len, flags) = (m.u32(l), m.u32(l + 4), m.u32(l + 12));
            marks.known.push(data.wrapping_sub(flags >> 2 << 3));
            if flags & rt::ALL_NUMBERS == 0 {
                lists.push((data, len));
            }
            node = m.u32(node);
        }
        marks.known.extend(roots.iter().map(|r| r.0));
        marks.known.sort_unstable();
        for &(from, bytes) in &roots {
            // If it is a frame: the frame of the custom block it is in, which is a root only once it has waited.
            marks.maybe(m, m.u32(from + 4));
            marks.scanned += bytes as u64;
            (0..bytes / 8).for_each(|i| marks.value(m, m.u64(from + i * 8)));
        }
        for &(data, len) in &lists {
            marks.scanned += len as u64 * 8;
            (0..len).for_each(|i| marks.value(m, m.u64(data + i * 8)));
        }

        // The runtime's own stack, and what lies between its tables but for those that hold no addresses or are
        // emptied below: a table that this file does not know then only keeps its texts.
        marks.maybe_range(m, rt::STACK.0, rt::STACK.1);
        let after = |table: u32, size: u32| m.u32(table) + size;
        marks.maybe_range(m, after(rt::ONES, 8192), m.u32(rt::SPELLED));
        marks.maybe_range(m, after(rt::COLORS, 262_144), m.u32(rt::LOOK) + 320);
        let base = self.base as u64;
        stack_words(from, top, &mut |word| {
            marks.scanned += 8;
            marks.maybe(m, word as u32);
            // The host's code may keep two addresses in one word.
            marks.maybe(m, (word >> 32) as u32);
            // Compiled code may keep a real address instead.
            if word.wrapping_sub(base) < m.len as u64 {
                marks.maybe(m, (word - base) as u32);
            }
        });
        marks.follow(m);

        let bump_end = m.u32(rt::STR_END);
        let (mut kept, mut live, mut warm) = (0, 0, Vec::new());
        let (before, mut parts) = (std::mem::take(&mut self.pinned), std::mem::take(&mut self.parts));
        for c in &mut marks.chunks {
            c.pinned = match parts.get(&c.addr) {
                Some(ranges) => c.hits.iter().any(|&p| ranges.iter().any(|r| (r.0..=r.1).contains(&p))),
                None => !c.hits.is_empty(),
            };
        }
        marks.views.sort_unstable();
        let moved = self.move_together(m, &mut marks, &parts, &roots, &lists);
        // Under stress the end lies within the chunk.
        let filling = |c: &Chunk| bump_end > c.addr && bump_end <= c.addr + c.size;
        for c in &mut marks.chunks {
            let old = parts.remove(&c.addr);
            if let Some((_, end)) = moved.iter().find(|r| r.0 == c.addr) {
                live += c.live as u64;
                m.set(c.addr, kept);
                kept = c.addr;
                m.give_back(*end, old.and_then(|ranges| ranges.last().map(|r| r.1)).unwrap_or(c.addr + c.size));
                self.parts.insert(c.addr, vec![(c.addr, *end)]);
            } else if c.pinned || c.live != 0 {
                live += c.live as u64;
                m.set(c.addr, kept);
                kept = c.addr;
                let ranges = match old {
                    Some(ranges) => Some(ranges),
                    // What is still being filled has no end to walk to.
                    None if c.live >= c.size / 2 || filling(c) => None,
                    None if !c.pinned => Some(trim(m, c, &marks.views, Vec::new())),
                    None if before.contains(&c.addr) => c.walk(m).map(|found| trim(m, c, &marks.views, found)),
                    None => None,
                };
                if c.pinned {
                    self.pinned.push(c.addr);
                }
                if let Some(ranges) = ranges {
                    self.parts.insert(c.addr, ranges);
                }
                continue;
            } else if c.size == self.chunk {
                warm.push(c.addr);
            } else {
                m.give_back(c.addr, c.addr + c.size);
                self.long.push((c.addr, c.size));
            }
            if filling(c) {
                m.set(rt::STR_BUMP, 0);
                m.set(rt::STR_END, 0);
            }
        }
        m.set(rt::CHUNKS, kept);
        for (table, size) in rt::CACHES {
            m.zero(m.u32(table), size);
        }
        // They know texts by address too, and another text may come to lie there.
        m.set(rt::OWN, 0);
        m.set(rt::LETTER_KNOWN, 0);
        m.set_u64(rt::LAST_JOIN, 0);
        m.set_u64(rt::LAST_RUN, 0);
        // As in the runtime, but what had to be looked at counts too, so that this never takes most of the time.
        // Under stress it collects between almost any two frames as well.
        let budget = if self.stress { 0 } else { self.least.max(live * 2).max(marks.scanned) };
        m.set_u64(rt::ALLOCATED, live);
        m.set_u64(rt::THRESHOLD, live + budget);
        self.hand_out(m, warm, (budget / self.chunk as u64).saturating_sub(growing as u64) as usize);
        self.check(m);
        self.count += 1;
        self.nanos += start.elapsed().as_nanos() as u64;
    }

    /// Moves what is in use out of chunks that hold little of it, into one or more of these. Returns where those
    /// start and where the texts in them end; the others are empty. Nothing happens if that frees none.
    fn move_together(&self, m: Raw, marks: &mut Marks, parts: &HashMap<u32, Ranges>, roots: &[(u32, u32)], lists: &[(u32, u32)]) -> Ranges {
        let mut from: Vec<bool> = marks.chunks.iter().map(|c| !c.pinned && c.size == self.chunk && c.live != 0 && c.live < c.size / 4).collect();
        // A buffer cannot move while a view of it stays.
        loop {
            let mut again = false;
            for &view in &marks.views {
                if let (Some(v), Some(b)) = (marks.chunk_at(view), marks.chunk_at(m.u32(view + 20)))
                    && from[b]
                    && !from[v]
                {
                    (from[b], again) = (false, true);
                }
            }
            if !again {
                break;
            }
        }
        let (mut count, mut bytes) = (0, 0u64);
        for c in marks.chunks.iter().zip(&from).filter(|(_, from)| **from).map(|(c, _)| c) {
            count += 1;
            bytes += c.live as u64;
        }
        // No object is longer than a quarter of a chunk, so three quarters of each can be filled at least.
        if count < 2 || bytes + 16 > (count - 1) * self.chunk as u64 / 4 * 3 {
            return Vec::new();
        }
        // First those where the last ones went: most of their pages were given back already.
        let places = || marks.chunks.iter().zip(&from).filter(|(_, from)| **from).map(|(c, _)| c.addr);
        let mut places = places().filter(|c| parts.contains_key(c)).chain(places().filter(|c| !parts.contains_key(c)));
        let mut full: Vec<(u32, Vec<u8>)> = vec![(places.next().unwrap(), Vec::with_capacity(bytes as usize))];
        // Copies an object if that was not done yet, and says where it will be.
        let mut place = |p: u32, bytes: u32| -> u32 {
            if m.u32(p + 4) == rt::FORWARD {
                return m.u32(p);
            }
            if full.last().unwrap().1.len() + 16 + bytes as usize > self.chunk as usize {
                full.push((places.next().expect("there is room for all"), Vec::new()));
            }
            let (chunk, content) = full.last_mut().unwrap();
            let to = *chunk + 16 + content.len() as u32;
            // SAFETY: an object lies within its chunk, which lies within the memory.
            content.extend_from_slice(unsafe { std::slice::from_raw_parts(m.base.add(p as usize), bytes as usize) });
            m.set(p, to);
            m.set(p + 4, rt::FORWARD);
            to
        };
        let views = &marks.views;
        let mut value = |at: u32| {
            let v = m.u64(at);
            let p = v as u32;
            if v < rt::TAG_STR || !marks.chunk_at(p).is_some_and(|i| from[i]) {
                return;
            }
            if m.u32(p + 4) != rt::FORWARD && views.binary_search(&p).is_ok() {
                let buffer = m.u32(p + 20);
                if marks.chunk_at(buffer).is_some_and(|i| from[i]) {
                    let to = place(buffer, extent(m, buffer));
                    // Not always at its start, where the text grew at its front.
                    m.set(p + 16, to + (m.u32(p + 16) - buffer));
                    m.set(p + 20, to);
                }
                m.set(at, place(p, 32));
            } else {
                m.set(at, place(p, extent(m, p)));
            }
        };
        roots.iter().for_each(|&(p, bytes)| (0..bytes / 8).for_each(|i| value(p + i * 8)));
        lists.iter().for_each(|&(p, len)| (0..len).for_each(|i| value(p + i * 8)));
        for (chunk, content) in &full {
            // SAFETY: the chunk is as long as what was gathered for it at least, and all of it was copied.
            unsafe { m.base.add(*chunk as usize + 16).copy_from_nonoverlapping(content.as_ptr(), content.len()) };
        }
        for (c, from) in marks.chunks.iter_mut().zip(&from) {
            if *from {
                c.live = full.iter().find(|f| f.0 == c.addr).map_or(0, |f| f.1.len() as u32);
            }
        }
        full.iter().map(|(chunk, content)| (*chunk, chunk + 16 + content.len() as u32)).collect()
    }
}

impl Chunk {
    /// Where the texts start that variables and lists lead to.
    fn starts(&self) -> impl Iterator<Item = u32> + '_ {
        self.starts.iter().enumerate().flat_map(move |(i, &bits)| {
            std::iter::successors(Some(bits), |b| Some(b & b.wrapping_sub(1))).take_while(|b| *b != 0).map(move |b| self.addr + (i as u32 * 64 + b.trailing_zeros()) * 16)
        })
    }

    /// The objects that `hits` lead to, found by going from one to the next from the start. `None` when that
    /// passes by one that is known to be there, or meets something that could be a view or not.
    fn walk(&mut self, m: Raw) -> Option<Ranges> {
        let end = self.addr + self.size;
        self.hits.sort_unstable();
        let (mut hits, mut starts) = (self.hits.iter().copied().peekable(), self.starts().peekable());
        let mut found = Vec::new();
        let mut p = self.addr + 16;
        while p < end && (hits.peek().is_some() || starts.peek().is_some()) {
            // Behind the last one lies whatever was there before.
            let next = p.saturating_add(if is_view(m, p)? { 32 } else { extent(m, p) }).min(end);
            if starts.next_if_eq(&p).is_none() && starts.peek().is_some_and(|s| *s < next) {
                return None;
            }
            // An address of the end may stand for the object, or for the one that follows.
            let mut hit = false;
            while hits.next_if(|h| *h < next).is_some() {
                hit = true;
            }
            if hit || hits.peek() == Some(&next) {
                // Should a short buffer look like a view, this keeps all of it too.
                found.push((p, next.max(p + extent(m, p).min(4096)).min(end)));
            }
            p = next;
        }
        Some(found)
    }
}

/// Gives back the pages of a chunk between the texts that are in use and the ranges in `also`.
fn trim(m: Raw, c: &Chunk, views: &[u32], also: Ranges) -> Ranges {
    let mut used: Ranges = c.starts().map(|p| (p, p + if views.binary_search(&p).is_ok() { 32 } else { extent(m, p) })).chain(also).collect();
    used.sort_unstable();
    // The first page holds the header. Small gaps are not worth a call.
    let mut ranges = vec![(c.addr, c.addr + 16)];
    for (from, to) in used {
        let last = ranges.last_mut().unwrap();
        if from.saturating_sub(last.1) < 32768 { last.1 = last.1.max(to) } else { ranges.push((from, to)) }
    }
    let ends = ranges.iter().skip(1).map(|r| r.0).chain([c.addr + c.size]);
    ranges.iter().zip(ends).for_each(|(r, next)| m.give_back(r.1, next));
    ranges
}

impl Gc {
    /// `growing`: the runtime gets one chunk of new memory whatever happens here.
    #[inline(never)]
    fn asked(&mut self, len: usize, growing: bool) {
        let m = Raw { base: self.base as *mut u8, len };
        // While the runtime itself collects, between two frames, texts that it moved are known by their new address
        // to those it has not come to yet: they must stay where they are, and there is nothing to find.
        let moving = m.u32(rt::STR_SPACE) != self.space;
        // Not worth it for lists that grow while few texts are made. A chunk is never filled to the last byte.
        if !moving && (self.stress || m.u64(rt::ALLOCATED) + (self.chunk / 4) as u64 > m.u64(rt::THRESHOLD)) {
            // Whatever of the caller's is in no register any more has been put on the stack above this.
            let saved = registers();
            self.collect(m, growing, std::hint::black_box(saved.as_ptr()));
            wipe_stack();
        } else {
            for (c, size) in self.long.drain(..) {
                m.set(c, m.u32(rt::FREE_CHUNKS));
                m.set(c + 4, size);
                m.set(rt::FREE_CHUNKS, c);
            }
            if moving && self.stress {
                self.ladder(m, Vec::new());
            } else if moving && let Some(c) = self.reserve.pop() {
                m.set(c, m.u32(rt::FREE_CHUNKS));
                m.set(c + 4, self.chunk);
                m.set(rt::FREE_CHUNKS, c);
            }
        }
    }
}

impl ResourceLimiter for Gc {
    fn memory_growing(&mut self, current: usize, desired: usize, _maximum: Option<usize>) -> wasmtime::Result<bool> {
        // More than there can be: the runtime only wants to know whether there is anything to collect.
        let possible = desired < 1 << 32;
        if current == self.len {
            self.asked(current, possible);
            self.len = if possible { desired } else { current };
        }
        Ok(possible)
    }

    fn table_growing(&mut self, _: usize, _: usize, _: Option<usize>) -> wasmtime::Result<bool> { Ok(true) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::{self, Cx};
    use crate::project::{NoAssets, Options};
    use crate::render::NullRenderer;
    use crate::{NativeProject, engine};

    /// Makes far more texts than are in use, as a script without screen refresh does, and looks at those that
    /// a list, a variable and this function's stack hold. Needs the engine (engine/dist).
    #[test]
    fn keeps_what_is_in_use() -> anyhow::Result<()> {
        let dir = std::path::Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../engine/dist"));
        if !dir.join("rt.wasm").is_file() {
            return Ok(());
        }
        let numbers = vec!["1"; 1000].join(",");
        let json = format!(
            r#"{{"targets":[{{"isStage":true,"name":"Stage","variables":{{"v":["v",0]}},"lists":{{"l":["l",[{numbers}]]}},"broadcasts":{{}},"blocks":{{}},"comments":{{}},"currentCostume":0,"costumes":[],"sounds":[],"volume":100,"layerOrder":0}}],"monitors":[],"extensions":[],"meta":{{"semver":"3.0.0"}}}}"#
        );
        let engine = engine::engine()?;
        let modules = engine::modules(&engine, Some(dir))?;
        let mut project = NativeProject::load_once(&engine, modules, json.into_bytes(), &Options::default(), &NoAssets, Box::new(NullRenderer))?;
        let cx = &mut project.cx();
        assert!(cx.data().gc.base != 0, "engine/rt/rt.blood no longer has the layout that gc.rs expects");

        let list = cx.data().list_named("l").unwrap();
        let variable = host::variable(cx.data(), cx.data().stage, "v").unwrap();
        let data = host::mem(cx).u32(list);
        let flags = host::mem(cx).u32(list + 12);
        host::mem_mut(cx).set_u32(list + 12, flags & !rt::ALL_NUMBERS);
        let words = |i: usize| format!("text number {i} with some more words behind it");
        let make = |cx: &mut Cx, i: usize| host::new_string(cx, &words(i));
        let mut held = [0i64; 4];
        for i in 0..600_000 {
            let text = make(cx, i)?;
            if i % 100 == 0 {
                host::mem_mut(cx).set_u64(data + (i / 100 % 1000 * 8) as u32, text as u64);
            }
            if i % 150_000 == 7 {
                held[i / 150_000] = text;
            }
            host::mem_mut(cx).set_u64(variable, text as u64);
        }
        for slot in 0..1000 {
            let text = host::mem(cx).u64(data + slot as u32 * 8);
            assert_eq!(host::text(cx, text as i64)?, words((5000 + slot) * 100));
        }
        let last = host::mem(cx).u64(variable);
        assert_eq!(host::text(cx, last as i64)?, words(599_999));
        for (n, text) in std::hint::black_box(held).into_iter().enumerate() {
            assert_eq!(host::text(cx, text)?, words(n * 150_000 + 7));
        }
        assert!(cx.data().gc.count >= 4);
        Ok(())
    }

    #[test]
    fn block_sizes() {
        // As block_alloc: four classes for each power of two.
        assert_eq!([0, 1, 2, 3, 4, 5, 20].map(block_size), [32, 48, 48, 64, 64, 80, 1024]);
    }
}
