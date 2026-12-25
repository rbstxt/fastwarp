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
//! So where a slow path has blocks of its own, each begins with `block; i32.const 1; br_if 0; unreachable; end`
//! and a hint that the branch is not taken, which makes what follows cold.
//!
//! Some shapes of the fast paths themselves are written anew, because Cranelift makes much of them:
//!
//! - `x == x ? x : 0` becomes an `if` that is seldom taken instead of a `select`, which takes three jumps.
//! - Whether any of several numbers is NaN is asked once, of their sum, in front of a slow path. The sum is
//!   also NaN for ∞ and -∞; then the slow path runs, which is right for every value.
//! - The remainder of a division by a power of two is found with one test instead of two (`remainder`).
//! - Whether a number is NaN is asked with `x >= x`: one jump, where `x != x` takes two (equal, and comparable at all).
//! - A comparison whose result goes through a local to an `if` or `br_if`, with the exact way for NaN between them, jumps
//!   there itself, and so does the slow path. Cranelift does not see that the local is but a jump.
//! - `x == c` compares the bits, which is one jump too.
//! - The address of an item is made of its number as Scratch counts, from 1, and an address before the list: Cranelift
//!   subtracts 1 anew each time the result is used, but does all of this in one instruction.
//! - The remainder of an integer division by a constant is found with 64 bits where Cranelift, with 32, has to work
//!   around a magic number of 33 bits.
//!
//! As all of the code is written anew here, its functions are also put in the order of order.rs.

use crate::exnref::{leb_u32, read_leb};
use crate::inline::{Body, Call, Signature, copy_small};
use crate::order::Order;
use anyhow::Result;
use rayon::prelude::*;
use wasmparser::{BlockType, FunctionBody, Operator, Parser, Payload};

/// Returns the module with the hints in front of its code, and without the names of its functions.
/// Also tells where its functions are now. `first_script`: the number of the first function that comes from the project, where no table tells.
pub fn add(module: &[u8], first_script: Option<u32>) -> Result<(Vec<u8>, Order)> {
    // Functions that the compiler itself puts first, before the first one that a table holds, are the exact
    // versions of its operators; calling one is as good as calling the runtime.
    let mut first_script = first_script.unwrap_or(u32::MAX);
    // By type, and the types of the functions with code.
    let (mut signatures, mut types) = (Vec::new(), Vec::new());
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
                        signatures.push(if let wasmparser::CompositeInnerType::Func(f) = ty.composite_type.inner { (f.params().to_vec(), f.results().to_vec()) } else { Signature::default() });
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
        let (ops, said) = heard(crate::exnref::ops(body)?);
        rewrite(body, signatures[*ty as usize].0.len() as u32, &ops, &cold_arms(&ops, &is_slow, &said), &order)
    };
    let mut functions = bodies.par_iter().zip(&types).map(one).collect::<Result<Vec<_>>>()?;
    if std::env::var_os("FASTWARP_KEEP_CALLS").is_none() {
        copy_small(&mut functions, |f| &signatures[types[f] as usize])?;
    }
    let (mut hints, mut hinted, mut code) = (Vec::new(), 0u32, Vec::with_capacity(module.len()));
    leb_u32(&mut code, functions.len() as u32);
    for (place, &f) in order.old.iter().enumerate() {
        let Body { bytes: body, hints: own, .. } = &functions[f as usize];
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
    /// The same, less what hardly ever runs.
    usually_calls: bool,
    loads: bool,
    loops: bool,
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
    /// Its operator, if it is an `if`.
    at: Option<usize>,
    /// Its operator, if it is an `if` that nothing is known about so far.
    undecided: Option<usize>,
    arms: [Arm; 2],
    has_else: bool,
}

type Op<'a> = (Operator<'a>, std::ops::Range<usize>);

/// Two operators that do nothing, in front of an `if` that the compiler has given a hint: by this number and the next one.
const SAID: i32 = 0x0FA5_7C0D;

/// Says whether the `if` after this is likely.
pub fn said(likely: bool) -> Vec<u8> {
    let mut out = vec![0x41];
    signed(&mut out, (SAID + likely as i32) as i64);
    out.push(0x1A);
    out
}

/// The operators without what `said` made, and what it said, by the index of the `if`.
fn heard(ops: Vec<Op>) -> (Vec<Op>, std::collections::HashMap<usize, bool>) {
    let mut said = std::collections::HashMap::new();
    let is = |op: &Op| matches!(op.0, Operator::I32Const { value: SAID | SAID_LIKELY });
    if !ops.iter().any(is) {
        return (ops, said);
    }
    let mut out: Vec<Op> = Vec::with_capacity(ops.len());
    for op in ops {
        if let Operator::I32Const { value: value @ (SAID | SAID_LIKELY) } = op.0 {
            said.insert(out.len(), value == SAID_LIKELY);
        } else if !(matches!(op.0, Operator::Drop) && said.contains_key(&out.len())) {
            out.push(op);
        }
    }
    (out, said)
}
const SAID_LIKELY: i32 = SAID + 1;

/// By the index of the operator.
fn cold_arms(ops: &[Op], is_slow: &impl Fn(u32) -> bool, said: &std::collections::HashMap<usize, bool>) -> Vec<Cold> {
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
                open.push(Open { at: Some(i), undecided: (!nan).then_some(i), arms: Default::default(), has_else: false });
            }
            Operator::BrIf { .. } if is_nan(&ops[..i]).is_some() => cold[i] = Cold::Then,
            Operator::Block { .. } | Operator::Loop { .. } | Operator::TryTable { .. } => {
                arm.loops |= matches!(op, Operator::Loop { .. });
                open.push(Open { at: None, undecided: None, arms: Default::default(), has_else: false });
            }
            Operator::Else => {
                if let Some(o) = open.last_mut() {
                    o.has_else = true;
                }
            }
            Operator::End => {
                let Some(o) = open.pop() else { continue };
                let [then, other] = o.arms;
                if let (Some(at), true) = (o.undecided, o.has_else) {
                    // An `if` without a value may be the project's own `if else`. A list in one of its arms does not make that slow.
                    let own = matches!(ops[at].0, Operator::If { blockty: BlockType::Empty });
                    let [then, other] = [then, other].map(|arm| Arm { calls: if own { arm.usually_calls } else { arm.calls }, ..arm });
                    cold[at] = if then.is_slow(&other) {
                        Cold::Then
                    } else if other.is_slow(&then) {
                        Cold::Else
                    } else {
                        Cold::None
                    };
                }
                // What is seen here has more to it than what the compiler says, which goes by calls alone. An arm that is a loop of
                // the project is not slow because of the calls in there: most of the time may be spent in it.
                if let Some(at) = o.undecided
                    && cold[at] == Cold::None
                    && let Some(likely) = said.get(&at)
                    && !o.arms[*likely as usize].loops
                {
                    cold[at] = if *likely { Cold::Else } else { Cold::Then };
                }
                if let Some(outer) = open.last_mut() {
                    let to = &mut outer.arms[outer.has_else as usize];
                    let seldom = o.at.map(|at| cold[at]);
                    for (arm, cold) in o.arms.into_iter().zip([Cold::Then, Cold::Else]) {
                        to.calls |= arm.calls;
                        to.usually_calls |= arm.usually_calls && seldom != Some(cold);
                        to.loads |= arm.loads;
                        to.loops |= arm.loops;
                        to.operators += arm.operators;
                    }
                }
            }
            Operator::Call { function_index } if is_slow(*function_index) => (arm.calls, arm.usually_calls) = (true, true),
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

/// Where the `else` and the `end` of each block are, by the index of its first operator, and the other way around.
struct Blocks {
    other: Vec<Option<usize>>,
    end: Vec<usize>,
    /// Of an `else` or `end`.
    start: Vec<usize>,
    /// Whether branches may be renumbered: there are only those that `depths` knows.
    plain: bool,
}

impl Blocks {
    fn new(ops: &[Op]) -> Self {
        let mut all = Blocks { other: vec![None; ops.len()], end: vec![0; ops.len()], start: vec![0; ops.len()], plain: true };
        let mut open = Vec::new();
        for (i, (op, _)) in ops.iter().enumerate() {
            match op {
                Operator::If { .. } | Operator::Block { .. } | Operator::Loop { .. } => open.push(i),
                Operator::TryTable { .. } => {
                    open.push(i);
                    all.plain = false;
                }
                Operator::BrOnNull { .. } | Operator::BrOnNonNull { .. } | Operator::BrOnCast { .. } | Operator::BrOnCastFail { .. } => all.plain = false,
                Operator::Else => {
                    if let Some(&at) = open.last() {
                        (all.other[at], all.start[i]) = (Some(i), at);
                    }
                }
                Operator::End => {
                    if let Some(at) = open.pop() {
                        (all.end[at], all.start[i]) = (i, at);
                    }
                }
                _ => {}
            }
        }
        all
    }
}

/// From where to where a local is needed: for each `local.get`, from the last operator that surely sets it to the
/// `local.get` or, where a loop begins between them, to the end of that loop. Both ends sorted.
fn spans(ops: &[Op], blocks: &Blocks, local: u32) -> (Vec<usize>, Vec<usize>) {
    let (mut from, mut to) = (Vec::new(), Vec::new());
    for (get, (op, _)) in ops.iter().enumerate() {
        if !matches!(op, Operator::LocalGet { local_index } if *local_index == local) {
            continue;
        }
        let (mut i, mut last, mut steps) = (get, get, 0);
        while i > 0 && steps < 1000 {
            i -= 1;
            steps += 1;
            match ops[i].0 {
                Operator::LocalSet { local_index } | Operator::LocalTee { local_index } if local_index == local => break,
                Operator::End | Operator::Else => i = blocks.start[i],
                Operator::Loop { .. } => last = blocks.end[i],
                _ => {}
            }
        }
        from.push(if steps < 1000 { i } else { 0 });
        to.push(last);
    }
    from.sort_unstable();
    to.sort_unstable();
    (from, to)
}

/// The operators from here on up to a cold `if`, when they ask whether any of several numbers is NaN: how many they are
/// and what each number is read with. The first may be a `local.tee`.
fn nan_test<'a, 'b>(ops: &'a [Op<'b>], cold: &[Cold]) -> Option<(usize, Vec<&'a [Op<'b>]>)> {
    let one = |i: usize| match ops.get(i..)? {
        [(Operator::LocalGet { local_index: a }, _), (Operator::LocalGet { local_index: b }, _), (Operator::F64Ne, _), ..] if a == b => Some(1),
        [(Operator::LocalTee { local_index: a }, _), (Operator::LocalGet { local_index: b }, _), (Operator::F64Ne, _), ..] if a == b && i == 0 => Some(1),
        [(Operator::LocalGet { local_index: a }, _), (Operator::F64ReinterpretI64, _), (Operator::LocalGet { local_index: b }, _), (Operator::F64ReinterpretI64, _), (Operator::F64Ne, _), ..] if a == b => Some(2),
        _ => None,
    };
    let mut numbers = vec![&ops[..one(0)?]];
    let mut i = 2 * numbers[0].len() + 1;
    while let Some(len) = one(i) {
        if !matches!(ops.get(i + 2 * len + 1), Some((Operator::I32Or, _))) {
            break;
        }
        numbers.push(&ops[i..i + len]);
        i += 2 * len + 2;
    }
    (matches!(ops.get(i), Some((Operator::If { .. }, _))) && cold[i] == Cold::Then).then_some((i, numbers))
}

/// A comparison of floats whose result is put into a local, a cold `if` for NaN that sets the local as well, and
/// then a jump that depends on it, with nothing else reading the local.
struct Compare {
    local: u32,
    /// Where the local is set again before the jump, to itself or its opposite.
    copies: Vec<usize>,
    /// The `if` for NaN.
    slow: usize,
    /// The `if` or `br_if`, and whether it is taken when the local is 0.
    jump: usize,
    not: bool,
}

fn compare(ops: &[Op], at: usize, cold: &[Cold], blocks: &Blocks) -> Option<Compare> {
    use Operator::*;
    let [(F64Eq | F64Ne | F64Lt | F64Gt | F64Le | F64Ge, _), (LocalSet { local_index: local }, _), rest @ ..] = &ops[at..] else { return None };
    let local = *local;
    let slow = at + 2 + nan_test(rest, &cold[at + 2..])?.0;
    let is = |i: usize, set: bool| match ops.get(i) {
        Some((LocalSet { local_index }, _)) => set && *local_index == local,
        Some((LocalGet { local_index }, _)) => !set && *local_index == local,
        _ => false,
    };
    if !matches!(ops[slow].0, If { blockty: wasmparser::BlockType::Empty }) || blocks.other[slow].is_some() || !is(blocks.end[slow] - 1, true) {
        return None;
    }
    let (mut i, mut copies, mut not) = (blocks.end[slow] + 1, Vec::new(), false);
    let jump = loop {
        if !is(i, false) {
            return None;
        }
        i += 1;
        while matches!(ops.get(i), Some((I32Eqz, _))) {
            (i, not) = (i + 1, !not);
        }
        if !is(i, true) {
            break i;
        }
        copies.push(i);
        i += 1;
    };
    let fits = match ops.get(jump)?.0 {
        If { blockty: wasmparser::BlockType::FuncType(_) } => false,
        If { .. } => cold[jump] != Cold::Then,
        BrIf { .. } => cold[jump] == Cold::None,
        _ => false,
    };
    fits.then_some(Compare { local, copies, slow, jump, not })
}

/// Bytes of operators.
fn signed(out: &mut Vec<u8>, mut n: i64) {
    while !(-64..64).contains(&n) {
        out.push(n as u8 | 0x80);
        n >>= 7;
    }
    out.push(n as u8 & 0x7F);
}
fn local(out: &mut Vec<u8>, op: u8, local: u32) {
    out.push(op);
    leb_u32(out, local);
}
const GET: u8 = 0x20;
const SET: u8 = 0x21;
const TEE: u8 = 0x22;

/// `== c` or `!= c` of the number on top, by its bits: only 0 has two forms, and NaN is none of them.
fn equals(out: &mut Vec<u8>, c: f64, not: bool) {
    out.push(0xBD);
    if c == 0.0 {
        out.extend_from_slice(&[0x42, 0x01, 0x86]);
    }
    out.push(0x42);
    signed(out, if c == 0.0 { 0 } else { c.to_bits() as i64 });
    out.push(0x51 + not as u8);
}

/// For the remainder by d where no number of 32 bits is exact enough as 2^(32 + s) / d: `m` and s, so that
/// n / d = ((n * m >> 32) + n) >> s for every n below 2^32, computed with 64 bits. 2^32 + m is 2^(32 + s) / d rounded up,
/// with d < 2^s, which makes the quotient too large by less than n / 2^32 / d < 1 / d.
fn divides(d: u32) -> Option<(u32, u32)> {
    if d < 3 || d % 2 == 0 {
        return None;
    }
    let magic = |s: u32| (1u128 << (32 + s)).div_ceil(d as u128);
    let short = (0..=d.ilog2()).any(|s| magic(s) * d as u128 - (1 << (32 + s)) <= 1 << s);
    let s = d.ilog2() + 1;
    (!short).then(|| ((magic(s) - (1 << 32)) as u32, s))
}

/// A block that is open in the new body.
struct New<'a> {
    /// Whether what is around it is cold, and whether its arms are.
    around: bool,
    arms: [bool; 2],
    /// How many more blocks than before there are around what is in each arm.
    deeper: [u32; 2],
    in_else: bool,
    /// What takes the place of `else`.
    other: Option<&'a [u8]>,
    /// At the end of the slow path of a comparison: the operator that compares with the number, if it is constant, and the jump.
    then: Option<(Operator<'a>, Option<f64>, Compare)>,
}

impl New<'_> {
    fn new(around: bool, arms: [bool; 2]) -> Self { New { around, arms, deeper: [0; 2], in_else: false, other: None, then: None } }
}

/// The new number of a branch's target.
fn depth(open: &[New], old: u32) -> u32 { old + open.iter().rev().take(old as usize + 1).map(|o| o.deeper[o.in_else as usize]).sum::<u32>() }

/// The function's new body, and its hints: offsets from the start of the body, and whether the branch is likely.
fn rewrite<'a>(body: &FunctionBody, params: u32, ops: &[Op<'a>], cold: &[Cold], order: &Order) -> Result<Body> {
    let (start, bytes) = (body.range().start, body.as_bytes());
    let first = ops.first().map_or(bytes.len(), |(_, r)| r.start - start);
    let mut out = Vec::with_capacity(bytes.len() + bytes.len() / 8);
    // More locals: f64 for sums and for what is compared, i32 and i64 for remainders.
    let mut pos = 0;
    let groups = read_leb(bytes, &mut pos)?;
    leb_u32(&mut out, groups + 3);
    out.extend_from_slice(&bytes[pos..first]);
    out.extend_from_slice(&[3, 0x7C, 1, 0x7F, 1, 0x7E]);
    let mut sum = params;
    for group in body.get_locals_reader()? {
        sum += group?.0;
    }
    let (left, right, whole, high) = (sum + 1, sum + 2, sum + 3, sum + 4);
    let blocks = Blocks::new(ops);
    let mut known_spans = std::collections::HashMap::new();
    // Up to where the operators are replaced already.
    let mut done = 0;
    let mut hints = Vec::new();
    let (mut calls, mut busy) = (Vec::new(), 0);
    let mut open: Vec<New> = Vec::new();
    // Whether the code here is cold.
    let mut now = false;
    // Locals that are one less than another, and in how many blocks that is known.
    let (mut less, mut level): (Vec<(u32, u32, usize)>, usize) = (Vec::new(), 0);
    // Locals that were made by adding a constant: Cranelift takes 1 less of them for nothing.
    let mut sums: Vec<u32> = Vec::new();
    let mark = |out: &mut Vec<u8>, hints: &mut Vec<(u32, bool)>| {
        out.extend_from_slice(&[0x02, 0x40, 0x41, 0x01]);
        hints.push((out.len() as u32, false));
        out.extend_from_slice(&[0x0D, 0x00, 0x00, 0x0B]);
    };
    let source = |range: &std::ops::Range<usize>| &bytes[range.start - start..range.end - start];
    // `br_if 0` that is likely taken.
    let skip = |out: &mut Vec<u8>, hints: &mut Vec<(u32, bool)>| {
        hints.push((out.len() as u32, true));
        out.extend_from_slice(&[0x0D, 0x00]);
    };
    // Whether none of the numbers is NaN; also not for some that are infinite, if there are several.
    let comparable = |out: &mut Vec<u8>, numbers: &[&[Op]]| {
        let mut own = sum;
        for (n, number) in numbers.iter().enumerate() {
            match number {
                [(Operator::LocalTee { local_index }, _)] => local(out, GET, *local_index),
                _ => number.iter().for_each(|(_, range)| out.extend_from_slice(source(range))),
            }
            if n > 0 {
                out.push(0xA0);
            }
        }
        match numbers {
            [[(Operator::LocalGet { local_index } | Operator::LocalTee { local_index }, _)]] => own = *local_index,
            _ => local(out, TEE, sum),
        }
        local(out, GET, own);
        out.push(0x66);
    };
    for (i, (op, range)) in ops.iter().enumerate() {
        busy += !now as u32;
        match op {
            Operator::LocalSet { local_index } | Operator::LocalTee { local_index } => {
                less.retain(|(a, b, _)| a != local_index && b != local_index);
                if let [(Operator::LocalGet { local_index: of }, _), (Operator::I32Const { value: 1 }, _), (Operator::I32Sub, _)] = ops[i.saturating_sub(3)..i] {
                    if of != *local_index && !sums.contains(&of) {
                        less.push((*local_index, of, level));
                    }
                }
                sums.retain(|a| a != local_index);
                if let [(Operator::I32Const { .. }, _), (Operator::I32Add, _)] = ops[i.saturating_sub(2)..i] {
                    sums.push(*local_index);
                }
            }
            Operator::If { .. } | Operator::Block { .. } | Operator::TryTable { .. } => level += 1,
            Operator::Loop { .. } => {
                level += 1;
                less.clear();
                sums.clear();
            }
            Operator::Else => less.retain(|(_, _, at)| *at < level),
            Operator::End => {
                level = level.saturating_sub(1);
                less.retain(|(_, _, at)| *at <= level);
            }
            _ => {}
        }
        if i < done {
            continue;
        }
        if !now {
            let mut compared = if blocks.plain { compare(ops, i, cold, &blocks) } else { None };
            if let Some(c) = &compared {
                let (from, to) = known_spans.entry(c.local).or_insert_with(|| spans(ops, &blocks, c.local));
                let reads = |at: usize| from.partition_point(|&f| f <= at) - to.partition_point(|&t| t < at);
                if ![i + 1, blocks.end[c.slow] - 1].iter().chain(&c.copies).all(|&at| reads(at) == 1) {
                    compared = None;
                }
            }
            if let Some(c) = compared {
                let constant = match ops.get(i.wrapping_sub(1)) {
                    Some((Operator::F64Const { value }, _)) => Some(f64::from_bits(value.bits())).filter(|v| !v.is_nan()),
                    _ => None,
                };
                local(&mut out, SET, right);
                local(&mut out, SET, left);
                let outer = match ops[c.jump].0 {
                    Operator::If { .. } => {
                        let other = blocks.other[c.jump].is_some();
                        if other {
                            out.push(0x02);
                            out.extend_from_slice(&source(&ops[c.jump].1)[1..]);
                        }
                        out.extend_from_slice(&[0x02, 0x40, 0x02, 0x40, 0x02, 0x40]);
                        2 + other as u32
                    }
                    _ => {
                        out.extend_from_slice(&[0x02, 0x40, 0x02, 0x40]);
                        1
                    }
                };
                let Some((_, numbers)) = nan_test(&ops[i + 2..], &cold[i + 2..]) else { unreachable!() };
                comparable(&mut out, &numbers);
                skip(&mut out, &mut hints);
                done = c.slow + 1;
                open.push(New { deeper: [outer; 2], then: Some((op.clone(), constant, c)), ..New::new(now, [true; 2]) });
                now = true;
                continue;
            }
            if let Some((count, numbers)) = nan_test(&ops[i..], &cold[i..]) {
                let at = i + count;
                let other = blocks.other[at].is_some();
                // What was on the stack goes to its local before a block begins.
                let put = |out: &mut Vec<u8>| {
                    if let Operator::LocalTee { local_index } = op {
                        local(out, SET, *local_index);
                    }
                };
                if !other {
                    put(&mut out);
                    comparable(&mut out, &numbers);
                    hints.push((out.len() as u32, true));
                    // if, with nothing in it, else
                    out.extend_from_slice(&[0x04, 0x40, 0x05]);
                    open.push(New::new(now, [true; 2]));
                    (now, done) = (true, at + 1);
                    continue;
                }
                if blocks.plain && !matches!(ops[at].0, Operator::If { blockty: wasmparser::BlockType::FuncType(_) }) {
                    put(&mut out);
                    out.push(0x02);
                    out.extend_from_slice(&source(&ops[at].1)[1..]);
                    out.extend_from_slice(&[0x02, 0x40]);
                    comparable(&mut out, &numbers);
                    skip(&mut out, &mut hints);
                    // br 1, end
                    open.push(New { deeper: [1, 0], other: Some(&[0x0C, 0x01, 0x0B]), ..New::new(now, [true, false]) });
                    (now, done) = (true, at + 1);
                    continue;
                }
            }
            if let Some((x, k, r)) = remainder(&ops[i..]) {
                let number = |out: &mut Vec<u8>, n: f64| {
                    out.push(0x44);
                    out.extend_from_slice(&n.to_le_bytes());
                };
                // i64.const and i64.lt_u
                let below = |out: &mut Vec<u8>, bits: u64| {
                    out.push(0x42);
                    signed(out, bits as i64);
                    out.push(0x54);
                };
                let at = i + REMAINDER;
                // The jump can go straight to the arms, if the blocks for it can begin here.
                let jumps = blocks.plain
                    && cold[at] != Cold::Then
                    && !matches!(ops[at].0, Operator::If { blockty: wasmparser::BlockType::FuncType(_) })
                    && matches!(ops[..i].last(), Some((Operator::LocalGet { local_index } | Operator::LocalTee { local_index }, _)) if *local_index == x);
                let other = blocks.other[at].is_some();
                if jumps {
                    out.push(0x1A);
                    if other {
                        out.push(0x02);
                        out.extend_from_slice(&source(&ops[at].1)[1..]);
                    }
                    out.extend_from_slice(&[0x02, 0x40, 0x02, 0x40]);
                    local(&mut out, GET, x);
                }
                local(&mut out, GET, x);
                number(&mut out, inverse(k));
                out.extend_from_slice(&[0xA2, 0x9C]);
                number(&mut out, k);
                out.extend_from_slice(&[0xA2, 0xA1]);
                local(&mut out, TEE, r);
                number(&mut out, 0.0);
                out.push(0x66);
                local(&mut out, GET, x);
                // (its bits) < (those of LIMIT), and
                out.push(0xBD);
                below(&mut out, LIMIT.to_bits());
                out.push(0x71);
                // or else r > 0 and r < k and |x| < LIMIT, asked of the bits as well
                if jumps {
                    skip(&mut out, &mut hints);
                } else {
                    hints.push((out.len() as u32, true));
                    out.extend_from_slice(&[0x04, 0x7F, 0x41, 0x01, 0x05]);
                }
                local(&mut out, GET, r);
                out.extend_from_slice(&[0xBD, 0x42, 0x01, 0x7D]);
                below(&mut out, k.to_bits() - 1);
                local(&mut out, GET, x);
                out.extend_from_slice(&[0xBD, 0x42, 0x01, 0x86]);
                below(&mut out, LIMIT.to_bits() << 1);
                out.push(0x71);
                if jumps {
                    // br_if 0, br 1, end
                    out.extend_from_slice(&[0x0D, 0x00, 0x0C, 0x01, 0x0B]);
                    open.push(New { deeper: [other as u32, 0], other: Some(&[0x0C, 0x01, 0x0B]), ..New::new(now, [false, cold[at] == Cold::Else]) });
                    done = at + 1;
                } else {
                    out.push(0x0B);
                    done = at;
                }
                continue;
            }
            if let Some(x) = nan_to_zero(&ops[i..]) {
                for code in [SET, GET, GET] {
                    local(&mut out, code, x);
                }
                // if x >= x then x else 0
                out.push(0x66);
                hints.push((out.len() as u32, true));
                out.extend_from_slice(&[0x04, 0x7C]);
                local(&mut out, GET, x);
                out.extend_from_slice(&[0x05, 0x44, 0, 0, 0, 0, 0, 0, 0, 0, 0x0B]);
                done = i + 6;
                continue;
            }
            match &ops[i..] {
                [(Operator::F64Const { value }, _), (Operator::F64Eq | Operator::F64Ne, _), ..] if cfg!(target_arch = "x86_64") && !f64::from_bits(value.bits()).is_nan() => {
                    equals(&mut out, f64::from_bits(value.bits()), matches!(ops[i + 1].0, Operator::F64Ne));
                    done = i + 2;
                    continue;
                }
                [(Operator::LocalGet { local_index: a } | Operator::LocalTee { local_index: a }, _), (Operator::LocalGet { local_index: b }, _), (Operator::F64Eq, _), ..] if a == b => {
                    out.extend_from_slice(source(range));
                    local(&mut out, GET, *b);
                    out.push(0x66);
                    done = i + 3;
                    continue;
                }
                [(Operator::LocalGet { local_index }, _), (Operator::I32Const { value }, _), (Operator::I32Shl, _), (Operator::I32Add, _), ..] if (0..8).contains(value) => {
                    if let Some((_, of, _)) = less.iter().find(|(a, _, _)| a == local_index) {
                        local(&mut out, GET, *of);
                        out.extend_from_slice(&[0x41, *value as u8, 0x74, 0x6A, 0x41]);
                        signed(&mut out, -1 << value);
                        out.push(0x6A);
                        done = i + 4;
                        continue;
                    }
                }
                [(Operator::I32Const { value }, _), (Operator::I32RemU, _), ..] => {
                    if let Some((magic, shift)) = divides(*value as u32) {
                        local(&mut out, TEE, whole);
                        local(&mut out, GET, whole);
                        // i64.extend_i32_u, tee, i64.const, i64.mul, 32, i64.shr_u
                        out.push(0xAD);
                        local(&mut out, TEE, high);
                        out.push(0x42);
                        signed(&mut out, magic as i64);
                        out.extend_from_slice(&[0x7E, 0x42, 0x20, 0x88]);
                        // i64.add, i64.shr_u, i32.wrap_i64, i32.const, i32.mul, i32.sub
                        local(&mut out, GET, high);
                        out.extend_from_slice(&[0x7C, 0x42, shift as u8, 0x88, 0xA7, 0x41]);
                        signed(&mut out, *value as i64);
                        out.extend_from_slice(&[0x6C, 0x6B]);
                        done = i + 2;
                        continue;
                    }
                }
                _ => {}
            }
        }
        if cold[i] != Cold::None {
            hints.push((out.len() as u32, cold[i] == Cold::Else));
        }
        match op {
            Operator::Call { function_index } if let Some(function) = function_index.checked_sub(order.imports) => {
                calls.push(Call { at: out.len() as u32, function, cold: now });
                out.push(0x10);
                leb_u32(&mut out, order.index(*function_index));
            }
            Operator::Call { function_index } | Operator::ReturnCall { function_index } | Operator::RefFunc { function_index } => {
                out.push(bytes[range.start - start]);
                leb_u32(&mut out, order.index(*function_index));
            }
            Operator::Br { relative_depth } | Operator::BrIf { relative_depth } => {
                out.push(bytes[range.start - start]);
                leb_u32(&mut out, depth(&open, *relative_depth));
            }
            Operator::BrTable { targets } => {
                out.push(0x0E);
                leb_u32(&mut out, targets.len());
                for target in targets.targets() {
                    leb_u32(&mut out, depth(&open, target?));
                }
                leb_u32(&mut out, depth(&open, targets.default()));
            }
            Operator::Else => out.extend_from_slice(open.last().and_then(|o| o.other).unwrap_or(&[0x05])),
            _ if matches!(op, Operator::End) && open.last().is_some_and(|o| o.then.is_some()) => {
                let Some(New { around, then: Some((with, constant, c)), .. }) = open.pop() else { continue };
                now = around;
                let test = |out: &mut Vec<u8>| {
                    local(out, GET, left);
                    match (constant, &with) {
                        (Some(k), Operator::F64Eq | Operator::F64Ne) if cfg!(target_arch = "x86_64") => equals(out, k, matches!(with, Operator::F64Ne)),
                        _ => {
                            local(out, GET, right);
                            out.push(match with {
                                Operator::F64Eq => 0x61,
                                Operator::F64Ne => 0x62,
                                Operator::F64Lt => 0x63,
                                Operator::F64Gt => 0x64,
                                Operator::F64Le => 0x65,
                                _ => 0x66,
                            });
                        }
                    }
                };
                local(&mut out, GET, c.local);
                if let Operator::BrIf { relative_depth } = ops[c.jump].0 {
                    let to = depth(&open, relative_depth);
                    if c.not {
                        out.push(0x45);
                    }
                    hints.push((out.len() as u32, true));
                    out.push(0x0D);
                    leb_u32(&mut out, to + 2);
                    out.extend_from_slice(&[0x0C, 0x01, 0x0B]);
                    test(&mut out);
                    if c.not {
                        out.extend_from_slice(&[0x04, 0x40, 0x05, 0x0C]);
                        leb_u32(&mut out, to + 2);
                    } else {
                        out.push(0x0D);
                        leb_u32(&mut out, to + 1);
                    }
                    out.extend_from_slice(if c.not { &[0x0B, 0x0B] } else { &[0x0B] });
                } else {
                    let other = blocks.other[c.jump].is_some();
                    if !c.not {
                        out.push(0x45);
                    }
                    // br_if to the other arm, br to this one, end
                    hints.push((out.len() as u32, true));
                    out.extend_from_slice(&[0x0D, 0x02, 0x0C, 0x01, 0x0B]);
                    test(&mut out);
                    out.extend_from_slice(if c.not { &[0x0D, 0x01, 0x0B] } else { &[0x0D, 0x00, 0x0C, 0x01, 0x0B] });
                    open.push(New { deeper: [other as u32, 0], other: Some(&[0x0C, 0x01, 0x0B]), ..New::new(now, [false, cold[c.jump] == Cold::Else]) });
                }
                done = c.jump + 1;
                continue;
            }
            _ => out.extend_from_slice(source(range)),
        }
        // Where a new basic block begins that would count as warm: whether it is cold.
        let marked = match op {
            Operator::If { .. } => {
                let arms = [now || cold[i] == Cold::Then, now || cold[i] == Cold::Else];
                open.push(New::new(now, arms));
                let marked = now && cold[i] != Cold::Then;
                now = arms[0];
                marked
            }
            Operator::Else => {
                let Some(o) = open.last_mut() else { continue };
                o.in_else = true;
                now = o.arms[1];
                // The `else` of an `if` that is hinted as likely is cold by that hint.
                if o.other.is_some() { now } else { o.around && cold_else_is_unhinted(ops, cold, i) }
            }
            Operator::Block { .. } | Operator::TryTable { .. } => {
                open.push(New::new(now, [now; 2]));
                false
            }
            Operator::Loop { .. } => {
                open.push(New::new(now, [now; 2]));
                now
            }
            Operator::End => {
                let Some(o) = open.pop() else { continue };
                now = o.around;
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
    let hard = |op: &Operator| matches!(op, Operator::Loop { .. } | Operator::TryTable { .. } | Operator::ReturnCall { .. } | Operator::ReturnCallIndirect { .. });
    Ok(Body { bytes: out, hints, calls, busy, plain: !ops.iter().any(|(op, _)| hard(op)) })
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

    /// The compiler has its own way to make 32-bit integers of floats (`CvtFloatToUintSeq` on x64).
    #[test]
    fn floats_become_the_nearest_unsigned_integers() {
        let engine = crate::engine::engine().unwrap();
        let mut store = wasmtime::Store::new(&engine, ());
        let wasm = b"\0asm\x01\0\0\0\x01\x0B\x02\x60\x01\x7C\x01\x7F\x60\x01\x7D\x01\x7F\x03\x03\x02\0\x01\x07\x09\x02\x01f\0\0\x01g\0\x01\x0A\x0F\x02\x06\0\x20\0\xFC\x03\x0B\x06\0\x20\0\xFC\x01\x0B";
        let instance = wasmtime::Instance::new(&mut store, &wasmtime::Module::new(&engine, wasm).unwrap(), &[]).unwrap();
        let wide = instance.get_typed_func::<f64, u32>(&mut store, "f").unwrap();
        let narrow = instance.get_typed_func::<f32, u32>(&mut store, "g").unwrap();
        let edges = [0.0, 0.5, 1.0, 2f64.powi(31), 2f64.powi(32), 2f64.powi(63), 2f64.powi(64), 1e300, f64::INFINITY, f64::NAN, f64::MIN_POSITIVE];
        let mut random = 1u64;
        for i in 0..1_000_000 {
            random = random.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            let bits = random >> 11 << 11 | random >> 53;
            let edge = edges[i % edges.len()];
            let x = match i % 3 {
                0 => f64::from_bits(edge.to_bits().wrapping_add_signed((bits % 5) as i64 - 2)),
                1 => (bits >> 20) as f64 / (1u64 << (bits % 20)) as f64,
                _ => f64::from_bits(bits),
            };
            let x = if bits & 1 << 40 == 0 { x } else { -x };
            assert_eq!(wide.call(&mut store, x).unwrap(), x as u32, "{x:e}");
            assert_eq!(narrow.call(&mut store, x as f32).unwrap(), x as f32 as u32, "{x:e}");
        }
    }

    /// Bounds that are constants need no look for NaN and -0 (`fmin` and `fmax` on x64).
    #[test]
    fn bounds_keep_nan_and_the_sign_of_zero() {
        let engine = crate::engine::engine().unwrap();
        let mut store = wasmtime::Store::new(&engine, ());
        let number = |n: f64| [&[0x44][..], &n.to_le_bytes()].concat();
        let random = |state: &mut u64| {
            *state = state.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            *state >> 11 << 11 | *state >> 53
        };
        let same = |a: f64, b: f64| a.to_bits() == b.to_bits() || a.is_nan() && b.is_nan();
        let mut state = 1;
        for (low, high) in [(-1.0, 2e9), (1.0, 3.0), (0.0, 5.0), (-0.0, 0.0), (-7.5, -0.0), (f64::NEG_INFINITY, f64::INFINITY), (f64::NAN, 1.0), (1.0, f64::NAN)] {
            // min, max, and how the compiler bounds a position (`unwrapped`): max(min(x, high), low), low for NaN. The constants once
            // on each side.
            let bodies = [
                [&[0, 0x20, 0][..], &number(high), &[0xA4, 0x0B]].concat(),
                [&[0][..], &number(high), &[0x20, 0, 0xA4, 0x0B]].concat(),
                [&[0, 0x20, 0][..], &number(low), &[0xA5, 0x0B]].concat(),
                [&[0][..], &number(low), &[0x20, 0, 0xA5, 0x0B]].concat(),
                [&[1, 1, 0x7C, 0x20, 0][..], &number(high), &[0xA4], &number(low), &[0xA5, 0x21, 1], &number(low), &[0x20, 1, 0x20, 1, 0x20, 1, 0x62, 0x1B, 0x0B]].concat(),
                [&[1, 1, 0x7C, 0x20, 0][..], &number(high), &[0xA4], &number(low), &[0xA5, 0x22, 1], &number(low), &[0x20, 1, 0x20, 1, 0x61, 0x1B, 0x0B]].concat(),
            ];
            let count = bodies.len() as u8;
            let mut wasm = [&b"\0asm\x01\0\0\0\x01\x06\x01\x60\x01\x7C\x01\x7C\x03"[..], &[count + 1, count], &[0; 6], &[7, 1 + 4 * count, count]].concat();
            (0..count).for_each(|i| wasm.extend([1, b'a' + i, 0, i]));
            let code: Vec<u8> = bodies.iter().flat_map(|body| [&[body.len() as u8][..], body].concat()).collect();
            assert!(code.len() > 126);
            wasm.extend([10, (code.len() + 1) as u8 & 127 | 128, ((code.len() + 1) >> 7) as u8, count]);
            wasm.extend(code);
            let instance = wasmtime::Instance::new(&mut store, &wasmtime::Module::new(&engine, wasm).unwrap(), &[]).unwrap();
            let functions: Vec<_> = (0..count).map(|i| instance.get_typed_func::<f64, f64>(&mut store, &((b'a' + i) as char).to_string()).unwrap()).collect();
            let edges = [0.0, -0.0, 1.0, -1.0, 3.0, 5.0, 2e9, -7.5, f64::INFINITY, f64::NEG_INFINITY, f64::NAN, -f64::NAN, f64::MIN_POSITIVE, -f64::MIN_POSITIVE];
            for i in 0..100_000 {
                let bits = random(&mut state);
                let x = if i < edges.len() { edges[i] } else if i % 2 == 0 { edges[bits as usize % edges.len()] + (bits >> 60) as f64 } else { f64::from_bits(bits) };
                // As in WebAssembly: NaN with NaN, and -0 below 0.
                let (min, max) = (|a: f64, b: f64| if a.is_nan() || b.is_nan() { f64::NAN } else if a == b { f64::from_bits(a.to_bits() | b.to_bits()) } else { a.min(b) }, |a: f64, b: f64| if a.is_nan() || b.is_nan() { f64::NAN } else if a == b { f64::from_bits(a.to_bits() & b.to_bits()) } else { a.max(b) });
                let bounded = max(min(x, high), low);
                let bounded = if bounded.is_nan() { low } else { bounded };
                for (function, wanted) in functions.iter().zip([min(x, high), min(x, high), max(x, low), max(x, low), bounded, bounded]) {
                    let got = function.call(&mut store, x).unwrap();
                    assert!(same(got, wanted), "{x} within {low} and {high}: {got}, not {wanted}");
                }
            }
        }
    }

    /// Remainders of integers, where 32 bits do not do.
    #[test]
    fn integer_remainders_are_the_same() {
        let mut found = 0;
        for d in (3..3000u32).chain([65535, 641 * 7, 1000003, 0x7FFFFFFF, 0x80000001, 0xFFFFFFFD, 0xFFFFFFFF]) {
            let Some((m, s)) = super::divides(d) else { continue };
            found += 1;
            for n in (0..2000).flat_map(|i| [i, u32::MAX - i, d.wrapping_mul(i), d.wrapping_mul(i).wrapping_sub(1), u32::MAX / d * d - (i & 1), i.wrapping_mul(2654435761)]) {
                assert_eq!((((n as u64 * m as u64) >> 32) + n as u64) >> s, (n / d) as u64, "{n} / {d}");
            }
        }
        assert!(found > 300, "{found}");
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
