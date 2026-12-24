//! Tells Cranelift which parts of a project's code hardly ever run, with the standard section
//! `metadata.code.branch_hint`.
//!
//! The compiler's fast paths all look alike: compute with floats, look whether the result is NaN, and only
//! then do it again the exact way with calls into the runtime. Without a hint those calls count as much as
//! the fast path, and every value that lives past one is kept in memory, because calls keep no float register.
//! With it the slow paths are moved out of the way, and only they save and restore registers.
//!
//! These shapes are recognized. What the code does stays the same.
//!
//! - `x != x` (or several of them joined with `or`) as the condition of an `if` or `br_if`: x is seldom NaN.
//! - `if A else B` where only one arm calls the runtime: that one is the slow path.
//! - `if A else B` where one arm reads memory and the other is but a constant: an index outside a list.
//! - `if A else B` where one arm is a plain value and the other tests it for NaN: lists that hold only numbers.
//!
//! A hint makes one basic block cold, and Cranelift does not conclude that those behind it are cold as well.
//! So where a slow path has blocks of its own, each begins with `block; i32.const 1; br_if 0; end` and a hint
//! that the branch is not taken, which makes what follows cold.
//!
//! Some shapes of the fast paths themselves are written anew, because Cranelift makes much of them:
//!
//! - `x == x ? x : 0` becomes an `if` that is seldom taken instead of a `select`, which takes three jumps.
//! - Whether any of several numbers is NaN is asked once, of their sum, in front of a slow path. The sum is
//!   also NaN for ∞ and -∞; then the slow path runs, which is right for every value.
//! - The remainder of a division by a power of two is found with one test instead of two (`remainder`).
//!
//! As all of the code is written anew here, its functions are also put in the order of order.rs.

use crate::exnref::{leb_u32, read_leb};
use crate::order::Order;
use anyhow::Result;
use rayon::prelude::*;
use wasmparser::{FunctionBody, Operator, Parser, Payload};

/// Returns the module with the hints in front of its code, and without the names of its functions.
/// Also tells where its functions are now. `first_script`: the number of the first function that comes from the project, where no table tells.
pub fn add(module: &[u8], first_script: Option<u32>) -> Result<(Vec<u8>, Order)> {
    // Functions that the compiler itself puts first, before the first one that a table holds, are the exact
    // versions of its operators; calling one is as good as calling the runtime.
    let mut first_script = first_script.unwrap_or(u32::MAX);
    // The number of parameters by type, and the types of the functions with code.
    let (mut params, mut types) = (Vec::new(), Vec::new());
    let mut runtime = Vec::new();
    // But these of them are the fast way themselves.
    let mut fast = Vec::new();
    // The sections in front of the code, and the functions, by their old places.
    let (mut sections, mut before, mut bodies) = (Vec::new(), Vec::new(), Vec::new());
    let mut order = Order::unchanged(0, 0);
    for payload in Parser::new(0).parse_all(module) {
        let payload = payload?;
        if let Some((id @ 1.., range)) = payload.as_section() {
            sections.push((id, range));
        }
        match payload {
            Payload::ImportSection(imports) => {
                for import in imports.into_imports() {
                    let import = import?;
                    if let wasmparser::TypeRef::Func(_) = import.ty {
                        runtime.push(import.module == "rt");
                    }
                }
            }
            Payload::TypeSection(section) => {
                for group in section {
                    for ty in group?.into_types() {
                        params.push(if let wasmparser::CompositeInnerType::Func(f) = ty.composite_type.inner { f.params().len() as u32 } else { 0 });
                    }
                }
            }
            Payload::FunctionSection(section) => types = section.into_iter().collect::<Result<Vec<u32>, _>>()?,
            Payload::ElementSection(elements) => {
                for element in elements {
                    if let wasmparser::ElementItems::Functions(list) = element?.items {
                        for f in list {
                            first_script = first_script.min(f?);
                        }
                    }
                }
            }
            Payload::CodeSectionStart { count, range, .. } => {
                let (mut sizes, mut pos) = (Vec::with_capacity(count as usize), range.start);
                read_leb(module, &mut pos)?;
                for _ in 0..count {
                    sizes.push(read_leb(module, &mut pos)? as usize);
                    pos += sizes[sizes.len() - 1];
                }
                sections.pop();
                let imports = runtime.len() as u32;
                order = Order::new(imports, &sizes);
                let all = sections.drain(..);
                let ordered = all.as_slice().iter().map(|(id, range)| Ok(order.section(*id, &module[range.clone()])?.map(|new| (*id, new)))).collect::<Result<Option<Vec<_>>>>()?;
                before = ordered.unwrap_or_else(|| {
                    order = Order::unchanged(imports, sizes.len());
                    all.map(|(id, range)| (id, module[range].to_vec())).collect()
                });
            }
            Payload::CodeSectionEntry(body) => bodies.push(body),
            Payload::CustomSection(section) if section.name() == "name" => {
                for part in wasmparser::NameSectionReader::new(wasmparser::BinaryReader::new(section.data(), section.data_offset())) {
                    if let Ok(wasmparser::Name::Function(names)) = part {
                        let known = names.into_iter().flatten().take_while(|n| n.index < first_script);
                        fast.extend(known.filter(|n| ["sin", "cos", "append"].contains(&n.name)).map(|n| n.index));
                    }
                }
            }
            _ => {}
        }
    }
    if bodies.is_empty() {
        return Ok((module.to_vec(), order));
    }
    let is_slow = |f: u32| runtime.get(f as usize).copied().unwrap_or(f < first_script && !fast.contains(&f));
    let one = |(body, ty): (&FunctionBody, &u32)| {
        let ops = crate::exnref::ops(body)?;
        rewrite(body, params[*ty as usize], &ops, &cold_arms(&ops, &is_slow), &order)
    };
    let functions = bodies.par_iter().zip(&types).map(one).collect::<Result<Vec<_>>>()?;
    let (mut hints, mut hinted, mut code) = (Vec::new(), 0u32, Vec::with_capacity(module.len()));
    leb_u32(&mut code, functions.len() as u32);
    for (place, &f) in order.old.iter().enumerate() {
        let (body, own) = &functions[f as usize];
        leb_u32(&mut code, body.len() as u32);
        code.extend_from_slice(body);
        if !own.is_empty() {
            hinted += 1;
            leb_u32(&mut hints, (runtime.len() + place) as u32);
            leb_u32(&mut hints, own.len() as u32);
            for &(offset, taken) in own {
                leb_u32(&mut hints, offset);
                hints.extend_from_slice(&[1, taken as u8]);
            }
        }
    }
    let mut out = Vec::with_capacity(module.len() + hints.len() + code.len() / 8);
    out.extend_from_slice(&module[..8]);
    let mut put = |id: u8, parts: &[&[u8]]| {
        out.push(id);
        leb_u32(&mut out, parts.iter().map(|p| p.len() as u32).sum());
        parts.iter().for_each(|p| out.extend_from_slice(p));
    };
    before.iter().for_each(|(id, bytes)| put(*id, &[bytes]));
    let mut count = Vec::new();
    leb_u32(&mut count, hinted);
    put(0, &[b"\x19metadata.code.branch_hint", &count, &hints]);
    put(10, &[&code]);
    // What follows the code.
    sections.into_iter().for_each(|(id, range)| put(id, &[&module[range]]));
    Ok((out, order))
}

/// Which arm of an `if`, if any, or whether the target of a `br_if`, is cold.
#[derive(Clone, Copy, Default, PartialEq)]
enum Cold {
    #[default]
    None,
    Then,
    Else,
}

/// What one arm of an `if` holds, nested blocks included.
#[derive(Clone, Copy, Default)]
struct Arm {
    calls: bool,
    loads: bool,
    tests_nan: bool,
    constants: u32,
    operators: u32,
}

impl Arm {
    fn is_constant(&self) -> bool { self.operators == 1 && self.constants == 1 }

    /// Whether this arm runs seldom, seeing the other one.
    fn is_slow(&self, other: &Arm) -> bool {
        self.calls && !other.calls || self.is_constant() && other.loads || self.tests_nan && other.operators == 1 && other.constants == 0
    }
}

/// A block that is open while the operators go by.
struct Open {
    /// Its operator, if it is an `if` that nothing is known about so far.
    undecided: Option<usize>,
    arms: [Arm; 2],
    has_else: bool,
}

type Op<'a> = (Operator<'a>, std::ops::Range<usize>);

/// By the index of the operator.
fn cold_arms(ops: &[Op], is_slow: &impl Fn(u32) -> bool) -> Vec<Cold> {
    let mut cold = vec![Cold::None; ops.len()];
    let mut open: Vec<Open> = Vec::new();
    for (i, (op, _)) in ops.iter().enumerate() {
        let mut nothing = Arm::default();
        let arm = open.last_mut().map_or(&mut nothing, |o| &mut o.arms[o.has_else as usize]);
        if !matches!(op, Operator::Else | Operator::End) {
            arm.operators += 1;
        }
        match op {
            Operator::If { .. } => {
                let nan = is_nan(&ops[..i]).is_some();
                if nan {
                    cold[i] = Cold::Then;
                }
                open.push(Open { undecided: (!nan).then_some(i), arms: Default::default(), has_else: false });
            }
            Operator::BrIf { .. } if is_nan(&ops[..i]).is_some() => cold[i] = Cold::Then,
            Operator::Block { .. } | Operator::Loop { .. } | Operator::TryTable { .. } => open.push(Open { undecided: None, arms: Default::default(), has_else: false }),
            Operator::Else => {
                if let Some(o) = open.last_mut() {
                    o.has_else = true;
                }
            }
            Operator::End => {
                let Some(o) = open.pop() else { continue };
                let [then, other] = o.arms;
                if let (Some(at), true) = (o.undecided, o.has_else) {
                    cold[at] = if then.is_slow(&other) {
                        Cold::Then
                    } else if other.is_slow(&then) {
                        Cold::Else
                    } else {
                        Cold::None
                    };
                }
                if let Some(outer) = open.last_mut() {
                    let to = &mut outer.arms[outer.has_else as usize];
                    for arm in o.arms {
                        to.calls |= arm.calls;
                        to.loads |= arm.loads;
                        to.operators += arm.operators;
                    }
                }
            }
            Operator::Call { function_index } => arm.calls |= is_slow(*function_index),
            Operator::F64Load { .. } | Operator::I64Load { .. } => arm.loads = true,
            Operator::F64Const { .. } | Operator::I64Const { .. } | Operator::I32Const { .. } => arm.constants += 1,
            Operator::F64Eq => {
                if let [.., (Operator::LocalGet { local_index: a }, _), (Operator::LocalGet { local_index: b }, _)] = &ops[..i] {
                    arm.tests_nan |= a == b;
                }
            }
            _ => {}
        }
    }
    cold
}

/// Whether the value on top after these operators is `x != x` or several such joined with `or`: the operators
/// before it.
fn is_nan<'a, 'b>(ops: &'a [Op<'b>]) -> Option<&'a [Op<'b>]> {
    match ops {
        [rest @ .., (Operator::LocalGet { local_index: a } | Operator::LocalTee { local_index: a }, _), (Operator::LocalGet { local_index: b }, _), (Operator::F64Ne, _)] if a == b => Some(rest),
        [rest @ .., (Operator::LocalGet { local_index: a }, _), (Operator::F64ReinterpretI64, _), (Operator::LocalGet { local_index: b }, _), (Operator::F64ReinterpretI64, _), (Operator::F64Ne, _)]
            if a == b =>
        {
            Some(rest)
        }
        [rest @ .., (Operator::I32Or, _)] => is_nan(is_nan(rest)?),
        _ => None,
    }
}

/// How many operators from here on are the test whether any of several numbers is NaN, right before an `if`
/// for that case: `a != a`, `b != b`, `or` and so on. The numbers are put into `locals`.
fn any_nan(ops: &[Op], cold: &[Cold], locals: &mut Vec<u32>) -> Option<usize> {
    let one = |i: usize| match ops.get(i..i + 3)? {
        [(Operator::LocalGet { local_index: a }, _), (Operator::LocalGet { local_index: b }, _), (Operator::F64Ne, _)] if a == b => Some(*a),
        _ => None,
    };
    locals.clear();
    locals.push(one(0)?);
    let mut i = 3;
    while let (Some(local), Some((Operator::I32Or, _))) = (one(i), ops.get(i + 3)) {
        locals.push(local);
        i += 4;
    }
    (locals.len() > 1 && matches!(ops.get(i), Some((Operator::If { .. }, _))) && cold[i] == Cold::Then).then_some(i)
}

/// The dividend, divisor and result of `r = x - floor(x / k) * k; r > 0 and |x| < 2^31` in front of an `if`, when
/// the operators from here on are that. The first x, which `-` takes, is already there. The compiler makes this of
/// remainders by a power of two (with `x * (1 / k)`), where V8 is faster with two tests than with one; for others it
/// does what is done here itself.
///
/// `x * i`, with i the least number that is no less than 1 / k, serves as well as `x / k` there, for whole k below
/// 2^21. Its floor q is at most 1 away from that of x / k, and q * k is exact. So for x >= 0, where q can only be
/// too large, it is right unless `r` is negative; for x < 0, where it can only be too small, unless `r` is k or
/// more. A `r` that passes is the exact remainder, rounded once, as the slow path has it for every x.
///
/// Those two cases have a test of their own, first the one for x >= 0. It may let through a remainder of 0, which
/// for x < 0 would have to be -0, and asks for x >= 0 and x < 2^31 with one comparison of its bits.
fn remainder(ops: &[Op]) -> Option<(u32, f64, u32)> {
    use Operator::*;
    let [(LocalGet { local_index: x }, _), (F64Const { value: by }, _), (F64Div | F64Mul, _), (F64Floor, _), (F64Const { value: k }, _), (F64Mul, _), (F64Sub, _), (LocalTee { local_index: r }, _), (F64Const { value: zero }, _), (F64Gt, _), (LocalGet { local_index: x2 }, _), (F64Abs, _), (F64Const { value: limit }, _), (F64Lt, _), (I32And, _), (If { .. }, _)] =
        ops.get(..REMAINDER + 1)?
    else {
        return None;
    };
    let (by, k) = (f64::from_bits(by.bits()), f64::from_bits(k.bits()));
    let whole = (1.0..2097152.0).contains(&k) && k.trunc() == k;
    // By a power of two the compiler multiplies already.
    let divides = if matches!(ops[2].0, F64Mul) { k.log2().trunc() == k.log2() && by == 1.0 / k } else { by == k };
    (whole && divides && x == x2 && x != r && zero.bits() == 0 && limit.bits() == LIMIT.to_bits()).then_some((*x, k, *r))
}

/// The operators that `remainder` looks at, without the `if`.
const REMAINDER: usize = 15;
const LIMIT: f64 = 2147483648.0;

/// The least number that is no less than 1 / k.
fn inverse(k: f64) -> f64 {
    let near = 1.0 / k;
    // Whether near * k, exactly, is less than 1.
    if near.mul_add(k, -1.0) < 0.0 { near.next_up() } else { near }
}

/// The local `x` of `x == x ? x : 0`, when the operators from here on are that, `x` being set by the first.
fn nan_to_zero(ops: &[Op]) -> Option<u32> {
    match ops.get(..6)? {
        [(Operator::LocalTee { local_index: x }, _), (Operator::F64Const { value }, _), (Operator::LocalGet { local_index: a }, _), (Operator::LocalGet { local_index: b }, _), (Operator::F64Eq, _), (Operator::Select, _)]
            if x == a && x == b && value.bits() == 0 =>
        {
            Some(*x)
        }
        _ => None,
    }
}

/// The function's new body, and its hints: offsets from the start of the body, and whether the branch is likely.
fn rewrite(body: &FunctionBody, params: u32, ops: &[Op], cold: &[Cold], order: &Order) -> Result<(Vec<u8>, Vec<(u32, bool)>)> {
    let (start, bytes) = (body.range().start, body.as_bytes());
    let first = ops.first().map_or(bytes.len(), |(_, r)| r.start - start);
    let mut out = Vec::with_capacity(bytes.len() + bytes.len() / 8);
    // One more local, for sums.
    let mut pos = 0;
    let groups = read_leb(bytes, &mut pos)?;
    leb_u32(&mut out, groups + 1);
    out.extend_from_slice(&bytes[pos..first]);
    out.extend_from_slice(&[1, 0x7C]);
    let mut sum = params;
    for group in body.get_locals_reader()? {
        sum += group?.0;
    }
    let mut numbers = Vec::new();
    // Up to where the operators are replaced already.
    let mut done = 0;
    let mut hints = Vec::new();
    // For each open block: whether what is around it is cold, and whether its arms are.
    let mut open: Vec<(bool, [bool; 2])> = Vec::new();
    // Whether the code here is cold.
    let mut now = false;
    let mark = |out: &mut Vec<u8>, hints: &mut Vec<(u32, bool)>| {
        out.extend_from_slice(&[0x02, 0x40, 0x41, 0x01]);
        hints.push((out.len() as u32, false));
        out.extend_from_slice(&[0x0D, 0x00, 0x0B]);
    };
    for (i, (op, range)) in ops.iter().enumerate() {
        if i < done {
            continue;
        }
        if !now {
            if let Some(count) = any_nan(&ops[i..], &cold[i..], &mut numbers) {
                for (n, local) in numbers.iter().enumerate() {
                    out.push(0x20);
                    leb_u32(&mut out, *local);
                    if n > 0 {
                        out.push(0xA0);
                    }
                }
                out.push(0x22);
                leb_u32(&mut out, sum);
                out.push(0x20);
                leb_u32(&mut out, sum);
                out.push(0x62);
                done = i + count;
                continue;
            }
            if let Some((x, k, r)) = remainder(&ops[i..]) {
                let number = |out: &mut Vec<u8>, n: f64| {
                    out.push(0x44);
                    out.extend_from_slice(&n.to_le_bytes());
                };
                // i64.const (signed LEB128) and i64.lt_u
                let below = |out: &mut Vec<u8>, bits: u64| {
                    out.push(0x42);
                    let mut rest = bits as i64;
                    while !(-64..64).contains(&rest) {
                        out.push(rest as u8 | 0x80);
                        rest >>= 7;
                    }
                    out.extend_from_slice(&[rest as u8 & 0x7F, 0x54]);
                };
                out.push(0x20);
                leb_u32(&mut out, x);
                number(&mut out, inverse(k));
                out.extend_from_slice(&[0xA2, 0x9C]);
                number(&mut out, k);
                out.extend_from_slice(&[0xA2, 0xA1, 0x22]);
                leb_u32(&mut out, r);
                number(&mut out, 0.0);
                out.extend_from_slice(&[0x66, 0x20]);
                leb_u32(&mut out, x);
                // (its bits) < (those of LIMIT), and
                out.push(0xBD);
                below(&mut out, LIMIT.to_bits());
                out.push(0x71);
                // if (result i32) 1 else r > 0 and r < k and |x| < LIMIT end, asked of the bits as well
                hints.push((out.len() as u32, true));
                out.extend_from_slice(&[0x04, 0x7F, 0x41, 0x01, 0x05, 0x20]);
                leb_u32(&mut out, r);
                out.extend_from_slice(&[0xBD, 0x42, 0x01, 0x7D]);
                below(&mut out, k.to_bits() - 1);
                out.push(0x20);
                leb_u32(&mut out, x);
                out.extend_from_slice(&[0xBD, 0x42, 0x01, 0x86]);
                below(&mut out, LIMIT.to_bits() << 1);
                out.extend_from_slice(&[0x71, 0x0B]);
                done = i + REMAINDER;
                continue;
            }
            if let Some(x) = nan_to_zero(&ops[i..]) {
                for code in [0x21, 0x20, 0x20] {
                    out.push(code);
                    leb_u32(&mut out, x);
                }
                out.push(0x62);
                hints.push((out.len() as u32, false));
                out.extend_from_slice(&[0x04, 0x7C, 0x44, 0, 0, 0, 0, 0, 0, 0, 0, 0x05, 0x20]);
                leb_u32(&mut out, x);
                out.push(0x0B);
                done = i + 6;
                continue;
            }
        }
        if cold[i] != Cold::None {
            hints.push((out.len() as u32, cold[i] == Cold::Else));
        }
        match op {
            Operator::Call { function_index } | Operator::ReturnCall { function_index } | Operator::RefFunc { function_index } => {
                out.push(bytes[range.start - start]);
                leb_u32(&mut out, order.index(*function_index));
            }
            _ => out.extend_from_slice(&bytes[range.start - start..range.end - start]),
        }
        // Where a new basic block begins that would count as warm: whether it is cold.
        let marked = match op {
            Operator::If { .. } => {
                let arms = [now || cold[i] == Cold::Then, now || cold[i] == Cold::Else];
                open.push((now, arms));
                let marked = now && cold[i] != Cold::Then;
                now = arms[0];
                marked
            }
            Operator::Else => {
                let Some((around, arms)) = open.last() else { continue };
                now = arms[1];
                // The `else` of an `if` that is hinted as likely is cold by that hint.
                *around && cold_else_is_unhinted(ops, cold, i)
            }
            Operator::Block { .. } | Operator::TryTable { .. } => {
                open.push((now, [now; 2]));
                false
            }
            Operator::Loop { .. } => {
                open.push((now, [now; 2]));
                now
            }
            Operator::End => {
                let Some((around, _)) = open.pop() else { continue };
                now = around;
                now
            }
            Operator::BrIf { .. } => now,
            _ => false,
        };
        // Nothing to mark right before the end of a block.
        if marked && !matches!(ops.get(i + 1), Some((Operator::End | Operator::Else, _)) | None) {
            mark(&mut out, &mut hints);
        }
    }
    Ok((out, hints))
}

fn cold_else_is_unhinted(ops: &[Op], cold: &[Cold], at: usize) -> bool {
    let mut depth = 0;
    for i in (0..at).rev() {
        match ops[i].0 {
            Operator::End => depth += 1,
            Operator::Block { .. } | Operator::Loop { .. } | Operator::TryTable { .. } | Operator::If { .. } if depth > 0 => depth -= 1,
            Operator::If { .. } => return cold[i] != Cold::Else,
            _ => {}
        }
    }
    true
}

#[cfg(test)]
mod tests {
    /// With the inverse, remainders are the same; where the fast path does not answer, the slow one has to be asked.
    #[test]
    fn remainders_are_the_same() {
        let engine = crate::engine::engine().unwrap();
        let mut store = wasmtime::Store::new(&engine, ());
        let mut random = 1u64;
        let mut next = || {
            random = random.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            random >> 11
        };
        let mut rewritten = 0;
        for (k, multiply) in [(8.0, true), (1024.0, true), (3.0, true)].into_iter().chain([1.0, 2.0, 3.0, 7.0, 10.0, 49.0, 97.0, 360.0, 1000.0, 65537.0, 1000003.0, 2097143.0, 2097151.0, 2097152.0, 2.5, -3.0].map(|k| (k, false))) {
            // The slow path answers -1.
            let number = |n: f64| [&[0x44][..], &n.to_le_bytes()].concat();
            let code = [
                &[1, 1, 0x7C, 0x20, 0, 0x20, 0][..], &number(if multiply { 1.0 / k } else { k }), &[if multiply { 0xA2 } else { 0xA3 }, 0x9C], &number(k), &[0xA2, 0xA1, 0x22, 1], &number(0.0),
                &[0x64, 0x20, 0, 0x99], &number(super::LIMIT), &[0x63, 0x71, 0x04, 0x7C, 0x20, 1, 0x05], &number(-1.0), &[0x0B, 0x0B],
            ]
            .concat();
            let wasm = [&b"\0asm\x01\0\0\0\x01\x06\x01\x60\x01\x7C\x01\x7C\x03\x02\x01\0\x07\x05\x01\x01f\0\0\x0A"[..], &[code.len() as u8 + 2, 1, code.len() as u8], &code].concat();
            let new = super::add(&wasm, None).unwrap().0;
            rewritten += new.windows(3).any(|w| w == [0xBD, 0x42, 0x80]) as u32;
            let mut function = |wasm: &[u8]| {
                let instance = wasmtime::Instance::new(&mut store, &wasmtime::Module::new(&engine, wasm).unwrap(), &[]).unwrap();
                instance.get_typed_func::<f64, f64>(&mut store, "f").unwrap()
            };
            let (old, new) = (function(&wasm), function(&new));
            let mut asked = [0; 2];
            for i in 0..200_000 {
                // Whole numbers, those around multiples of k, fractions, and any bits at all.
                let whole = (next() % (1 << 31)) as f64;
                let whole = if i % 3 == 0 { -whole } else { whole };
                let x = match i % 5 {
                    0 => whole,
                    1 => (whole / k).floor() * k,
                    2 => f64::from_bits(((whole / k).floor() * k).to_bits().wrapping_add_signed(next() as i64 % 3 - 1)),
                    3 => whole / (1 + next() % 1000) as f64,
                    _ => f64::from_bits(next() << 11 | next() >> 42),
                };
                let (a, b) = (old.call(&mut store, x).unwrap(), new.call(&mut store, x).unwrap());
                let exact = if x % k * k < 0.0 { x % k + k } else { x % k };
                if multiply && k == 3.0 {
                    // Not a remainder: it has to stay what it was.
                    assert_eq!(a.to_bits(), b.to_bits());
                    continue;
                }
                if a != -1.0 && k > 0.0 {
                    assert_eq!(a.to_bits(), exact.to_bits(), "{x} mod {k}");
                }
                assert!(b == -1.0 || b.to_bits() == exact.to_bits() || k < 0.0, "{x} mod {k}: {b}");
                asked = [asked[0] + (a == -1.0) as u32, asked[1] + (b == -1.0) as u32];
            }
            assert!(asked[1] <= asked[0] + 20, "{k}: {asked:?}");
        }
        assert_eq!(rewritten, 15);
    }

    /// The module still does the same, whether its functions can be put in another order or not.
    #[test]
    fn calls_reach_the_same_functions() {
        // f1 calls f2 directly and f3 through the table; the element section has the form that order.rs knows, or not.
        for (elements, reordered) in [(&[1, 0, 0x41, 0, 0x0B, 1, 2][..], true), (&[1, 2, 0, 0x41, 0, 0x0B, 0, 1, 2][..], false)] {
            let mut wasm = b"\0asm\x01\0\0\0".to_vec();
            let mut put = |id: u8, bytes: &[u8]| {
                wasm.extend_from_slice(&[id, bytes.len() as u8]);
                wasm.extend_from_slice(bytes);
            };
            put(1, &[1, 0x60, 0, 1, 0x7F]);
            put(3, &[3, 0, 0, 0]);
            put(4, &[1, 0x70, 0, 1]);
            put(7, &[1, 1, b'f', 0, 0]);
            put(9, elements);
            let (first, second, third) = ([0, 0x10, 1, 0x41, 0, 0x11, 0, 0, 0x6A, 0x0B], [0, 0x41, 5, 0x0B], [0, 0x41, 0x20, 0x41, 1, 0x6C, 0x41, 2, 0x6A, 0x41, 1, 0x6A, 0x0B]);
            let bodies: Vec<u8> = [&[3, first.len() as u8][..], &first, &[second.len() as u8], &second, &[third.len() as u8], &third].concat();
            put(10, &bodies);
            let new = super::add(&wasm, None).unwrap().0;
            let engine = crate::engine::engine().unwrap();
            let run = |wasm: &[u8]| {
                let mut store = wasmtime::Store::new(&engine, ());
                let instance = wasmtime::Instance::new(&mut store, &wasmtime::Module::new(&engine, wasm).unwrap(), &[]).unwrap();
                instance.get_typed_func::<(), i32>(&mut store, "f").unwrap().call(&mut store, ()).unwrap()
            };
            assert_eq!((run(&wasm), run(&new)), (40, 40));
            assert_eq!(new.windows(3).any(|w| w == [b'f', 0, 2]), reordered);
        }
    }
}
