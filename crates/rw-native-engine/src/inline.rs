//! Copies small functions of a project into what calls them.
//!
//! Many projects are cut into small custom blocks, and a call costs more than what some of them do: values go through memory
//! before and after it, what was found out about them is asked for again, and a loop with a call in it keeps nothing
//! in registers that a call may change. Neither Cranelift nor V8 copies functions of a module unasked.
//!
//! This is done last, with code that has its hints already. A copy is a block: its parameters and its other locals get locals
//! of the caller, `return` leaves the block, and all else stays as it is.

use crate::exnref::{leb_u32, read_leb};
use anyhow::Result;
use wasmparser::{BinaryReader, FunctionBody, Operator, ValType};

/// What is copied has at most so many operators that are not cold, and so many bytes.
const MOST_BUSY: u32 = 400;
const MOST_BYTES: usize = 4000;
/// As many where the function is called from one place only, not counting cold ones. Then the copy is all that runs.
const MOST_ONCE: (u32, usize) = (800, 6000);
/// A function grows by at most so many bytes.
const MOST_GROWTH: usize = 30_000;

/// A call in the code of a function to another one of the module.
pub struct Call {
    /// Where its operator is.
    pub at: u32,
    /// The function, without the imports, by its old place.
    pub function: u32,
    pub cold: bool,
}

/// The code of a function as it goes into the module.
pub struct Body {
    pub bytes: Vec<u8>,
    pub hints: Vec<(u32, bool)>,
    pub calls: Vec<Call>,
    /// How many of its operators are not cold.
    pub busy: u32,
    /// It has nothing that would be hard to copy.
    pub plain: bool,
}

/// Parameters and results.
pub type Signature = (Vec<ValType>, Vec<ValType>);

/// `signature`: by the old place of a function.
pub fn copy_small<'a>(bodies: &mut [Body], signature: impl Fn(usize) -> &'a Signature) -> Result<()> {
    #[derive(Clone, Copy, PartialEq)]
    enum State {
        New,
        /// It waits for what it calls. A call to one of these goes round in a circle.
        Open,
        Done,
    }
    let mut places = vec![0u32; bodies.len()];
    for call in bodies.iter().flat_map(|body| &body.calls).filter(|call| !call.cold) {
        places[call.function as usize] += 1;
    }
    let mut states = vec![State::New; bodies.len()];
    let mut open: Vec<(usize, usize)> = Vec::new();
    for first in 0..bodies.len() {
        if states[first] == State::New {
            states[first] = State::Open;
            open.push((first, 0));
        }
        while let Some((f, next)) = open.last_mut() {
            if let Some(call) = bodies[*f].calls.get(*next) {
                *next += 1;
                let to = call.function as usize;
                if states[to] == State::New {
                    states[to] = State::Open;
                    open.push((to, 0));
                }
                continue;
            }
            let f = *f;
            open.pop();
            let fits = |g: usize| {
                let (body, (params, results)) = (&bodies[g], signature(g));
                let (busy, bytes) = if places[g] == 1 { MOST_ONCE } else { (MOST_BUSY, MOST_BYTES) };
                states[g] == State::Done && body.plain && body.busy <= busy && body.bytes.len() <= bytes && results.len() <= 1 && params.iter().chain(results).all(|&ty| zero(ty).is_some())
            };
            let mut room = MOST_GROWTH;
            let mut copied: Vec<usize> = Vec::new();
            for (k, call) in bodies[f].calls.iter().enumerate() {
                let g = call.function as usize;
                if !call.cold && fits(g) && let Some(left) = room.checked_sub(bodies[g].bytes.len()) {
                    room = left;
                    copied.push(k);
                }
            }
            if !copied.is_empty() {
                bodies[f] = copy(bodies, f, &copied, &signature)?;
            }
            states[f] = State::Done;
        }
    }
    Ok(())
}

/// The runtime with copies of its small functions. It comes without hints.
pub fn runtime(module: &[u8]) -> Result<Vec<u8>> {
    use wasmparser::{Parser, Payload, TypeRef};
    let (mut signatures, mut types, mut imports, mut bodies) = (Vec::new(), Vec::new(), 0, Vec::new());
    let mut code_at = 0..0;
    for payload in Parser::new(0).parse_all(module) {
        match payload? {
            Payload::TypeSection(section) => {
                for ty in section.into_iter_err_on_gc_types() {
                    let ty = ty?;
                    signatures.push((ty.params().to_vec(), ty.results().to_vec()));
                }
            }
            Payload::ImportSection(section) => {
                for import in section.into_imports() {
                    imports += matches!(import?.ty, TypeRef::Func(_)) as u32;
                }
            }
            Payload::FunctionSection(section) => types = section.into_iter().collect::<Result<Vec<u32>, _>>()?,
            Payload::CodeSectionStart { range, .. } => code_at = range,
            Payload::CodeSectionEntry(body) => {
                let bytes = body.as_bytes().to_vec();
                let (mut calls, mut busy, mut plain) = (Vec::new(), 0, true);
                for (op, range) in crate::exnref::ops(&FunctionBody::new(BinaryReader::new(&bytes, 0)))? {
                    busy += 1;
                    match op {
                        Operator::Call { function_index } if function_index >= imports => calls.push(Call { at: range.start as u32, function: function_index - imports, cold: false }),
                        Operator::Loop { .. } | Operator::TryTable { .. } | Operator::ReturnCall { .. } | Operator::ReturnCallIndirect { .. } => plain = false,
                        _ => {}
                    }
                }
                bodies.push(Body { bytes, hints: Vec::new(), calls, busy, plain });
            }
            _ => {}
        }
    }
    copy_small(&mut bodies, |f| &signatures[types[f] as usize])?;
    let mut code = Vec::with_capacity(module.len() * 2);
    leb_u32(&mut code, bodies.len() as u32);
    for body in &bodies {
        leb_u32(&mut code, body.bytes.len() as u32);
        code.extend_from_slice(&body.bytes);
    }
    // The old size is written right in front of the section, in as few bytes as can be or in five.
    let mut out = module[..code_at.start].to_vec();
    let mut size = Vec::new();
    leb_u32(&mut size, code_at.len() as u32);
    let length = [size.len(), 5].into_iter().find(|n| out[code_at.start - n - 1] == 10).ok_or_else(|| anyhow::anyhow!("no code section"))?;
    out.truncate(code_at.start - length);
    leb_u32(&mut out, code.len() as u32);
    out.extend_from_slice(&code);
    out.extend_from_slice(&module[code_at.end..]);
    Ok(out)
}

/// The code that puts zero on the stack.
fn zero(ty: ValType) -> Option<&'static [u8]> {
    Some(match ty {
        ValType::I32 => &[0x41, 0],
        ValType::I64 => &[0x42, 0],
        ValType::F32 => &[0x43, 0, 0, 0, 0],
        ValType::F64 => &[0x44, 0, 0, 0, 0, 0, 0, 0, 0],
        ValType::V128 => &[0xFD, 0x0C, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        ValType::Ref(_) => return None,
    })
}

fn code(ty: ValType) -> u8 {
    match ty {
        ValType::I32 => 0x7F,
        ValType::I64 => 0x7E,
        ValType::F32 => 0x7D,
        ValType::F64 => 0x7C,
        ValType::V128 => 0x7B,
        ValType::Ref(_) => unreachable!("`zero` knows no such type"),
    }
}

/// The groups of locals of a body, and where its operators begin.
fn locals(bytes: &[u8]) -> Result<(Vec<(u32, ValType)>, usize)> {
    let mut reader = FunctionBody::new(BinaryReader::new(bytes, 0)).get_locals_reader()?;
    let mut groups = Vec::new();
    for _ in 0..reader.get_count() {
        groups.push(reader.read()?);
    }
    Ok((groups, reader.original_position()))
}

/// The function with copies in place of these calls.
fn copy<'a>(bodies: &[Body], f: usize, copied: &[usize], signature: &impl Fn(usize) -> &'a Signature) -> Result<Body> {
    let caller = &bodies[f];
    let (own, first) = locals(&caller.bytes)?;
    let mut count = signature(f).0.len() as u32 + own.iter().map(|group| group.0).sum::<u32>();
    // The locals of each function that is copied, once however often that is: every copy sets them before it reads them.
    let mut places: Vec<(usize, u32, Vec<ValType>)> = Vec::new();
    let mut groups: Vec<(u32, ValType)> = Vec::new();
    let mut plain = caller.plain;
    for &k in copied {
        let g = caller.calls[k].function as usize;
        if places.iter().any(|place| place.0 == g) {
            continue;
        }
        let of = locals(&bodies[g].bytes)?.0;
        let types: Vec<ValType> = signature(g).0.iter().copied().chain(of.iter().flat_map(|&(n, ty)| std::iter::repeat_n(ty, n as usize))).collect();
        for &ty in &types {
            match groups.last_mut() {
                Some((n, last)) if *last == ty => *n += 1,
                _ => groups.push((1, ty)),
            }
        }
        plain &= types.len() < 200;
        places.push((g, count, types));
        count += places[places.len() - 1].2.len() as u32;
    }

    let mut out = Vec::with_capacity(caller.bytes.len() + 4 * MOST_BYTES);
    let mut pos = 0;
    let old = read_leb(&caller.bytes, &mut pos)?;
    leb_u32(&mut out, old + groups.len() as u32);
    out.extend_from_slice(&caller.bytes[pos..first]);
    for (n, ty) in groups {
        leb_u32(&mut out, n);
        out.push(code(ty));
    }
    let (mut hints, mut calls, mut busy) = (Vec::new(), Vec::new(), caller.busy);
    let mut old_hints = caller.hints.iter().peekable();
    // What is copied of the caller up to here, and where that is now.
    let mut from = first;
    for (k, call) in caller.calls.iter().enumerate() {
        let at = call.at as usize;
        while let Some((hint, likely)) = old_hints.next_if(|hint| hint.0 < call.at) {
            hints.push(((*hint as usize - from + out.len()) as u32, *likely));
        }
        let now = (at - from + out.len()) as u32;
        if !copied.contains(&k) {
            calls.push(Call { at: now, ..*call });
            continue;
        }
        out.extend_from_slice(&caller.bytes[from..at]);
        from = at + 1;
        read_leb(&caller.bytes, &mut from)?;
        let g = call.function as usize;
        let (_, base, types) = places.iter().find(|place| place.0 == g).expect("all of them have a place");
        busy += bodies[g].busy;
        paste(&bodies[g], *base, types, signature(g), &mut out, &mut hints, &mut calls)?;
    }
    for (hint, likely) in old_hints {
        hints.push(((*hint as usize - from + out.len()) as u32, *likely));
    }
    out.extend_from_slice(&caller.bytes[from..]);
    Ok(Body { bytes: out, hints, calls, busy, plain })
}

/// One copy, whose locals are those of the caller from `base` on. The arguments are on the stack.
fn paste(body: &Body, base: u32, types: &[ValType], (params, results): &Signature, out: &mut Vec<u8>, hints: &mut Vec<(u32, bool)>, calls: &mut Vec<Call>) -> Result<()> {
    let set = |out: &mut Vec<u8>, op: u8, local: u32| {
        out.push(op);
        leb_u32(out, base + local);
    };
    for k in (0..params.len()).rev() {
        set(out, 0x21, k as u32);
    }
    for (k, &ty) in types.iter().enumerate().skip(params.len()) {
        out.extend_from_slice(zero(ty).expect("asked before"));
        set(out, 0x21, k as u32);
    }
    out.push(0x02);
    out.push(results.first().map_or(0x40, |&ty| code(ty)));
    let (mut depth, mut old_hints, mut old_calls) = (0u32, body.hints.iter().peekable(), body.calls.iter().peekable());
    for (op, range) in crate::exnref::ops(&FunctionBody::new(BinaryReader::new(&body.bytes, 0)))? {
        while let Some((_, likely)) = old_hints.next_if(|hint| hint.0 as usize == range.start) {
            hints.push((out.len() as u32, *likely));
        }
        if let Some(call) = old_calls.next_if(|call| call.at as usize == range.start) {
            calls.push(Call { at: out.len() as u32, ..*call });
        }
        match op {
            Operator::LocalGet { local_index } => set(out, 0x20, local_index),
            Operator::LocalSet { local_index } => set(out, 0x21, local_index),
            Operator::LocalTee { local_index } => set(out, 0x22, local_index),
            Operator::Return => {
                out.push(0x0C);
                leb_u32(out, depth);
            }
            _ => {
                match op {
                    Operator::Block { .. } | Operator::Loop { .. } | Operator::If { .. } => depth += 1,
                    // The last one ends the block that the copy is.
                    Operator::End => depth = depth.wrapping_sub(1),
                    _ => {}
                }
                out.extend_from_slice(&body.bytes[range]);
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use wasm_encoder::{BlockType, CodeSection, ExportKind, ExportSection, Function, FunctionSection, InstructionSink, Module, TypeSection, ValType};

    struct Maker {
        random: u64,
        code: Function,
        /// By type: i32, i64, f64.
        locals: Vec<ValType>,
        /// What the functions made so far take and give back.
        others: Vec<(Vec<ValType>, Option<ValType>)>,
        result: Option<ValType>,
        around: u32,
    }

    const TYPES: [ValType; 3] = [ValType::I32, ValType::I64, ValType::F64];

    impl Maker {
        fn below(&mut self, end: u32) -> u32 {
            self.random = self.random.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            (self.random >> 33) as u32 % end
        }

        fn put(&mut self) -> InstructionSink<'_> { self.code.instructions() }

        fn value(&mut self, ty: ValType, depth: u32) {
            let own: Vec<u32> = (0..self.locals.len() as u32).filter(|&l| self.locals[l as usize] == ty).collect();
            let kind = self.below(if depth == 0 { 3 } else { 8 });
            let calls: Vec<u32> = (0..self.others.len() as u32).filter(|&f| self.others[f as usize].1 == Some(ty)).collect();
            match kind {
                0 | 1 if !own.is_empty() => {
                    let local = own[self.below(own.len() as u32) as usize];
                    self.put().local_get(local);
                }
                3 | 4 if !calls.is_empty() => {
                    let f = calls[self.below(calls.len() as u32) as usize];
                    for ty in self.others[f as usize].0.clone() {
                        self.value(ty, depth - 1);
                    }
                    self.put().call(f);
                }
                5 => {
                    // Whether a number is NaN gets a hint.
                    match self.locals.iter().position(|&own| own == ValType::F64) {
                        Some(local) if self.below(2) == 0 => _ = self.put().local_get(local as u32).local_get(local as u32).f64_ne(),
                        _ => self.value(ValType::I32, depth - 1),
                    }
                    self.put().if_(BlockType::Result(ty));
                    self.around += 1;
                    self.value(ty, depth - 1);
                    self.put().else_();
                    self.value(ty, depth - 1);
                    self.put().end();
                    self.around -= 1;
                }
                6 | 7 => {
                    self.value(ty, depth - 1);
                    self.value(ty, depth - 1);
                    match ty {
                        ValType::I32 => self.put().i32_add(),
                        ValType::I64 => self.put().i64_sub(),
                        _ => self.put().f64_mul(),
                    };
                }
                _ => {
                    let n = self.below(9) as i32 - 2;
                    match ty {
                        ValType::I32 => self.put().i32_const(n),
                        ValType::I64 => self.put().i64_const(n as i64),
                        _ => self.put().f64_const((n as f64 / 4.0).into()),
                    };
                }
            }
        }

        fn leave(&mut self) {
            if self.below(2) == 0 {
                if let Some(ty) = self.result {
                    self.value(ty, 1);
                }
                self.put().return_();
            } else if self.around > 0 {
                let to = self.below(self.around);
                self.put().br(to);
            }
        }

        fn statements(&mut self, depth: u32) {
            for _ in 0..1 + self.below(4) {
                match self.below(if depth == 0 { 2 } else { 5 }) {
                    2 => {
                        self.value(ValType::I32, 2);
                        self.put().if_(BlockType::Empty);
                        self.around += 1;
                        self.statements(depth - 1);
                        if self.below(3) == 0 {
                            self.leave();
                        }
                        self.put().end();
                        self.around -= 1;
                    }
                    3 => {
                        self.put().block(BlockType::Empty);
                        self.around += 1;
                        self.statements(depth - 1);
                        self.value(ValType::I32, 1);
                        let to = self.below(self.around);
                        self.put().br_table([0, to], to / 2);
                        self.put().end();
                        self.around -= 1;
                    }
                    _ => {
                        let local = self.below(self.locals.len() as u32);
                        self.value(self.locals[local as usize], 2);
                        if self.below(2) == 0 { _ = self.put().local_set(local) } else { _ = self.put().local_tee(local).drop() }
                    }
                }
            }
        }
    }

    /// Some functions that each may call the ones before, and one that calls all of them again and again.
    fn random_module(seed: u64) -> (Vec<u8>, Option<ValType>) {
        let (mut types, mut functions, mut code, mut exports) = (TypeSection::new(), FunctionSection::new(), CodeSection::new(), ExportSection::new());
        let mut maker = Maker { random: seed.wrapping_mul(0x9E37_79B9_7F4A_7C15), code: Function::new([]), locals: Vec::new(), others: Vec::new(), result: None, around: 0 };
        let count = 3 + maker.below(6);
        for f in 0..count {
            let last = f + 1 == count;
            let params: Vec<ValType> = if last { vec![ValType::I32, ValType::F64] } else { (0..maker.below(4)).map(|_| TYPES[maker.below(3) as usize]).collect() };
            let own: Vec<ValType> = (0..1 + maker.below(5)).map(|_| TYPES[maker.below(3) as usize]).collect();
            maker.result = if last { Some(ValType::I64) } else { (maker.below(4) > 0).then(|| TYPES[maker.below(3) as usize]) };
            maker.locals = params.iter().chain(&own).copied().collect();
            let counter = maker.locals.len() as u32;
            maker.code = Function::new_with_locals_types(own.into_iter().chain([ValType::I32]));
            types.ty().function(params.clone(), maker.result);
            functions.function(f);
            let turns = if last { 5 } else { (maker.below(8) == 0) as i32 * 3 };
            if turns > 0 {
                maker.put().i32_const(turns).local_set(counter).loop_(BlockType::Empty);
            }
            maker.statements(2);
            for g in 0..if last { f } else { 0 } {
                let (params, result) = maker.others[g as usize].clone();
                params.iter().for_each(|&ty| maker.value(ty, 1));
                maker.put().call(g);
                if let Some(ty) = result {
                    match maker.locals.iter().position(|&own| own == ty) {
                        Some(local) => maker.put().local_set(local as u32),
                        None => maker.put().drop(),
                    };
                }
            }
            if turns > 0 {
                maker.put().local_get(counter).i32_const(1).i32_sub().local_tee(counter).br_if(0).end();
            }
            if let Some(ty) = maker.result {
                maker.value(ty, 2);
            }
            maker.put().end();
            code.function(&maker.code);
            maker.others.push((params, maker.result));
        }
        exports.export("f", ExportKind::Func, count - 1);
        let mut module = Module::new();
        module.section(&types).section(&functions).section(&exports).section(&code);
        (module.finish(), maker.result)
    }

    /// Modules with copies do the same as without, all that calls a small function has a copy of it, and each hint is
    /// in front of a branch.
    #[test]
    fn copies_do_the_same() {
        let engine = crate::engine::engine().unwrap();
        let (mut calls, mut kept) = (0, 0);
        for seed in 0..std::env::var("SEEDS").ok().and_then(|n| n.parse().ok()).unwrap_or(400) {
            let wasm = random_module(seed).0;
            let new = crate::hints::add(&wasm, Some(0)).unwrap().0;
            let run = |wasm: &[u8]| -> Vec<i64> {
                let module = wasmtime::Module::new(&engine, wasm).unwrap_or_else(|e| panic!("seed {seed}: {e:?}"));
                let mut store = wasmtime::Store::new(&engine, ());
                let f = wasmtime::Instance::new(&mut store, &module, &[]).unwrap().get_typed_func::<(i32, f64), i64>(&mut store, "f").unwrap();
                [(0, 0.0), (1, 1.5), (-3, f64::NAN), (7, -0.25)].map(|args| f.call(&mut store, args).unwrap()).to_vec()
            };
            assert_eq!(run(&wasm), run(&new), "seed {seed}");
            let count = |wasm: &[u8]| {
                let (mut n, mut hinted, mut bodies) = (0, Vec::new(), Vec::new());
                for payload in wasmparser::Parser::new(0).parse_all(wasm) {
                    match payload.unwrap() {
                        wasmparser::Payload::CodeSectionEntry(body) => {
                            n += crate::exnref::ops(&body).unwrap().iter().filter(|(op, _)| matches!(op, wasmparser::Operator::Call { .. })).count();
                            bodies.push(body.as_bytes().to_vec());
                        }
                        wasmparser::Payload::CustomSection(section) => {
                            if let wasmparser::KnownCustom::BranchHints(hints) = section.as_known() {
                                for of in hints {
                                    let of = of.unwrap();
                                    hinted.extend(of.hints.into_iter().map(|hint| (of.func as usize, hint.unwrap().func_offset as usize)));
                                }
                            }
                        }
                        _ => {}
                    }
                }
                for (f, at) in hinted {
                    assert!(matches!(bodies[f][at], 0x04 | 0x0D), "seed {seed}: a hint for {:#x}", bodies[f][at]);
                }
                n
            };
            calls += count(&wasm);
            kept += count(&new);
        }
        // Those with loops stay as they are.
        assert!(kept * 2 < calls, "{kept} of {calls} calls are left");
    }
}
