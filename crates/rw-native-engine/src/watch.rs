//! Threads that only wait, such as in "wait until", need not run again before something that they look at changes.
//!
//! What a thread looks at is found by going through its code once, instruction by instruction, with the values that
//! are in memory (`trace`). The code does nothing but compute: if it asks the host or the runtime for anything, reads the clock or
//! changes a single word, it is not a wait and runs in every pass as before. Otherwise it is a function of the
//! words that it has read, so as long as each of those is the same it would do the same again, which is nothing.
//! `pass` (`inject.rs`) then compares these words where the thread would have had its turn.

use crate::inject::watch;
use crate::values::{Mem, STRING_TAG, TAG_MASK};
use anyhow::Result;
use std::collections::HashMap;
use std::rc::Rc;
use wasmparser::{BinaryReader, BlockType, FunctionBody, Operator, Parser, Payload, ValType};

/// More words than this are not worth looking at in every pass.
const WORDS: usize = 12;
/// Instructions of one look at the longest.
const FUEL: u32 = 4000;
/// Bytes of code of a function that are looked into, and of all functions that are kept.
const LONGEST: usize = 32 << 10;
const ALL: usize = 2 << 20;

enum Op {
    Const(u64),
    Get(u32),
    Set(u32),
    Tee(u32),
    Global(u32),
    Load(u8, u32),
    Store(u8, u32),
    /// With the instruction after its end and how many values it leaves.
    Block(u32, u8),
    Loop,
    /// As a block, with the start of the other branch.
    If(u32, u32, u8),
    Else(u32),
    End,
    Br(u32),
    BrIf(u32),
    BrTable(Box<[u32]>),
    Return,
    Call(u32),
    Select,
    Drop,
    Nop,
    /// Arithmetic, by its opcode.
    Num(u8),
    /// Anything else.
    Unknown,
}

struct Code {
    locals: usize,
    ops: Vec<Op>,
}

/// The code of a project's functions, as far as it can matter here.
#[derive(Default)]
pub struct Watcher {
    /// By function number.
    bodies: HashMap<u32, Box<[u8]>>,
    decoded: HashMap<u32, Option<Rc<Code>>>,
    /// Of its functions: how many values they take and return.
    types: HashMap<u32, (u8, u8)>,
    /// By `thread::LEAF_FUNC`.
    functions: Vec<u32>,
    /// Those that never change.
    pub globals: Vec<Option<u64>>,
    /// Watches in the runtime's memory, by what they compare.
    known: HashMap<Vec<(u32, u64)>, u32>,
    spare: Vec<u32>,
}

/// What a thread has looked at: addresses of 8-byte words with what was in them.
type Seen = Vec<(u32, u64)>;

impl Watcher {
    /// Keeps what may be needed of a module that `inject` has made.
    pub fn new(module: &[u8], functions: Vec<u32>) -> Result<Watcher> {
        let mut w = Watcher { functions, ..Watcher::default() };
        let (mut types, mut next, mut code, mut all) = (Vec::new(), 0, 0, 0);
        for payload in Parser::new(0).parse_all(module) {
            match payload? {
                Payload::TypeSection(section) => {
                    for ty in section.into_iter_err_on_gc_types() {
                        let ty = ty?;
                        types.push((ty.params().len() as u8, ty.results().len() as u8));
                    }
                }
                Payload::ImportSection(section) => {
                    for import in section.into_imports() {
                        next += matches!(import?.ty, wasmparser::TypeRef::Func(_)) as u32;
                    }
                    code = next;
                }
                Payload::FunctionSection(section) => {
                    for ty in section {
                        w.types.insert(next, types.get(ty? as usize).copied().unwrap_or((u8::MAX, 0)));
                        next += 1;
                    }
                }
                Payload::CodeSectionEntry(body) => {
                    let bytes = body.as_bytes();
                    // One that waits returns 3 or 4 somewhere; small ones may be asked for a value.
                    if all + bytes.len() <= ALL && bytes.len() <= LONGEST && (bytes.len() < 1024 || bytes.windows(4).any(|b| matches!(b, [0x41, 1, 0x41, 3 | 4]))) {
                        w.bodies.insert(code, bytes.into());
                        all += bytes.len();
                    }
                    code += 1;
                }
                _ => {}
            }
        }
        Ok(w)
    }

    /// By `thread::LEAF_FUNC`, with the numbers they had in that module.
    pub fn functions(&self) -> &[u32] { &self.functions }

    fn code(&mut self, function: u32) -> Option<Rc<Code>> {
        let Watcher { bodies, decoded, .. } = self;
        decoded.entry(function).or_insert_with(|| bodies.get(&function).and_then(|b| decode(b)).map(Rc::new)).clone()
    }

    /// Runs the function of a thread that has just stopped, without any effect. What it looked at, if it would
    /// stop at the same place once more and has changed nothing. `own`: memory that nobody else writes to.
    pub fn trace(&mut self, m: &[u8], leaf_func: u32, target: u32, leaf: u32, own: std::ops::Range<u32>) -> Option<Seen> {
        let function = *self.functions.get(leaf_func as usize)?;
        let mut run = Run { m, seen: Vec::new(), fuel: FUEL, target, own };
        let result = self.call(&mut run, function, &[target as u64, leaf as u64], 0)?;
        matches!(result, Some(3 | 4)).then_some(run.seen)
    }

    fn call(&mut self, run: &mut Run, function: u32, args: &[u64], depth: u32) -> Option<Option<u64>> {
        if depth > 8 {
            return None;
        }
        let (_, results) = *self.types.get(&function)?;
        let code = self.code(function)?;
        let mut locals = vec![0u64; code.locals + args.len()];
        locals[..args.len()].copy_from_slice(args);
        let mut stack: Vec<u64> = Vec::new();
        // Of each block: where a branch to it goes, how high the stack was, how many values it takes along.
        let mut labels: Vec<(u32, usize, u8)> = Vec::new();
        let mut pc = 0usize;
        macro_rules! branch {
            ($depth:expr) => {{
                let depth = $depth as usize;
                if depth >= labels.len() {
                    break;
                }
                labels.truncate(labels.len() - depth);
                let (to, height, keep) = *labels.last()?;
                let from = stack.len().checked_sub(keep as usize)?;
                stack.copy_within(from.., height);
                stack.truncate(height + keep as usize);
                pc = to as usize;
                // The end of a block is behind the branch; a loop begins anew and stays.
                if !matches!(code.ops.get(pc.wrapping_sub(1)), Some(Op::Loop)) {
                    labels.pop();
                }
            }};
        }
        loop {
            run.fuel = run.fuel.checked_sub(1)?;
            let Some(op) = code.ops.get(pc) else { break };
            pc += 1;
            match op {
                Op::Const(v) => stack.push(*v),
                Op::Get(i) => stack.push(*locals.get(*i as usize)?),
                Op::Set(i) => *locals.get_mut(*i as usize)? = stack.pop()?,
                Op::Tee(i) => *locals.get_mut(*i as usize)? = *stack.last()?,
                Op::Global(i) => stack.push((*self.globals.get(*i as usize)?)?),
                Op::Load(op, offset) => {
                    let at = (stack.pop()? as u32).checked_add(*offset)?;
                    stack.push(run.load(*op, at)?);
                }
                Op::Store(op, offset) => {
                    let value = stack.pop()?;
                    let at = (stack.pop()? as u32).checked_add(*offset)?;
                    run.store(*op, at, value)?;
                }
                Op::Block(end, keep) => labels.push((*end, stack.len(), *keep)),
                Op::Loop => labels.push((pc as u32, stack.len(), 0)),
                Op::If(other, end, keep) => {
                    let yes = stack.pop()? as u32 != 0;
                    labels.push((*end, stack.len(), *keep));
                    if !yes {
                        pc = *other as usize;
                    }
                }
                // The first branch is through. Its end comes next.
                Op::Else(end) => {
                    pc = *end as usize;
                    labels.pop()?;
                }
                Op::End => {
                    if labels.pop().is_none() {
                        break;
                    }
                }
                Op::Br(depth) => branch!(*depth),
                Op::BrIf(depth) => {
                    if stack.pop()? as u32 != 0 {
                        branch!(*depth);
                    }
                }
                Op::BrTable(targets) => {
                    let i = stack.pop()? as u32 as usize;
                    branch!(*targets.get(i).or(targets.last())?);
                }
                Op::Return => break,
                Op::Call(function) => {
                    let (params, _) = *self.types.get(function)?;
                    let from = stack.len().checked_sub(params as usize)?;
                    let args = stack.split_off(from);
                    stack.extend(self.call(run, *function, &args, depth + 1)?);
                }
                Op::Select => {
                    let (c, b) = (stack.pop()? as u32, stack.pop()?);
                    if c == 0 {
                        *stack.last_mut()? = b;
                    }
                }
                Op::Drop => _ = stack.pop()?,
                Op::Nop => {}
                Op::Num(op) => arithmetic(*op, &mut stack)?,
                Op::Unknown => return None,
            }
        }
        match results {
            0 => Some(None),
            1 => Some(Some(stack.pop()?)),
            _ => None,
        }
    }

    /// A watch for these words that is there already.
    pub fn known(&self, seen: &Seen) -> Option<u32> { self.known.get(seen).copied() }
    /// Memory for another one, if some is left over.
    pub fn take_spare(&mut self) -> Option<u32> { self.spare.pop() }
    pub fn learn(&mut self, seen: Seen, at: u32) { self.known.insert(seen, at); }
    pub fn count(&self) -> usize { self.known.len() }
    /// Forgets those that `used` does not hold.
    pub fn sweep(&mut self, used: &std::collections::HashSet<u32>) {
        let Watcher { known, spare, .. } = self;
        known.retain(|_, at| used.contains(at) || (spare.push(*at), false).1);
    }
}

/// Bytes of a watch.
pub const SIZE: u32 = watch::LIST + WORDS as u32 * 16;

/// Whether it holds texts. The garbage collector moves those between two frames, and others may then be where they were.
pub fn is_brief(seen: &Seen) -> bool { seen.iter().any(|(_, bits)| bits & TAG_MASK >= STRING_TAG) }

struct Run<'a> {
    m: &'a [u8],
    seen: Seen,
    fuel: u32,
    target: u32,
    own: std::ops::Range<u32>,
}

impl Run<'_> {
    fn note(&mut self, word: u32) -> Option<()> {
        // The address of its variables stays with a sprite or clone as long as it lives.
        if self.own.contains(&word) || word == self.target + crate::host::at::VARS || self.seen.iter().any(|s| s.0 == word) {
            return Some(());
        }
        if self.seen.len() == WORDS || word as usize + 8 > self.m.len() {
            return None;
        }
        self.seen.push((word, Mem(self.m).u64(word)));
        Some(())
    }

    fn load(&mut self, op: u8, at: u32) -> Option<u64> {
        let size = match op {
            0x28 | 0x2A => 4,
            0x29 | 0x2B => 8,
            0x2C | 0x2D => 1,
            0x2E | 0x2F => 2,
            _ => return None,
        };
        let last = at.checked_add(size - 1)?;
        self.note(at & !7)?;
        if last & !7 != at & !7 {
            self.note(last & !7)?;
        }
        let bytes = self.m.get(at as usize..=last as usize)?;
        let mut v = [0; 8];
        v[..size as usize].copy_from_slice(bytes);
        let v = u64::from_le_bytes(v);
        Some(match op {
            0x2C => v as i8 as i32 as u32 as u64,
            0x2E => v as i16 as i32 as u32 as u64,
            _ => v,
        })
    }

    /// Fails if this would change anything.
    fn store(&mut self, op: u8, at: u32, value: u64) -> Option<()> {
        let (size, load) = match op {
            0x36 | 0x38 => (4, 0x28),
            0x37 | 0x39 => (8, 0x29),
            0x3A => (1, 0x2D),
            0x3B => (2, 0x2F),
            _ => return None,
        };
        let mask = if size == 8 { u64::MAX } else { (1 << (size * 8)) - 1 };
        (self.load(load, at)? == value & mask).then_some(())
    }
}

fn arithmetic(op: u8, stack: &mut Vec<u64>) -> Option<()> {
    let b = stack.pop()?;
    let (i, l, f) = (b as u32, b, f64::from_bits(b));
    // One operand.
    let one = match op {
        0x45 => (i == 0) as u64,
        0x50 => (l == 0) as u64,
        0x67 => i.leading_zeros() as u64,
        0x68 => i.trailing_zeros() as u64,
        0x69 => i.count_ones() as u64,
        0x79 => l.leading_zeros() as u64,
        0x7A => l.trailing_zeros() as u64,
        0x99 => f.abs().to_bits(),
        0x9A => (-f).to_bits(),
        0x9B => f.ceil().to_bits(),
        0x9C => f.floor().to_bits(),
        0x9D => f.trunc().to_bits(),
        0x9E => f.round_ties_even().to_bits(),
        0x9F => f.sqrt().to_bits(),
        0xA7 => i as u64,
        // These trap instead for what does not fit.
        0xAA if f.trunc() >= i32::MIN as f64 && f.trunc() <= i32::MAX as f64 => f as i32 as u32 as u64,
        0xAC => i as i32 as i64 as u64,
        0xAD => i as u64,
        0xB0 if f >= -9.2e18 && f <= 9.2e18 => f as i64 as u64,
        0xB7 => (i as i32 as f64).to_bits(),
        0xB8 => (i as f64).to_bits(),
        0xB9 => (l as i64 as f64).to_bits(),
        0xBA => (l as f64).to_bits(),
        0xBD | 0xBF => l,
        _ => {
            let a = stack.pop()?;
            let (x, y, z) = (a as u32, a, f64::from_bits(a));
            let (si, sl, sx, sy) = (i as i32, l as i64, x as i32, y as i64);
            stack.push(match op {
                0x46 => (x == i) as u64,
                0x47 => (x != i) as u64,
                0x48 => (sx < si) as u64,
                0x49 => (x < i) as u64,
                0x4A => (sx > si) as u64,
                0x4B => (x > i) as u64,
                0x4C => (sx <= si) as u64,
                0x4D => (x <= i) as u64,
                0x4E => (sx >= si) as u64,
                0x4F => (x >= i) as u64,
                0x51 => (y == l) as u64,
                0x52 => (y != l) as u64,
                0x53 => (sy < sl) as u64,
                0x54 => (y < l) as u64,
                0x55 => (sy > sl) as u64,
                0x56 => (y > l) as u64,
                0x57 => (sy <= sl) as u64,
                0x58 => (y <= l) as u64,
                0x59 => (sy >= sl) as u64,
                0x5A => (y >= l) as u64,
                0x61 => (z == f) as u64,
                0x62 => (z != f) as u64,
                0x63 => (z < f) as u64,
                0x64 => (z > f) as u64,
                0x65 => (z <= f) as u64,
                0x66 => (z >= f) as u64,
                0x6A => x.wrapping_add(i) as u64,
                0x6B => x.wrapping_sub(i) as u64,
                0x6C => x.wrapping_mul(i) as u64,
                0x71 => (x & i) as u64,
                0x72 => (x | i) as u64,
                0x73 => (x ^ i) as u64,
                0x74 => x.wrapping_shl(i) as u64,
                0x75 => sx.wrapping_shr(i) as u32 as u64,
                0x76 => x.wrapping_shr(i) as u64,
                0x7C => y.wrapping_add(l),
                0x7D => y.wrapping_sub(l),
                0x7E => y.wrapping_mul(l),
                0x83 => y & l,
                0x84 => y | l,
                0x85 => y ^ l,
                0x86 => y.wrapping_shl(l as u32),
                0x87 => sy.wrapping_shr(l as u32) as u64,
                0x88 => y.wrapping_shr(l as u32),
                0xA0 => (z + f).to_bits(),
                0xA1 => (z - f).to_bits(),
                0xA2 => (z * f).to_bits(),
                0xA3 => (z / f).to_bits(),
                0xA6 => z.copysign(f).to_bits(),
                _ => return None,
            });
            return Some(());
        }
    };
    stack.push(one);
    Some(())
}

fn decode(body: &[u8]) -> Option<Code> {
    let body_ = FunctionBody::new(BinaryReader::new(body, 0));
    let mut locals = 0;
    for local in body_.get_locals_reader().ok()? {
        locals += local.ok()?.0 as usize;
    }
    let mut reader = body_.get_operators_reader().ok()?;
    let mut ops = Vec::new();
    // Blocks that are open.
    let mut open: Vec<usize> = Vec::new();
    let keep = |ty: BlockType| match ty {
        BlockType::Empty => Some(0),
        BlockType::Type(ValType::I32 | ValType::I64 | ValType::F64) => Some(1),
        _ => None,
    };
    while !reader.eof() {
        let start = reader.original_position();
        let op = reader.read().ok()?;
        let op = match op {
            Operator::I32Const { value } => Op::Const(value as u32 as u64),
            Operator::I64Const { value } => Op::Const(value as u64),
            Operator::F64Const { value } => Op::Const(value.bits()),
            Operator::LocalGet { local_index } => Op::Get(local_index),
            Operator::LocalSet { local_index } => Op::Set(local_index),
            Operator::LocalTee { local_index } => Op::Tee(local_index),
            Operator::GlobalGet { global_index } => Op::Global(global_index),
            Operator::I32Load { memarg }
            | Operator::I64Load { memarg }
            | Operator::F64Load { memarg }
            | Operator::I32Load8S { memarg }
            | Operator::I32Load8U { memarg }
            | Operator::I32Load16S { memarg }
            | Operator::I32Load16U { memarg } => Op::Load(body[start], memarg.offset as u32),
            Operator::I32Store { memarg } | Operator::I64Store { memarg } | Operator::F64Store { memarg } | Operator::I32Store8 { memarg } | Operator::I32Store16 { memarg } => {
                Op::Store(body[start], memarg.offset as u32)
            }
            Operator::Block { blockty } => {
                open.push(ops.len());
                Op::Block(0, keep(blockty)?)
            }
            Operator::Loop { blockty: BlockType::Empty } => {
                open.push(ops.len());
                Op::Loop
            }
            Operator::If { blockty } => {
                open.push(ops.len());
                Op::If(0, 0, keep(blockty)?)
            }
            Operator::Else => {
                let at = ops.len() as u32;
                if let Op::If(other, ..) = &mut ops[*open.last()?] {
                    *other = at + 1;
                }
                Op::Else(0)
            }
            Operator::End => {
                let at = ops.len() as u32;
                if let Some(from) = open.pop() {
                    let mut other = 0;
                    match &mut ops[from] {
                        Op::Block(end, _) => *end = at + 1,
                        Op::If(second, end, _) => {
                            *end = at + 1;
                            // Without a second branch it goes on at the end, which closes the block.
                            other = *second;
                            if *second == 0 {
                                *second = at;
                            }
                        }
                        _ => {}
                    }
                    if other != 0
                        && let Op::Else(end) = &mut ops[other as usize - 1]
                    {
                        *end = at + 1;
                    }
                }
                Op::End
            }
            Operator::Br { relative_depth } => Op::Br(relative_depth),
            Operator::BrIf { relative_depth } => Op::BrIf(relative_depth),
            Operator::BrTable { targets } => Op::BrTable(targets.targets().chain([Ok(targets.default())]).collect::<Result<_, _>>().ok()?),
            Operator::Return => Op::Return,
            Operator::Call { function_index } => Op::Call(function_index),
            Operator::Select => Op::Select,
            Operator::Drop => Op::Drop,
            Operator::Nop => Op::Nop,
            _ if (0x45..=0xBF).contains(&body[start]) => Op::Num(body[start]),
            Operator::Loop { .. } | Operator::Try { .. } | Operator::Catch { .. } | Operator::CatchAll | Operator::TryTable { .. } => return None,
            // Its turn may never come.
            _ => Op::Unknown,
        };
        ops.push(op);
    }
    Some(Code { locals, ops })
}
