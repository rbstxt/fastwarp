//! Turning project.json into a module with `bwc.wasm`, the engine's own compiler, run natively
//! (`compileProject` in `engine/web/host/loader.js`).

use anyhow::{Context, Result, anyhow, bail};
use wasmtime::{Engine, Instance, Memory, Module, Store, TypedFunc};

/// What `bwc_emit` returns.
pub struct Compiled {
    pub wasm: Vec<u8>,
    pub image: Vec<u8>,
    /// The info JSON as text; `info.rs` reads it.
    pub info: Vec<u8>,
}

/// What the compiler may use, as `bwc_parse_for` of engine/compiler/root.blood takes it. 1: a conversion to a whole
/// number that says nothing of large ones and of NaN, which is one instruction on x64. On ARM the usual one is.
const FEATURES: i32 = cfg!(target_arch = "x86_64") as i32;

pub struct Compiler {
    store: Store<()>,
    memory: Memory,
    alloc: TypedFunc<i32, i32>,
    parse: TypedFunc<(i32, i32, i32), i32>,
    size: TypedFunc<i32, i32>,
    emit: TypedFunc<(i32, i32), i32>,
}

impl Compiler {
    pub fn new(engine: &Engine, module: &Module) -> Result<Compiler> {
        let mut store = Store::new(engine, ());
        let instance = Instance::new(&mut store, module, &[])?;
        let memory = instance.get_memory(&mut store, "memory").context("bwc.wasm exports no memory")?;
        Ok(Compiler {
            alloc: instance.get_typed_func(&mut store, "bwc_alloc")?,
            parse: instance.get_typed_func(&mut store, "bwc_parse_for")?,
            size: instance.get_typed_func(&mut store, "bwc_size")?,
            emit: instance.get_typed_func(&mut store, "bwc_emit")?,
            store,
            memory,
        })
    }

    /// Parses the project; returns the context and the size of its static image.
    pub fn parse(&mut self, project_json: &[u8]) -> Result<(i32, u32)> {
        let ptr = self.alloc.call(&mut self.store, project_json.len() as i32)? as u32 as usize;
        self.memory.data_mut(&mut self.store)[ptr..ptr + project_json.len()].copy_from_slice(project_json);
        let ctx = self.parse.call(&mut self.store, (ptr as i32, project_json.len() as i32, FEATURES))?;
        if ctx == 0 {
            bail!("bwc_parse_for failed");
        }
        let size = self.size.call(&mut self.store, ctx)? as u32;
        Ok((ctx, size))
    }

    /// Emits the module for an image placed at `base` in the runtime's memory.
    pub fn emit(&mut self, ctx: i32, base: u32) -> Result<Compiled> {
        let res = self.emit.call(&mut self.store, (ctx, base as i32))? as u32 as usize;
        let data = self.memory.data(&self.store);
        let word = |i: usize| u32::from_le_bytes(data[res + i * 4..res + i * 4 + 4].try_into().unwrap()) as usize;
        let bytes = |i: usize| data[word(i)..word(i) + word(i + 1)].to_vec();
        let error = String::from_utf8_lossy(&bytes(6)).into_owned();
        if !error.is_empty() {
            return Err(anyhow!(error));
        }
        Ok(Compiled { wasm: bytes(0), image: bytes(2), info: bytes(4) })
    }
}
