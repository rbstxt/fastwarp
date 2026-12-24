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
//! another address there. The calling convention is Cranelift's `tail`; with everything in registers it is
//! that of System V on x86-64, after two pointers that wasmtime adds (`cranelift-codegen`'s
//! `isa/x64/abi.rs`), which Rust knows as `extern "sysv64"` on every system.
//!
//! This holds for exactly the version of wasmtime that Cargo.toml pins. The test below calls a function both
//! ways; on other processors the ordinary way is used.

use crate::host::Host;
use crate::jsmath;
use wasmtime::{AsContextMut, Func, Linker, Result, Store};

/// `VMFuncRef`: how Rust calls the function, how wasm calls it (unset for host functions until a module
/// brings a trampoline), the number of its type, and the context that both get.
#[derive(Clone, Copy)]
#[repr(C)]
struct FuncRef {
    array_call: usize,
    wasm_call: usize,
    type_index: usize,
    context: usize,
}

/// What stands in front of the arguments: the function's own context and its caller's.
pub type Context = *const u8;

pub type F64ToF64 = extern "sysv64" fn(Context, Context, f64) -> f64;
pub type F64F64ToF64 = extern "sysv64" fn(Context, Context, f64, f64) -> f64;

/// The records of leaves, which have to live as long as the store that uses them.
#[derive(Default)]
pub struct Records(Vec<Box<FuncRef>>);

/// `func` with `code` in its place for compiled code. `code` must do the same as `func`.
///
/// # Safety
/// `code` has the type of `func`, in registers alone, behind the two contexts; it is a leaf as described
/// above. `records` lives as long as the store.
pub unsafe fn leaf(mut store: impl AsContextMut, records: &mut Records, func: Func, code: *const ()) -> Func {
    if !cfg!(target_arch = "x86_64") {
        return func;
    }
    let raw = func.to_raw(&store).cast::<FuncRef>();
    // SAFETY: a `Func` points to such a record as long as its store lives.
    let mut record = Box::new(unsafe { *raw });
    record.wasm_call = code as usize;
    let pointer = &raw mut *record;
    records.0.push(record);
    // SAFETY: the record is a valid one of this store: the original with an address that the caller vouches for.
    // Boxes do not move when the vector grows.
    unsafe { Func::from_raw(store.as_context_mut(), pointer.cast()) }.unwrap_or(func)
}

/// Defines the functions of `Math` once more, as leaves. `unrounded_tan`: the engine rounds it itself.
pub fn define_math(linker: &mut Linker<Host>, store: &mut Store<Host>, unrounded_tan: bool) -> Result<()> {
    macro_rules! math {
        ($name:literal, $f:path, $($x:ident),+; $ty:ty) => {{
            extern "sysv64" fn code(_: Context, _: Context, $($x: f64),+) -> f64 { $f($($x),+) }
            let func = Func::wrap(&mut *store, |$($x: f64),+| $f($($x),+));
            let mut records = std::mem::take(&mut store.data_mut().leaves);
            // SAFETY: `code` does what `func` does. The functions of jsmath.rs compute and nothing else.
            // The records stay in the store's data.
            let func = unsafe { leaf(&mut *store, &mut records, func, code as $ty as *const ()) };
            store.data_mut().leaves = records;
            linker.define(&mut *store, "h", $name, func)?;
        }};
        ($name:literal, $f:path) => { math!($name, $f, x; F64ToF64) };
    }
    math!("sin", jsmath::sin);
    math!("cos", jsmath::cos);
    if unrounded_tan {
        math!("tan", jsmath::scratch_tan_unrounded);
    } else {
        math!("tan", jsmath::scratch_tan);
    }
    math!("asin", jsmath::asin);
    math!("acos", jsmath::acos);
    math!("atan", jsmath::atan);
    math!("ln", jsmath::ln);
    math!("log10", jsmath::log10);
    math!("exp", jsmath::exp);
    math!("pow", jsmath::pow, x, y; F64F64ToF64);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use wasmtime::{Engine, Instance, Module};

    extern "sysv64" fn minus(_: Context, _: Context, a: f64, b: f64) -> f64 { a - b }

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
        let direct = unsafe { leaf(&mut store, &mut records, func, minus as F64F64ToF64 as *const ()) };
        let module = Module::new(&engine, WASM).unwrap();
        let call = |store: &mut Store<()>, h: Func| {
            let instance = Instance::new(&mut *store, &module, &[h.into()]).unwrap();
            instance.get_typed_func::<(f64, f64), f64>(&mut *store, "f").unwrap().call(&mut *store, (5.0, 3.0)).unwrap()
        };
        assert_eq!(call(&mut store, func), 9.0);
        assert_eq!(call(&mut store, direct), if cfg!(target_arch = "x86_64") { 3.0 } else { 9.0 });
        // Called from Rust, it is still the original.
        assert_eq!(direct.typed::<(f64, f64), f64>(&store).unwrap().call(&mut store, (5.0, 3.0)).unwrap(), 8.0);
    }
}
