//! Starts a project before all of its code is compiled.
//!
//! Compiling a project as well as Cranelift can takes most of the time that a start takes, and of large projects little
//! runs in the first second. So the module is cut into parts (`Split`): the first has the loop over the scripts and
//! what the green flag starts, and any other function is compiled when it is called for the first time. What those call that are there,
//! and scripts that start, are compiled meanwhile on the other processors (`Ahead`), so that little has to be waited for. Once nothing
//! more is asked for, all of the project is compiled in the background as one module, which takes over between two frames (`settle`),
//! when no code of the project is on the stack: threads keep all their state in the runtime's memory. All loops of parts are compiled as well as the whole, so a
//! project that stays in one frame for long is not stuck with slow code; only what runs through once in a call is a draft at first
//! (`engine::compile_parts`). Where a frame needs much that is not there, the whole module is waited for and takes over what is
//! called from then on (`arrive`).
//!
//! A part has the imports of the whole module, some of its functions, and for those that only its less busy code calls
//! one in their place, which calls by way of a table that all parts share. An empty entry of it means that the
//! function is not there yet, and `need` compiles it. What is called in a loop is put into the same part, with all that it calls
//! itself, so that no busy call goes by way of the table.
//!
//! All parts and the whole module catch the same exceptions. Each has its own globals: the compiler keeps nothing in them but the
//! address of the IO block, a counter that decides when to look at the clock, and marks for a loop that is not used here.

use crate::engine::Code;
use crate::exnref::{leb_u32, read_leb};
use crate::host::{Cx, Host};
use crate::inject::{ctl, state, thread};
use crate::order::Order;
use crate::values::Mem;
use anyhow::{Context, Result, bail};
use std::collections::{HashMap, HashSet, VecDeque, hash_map::Entry};
use std::ops::Range;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, mpsc};
use std::time::{Duration, Instant};
use wasmparser::{BinaryReader, FunctionBody, Operator};
use wasmtime::{AsContextMut, Caller, Func, FuncType, Instance, Linker, Module, Ref, RefType, Store, Table, TableType, Tag, TagType, Val, ValType};

/// Smaller modules (bytes of code) are compiled at once.
const LEAST: usize = 12 << 10;
/// Functions up to this many bytes come along with what calls them.
const SMALL: usize = 300;

/// When the whole module takes over, for tests: FASTWARP_LAZY=off (it is compiled before the start), `never`, `wait`
/// (whatever is missing waits for it), or the number of a frame that waits for it. With any but the first even small projects begin in parts.
#[derive(Clone, Copy, PartialEq)]
pub enum Mode {
    Auto,
    Off,
    Never,
    Frame(u32),
    Wait,
}

pub fn mode() -> Mode {
    match std::env::var("FASTWARP_LAZY").as_deref() {
        Ok("off") => Mode::Off,
        Ok("never") => Mode::Never,
        Ok("wait") => Mode::Wait,
        Ok(n) => n.parse().map_or(Mode::Auto, Mode::Frame),
        Err(_) => Mode::Auto,
    }
}

/// A `call` in a function: where its operand is, how long, what it calls, and whether inside a loop.
#[derive(Clone)]
struct Call {
    at: usize,
    len: usize,
    function: u32,
    busy: bool,
}

/// What a function needs of its module.
#[derive(Clone, Default)]
struct Uses {
    calls: Vec<Call>,
    imports: Vec<u32>,
    types: Vec<u32>,
    /// It has a loop itself.
    loops: bool,
}

impl Uses {
    /// `first`: the first function that is no import. `resumes`: it can stop in the middle.
    fn of(body: &[u8], first: u32, resumes: bool) -> Result<Uses> {
        let mut uses = Uses::default();
        let mut reader = FunctionBody::new(BinaryReader::new(body, 0)).get_operators_reader()?;
        // Of each block that is open, whether it is or lies in a loop. The outermost loop of a function that can stop in the
        // middle only leads to where it goes on; loops of the project in such a function leave it each time.
        let (mut blocks, mut resumes) = (vec![false], resumes);
        while !reader.eof() {
            let at = reader.original_position() + 1;
            let busy = blocks.last().copied().unwrap_or(false);
            let (block, busy) = match reader.read()? {
                Operator::Call { function_index } if function_index < first => {
                    uses.imports.push(function_index);
                    continue;
                }
                Operator::Call { function_index } => {
                    uses.calls.push(Call { at, len: reader.original_position() - at, function: function_index, busy });
                    continue;
                }
                Operator::CallIndirect { type_index, .. } => {
                    uses.types.push(type_index);
                    continue;
                }
                Operator::Loop { blockty } => {
                    let own = !(std::mem::take(&mut resumes) && blocks.len() == 1);
                    uses.loops |= own;
                    (blockty, own)
                }
                Operator::Block { blockty } | Operator::If { blockty } | Operator::Try { blockty } => (blockty, busy),
                Operator::TryTable { try_table } => (try_table.ty, busy),
                Operator::End => {
                    blocks.pop();
                    continue;
                }
                Operator::RefFunc { .. } | Operator::ReturnCall { .. } => bail!("an unexpected use of a function"),
                _ => continue,
            };
            blocks.push(busy);
            if let wasmparser::BlockType::FuncType(ty) = block {
                uses.types.push(ty);
            }
        }
        Ok(uses)
    }
}

type Chosen = HashMap<u32, Uses>;

/// A module as `inject.rs` leaves it, in pieces.
pub struct Split {
    wasm: Vec<u8>,
    types: Vec<Range<usize>>,
    /// Of each type.
    params: Vec<u32>,
    /// With whether it is a function.
    imports: Vec<(Range<usize>, bool)>,
    /// Of those that are.
    import_types: Vec<u32>,
    /// How many those are.
    first: u32,
    function_types: Vec<u32>,
    tag_type: u32,
    globals: Option<Range<usize>>,
    exports: Vec<(Range<usize>, u8, u32)>,
    start: Option<u32>,
    bodies: Vec<Range<usize>>,
    pass: u32,
    run: u32,
    lazy_pass: crate::inject::LazyPass,
    /// Functions by `thread::LEAF_FUNC`, and the other way round.
    leaves: Vec<u32>,
    leaf_of: HashMap<u32, Vec<u32>>,
    /// Which custom block each of the functions enters that `inject::enter` made.
    enters: HashMap<u32, u32>,
}

/// Skips a list of `count` things that `one` skips, and tells where it was.
fn list(bytes: &[u8], pos: &mut usize, mut one: impl FnMut(&[u8], &mut usize) -> Result<()>) -> Result<(u32, Range<usize>)> {
    let count = read_leb(bytes, pos)?;
    let from = *pos;
    for _ in 0..count {
        one(bytes, pos)?;
    }
    Ok((count, from..*pos))
}

fn section(out: &mut Vec<u8>, id: u8, parts: &[&[u8]]) {
    out.push(id);
    leb_u32(out, parts.iter().map(|p| p.len() as u32).sum());
    parts.iter().for_each(|p| out.extend_from_slice(p));
}

fn counted(count: u32) -> Vec<u8> {
    let mut out = Vec::new();
    leb_u32(&mut out, count);
    out
}

impl Split {
    /// Takes the module, but for one that has anything which the compiler does not write today; that is compiled as a whole.
    pub fn new(module: &mut Vec<u8>, lazy_pass: crate::inject::LazyPass, leaves: &[u32]) -> Result<Split> {
        let leaves = leaves.to_vec();
        let mut leaf_of: HashMap<u32, Vec<u32>> = HashMap::new();
        leaves.iter().enumerate().for_each(|(leaf, &f)| leaf_of.entry(f).or_default().push(leaf as u32));
        let scripts = (leaves.len() - lazy_pass.enters.len()) as u32;
        let enters = lazy_pass.enters.clone().enumerate().map(|(i, f)| (f, scripts + i as u32)).collect();
        let mut s = Split { types: Vec::new(), params: Vec::new(), imports: Vec::new(), import_types: Vec::new(), first: 0, function_types: Vec::new(), tag_type: u32::MAX, globals: None, exports: Vec::new(), start: None,
            bodies: Vec::new(), pass: 0, run: 0, lazy_pass, leaves, leaf_of, enters, wasm: Vec::new() };
        let (wasm, mut pos) = (&module[..], 8);
        while pos < wasm.len() {
            let id = wasm[pos];
            pos += 1;
            let size = read_leb(wasm, &mut pos)? as usize;
            let end = pos + size;
            match id {
                1 => {
                    // All are functions of plain numbers.
                    list(wasm, &mut pos, |b, p| {
                        let from = *p;
                        if b[*p] != 0x60 {
                            bail!("an unexpected type");
                        }
                        *p += 1;
                        for i in 0..2 {
                            let count = read_leb(b, p)?;
                            if i == 0 {
                                s.params.push(count);
                            }
                            for _ in 0..count {
                                if !(0x7C..=0x7F).contains(&b[*p]) {
                                    bail!("an unexpected type");
                                }
                                *p += 1;
                            }
                        }
                        Ok(s.types.push(from..*p))
                    })?;
                }
                2 => {
                    for import in wasmparser::ImportSectionReader::new(BinaryReader::new(&wasm[pos..end], pos))?.into_imports_with_offsets() {
                        let (from, import) = import?;
                        match import.ty {
                            wasmparser::TypeRef::Func(ty) => s.import_types.push(ty),
                            wasmparser::TypeRef::Memory(_) => {}
                            _ => bail!("an unexpected import"),
                        }
                        s.imports.push((from..end, matches!(import.ty, wasmparser::TypeRef::Func(_))));
                    }
                    for i in 1..s.imports.len() {
                        s.imports[i - 1].0.end = s.imports[i].0.start;
                    }
                    s.first = s.import_types.len() as u32;
                }
                3 => _ = list(wasm, &mut pos, |b, p| Ok(s.function_types.push(read_leb(b, p)?)))?,
                13 => {
                    if wasm[pos..pos + 2] != [1, 0] {
                        bail!("more than one tag");
                    }
                    pos += 2;
                    s.tag_type = read_leb(wasm, &mut pos)?;
                }
                6 => s.globals = Some(pos..end),
                7 => {
                    list(wasm, &mut pos, |b, p| {
                        let from = *p;
                        let len = read_leb(b, p)? as usize;
                        *p += len;
                        let (name, kind) = (from..*p, b[*p]);
                        *p += 1;
                        Ok(s.exports.push((name, kind, read_leb(b, p)?)))
                    })?;
                }
                8 => s.start = Some(read_leb(wasm, &mut pos)?),
                10 => {
                    list(wasm, &mut pos, |b, p| {
                        let size = read_leb(b, p)? as usize;
                        s.bodies.push(*p..*p + size);
                        *p += size;
                        Ok(())
                    })?;
                }
                0 | 4 | 9 => {}
                _ => bail!("an unexpected section"),
            }
            pos = end;
        }
        if s.tag_type == u32::MAX || s.bodies.len() != s.function_types.len() || s.lazy_pass.need as usize != s.leaves.len() + s.bodies.len() {
            bail!("an unexpected module");
        }
        s.wasm = std::mem::take(module);
        s.pass = s.export("pass").context("no pass")?;
        s.run = s.export("run").context("no run")?;
        Ok(s)
    }

    /// Bytes of the module.
    pub fn size(&self) -> usize { self.wasm.len() }

    fn export(&self, name: &str) -> Option<u32> { self.exports.iter().find(|e| self.wasm[e.0.clone()].ends_with(name.as_bytes()) && e.0.len() == name.len() + 1).map(|e| e.2) }

    /// The size of the table that the parts share. Its last entry is `need`.
    pub fn entries(&self) -> u32 { self.lazy_pass.need + 1 }

    fn body(&self, f: u32) -> &[u8] { &self.wasm[self.bodies[(f - self.first) as usize].clone()] }

    /// The entry of a function in the table. Those of scripts have others too: their numbers.
    fn entry(&self, f: u32) -> u32 { self.leaves.len() as u32 + f - self.first }

    fn function(&self, entry: u32) -> Option<u32> { self.leaves.get(entry as usize).copied().or_else(|| Some(entry - self.leaves.len() as u32 + self.first).filter(|_| entry < self.lazy_pass.need)) }

    /// What a function uses; in a part (`lazy`), `pass` and `run` are other ones.
    fn uses(&self, f: u32, lazy: bool) -> Result<Uses> {
        let own = self.own(f).filter(|_| lazy);
        Uses::of(own.unwrap_or_else(|| self.body(f)), self.first, self.leaf_of.contains_key(&f))
    }

    /// In a part, what stands in place of some functions.
    fn own(&self, f: u32) -> Option<&[u8]> {
        match f {
            _ if f == self.pass => Some(&self.lazy_pass.body),
            _ if f == self.run => Some(&self.lazy_pass.run),
            _ => None,
        }
    }

    /// The functions that have to come together with these, in two parts: the first runs through once when it is called; the second has
    /// loops, with all that is called in them. Calls between the two go by way of the table.
    fn choose(&self, roots: impl Iterator<Item = u32>) -> Result<[Chosen; 2]> {
        // In which of the two each is.
        let mut chosen: HashMap<u32, ([bool; 2], Uses)> = HashMap::new();
        let mut todo: Vec<(u32, bool)> = roots.map(|f| (f, false)).collect();
        while let Some((f, busy)) = todo.pop() {
            let (places, uses) = match chosen.entry(f) {
                Entry::Occupied(known) => known.into_mut(),
                Entry::Vacant(new) => new.insert(([false; 2], self.uses(f, true)?)),
            };
            let busy = busy || uses.loops && self.own(f).is_none();
            if std::mem::replace(&mut places[busy as usize], true) {
                continue;
            }
            for call in &uses.calls {
                if busy || call.busy || self.body(call.function).len() <= SMALL && !self.enters.contains_key(&call.function) {
                    todo.push((call.function, busy || call.busy));
                }
            }
        }
        let (mut once, mut busy) = (Chosen::new(), Chosen::new());
        for (f, (places, uses)) in chosen {
            // Small ones are in both, as the table has no entry for them.
            if places == [true; 2] && !self.listed(f, &uses) {
                once.insert(f, uses.clone());
            }
            if places[1] { &mut busy } else { &mut once }.insert(f, uses);
        }
        // Every module has to set its globals.
        for part in [&mut once, &mut busy] {
            if let Some(start) = self.start.filter(|_| !part.is_empty()) {
                part.insert(start, self.uses(start, true)?);
            }
        }
        Ok([once, busy])
    }

    /// Whether a function is worth an entry in the table: small ones that run through once come along with each part that calls them.
    fn listed(&self, f: u32, uses: &Uses) -> bool { self.leaf_of.contains_key(&f) || self.body(f).len() > SMALL || uses.loops }

    /// The types and imports, of which only those are kept that something uses: Cranelift has to make a function for each type
    /// in a module. `ty` stands for a function without parameters and results.
    fn front(&self, out: &mut Vec<u8>, used: impl Iterator<Item = u32>, imports: &HashSet<u32>, table: Option<&[Vec<u8>]>) {
        let nothing = self.types.len() as u32;
        let mut types: HashSet<u32> = used.collect();
        types.extend(imports.iter().map(|&i| self.import_types[i as usize]));
        let more = table.unwrap_or_default();
        let mut bytes = counted(nothing + 2 + more.len() as u32);
        for (i, ty) in self.types.iter().enumerate() {
            bytes.extend_from_slice(if types.contains(&(i as u32)) { &self.wasm[ty.clone()] } else { &[0x60, 0, 0] });
        }
        // At `need_type`, and behind it one for imports that are not used.
        bytes.extend_from_slice(if table.is_some() { &[0x60, 1, 0x7F, 0] } else { &[0x60, 0, 0] });
        bytes.extend_from_slice(&[0x60, 0, 0]);
        more.iter().for_each(|ty| bytes.extend_from_slice(ty));
        section(out, 1, &[&bytes]);
        let mut bytes = counted(self.imports.len() as u32 + 1 + table.is_some() as u32);
        let mut function = 0;
        for (import, is_function) in &self.imports {
            if *is_function && !imports.contains(&function) {
                bytes.extend_from_slice(b"\x04lazy\x04none\x00");
                leb_u32(&mut bytes, nothing + 1);
            } else {
                bytes.extend_from_slice(&self.wasm[import.clone()]);
            }
            function += *is_function as u32;
        }
        bytes.extend_from_slice(b"\x04lazy\x03tag\x04\x00");
        leb_u32(&mut bytes, self.tag_type);
        if table.is_some() {
            bytes.extend_from_slice(b"\x04lazy\x05table\x01\x70\x01");
            leb_u32(&mut bytes, self.entries());
            leb_u32(&mut bytes, self.entries());
        }
        section(out, 2, &[&bytes]);
    }

    /// The module with its tag imported, and without what nothing in it uses.
    pub fn whole(&self) -> Result<Code> {
        use rayon::prelude::*;
        let all: Vec<Uses> = (0..self.bodies.len()).into_par_iter().map(|i| self.uses(self.first + i as u32, false)).collect::<Result<_>>()?;
        let mut used = vec![false; self.bodies.len()];
        let mut todo: Vec<u32> = [Some(self.run), Some(self.pass), self.start].into_iter().flatten().collect();
        while let Some(f) = todo.pop() {
            let i = (f - self.first) as usize;
            if !std::mem::replace(&mut used[i], true) {
                todo.extend(all[i].calls.iter().map(|c| c.function));
            }
        }
        let uses = || all.iter().zip(&used).filter(|(_, used)| **used).map(|(uses, _)| uses);
        let imports = uses().flat_map(|u| u.imports.iter().copied()).collect();
        let types = uses().flat_map(|u| u.types.iter().copied()).chain(self.function_types.iter().zip(&used).filter(|(_, used)| **used).map(|(ty, _)| *ty)).chain([self.tag_type]);
        let mut out = Vec::with_capacity(self.wasm.len() + 16);
        out.extend_from_slice(&self.wasm[..8]);
        self.front(&mut out, types, &imports, None);
        let mut pos = 8;
        while pos < self.wasm.len() {
            let (from, id) = (pos, self.wasm[pos]);
            pos += 1;
            let size = read_leb(&self.wasm, &mut pos)? as usize;
            pos += size;
            match id {
                0 | 1 | 2 | 4 | 9 | 13 => {}
                3 => {
                    let mut types = counted(self.bodies.len() as u32);
                    self.function_types.iter().zip(&used).for_each(|(ty, used)| leb_u32(&mut types, if *used { *ty } else { self.types.len() as u32 + 1 }));
                    section(&mut out, 3, &[&types]);
                }
                7 => self.export_section(&mut out, |f| f),
                10 => {
                    let mut code = Vec::with_capacity(size);
                    leb_u32(&mut code, self.bodies.len() as u32);
                    for (body, used) in self.bodies.iter().zip(&used) {
                        let body = if *used { &self.wasm[body.clone()] } else { &[0, 0x0B] };
                        leb_u32(&mut code, body.len() as u32);
                        code.extend_from_slice(body);
                    }
                    section(&mut out, 10, &[&code]);
                }
                _ => out.extend_from_slice(&self.wasm[from..pos]),
            }
        }
        Ok(Code { wasm: out, first_script: self.first_script() })
    }

    /// What the host asks for.
    fn export_section(&self, out: &mut Vec<u8>, new: impl Fn(u32) -> u32) {
        let (mut exports, mut count) = (Vec::new(), 0);
        for (name, kind, index) in &self.exports {
            if *kind != 0 || [self.run, self.pass].contains(index) {
                count += 1;
                exports.extend_from_slice(&self.wasm[name.clone()]);
                exports.push(*kind);
                leb_u32(&mut exports, if *kind == 0 { new(*index) } else { *index });
            }
        }
        section(out, 7, &[&counted(count), &exports]);
    }

    /// The compiler puts those that belong to no script in front of them all.
    fn first_script(&self) -> u32 { self.leaves.iter().copied().min().unwrap_or(u32::MAX) }

    /// A module of some functions. The first part also has what the host calls.
    fn part(&self, chosen: &Chosen, first: bool, there: &[bool]) -> Code {
        let mut own: Vec<u32> = chosen.keys().copied().collect();
        own.sort_unstable();
        // In the old order.
        let new = |f: u32| self.first + own.binary_search(&f).unwrap() as u32;
        let ty = |f: u32| self.function_types[(f - self.first) as usize];
        // Behind them come functions that call any of a type, the last argument being its entry in the table, and one for `enter`.
        // Their types are those with one more parameter.
        let away = || chosen.values().flat_map(|u| &u.calls).map(|c| c.function).filter(|f| !chosen.contains_key(f));
        let mut any: Vec<(u32, bool)> = away().map(|f| (ty(f), self.enters.contains_key(&f))).collect();
        any.sort_unstable();
        any.dedup();
        let need_type = self.types.len() as u32;
        let more: Vec<Vec<u8>> = any.iter().map(|&(ty, _)| {
            let (old, params) = (&self.wasm[self.types[ty as usize].clone()], self.params[ty as usize]);
            let (mut out, mut at) = (vec![0x60], 1);
            leb_u32(&mut out, params + 1);
            let _ = read_leb(old, &mut at);
            let results = at + params as usize;
            out.extend_from_slice(&old[at..results]);
            out.push(0x7F);
            out.extend_from_slice(&old[results..]);
            out
        }).collect();

        let mut out = Vec::with_capacity(own.iter().map(|&f| self.body(f).len()).sum::<usize>() + 4096);
        out.extend_from_slice(&self.wasm[..8]);
        let types = chosen.values().flat_map(|u| u.types.iter().copied()).chain(own.iter().map(|&f| ty(f))).chain(any.iter().map(|a| a.0)).chain([self.tag_type]);
        self.front(&mut out, types, &chosen.values().flat_map(|u| u.imports.iter().copied()).collect(), Some(&more));
        let mut types = counted((own.len() + any.len()) as u32);
        own.iter().for_each(|&f| leb_u32(&mut types, ty(f)));
        (0..any.len() as u32).for_each(|i| leb_u32(&mut types, need_type + 2 + i));
        section(&mut out, 3, &[&types]);
        if let Some(globals) = &self.globals {
            section(&mut out, 6, &[&self.wasm[globals.clone()]]);
        }
        if first {
            self.export_section(&mut out, new);
        }
        if let Some(start) = self.start {
            section(&mut out, 8, &[&counted(new(start))]);
        }
        let (mut elements, mut count) = (Vec::new(), 0);
        for &f in own.iter().filter(|f| self.listed(**f, &chosen[f]) && !there[(**f - self.first) as usize]) {
            for entry in self.leaf_of.get(&f).into_iter().flatten().copied().chain([self.entry(f)]) {
                count += 1;
                elements.extend_from_slice(&[0, 0x41]);
                leb_i32(&mut elements, entry);
                elements.extend_from_slice(&[0x0B, 1]);
                leb_u32(&mut elements, new(f));
            }
        }
        section(&mut out, 9, &[&counted(count), &elements]);

        let mut code = counted((own.len() + any.len()) as u32);
        for &f in &own {
            let (old, mut body, mut copied) = (self.own(f).unwrap_or_else(|| self.body(f)), Vec::new(), 0);
            for call in &chosen[&f].calls {
                body.extend_from_slice(&old[copied..call.at - 1]);
                copied = call.at + call.len;
                if chosen.contains_key(&call.function) {
                    body.push(0x10);
                    leb_u32(&mut body, new(call.function));
                } else {
                    let enter = self.enters.get(&call.function);
                    body.push(0x41);
                    leb_i32(&mut body, enter.copied().unwrap_or_else(|| self.entry(call.function)));
                    body.push(0x10);
                    let i = any.binary_search(&(ty(call.function), enter.is_some())).unwrap();
                    leb_u32(&mut body, self.first + (own.len() + i) as u32);
                }
            }
            body.extend_from_slice(&old[copied..]);
            leb_u32(&mut code, body.len() as u32);
            code.extend_from_slice(&body);
        }
        for &(ty, enter) in &any {
            let body = self.call_any(ty, enter);
            leb_u32(&mut code, body.len() as u32);
            code.extend_from_slice(&body);
        }
        section(&mut out, 10, &[&code]);
        Code { wasm: out, first_script: self.first + own.partition_point(|&f| f < self.first_script()) as u32 }
    }

    /// Calls a function by its entry in the table, where it may have to be put first.
    fn call_any(&self, ty: u32, enter: bool) -> Vec<u8> {
        let params = self.params[ty as usize];
        let (mut entry, mut check) = (vec![0x20], Vec::new());
        leb_u32(&mut entry, params);
        check.extend_from_slice(&entry);
        check.extend_from_slice(&[0x25, 0, 0xD1, 0x04, 0x40]);
        check.extend_from_slice(&entry);
        check.push(0x41);
        leb_i32(&mut check, self.lazy_pass.need);
        check.push(0x11);
        leb_u32(&mut check, self.types.len() as u32);
        check.extend_from_slice(&[0, 0x0B]);
        if enter {
            return crate::inject::enter_any(ty, &check);
        }
        let mut out = vec![0];
        out.extend_from_slice(&check);
        for i in 0..params {
            out.push(0x20);
            leb_u32(&mut out, i);
        }
        out.extend_from_slice(&entry);
        out.push(0x11);
        leb_u32(&mut out, ty);
        out.extend_from_slice(&[0, 0x0B]);
        out
    }

    /// The modules to begin with, or `None` where they would have most of the code.
    pub fn first_parts(&self, flags: impl Iterator<Item = u32>, mode: Mode) -> Result<Option<FirstParts>> {
        let all: usize = self.bodies.iter().map(|b| b.len()).sum();
        if mode == Mode::Auto && all < LEAST {
            return Ok(None);
        }
        let mut there = vec![false; self.bodies.len()];
        let chosen = self.choose([self.run, self.pass].into_iter().chain(flags.filter_map(|leaf| self.leaves.get(leaf as usize).copied())))?;
        let size: usize = chosen.iter().flat_map(|part| part.keys()).map(|&f| self.body(f).len()).sum();
        if mode == Mode::Auto && size > all / 4 * 3 {
            return Ok(None);
        }
        let codes = self.parts(&chosen, true, &there);
        self.listed_of(&chosen).for_each(|i| there[i] = true);
        Ok(Some(FirstParts { codes, there, size, next: self.next(&chosen) }))
    }

    /// The modules for what was chosen. `there`: what others have already.
    fn parts(&self, chosen: &[Chosen; 2], first: bool, there: &[bool]) -> [Option<Code>; 2] {
        let one = |i: usize, first| (!chosen[i].is_empty()).then(|| self.part(&chosen[i], first, there));
        [one(0, first), one(1, false)]
    }

    /// Those of what was chosen that the table leads to.
    fn listed_of<'a>(&'a self, chosen: &'a [Chosen; 2]) -> impl Iterator<Item = usize> + 'a { chosen.iter().flatten().filter(|(f, uses)| self.listed(**f, uses)).map(|(f, _)| (f - self.first) as usize) }

    /// What the chosen ones call by way of the table, in the order of their code.
    fn next(&self, chosen: &[Chosen; 2]) -> Vec<u32> {
        let mut all: Vec<(&u32, &Uses)> = chosen.iter().flatten().collect();
        all.sort_unstable_by_key(|(f, _)| **f);
        all.iter().flat_map(|(_, uses)| &uses.calls).map(|call| self.enters.get(&call.function).map_or(call.function, |&leaf| self.leaves[leaf as usize])).collect()
    }
}

pub struct FirstParts {
    /// That with `run` and `pass`, and the other one.
    pub codes: [Option<Code>; 2],
    pub there: Vec<bool>,
    /// Bytes of their functions.
    pub size: usize,
    /// What they may call soon.
    pub next: Vec<u32>,
}

/// How long compiling takes here, to tell whether waiting for the whole module is quicker than compiling another part.
pub struct Pace {
    /// Milliseconds for each byte, as the first parts took them.
    pub each: f64,
    /// Milliseconds that went into parts since the whole module was begun.
    pub spent: f64,
}

/// A number that is not negative, as `i32.const` takes it.
fn leb_i32(out: &mut Vec<u8>, mut v: u32) {
    while v >= 0x40 {
        out.push((v & 0x7F) as u8 | 0x80);
        v >>= 7;
    }
    out.push(v as u8);
}

/// A project that runs in parts.
pub struct Parts {
    pub split: Arc<Split>,
    /// By function: whether some part that is linked has it.
    pub there: Vec<bool>,
    pub ahead: Ahead,
    /// What parts and the whole module import.
    pub linker: Linker<Host>,
    pub whole: Option<Whole>,
    pub mode: Mode,
    pub frames: u32,
    pub pace: Pace,
    /// The whole module, once it was needed in the middle of a frame.
    pub arrived: Option<Instance>,
}

/// The whole module when it is compiled, and where its functions are.
pub type Whole = mpsc::Receiver<Result<(Module, Order)>>;

/// Gets a thread ready that compiles the whole module, once the sender is told to, and leaves the processor to the project.
fn compile_whole(engine: &wasmtime::Engine, split: &Arc<Split>) -> Result<(mpsc::Sender<()>, Whole)> {
    let ((start, started), (send, receive)) = (mpsc::channel(), mpsc::channel());
    let (engine, split) = (engine.clone(), split.clone());
    std::thread::Builder::new().name("compile".into()).spawn(move || {
        if started.recv().is_ok() {
            // What compiling the parts took is not to add to the peak.
            crate::engine::trim();
            let _ = send.send(crate::engine::compile_project(&engine, split.wasm.len(), true, || split.whole()));
        }
    })?;
    Ok((start, receive))
}

/// Compiles parts before they are needed, on the processors that the project leaves idle: what those that are there call, then what
/// these call and so on. The whole module, most of which does not run at first, begins only when nothing is left to do.
/// Otherwise the project would wait for its own parts at half the speed.
pub struct Ahead(Arc<Shared>);

#[derive(Default)]
struct Shared {
    plan: Mutex<Plan>,
    news: Condvar,
}

#[derive(Default)]
struct Plan {
    /// Functions that are about to be needed: scripts that were started, and what a part calls that was waited for.
    asked: VecDeque<u32>,
    /// Those that may be, as something calls them.
    guessed: VecDeque<u32>,
    /// By function: the job that has it, 0 for none.
    taken: Vec<u32>,
    jobs: u32,
    /// With whether it was only guessed that they are needed.
    done: HashMap<u32, (Result<[Option<Module>; 2]>, bool)>,
    /// How many jobs run here.
    running: usize,
    /// Begins the whole module.
    whole: Option<mpsc::Sender<()>>,
    began: Option<Instant>,
    /// Whether the project waits for a part now, and since when it does not.
    waits: bool,
    since: Option<Instant>,
    /// The first frames are over: what is called by what is called is no longer worth it.
    later: bool,
    closed: bool,
}

/// The job of the parts that the project begins with, and of all that it compiles itself.
const OWN: u32 = u32::MAX;
/// A project that needs nothing for this long gets the whole module next, even in its first frame.
const QUIET: Duration = Duration::from_millis(4);
/// From this frame on, only what the project starts or waits for is compiled before the whole module.
const GUESSES: u32 = 5;
/// The whole module begins in this frame at the latest.
const LATEST: u32 = 30;
/// The whole module of a smaller project (bytes) is there so soon that nothing is guessed.
const SOON: usize = 128 << 10;
/// Bytes of functions that a job is made of, if there are that many: each module costs some time of its own.
const JOB: usize = 6 << 10;

impl Plan {
    /// Claims what was chosen for a job; what others had before.
    fn take(&mut self, split: &Split, chosen: &[Chosen; 2], job: u32) -> Vec<bool> {
        let before = self.taken.iter().map(|&j| j != 0).collect();
        for i in split.listed_of(chosen) {
            if self.taken[i] == 0 {
                self.taken[i] = job;
            }
        }
        before
    }

    /// Whether that was still to do.
    fn begin_whole(&mut self) -> bool {
        let Some(start) = self.whole.take() else { return false };
        self.began = Some(Instant::now());
        start.send(()).is_ok()
    }

    fn free(&self, split: &Split, f: u32) -> bool { self.taken[(f - split.first) as usize] == 0 }
}

impl Ahead {
    /// `whole`: whether to compile the whole module at all.
    pub fn begin(engine: &wasmtime::Engine, split: &Arc<Split>, first: &FirstParts, whole: bool) -> Result<(Ahead, Option<Whole>)> {
        let (start, whole) = if whole { Some(compile_whole(engine, split)?) } else { None }.unzip();
        let cores = std::thread::available_parallelism().map_or(1, |n| n.get());
        // With a single processor, compiling what may not be needed would only take time from what is.
        // Neither is it worth it where the whole module takes hardly longer than its parts: each thread keeps memory of its own.
        let small = split.size() < SOON;
        let guessed = if cores > 1 && !small { first.next.iter().copied().collect() } else { VecDeque::new() };
        let plan = Plan { guessed, taken: first.there.iter().map(|&there| if there { OWN } else { 0 }).collect(), whole: start, since: Some(Instant::now()), ..Plan::default() };
        let ahead = Ahead(Arc::new(Shared { plan: Mutex::new(plan), news: Condvar::new() }));
        for _ in 0..if small { 1 } else { (cores - 1).clamp(1, 3) } {
            let (shared, engine, split) = (ahead.0.clone(), engine.clone(), split.clone());
            std::thread::Builder::new().name("ahead".into()).spawn(move || shared.work(&engine, &split))?;
        }
        Ok((ahead, whole))
    }

    fn plan(&self) -> MutexGuard<'_, Plan> { self.0.plan.lock().unwrap() }

    /// The project goes on; `next` may be needed before what was planned.
    fn go_on(&self, next: impl DoubleEndedIterator<Item = u32>) {
        let mut plan = self.plan();
        if std::thread::available_parallelism().is_ok_and(|n| n.get() > 1) {
            next.rev().for_each(|f| plan.asked.push_front(f));
        }
        (plan.waits, plan.since) = (false, Some(Instant::now()));
        self.0.news.notify_all();
    }
}

impl Drop for Ahead {
    fn drop(&mut self) {
        self.plan().closed = true;
        self.0.news.notify_all();
    }
}

impl Shared {
    fn work(&self, engine: &wasmtime::Engine, split: &Split) {
        let Ok(pool) = rayon::ThreadPoolBuilder::new().num_threads(1).build() else { return };
        let mut plan = self.plan.lock().unwrap();
        while !plan.closed {
            let (mut roots, mut size) = (Vec::new(), 0);
            let guessed = plan.asked.is_empty();
            while size < JOB && let Some(f) = if guessed { plan.guessed.pop_front() } else { plan.asked.pop_front() } {
                if plan.free(split, f) && !roots.contains(&f) {
                    size += split.body(f).len();
                    roots.push(f);
                }
            }
            if roots.is_empty() {
                if !guessed {
                    continue;
                }
                let quiet = plan.since.map_or(Duration::ZERO, |since| since.elapsed());
                if plan.whole.is_none() || plan.waits || plan.running > 0 {
                    plan = self.news.wait(plan).unwrap();
                } else if quiet < QUIET {
                    plan = self.news.wait_timeout(plan, QUIET - quiet).unwrap().0;
                } else {
                    plan.begin_whole();
                }
                continue;
            }
            // Choosing takes a while for large functions, but not as long as doing the same twice.
            let Ok(chosen) = split.choose(roots.into_iter()) else { continue };
            plan.jobs += 1;
            let job = plan.jobs;
            let before = plan.take(split, &chosen, job);
            if !plan.later {
                plan.guessed.extend(split.next(&chosen));
            }
            plan.running += 1;
            drop(plan);
            let [once, busy] = split.parts(&chosen, false, &before);
            // The project may wait for this one, so it has to end in any case.
            let compile = std::panic::AssertUnwindSafe(|| crate::engine::compile_parts(engine, once, busy, Some(&pool)));
            let compiled = std::panic::catch_unwind(compile).unwrap_or_else(|_| Err(anyhow::anyhow!("the compiler failed")));
            plan = self.plan.lock().unwrap();
            plan.done.insert(job, (compiled.map(|(once, busy)| [once, busy]), guessed));
            plan.running -= 1;
            self.news.notify_all();
        }
    }
}

/// Compiles the function with this entry in the table, and what else is about to be needed.
pub fn need(cx: &mut Cx, entry: u32) -> Result<()> {
    let Some(mut parts) = cx.data_mut().parts.take() else { bail!("function {entry} is missing") };
    let result = provide(cx, &mut parts, entry);
    cx.data_mut().parts = Some(parts);
    result
}

fn provide(cx: &mut Cx, parts: &mut Parts, entry: u32) -> Result<()> {
    let split = &parts.split;
    let wanted = split.function(entry).context("no such function")?;
    if matches!(parts.mode, Mode::Wait | Mode::Auto) {
        // Once parts would have taken as long as the rest of the whole module does, that is waited for. It is compiled better than most
        // of a part, which takes twice as long.
        let size = split.body(wanted).len();
        let began = parts.ahead.plan().began;
        let rest = split.size() as f64 * parts.pace.each * 2.0 - began.map_or(0.0, ms);
        let wait = parts.mode == Mode::Wait || began.is_some() && parts.pace.spent + size as f64 * parts.pace.each > rest;
        if crate::direct::usable() && arrive(cx, parts, wait)? {
            return Ok(());
        }
    }
    let begun = Instant::now();
    let split = parts.split.clone();
    let wanted = (wanted - split.first) as usize;
    let mut plan = parts.ahead.plan();
    plan.waits = true;
    let (modules, next) = match plan.taken[wanted] {
        0 => {
            let chosen = split.choose([wanted as u32 + split.first].into_iter())?;
            let before = plan.take(&split, &chosen, OWN);
            drop(plan);
            let [once, busy] = split.parts(&chosen, false, &before);
            let (once, busy) = crate::engine::compile_parts(cx.engine(), once, busy, None)?;
            split.listed_of(&chosen).for_each(|i| parts.there[i] |= !before[i]);
            ([once, busy], split.next(&chosen))
        }
        OWN => bail!("function {entry} has no entry"),
        job => {
            let modules = loop {
                match plan.done.remove(&job) {
                    Some((modules, _)) => break modules?,
                    None => plan = parts.ahead.0.news.wait(plan).unwrap(),
                }
            };
            plan.taken.iter_mut().zip(&mut parts.there).filter(|(taken, _)| **taken == job).for_each(|(taken, there)| (*taken, *there) = (OWN, true));
            drop(plan);
            (modules, Vec::new())
        }
    };
    for module in modules.iter().flatten() {
        crate::engine::perf_map("part", module);
        link(cx, &mut parts.linker, module)?;
    }
    parts.pace.spent = if parts.ahead.plan().began.is_some() { parts.pace.spent + ms(begun) } else { 0.0 };
    if !parts.there[wanted] {
        bail!("function {entry} has no entry");
    }
    let threads = running(cx, &split);
    parts.ahead.go_on(next.into_iter().chain(threads));
    Ok(())
}

fn ms(since: Instant) -> f64 { since.elapsed().as_secs_f64() * 1e3 }

/// The functions of threads that have their turn soon.
fn running(cx: &Cx, split: &Split) -> Vec<u32> {
    let c = cx.data().threads.ctl;
    let m = Mem(cx.data().wasm().memory.data(cx));
    let list = m.u32(c + ctl::LIST);
    let threads = (0..m.u32(c + ctl::LEN)).map(|i| m.u32(list + i * 4)).filter(|&p| p != 0 && m.u32(p + thread::STATE) == state::RUNNING);
    let mut functions: Vec<u32> = threads.filter_map(|p| split.leaves.get(m.u32(p + thread::LEAF_FUNC) as usize).copied()).collect();
    // Each once, in the order of the threads: clones run the same.
    let mut seen = HashSet::new();
    functions.retain(|&f| seen.insert(f));
    functions
}

/// Takes the whole module, if it is compiled or `wait` is set, while code of some part is on the stack: that goes on, but all
/// calls by way of the table lead to the whole module from now on.
fn arrive(cx: &mut Cx, parts: &mut Parts, wait: bool) -> Result<bool> {
    let Some(whole) = &parts.whole else { return Ok(false) };
    if wait {
        parts.ahead.plan().begin_whole();
    }
    let received = if wait { whole.recv().ok() } else { whole.try_recv().ok() };
    let Some(received) = received else { return Ok(false) };
    parts.whole = None;
    let Ok((module, order)) = received else { return Ok(false) };
    crate::engine::perf_map("project", &module);
    let instance = link(cx, &mut parts.linker, &module)?;
    let wasmtime::Extern::Table(table) = parts.linker.get(&mut *cx, "lazy", "table")? else { bail!("no table") };
    let run = instance.get_func(&mut *cx, "run").context("no run")?;
    // SAFETY: a `Func` points to such a record as long as its store lives.
    let context = unsafe { *run.to_raw(&*cx).cast::<crate::direct::FuncRef>() }.context;
    let split = parts.split.clone();
    // For the type of each, some function that has it.
    let engine = cx.engine().clone();
    let samples: Vec<Func> = split.types.iter().map(|ty| {
        let bytes = &split.wasm[ty.clone()];
        let mut pos = 1;
        let mut values = || -> Result<Vec<ValType>> {
            (0..read_leb(bytes, &mut pos)?).map(|_| {
                pos += 1;
                Ok(match bytes[pos - 1] { 0x7F => ValType::I32, 0x7E => ValType::I64, 0x7D => ValType::F32, _ => ValType::F64 })
            }).collect()
        };
        let ty = FuncType::new(&engine, values()?, values()?);
        Ok(Func::new(&mut *cx, ty, |_, _, _| Err(wasmtime::Error::msg("called from outside"))))
    }).collect::<Result<_>>()?;
    let base = module.text().as_ptr();
    let mut places = vec![None; split.bodies.len()];
    for f in module.functions() {
        if let Some(place) = f.index.as_u32().checked_sub(split.first).and_then(|i| places.get_mut(i as usize)) {
            *place = Some(f.offset);
        }
    }
    let mut records = std::mem::take(&mut cx.data_mut().leaves);
    for (i, &ty) in split.function_types.iter().enumerate() {
        let f = split.first + i as u32;
        let Some(offset) = places[(order.index(f) - split.first) as usize] else { continue };
        // SAFETY: the machine code of a function of this type, with the instance that it belongs to. The store keeps both. It
        // is only called by way of the table, by compiled code.
        let func = unsafe { records.with_context(&mut *cx, samples[ty as usize], base.add(offset).cast(), (), context) };
        for entry in split.leaf_of.get(&f).into_iter().flatten().copied().chain([split.entry(f)]) {
            table.set(&mut *cx, entry as u64, Ref::Func(Some(func)))?;
        }
    }
    cx.data_mut().leaves = records;
    parts.there.fill(true);
    parts.arrived = Some(instance);
    Ok(true)
}

/// A script starts for the first time on some target. It has its turn after others, so there is time to compile it meanwhile.
pub fn soon(cx: &Cx, script: u32) {
    let Some(parts) = &cx.data().parts else { return };
    let Some(&f) = parts.split.leaves.get(script as usize).filter(|&&f| !parts.there[(f - parts.split.first) as usize]) else { return };
    let mut plan = parts.ahead.plan();
    if plan.free(&parts.split, f) && !plan.asked.contains(&f) {
        plan.asked.push_back(f);
        parts.ahead.0.news.notify_one();
    }
}

/// Before the host calls `run` for a script itself.
pub fn ensure(cx: &mut Cx, script: i32) -> Result<()> {
    let missing = cx.data().parts.as_ref().is_some_and(|p| p.split.leaves.get(script as usize).is_some_and(|&f| !p.there[(f - p.split.first) as usize]));
    if missing { need(cx, script as u32) } else { Ok(()) }
}

/// Between two frames: goes on with the whole module once it is there.
pub fn settle(cx: &mut Cx) -> Result<()> {
    let Some(parts) = &mut cx.data_mut().parts else { return Ok(()) };
    if let Some(instance) = parts.arrived {
        cx.data_mut().parts = None;
        return attach(cx, &instance);
    }
    parts.frames += 1;
    if parts.frames == GUESSES {
        let mut plan = parts.ahead.plan();
        plan.later = true;
        plan.guessed.clear();
        let unused: Vec<u32> = plan.done.iter().filter(|(_, (_, guessed))| *guessed).map(|(job, _)| *job).collect();
        plan.done.retain(|_, (_, guessed)| !*guessed);
        plan.taken.iter_mut().filter(|job| unused.contains(job)).for_each(|job| *job = 0);
        parts.ahead.0.news.notify_all();
    }
    if matches!(parts.mode, Mode::Frame(n) if parts.frames > n) || parts.frames > LATEST {
        parts.ahead.plan().begin_whole();
    }
    let Some(whole) = &parts.whole else { return Ok(()) };
    let module = match parts.mode {
        Mode::Frame(n) if parts.frames <= n => return Ok(()),
        Mode::Frame(_) => whole.recv().map_err(|_| mpsc::TryRecvError::Disconnected),
        _ => whole.try_recv(),
    };
    let module = match module {
        Err(mpsc::TryRecvError::Empty) => return Ok(()),
        Ok(Ok((module, _))) => module,
        // The parts can do all that it could.
        _ => {
            parts.whole = None;
            return Ok(());
        }
    };
    let mut parts = cx.data_mut().parts.take().unwrap();
    crate::engine::perf_map("project", &module);
    let instance = link(cx, &mut parts.linker, &module)?;
    attach(cx, &instance)
}

/// The module with all that it imports. What this host does not know records its calls and answers zero.
pub fn link(cx: &mut Cx, linker: &mut Linker<Host>, module: &Module) -> Result<Instance> {
    for import in module.imports() {
        if import.module() != "h" || linker.get(&mut *cx, "h", import.name()).is_ok() {
            continue;
        }
        let wasmtime::ExternType::Func(ty) = import.ty() else { continue };
        let name = import.name().to_string();
        let results: Vec<ValType> = ty.results().collect();
        let key = name.clone();
        let func = Func::new(&mut *cx, ty, move |mut caller, _args, out| {
            *caller.data_mut().missing.entry(key.clone()).or_default() += 1;
            for (slot, ty) in out.iter_mut().zip(&results) {
                *slot = Val::default_for_ty(ty).unwrap_or(Val::I32(0));
            }
            Ok(())
        });
        linker.define(&mut *cx, "h", &name, func)?;
    }
    Ok(linker.instantiate(&mut *cx, module)?)
}

/// Defines what `Split` adds to the imports.
pub fn define(linker: &mut Linker<Host>, store: &mut Store<Host>, split: &Split) -> Result<()> {
    let engine = store.engine().clone();
    let need = Func::wrap(&mut *store, |mut caller: Caller<Host>, entry: i32| need(&mut caller.as_context_mut(), entry as u32).map_err(wasmtime::Error::from_anyhow));
    let entries = split.entries();
    let table = Table::new(&mut *store, TableType::new(RefType::FUNCREF, entries, Some(entries))?, Ref::Func(None))?;
    table.set(&mut *store, entries as u64 - 1, Ref::Func(Some(need)))?;
    let tag = Tag::new(&mut *store, &TagType::new(FuncType::new(&engine, [], [])))?;
    let none = Func::wrap(&mut *store, || {});
    linker.define(&mut *store, "lazy", "table", table)?.define(&mut *store, "lazy", "tag", tag)?.define(&mut *store, "lazy", "none", none)?;
    Ok(())
}

/// From now on, the host calls this instance.
pub fn attach(cx: &mut Cx, instance: &Instance) -> Result<()> {
    let (run, pass) = (instance.get_typed_func(&mut *cx, "run")?, instance.get_typed_func(&mut *cx, "pass")?);
    let wasm = cx.data_mut().wasm.as_mut().unwrap();
    (wasm.run, wasm.pass) = (Some(run), Some(pass));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Functions: 0 is imported; 1 `run`, 2 `pass`, 3 a script that calls 4 once and 5 in a loop; 5 calls 6.
    fn module() -> Split {
        let ty = |t: &[u8]| t.to_vec();
        let mut wasm = b"\0asm\x01\0\0\0".to_vec();
        section(&mut wasm, 1, &[&[4], &ty(&[0x60, 0, 0]), &[0x60, 2, 0x7F, 0x7F, 1, 0x7F], &[0x60, 1, 0x7F, 0], &[0x60, 3, 0x7F, 0x7F, 0x7F, 1, 0x7F]]);
        section(&mut wasm, 2, &[b"\x02\x01h\x03now\x00\x00\x01h\x04none\x00\x02"]);
        section(&mut wasm, 3, &[&[6, 3, 0, 1, 0, 0, 0]]);
        section(&mut wasm, 13, &[&[1, 0, 0]]);
        section(&mut wasm, 7, &[b"\x02\x03run\x00\x02\x04pass\x00\x03"]);
        let nops = [1u8; SMALL];
        let code = |parts: &[&[u8]]| {
            let body = parts.concat();
            [counted(body.len() as u32), body].concat()
        };
        let bodies = [
            code(&[&[0, 0x41, 0, 0x0B]]),
            code(&[&[0, 0x0B]]),
            code(&[&[0, 0x10, 5, 0x03, 0x40, 0x0B, 0x02, 0x40, 0x03, 0x40, 0x10, 6, 0x0B, 0x0B, 0x41, 0, 0x0B]]),
            code(&[&[0], &nops, &[0x10, 0, 0x0B]]),
            code(&[&[0], &nops, &[0x10, 7, 0x0B]]),
            code(&[&[0], &nops, &[0x0B]]),
        ];
        section(&mut wasm, 10, &[&[6], &bodies.concat()]);
        let lazy_pass = crate::inject::LazyPass { body: vec![0, 0x0B], run: vec![0, 0x41, 0, 0x0B], need: 7, enters: 0..0 };
        let split = Split::new(&mut wasm, lazy_pass, &[4]).unwrap();
        assert!(wasm.is_empty());
        split
    }

    fn sorted(chosen: &Chosen) -> Vec<u32> {
        let mut all: Vec<u32> = chosen.keys().copied().collect();
        all.sort();
        all
    }

    #[test]
    fn loops_come_with_all_that_they_call() {
        let split = module();
        // The script has a loop besides the one that leads to where it goes on.
        let [once, busy] = split.choose([split.run, split.pass, 4].into_iter()).unwrap();
        assert_eq!((sorted(&once), sorted(&busy)), (vec![2, 3], vec![4, 5, 6, 7]));
        // A function without loops comes alone, by its entry behind that of the script.
        assert_eq!((split.function(0), split.function(1 + 3), split.function(7)), (Some(4), Some(5), None));
        let [once, busy] = split.choose([6].into_iter()).unwrap();
        assert_eq!((sorted(&once), sorted(&busy)), (vec![6], vec![]));
    }

    /// What is called both once and in a loop is in both parts if the table has no entry for it, else in that with the loops.
    #[test]
    fn the_table_has_all_that_is_called_by_way_of_it() {
        let mut split = module();
        let (small, large) = (7, 6);
        // 6 calls 7: make 7 small.
        let at = split.bodies[(small - split.first) as usize].start;
        split.wasm[at + SMALL] = 0;
        split.bodies[(small - split.first) as usize] = at + SMALL..at + SMALL + 2;
        let [once, busy] = split.choose([4, large].into_iter()).unwrap();
        assert_eq!((sorted(&once), sorted(&busy)), (vec![7], vec![4, 5, 6, 7]));
        for part in [&once, &busy] {
            for call in part.values().flat_map(|uses| &uses.calls) {
                assert!(part.contains_key(&call.function) || split.listed(call.function, &split.uses(call.function, true).unwrap()));
            }
        }
    }

    #[test]
    fn parts_are_valid_and_import_what_they_use() {
        let split = module();
        let features = wasmparser::WasmFeatures::default() | wasmparser::WasmFeatures::EXCEPTIONS;
        let mut there = vec![false; 6];
        for (roots, first) in [(vec![2, 3], true), (vec![4], false), (vec![5], false), (vec![6], false)] {
            let chosen = split.choose(roots.into_iter()).unwrap();
            for code in split.parts(&chosen, first, &there).iter().flatten() {
                wasmparser::Validator::new_with_features(features).validate_all(&code.wasm).unwrap();
            }
            split.listed_of(&chosen).for_each(|i| there[i] = true);
        }
        assert_eq!(there, [false, false, true, true, true, true]);
        let whole = split.whole().unwrap().wasm;
        wasmparser::Validator::new_with_features(features).validate_all(&whole).unwrap();
        let names = |wasm: &[u8]| -> Vec<String> {
            let payload = wasmparser::Parser::new(0).parse_all(wasm).find_map(|p| if let wasmparser::Payload::ImportSection(s) = p.unwrap() { Some(s) } else { None }).unwrap();
            payload.into_imports().map(|i| i.unwrap().name.to_string()).collect()
        };
        // Nothing that `run` and `pass` lead to calls an import here.
        assert_eq!(names(&whole), ["none", "none", "tag"]);
        let part = split.part(&split.choose([5].into_iter()).unwrap()[0], false, &there).wasm;
        assert_eq!(names(&part), ["now", "none", "tag", "table"]);
    }
}
