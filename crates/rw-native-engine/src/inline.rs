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
const MOST_BUSY: u32 = 160;
const MOST_BYTES: usize = 1800;
/// A function grows by at most so many bytes.
const MOST_GROWTH: usize = 12_000;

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
    /// It has no loop, as a call makes no difference to those that have, and nothing that would be hard to copy.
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
                states[g] == State::Done && body.plain && body.busy <= MOST_BUSY && body.bytes.len() <= MOST_BYTES && results.len() <= 1 && params.iter().chain(results).all(|&ty| zero(ty).is_some())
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
                    Operator::Block { .. } | Operator::If { .. } => depth += 1,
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
