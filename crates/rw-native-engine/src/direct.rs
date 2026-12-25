//! Host functions that compiled code calls as directly as its own.
//!
//! Wasmtime puts two trampolines between compiled code and a host function: one stores where wasm stopped and
//! the arguments in memory, the other looks up the store, catches panics and loads the arguments again. For
//! `Math.sin` that takes about as long as the sine. A function that only computes needs none of it: it calls
//! nothing back, does not touch the store, neither traps nor panics and uses little stack.
//!
//! Wasmtime has no door for such functions, but its parts fit. A `Func` is a pointer to a record of four
//! words, among them the address that compiled code calls (`VMFuncRef` in wasmtime-environ's `vmtypes.rs`),
//! and `Func::from_raw` takes such a pointer. `leaf` copies the record of an ordinary host function and enters
//! another address there. The calling convention is Cranelift's `tail`. With everything in registers, after two
//! pointers that wasmtime adds, it is:
//! - on x86-64 that of System V (`cranelift-codegen`'s `isa/x64/abi.rs`), which Rust knows as `extern "sysv64"` on
//!   every system;
//! - on ARM the usual one (AAPCS64, what `extern "C"` is there), except that whole numbers begin with the third register,
//!   x2, both the arguments and what is returned (`isa/aarch64/abi.rs`). Two arguments that nobody looks at make up for
//!   that; what is returned has to be an `f64`, or be moved by hand (text.rs).
//!
//! This holds for exactly the version of wasmtime that Cargo.toml pins. The test below calls a function both
//! ways; on other processors the ordinary way is used.

use crate::host::Host;
use crate::jsmath::{self, fused};
use wasmtime::{AsContextMut, Func, Linker, Result, Store};

/// `VMFuncRef`: how Rust calls the function, how wasm calls it (unset for host functions until a module
/// brings a trampoline), the number of its type, and the context that both get.
#[derive(Clone, Copy)]
#[repr(C)]
pub struct FuncRef {
    array_call: usize,
    pub wasm_call: usize,
    type_index: usize,
    pub context: Context,
}

/// What stands in front of the arguments: the function's own context and its caller's.
pub type Context = *const u8;

/// Whether the calling convention of this processor is known here.
const KNOWN: bool = cfg!(any(target_arch = "x86_64", target_arch = "aarch64"));

/// Whether functions are called this way. FASTWARP_DIRECT=off: not, to test and to compare.
pub fn usable() -> bool {
    static USABLE: std::sync::LazyLock<bool> = std::sync::LazyLock::new(|| KNOWN && std::env::var_os("FASTWARP_DIRECT").is_none_or(|v| v != "off"));
    *USABLE
}

/// Functions of `f64`s for `leaf` and `Records`, which compiled code can call.
macro_rules! leaf_code {
    ($($(#[$m:meta])* fn $name:ident($context:ident $(, $x:ident: f64)*) -> f64 $body:block)*) => {$(
        $(#[$m])*
        #[cfg(target_arch = "x86_64")]
        extern "sysv64" fn $name($context: Context, _: Context $(, $x: f64)*) -> f64 $body
        $(#[$m])*
        #[cfg(not(target_arch = "x86_64"))]
        extern "C" fn $name(_: usize, _: usize, $context: Context, _: Context $(, $x: f64)*) -> f64 $body
    )*};
}
pub(crate) use leaf_code;

/// The records of leaves, which have to live as long as the store that uses them, and their contexts.
#[derive(Default)]
pub struct Records(Vec<Box<dyn std::any::Any>>);

/// The address of a value that is put away.
fn keep<T: 'static>(kept: &mut Vec<Box<dyn std::any::Any>>, value: T) -> *mut T {
    let mut value = Box::new(value);
    let address = &raw mut *value;
    kept.push(value);
    address
}

impl Records {
    /// As `leaf`, for a function that compiled code calls and Rust never does through a `Func`: `code` gets a
    /// context of its own, made from the record of the original so that it can call that one.
    ///
    /// # Safety
    /// As for `leaf`. `code` may call the original, whatever that does.
    pub unsafe fn replace<C: 'static>(&mut self, store: impl AsContextMut, func: Func, code: *const (), context: impl FnOnce(FuncRef) -> C) -> Func {
        // SAFETY: a `Func` points to such a record as long as its store lives.
        let original = unsafe { *func.to_raw(&store).cast::<FuncRef>() };
        let context = keep(&mut self.0, context(original));
        // SAFETY: as the caller says; the context was just put away.
        unsafe { self.with_context(store, func, code, (), context.cast_const().cast()) }
    }

    /// As `leaf`, with a context that is there already. `alive`: what has to be kept for it.
    ///
    /// # Safety
    /// As for `leaf`, and `code` gets `context`.
    pub unsafe fn with_context<K: 'static>(&mut self, mut store: impl AsContextMut, func: Func, code: *const (), alive: K, context: Context) -> Func {
        if !usable() {
            return func;
        }
        // SAFETY: a `Func` points to such a record as long as its store lives.
        let original = unsafe { *func.to_raw(&store).cast::<FuncRef>() };
        keep(&mut self.0, alive);
        let record = keep(&mut self.0, FuncRef { wasm_call: code as usize, context, ..original });
        // SAFETY: a record of the same type in this store, with an address that the caller vouches for.
        unsafe { Func::from_raw(store.as_context_mut(), record.cast()) }.unwrap_or(func)
    }
}

/// `func` with `code` in its place for compiled code. `code` must do the same as `func`.
///
/// # Safety
/// `code` has the type of `func`, in registers alone, behind the two contexts; it is a leaf as described
/// above. `records` lives as long as the store.
pub unsafe fn leaf(mut store: impl AsContextMut, records: &mut Records, func: Func, code: *const ()) -> Func {
    if !usable() {
        return func;
    }
    let raw = func.to_raw(&store).cast::<FuncRef>();
    // SAFETY: a `Func` points to such a record as long as its store lives.
    let pointer = keep(&mut records.0, FuncRef { wasm_call: code as usize, ..unsafe { *raw } });
    // SAFETY: the record is a valid one of this store: the original with an address that the caller vouches for.
    unsafe { Func::from_raw(store.as_context_mut(), pointer.cast()) }.unwrap_or(func)
}

/// Defines the functions of `Math` once more, as leaves. `unrounded_tan`: the engine rounds it itself.
pub fn define_math(linker: &mut Linker<Host>, store: &mut Store<Host>, unrounded_tan: bool) -> Result<()> {
    // Chosen here once, so that a call asks for neither the profile nor the processor.
    let fused = fused::usable();
    macro_rules! math {
        // With the name of the function in `fused` if there is one.
        ($name:literal, $f:path, $($x:ident),+; $fused:ident) => {{
            leaf_code! {
                #[cfg_attr(target_arch = "x86_64", target_feature(enable = "fma,avx2"))]
                fn code(_context, $($x: f64),+) -> f64 { fused::$fused($($x),+) }
            }
            let better = if fused { Some(code as *const ()) } else { None };
            math!($name, $f, $($x),+; better: better);
        }};
        ($name:literal, $f:path, $($x:ident),+; better: $better:expr) => {{
            leaf_code! { fn code(_context, $($x: f64),+) -> f64 { $f($($x),+) } }
            let func = Func::wrap(&mut *store, |$($x: f64),+| $f($($x),+));
            let mut records = std::mem::take(&mut store.data_mut().leaves);
            // SAFETY: `code` does what `func` does, and so does the one in `fused`. The functions of jsmath.rs
            // compute and nothing else. The records stay in the store's data.
            let func = unsafe { leaf(&mut *store, &mut records, func, $better.unwrap_or(code as *const ())) };
            store.data_mut().leaves = records;
            linker.define(&mut *store, "h", $name, func)?;
        }};
        ($name:literal, $f:path) => { math!($name, $f, x; better: None) };
    }
    math!("sin", jsmath::sin, x; sin);
    math!("cos", jsmath::cos, x; cos);
    if unrounded_tan {
        math!("tan", jsmath::scratch_tan_unrounded);
    } else {
        math!("tan", jsmath::scratch_tan);
    }
    math!("asin", jsmath::asin);
    math!("acos", jsmath::acos);
    math!("atan", jsmath::atan, x; atan);
    math!("ln", jsmath::ln, x; ln);
    math!("log10", jsmath::log10, x; log10);
    math!("exp", jsmath::exp, x; exp);
    math!("pow", jsmath::pow, x, y; pow);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use wasmtime::{Engine, Instance, Module};

    leaf_code! {
        fn minus(_context, a: f64, b: f64) -> f64 { a - b }
        fn scaled(context, a: f64, b: f64) -> f64 { (a - b) * unsafe { *context.cast::<f64>() } }
    }

    /// `(func (export "f") (param f64 f64) (result f64) local.get 0 local.get 1 call $h f64.const 1 f64.add)`
    const WASM: &[u8] = b"\0asm\x01\0\0\0\x01\x07\x01\x60\x02\x7c\x7c\x01\x7c\x02\x07\x01\x01h\x01-\0\0\x03\x02\x01\0\x07\x05\x01\x01f\0\x01\
        \x0a\x14\x01\x12\0\x20\0\x20\x01\x10\0\x44\0\0\0\0\0\0\xf0\x3f\xa0\x0b";

    #[test]
    fn wasm_calls_the_given_code() {
        let engine = Engine::default();
        let mut store = Store::new(&engine, ());
        let mut records = Records::default();
        // The two differ on purpose, to tell which one ran.
        let func = Func::wrap(&mut store, |a: f64, b: f64| a + b);
        let direct = unsafe { leaf(&mut store, &mut records, func, minus as *const ()) };
        let module = Module::new(&engine, WASM).unwrap();
        let call = |store: &mut Store<()>, h: Func| {
            let instance = Instance::new(&mut *store, &module, &[h.into()]).unwrap();
            instance.get_typed_func::<(f64, f64), f64>(&mut *store, "f").unwrap().call(&mut *store, (5.0, 3.0)).unwrap()
        };
        assert_eq!(call(&mut store, func), 9.0);
        assert_eq!(call(&mut store, direct), if KNOWN { 3.0 } else { 9.0 });
        let ten = Box::new(10.0f64);
        let address = (&raw const *ten).cast();
        let with_context = unsafe { records.with_context(&mut store, func, scaled as *const (), ten, address) };
        assert_eq!(call(&mut store, with_context), if KNOWN { 21.0 } else { 9.0 });
        // Called from Rust, it is still the original.
        assert_eq!(direct.typed::<(f64, f64), f64>(&store).unwrap().call(&mut store, (5.0, 3.0)).unwrap(), 8.0);
    }
}
