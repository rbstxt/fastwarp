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

use crate::exnref::{leb_u32, read_leb};
use anyhow::Result;
use wasmparser::{FunctionBody, Operator, Parser, Payload};

/// Returns the module with the hints in front of its code.
pub fn add(module: &[u8]) -> Result<Vec<u8>> {
    // Functions that the compiler itself puts first, before the first one that a table holds, are the exact
    // versions of its operators; calling one is as good as calling the runtime.
    let (mut first_script, mut index) = (u32::MAX, 0u32);
    let mut runtime = Vec::new();
    let (mut section, mut hinted, mut code, mut functions) = (Vec::new(), 0u32, Vec::with_capacity(module.len()), 0u32);
    for payload in Parser::new(0).parse_all(module) {
        match payload? {
            Payload::ImportSection(imports) => {
                for import in imports.into_imports() {
                    let import = import?;
                    if let wasmparser::TypeRef::Func(_) = import.ty {
                        runtime.push(import.module == "rt");
                    }
                }
                index = runtime.len() as u32;
            }
            Payload::ElementSection(elements) => {
                for element in elements {
                    if let wasmparser::ElementItems::Functions(list) = element?.items {
                        for f in list {
                            first_script = first_script.min(f?);
                        }
                    }
                }
            }
            Payload::CodeSectionStart { count, .. } => functions = count,
            Payload::CodeSectionEntry(body) => {
                let is_slow = |f: u32| runtime.get(f as usize).copied().unwrap_or(f < first_script);
                let ops = crate::exnref::ops(&body)?;
                let (new, hints) = rewrite(&body, &ops, &cold_arms(&ops, &is_slow));
                leb_u32(&mut code, new.len() as u32);
                code.extend_from_slice(&new);
                if !hints.is_empty() {
                    hinted += 1;
                    leb_u32(&mut section, index);
                    leb_u32(&mut section, hints.len() as u32);
                    for (offset, taken) in hints {
                        leb_u32(&mut section, offset);
                        section.extend_from_slice(&[1, taken as u8]);
                    }
                }
                index += 1;
            }
            _ => {}
        }
    }
    let mut out = Vec::with_capacity(module.len() + section.len() + code.len() / 8);
    out.extend_from_slice(&module[..8]);
    let mut put = |id: u8, parts: &[&[u8]]| {
        out.push(id);
        leb_u32(&mut out, parts.iter().map(|p| p.len() as u32).sum());
        parts.iter().for_each(|p| out.extend_from_slice(p));
    };
    let number = |n: u32| {
        let mut v = Vec::new();
        leb_u32(&mut v, n);
        v
    };
    let mut pos = 8;
    while pos < module.len() {
        let id = module[pos];
        pos += 1;
        let size = read_leb(module, &mut pos)? as usize;
        if id == 10 {
            put(0, &[b"\x19metadata.code.branch_hint", &number(hinted), &section]);
            put(10, &[&number(functions), &code]);
        } else {
            put(id, &[&module[pos..pos + size]]);
        }
        pos += size;
    }
    Ok(out)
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
fn cold_arms(ops: &[Op], is_slow: &dyn Fn(u32) -> bool) -> Vec<Cold> {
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
        [rest @ .., (Operator::I32Or, _)] => is_nan(is_nan(rest)?),
        _ => None,
    }
}

/// The function's new body, and its hints: offsets from the start of the body, and whether the branch is likely.
fn rewrite(body: &FunctionBody, ops: &[Op], cold: &[Cold]) -> (Vec<u8>, Vec<(u32, bool)>) {
    let (start, bytes) = (body.range().start, body.as_bytes());
    let first = ops.first().map_or(bytes.len(), |(_, r)| r.start - start);
    let mut out = Vec::with_capacity(bytes.len() + bytes.len() / 8);
    out.extend_from_slice(&bytes[..first]);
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
        if cold[i] != Cold::None {
            hints.push((out.len() as u32, cold[i] == Cold::Else));
        }
        out.extend_from_slice(&bytes[range.start - start..range.end - start]);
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
    (out, hints)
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
