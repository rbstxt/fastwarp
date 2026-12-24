//! FastWarp: two passes that let the usual way through an innermost loop profit from what it has already found out.
//!
//! A project's loop is made of tests with a cold arm: is the index within the list, is the item a number, is the variable
//! free to be written. The arms come back to the usual way, and behind each such place nothing that was tested or loaded
//! before is known any more. So the same item is tested and loaded again and again.
//!
//! `split_loops` gives the cold arms their own copy of what comes after them, up to the next round of the loop. The usual
//! way is then never joined from the side. That is the superblock of Hwu et al., "The Superblock: An Effective Technique
//! for VLIW and Superscalar Compilation" (1993), made from branches that are marked as cold instead of a profile.
//!
//! `known_branches` then follows the dominator tree and removes the branches whose condition was decided further up.

use crate::cursor::{Cursor, FuncCursor};
use crate::dominator_tree::DominatorTree;
use crate::flowgraph::ControlFlowGraph;
use crate::ir::condcodes::{CondCode, FloatCC, IntCC};
use crate::ir::instructions::BlockCall;
use crate::ir::{Block, BlockArg, Function, Inst, InstructionData, Opcode, Value, ValueDef};
use crate::ir::types::{F64, I64};
use crate::loop_analysis::LoopAnalysis;
use crate::{FxHashMap, FxHashSet};
use alloc::vec::Vec;

/// What is copied of one loop has at most so many instructions.
const MOST_OF_LOOP: usize = 600;
/// And of all loops of a function together.
const MOST_OF_FUNCTION: usize = 6000;

struct Splitter<'a> {
    func: &'a mut Function,
    /// The branches to each block: the instruction, and which of its destinations.
    preds: FxHashMap<Block, Vec<(Inst, usize)>>,
    /// Where values of blocks that get a copy are used outside their loop.
    outside: FxHashMap<Value, Vec<Inst>>,
    /// The plan that copies a block, and the plan of the loop that a block is in.
    copied: FxHashMap<Block, usize>,
    in_loop: FxHashMap<Block, usize>,
}

/// Gives the cold arms in innermost loops their own copy of the rest of the loop. Whether anything was changed: then the
/// control flow graph and what was made of it are out of date.
pub fn split_loops(func: &mut Function, cfg: &ControlFlowGraph, domtree: &DominatorTree, loops: &LoopAnalysis) -> bool {
    let mut parents = FxHashSet::default();
    parents.extend(loops.loops().filter_map(|lp| loops.loop_parent(lp)));
    let mut plans = Vec::new();
    let mut left = MOST_OF_FUNCTION;
    let mut of_loop: FxHashMap<_, Vec<Block>> = FxHashMap::default();
    for &block in domtree.cfg_rpo() {
        if let Some(lp) = loops.innermost_loop(block).filter(|lp| !parents.contains(lp)) {
            of_loop.entry(lp).or_default().push(block);
        }
    }
    for lp in loops.loops() {
        let Some(blocks) = of_loop.get(&lp) else { continue };
        if let Some(plan) = plan(func, cfg, loops.loop_header(lp), blocks, &mut left) {
            plans.push(plan);
        }
    }
    if plans.is_empty() {
        return false;
    }

    let mut copied: FxHashMap<Block, usize> = FxHashMap::default();
    for (i, plan) in plans.iter().enumerate() {
        copied.extend(plan.copied.iter().map(|&block| (block, i)));
    }
    let mut preds: FxHashMap<Block, Vec<(Inst, usize)>> = FxHashMap::default();
    let mut outside: FxHashMap<Value, Vec<Inst>> = FxHashMap::default();
    let in_loop: FxHashMap<Block, usize> = plans.iter().enumerate().flat_map(|(i, plan)| plan.blocks.iter().map(move |&block| (block, i))).collect();
    for &block in domtree.cfg_rpo() {
        let home = in_loop.get(&block).copied();
        for inst in func.layout.block_insts(block) {
            for (i, call) in func.dfg.insts[inst].branch_destination(&func.dfg.jump_tables, &func.dfg.exception_tables).iter().enumerate() {
                preds.entry(call.block(&func.dfg.value_lists)).or_default().push((inst, i));
            }
            for value in func.dfg.inst_values(inst) {
                if let Some(&plan) = def_block(func, value).and_then(|block| copied.get(&block))
                    && home != Some(plan)
                {
                    outside.entry(value).or_default().push(inst);
                }
            }
        }
    }
    let mut splitter = Splitter { func, preds, outside, copied, in_loop };
    for plan in &plans {
        splitter.split(plan);
    }
    true
}

struct Plan {
    /// All of the loop.
    blocks: Vec<Block>,
    /// Cold blocks of the loop.
    cold: FxHashSet<Block>,
    /// Blocks on the usual way that a cold one leads to.
    joined: FxHashSet<Block>,
    /// What can come after these before the next round.
    copied: Vec<Block>,
}

fn plan(func: &Function, cfg: &ControlFlowGraph, header: Block, blocks: &[Block], left: &mut usize) -> Option<Plan> {
    if func.layout.is_cold(header) {
        return None;
    }
    let within: FxHashSet<Block> = blocks.iter().copied().collect();
    // Blocks come in reverse postorder: what leads to one, other than by the header, has been seen before it, unless the
    // loop cannot be split into rounds. Such a one would only count as not cold.
    let mut cold = FxHashSet::default();
    for &block in blocks {
        if block != header && (func.layout.is_cold(block) || cfg.pred_iter(block).all(|pred| cold.contains(&pred.block))) {
            cold.insert(block);
        }
    }
    let joined: FxHashSet<Block> = blocks.iter().copied().filter(|&block| block != header && !cold.contains(&block) && cfg.pred_iter(block).any(|pred| cold.contains(&pred.block))).collect();
    if joined.is_empty() {
        return None;
    }
    let mut seen = joined.clone();
    let mut todo: Vec<Block> = joined.iter().copied().collect();
    while let Some(block) = todo.pop() {
        todo.extend(cfg.succ_iter(block).filter(|next| *next != header && within.contains(next) && seen.insert(*next)));
    }
    let copied: Vec<Block> = blocks.iter().copied().filter(|block| seen.contains(block)).collect();
    let mut size = 0;
    for &block in &copied {
        for inst in func.layout.block_insts(block) {
            size += 1;
            let branches = matches!(func.dfg.insts[inst].opcode(), Opcode::BrTable | Opcode::TryCall | Opcode::TryCallIndirect);
            if size > MOST_OF_LOOP.min(*left) || branches || func.dfg.user_stack_map_entries(inst).is_some() {
                return None;
            }
        }
    }
    *left -= size;
    Some(Plan { blocks: blocks.to_vec(), cold, joined, copied })
}

/// The block that makes a value. Nothing for a value that stands for others.
fn def_block(func: &Function, value: Value) -> Option<Block> {
    match func.dfg.value_def(value) {
        ValueDef::Result(inst, _) => func.layout.inst_block(inst),
        ValueDef::Param(block, _) => Some(block),
        ValueDef::Union(..) => None,
    }
}

/// What a value is at the beginning of a block.
#[derive(Clone, Copy, PartialEq)]
enum Now {
    One(Value),
    /// Another one by each way, and joined there.
    Joined(Block),
}

impl Splitter<'_> {
    fn split(&mut self, plan: &Plan) {
        let func = &mut *self.func;
        let mut copy_of: FxHashMap<Block, Block> = FxHashMap::default();
        let mut values: FxHashMap<Value, Value> = FxHashMap::default();
        for &block in &plan.copied {
            let copy = func.dfg.make_block();
            func.layout.append_block(copy);
            func.layout.set_cold(copy);
            copy_of.insert(block, copy);
            for i in 0..func.dfg.num_block_params(block) {
                let param = func.dfg.block_params(block)[i];
                let ty = func.dfg.value_type(param);
                values.insert(param, func.dfg.append_block_param(copy, ty));
            }
            let mut next = func.layout.first_inst(block);
            while let Some(inst) = next {
                next = func.layout.next_inst(inst);
                let new = func.dfg.clone_inst(inst);
                func.layout.append_inst(new, copy);
                func.srclocs[new] = func.srclocs[inst];
                for i in 0..func.dfg.inst_results(inst).len() {
                    values.insert(func.dfg.inst_results(inst)[i], func.dfg.inst_results(new)[i]);
                }
            }
        }

        // Uses by block that need to be told the original from the copy.
        let mut uses: FxHashMap<Value, Vec<Inst>> = FxHashMap::default();
        for &block in &plan.copied {
            let copy = copy_of[&block];
            let mut next = func.layout.first_inst(copy);
            while let Some(inst) = next {
                next = func.layout.next_inst(inst);
                let mut args: Vec<Value> = func.dfg.inst_values(inst).collect();
                for arg in &mut args {
                    if let Some(&new) = values.get(arg) {
                        if def_block(func, new) == Some(copy) {
                            *arg = new;
                        } else {
                            uses.entry(*arg).or_default().push(inst);
                        }
                    } else if let Some(others) = self.outside.get_mut(arg) {
                        others.push(inst);
                    }
                }
                func.dfg.overwrite_inst_values(inst, args.into_iter());
            }
        }
        for &value in values.keys() {
            if let Some(others) = self.outside.remove(&value) {
                uses.entry(value).or_default().extend(others);
            }
        }

        // The cold ones go on in the copy, and the copy goes on in itself.
        for &block in &plan.blocks {
            if plan.cold.contains(&block) {
                Self::lead(func, &mut self.preds, block, |to| plan.joined.contains(&to).then(|| copy_of[&to]));
            }
        }
        for &block in &plan.copied {
            let copy = copy_of[&block];
            Self::lead(func, &mut self.preds, copy, |to| copy_of.get(&to).copied());
            let inst = func.layout.last_inst(copy).unwrap();
            for (i, call) in func.dfg.insts[inst].branch_destination(&func.dfg.jump_tables, &func.dfg.exception_tables).iter().enumerate() {
                self.preds.entry(call.block(&func.dfg.value_lists)).or_default().push((inst, i));
            }
        }

        let mut order: Vec<Value> = uses.keys().copied().collect();
        order.sort_unstable();
        for value in order {
            let mut insts = uses.remove(&value).unwrap();
            insts.sort_unstable();
            insts.dedup();
            self.tell_apart(value, values[&value], &insts);
        }
    }

    /// Changes where the branches of a block lead.
    fn lead(func: &mut Function, preds: &mut FxHashMap<Block, Vec<(Inst, usize)>>, from: Block, to: impl Fn(Block) -> Option<Block>) {
        let inst = func.layout.last_inst(from).unwrap();
        let dfg = &mut func.dfg;
        for (i, call) in dfg.insts[inst].branch_destination_mut(&mut dfg.jump_tables, &mut dfg.exception_tables).iter_mut().enumerate() {
            let old = call.block(&dfg.value_lists);
            if let Some(new) = to(old) {
                call.set_block(new, &mut dfg.value_lists);
                let of_old = preds.entry(old).or_default();
                if let Some(at) = of_old.iter().position(|pred| *pred == (inst, i)) {
                    of_old.swap_remove(at);
                    preds.entry(new).or_default().push((inst, i));
                }
            }
        }
    }

    /// Replaces a value by its copy where the way went through that, and by a parameter where both ways meet.
    fn tell_apart(&mut self, value: Value, copy: Value, insts: &[Inst]) {
        let func = &mut *self.func;
        let (home, away) = (def_block(func, value).unwrap(), def_block(func, copy).unwrap());
        let at_end = |block: Block, starts: &FxHashMap<Block, Option<Now>>| {
            if block == home {
                Some(Now::One(value))
            } else if block == away {
                Some(Now::One(copy))
            } else {
                starts[&block]
            }
        };
        // All blocks from the uses back to where the value is made.
        let mut starts: FxHashMap<Block, Option<Now>> = FxHashMap::default();
        let mut region = Vec::new();
        let mut todo: Vec<Block> = insts.iter().map(|&inst| func.layout.inst_block(inst).unwrap()).collect();
        while let Some(block) = todo.pop() {
            if block == home || block == away || starts.insert(block, None).is_some() {
                continue;
            }
            region.push(block);
            todo.extend(self.preds[&block].iter().map(|&(inst, _)| func.layout.inst_block(inst).unwrap()));
        }
        region.reverse();
        loop {
            let mut changed = false;
            for &block in &region {
                if let Some(Now::Joined(at)) = starts[&block]
                    && at == block
                {
                    continue;
                }
                let mut now = None;
                for &(inst, _) in &self.preds[&block] {
                    let Some(other) = at_end(func.layout.inst_block(inst).unwrap(), &starts) else { continue };
                    now = match now {
                        None => Some(other),
                        Some(now) if now == other => Some(now),
                        _ => {
                            now = Some(Now::Joined(block));
                            break;
                        }
                    };
                }
                if now != starts[&block] {
                    starts.insert(block, now);
                    changed = true;
                }
            }
            if !changed {
                break;
            }
        }
        let ty = func.dfg.value_type(value);
        let mut params: FxHashMap<Block, Value> = FxHashMap::default();
        for &block in &region {
            if starts[&block] == Some(Now::Joined(block)) {
                params.insert(block, func.dfg.append_block_param(block, ty));
            }
        }
        let read = |now: Option<Now>| match now {
            Some(Now::One(value)) => value,
            Some(Now::Joined(block)) => params[&block],
            None => unreachable!("a block without a way to it"),
        };
        // A parameter may be in a loop that is split later, and be used behind it.
        let (copied, in_loop, outside) = (&self.copied, &self.in_loop, &mut self.outside);
        let mut note = |func: &Function, now: Option<Now>, inst: Inst| {
            if let Some(Now::Joined(block)) = now
                && let Some(plan) = copied.get(&block)
                && in_loop.get(&func.layout.inst_block(inst).unwrap()) != Some(plan)
            {
                outside.entry(params[&block]).or_default().push(inst);
            }
        };
        for &inst in insts {
            let now = at_start(func.layout.inst_block(inst).unwrap(), home, away, value, copy, &starts);
            let new = read(now);
            func.dfg.map_inst_values(inst, |arg| if arg == value { new } else { arg });
            note(func, now, inst);
        }
        for &block in &region {
            if params.contains_key(&block) {
                for &(inst, i) in &self.preds[&block] {
                    let now = at_end(func.layout.inst_block(inst).unwrap(), &starts);
                    let arg = read(now);
                    note(func, now, inst);
                    let dfg = &mut func.dfg;
                    dfg.insts[inst].branch_destination_mut(&mut dfg.jump_tables, &mut dfg.exception_tables)[i].append_argument(arg, &mut dfg.value_lists);
                }
            }
        }
    }
}

/// A use in the block of the value itself is behind it.
fn at_start(block: Block, home: Block, away: Block, value: Value, copy: Value, starts: &FxHashMap<Block, Option<Now>>) -> Option<Now> {
    if block == home {
        Some(Now::One(value))
    } else if block == away {
        Some(Now::One(copy))
    } else {
        starts[&block]
    }
}

/// What the conditions that led to a place say.
#[derive(Default)]
struct Facts {
    /// Conditions, and whether they hold.
    known: FxHashMap<Value, bool>,
    /// Floats that are not NaN.
    numbers: FxHashSet<Value>,
    /// What was added, to take it back.
    log: Vec<(Value, bool)>,
}

impl Facts {
    /// Without what only asks whether another value is 0. The flag: it asks the opposite.
    fn strip(func: &Function, mut condition: Value) -> (Value, bool) {
        let mut opposite = false;
        while let ValueDef::Result(inst, _) = func.dfg.value_def(condition) {
            match func.dfg.insts[inst] {
                InstructionData::Unary { opcode: Opcode::Uextend, arg } => condition = arg,
                InstructionData::IntCompare { opcode: Opcode::Icmp, args, cond: cond @ (IntCC::Equal | IntCC::NotEqual) } if is_zero(func, args[1]) => {
                    condition = args[0];
                    opposite ^= cond == IntCC::Equal;
                }
                _ => break,
            }
        }
        (condition, opposite)
    }

    fn learn(&mut self, func: &Function, condition: Value, holds: bool) {
        let (condition, opposite) = Self::strip(func, condition);
        let holds = holds != opposite;
        if self.known.contains_key(&condition) {
            return;
        }
        self.known.insert(condition, holds);
        self.log.push((condition, true));
        let ValueDef::Result(inst, _) = func.dfg.value_def(condition) else { return };
        match func.dfg.insts[inst] {
            InstructionData::FloatCompare { args, cond, .. } if func.dfg.value_type(condition).is_int() && is_ordered(if holds { cond } else { cond.complement() }) => {
                self.number(func, args[0]);
                self.number(func, args[1]);
            }
            InstructionData::Binary { opcode, args } if opcode == (if holds { Opcode::Band } else { Opcode::Bor }) && self.is_flag(func, args[0]) && self.is_flag(func, args[1]) => {
                self.learn(func, args[0], holds);
                self.learn(func, args[1], holds);
            }
            _ => {}
        }
    }

    /// Whether a value can only be 0 or 1.
    fn is_flag(&self, func: &Function, value: Value) -> bool {
        matches!(func.dfg.value_def(value), ValueDef::Result(inst, _) if matches!(func.dfg.insts[inst].opcode(), Opcode::Icmp | Opcode::Fcmp))
    }

    /// Learns that a float is not NaN, nor what it was made of.
    fn number(&mut self, func: &Function, value: Value) {
        if !self.numbers.insert(value) {
            return;
        }
        self.log.push((value, false));
        if let ValueDef::Result(inst, _) = func.dfg.value_def(value)
            && matches!(func.dfg.insts[inst].opcode(), Opcode::Fadd | Opcode::Fsub | Opcode::Fmul | Opcode::Fdiv | Opcode::Fneg | Opcode::Fabs | Opcode::Sqrt)
        {
            for i in 0..func.dfg.inst_args(inst).len() {
                self.number(func, func.dfg.inst_args(inst)[i]);
            }
        }
    }

    fn ask(&self, func: &Function, condition: Value) -> Option<bool> {
        let (condition, opposite) = Self::strip(func, condition);
        let holds = self.known.get(&condition).copied().or_else(|| {
            let ValueDef::Result(inst, _) = func.dfg.value_def(condition) else { return None };
            match func.dfg.insts[inst] {
                InstructionData::FloatCompare { args, cond: cond @ (FloatCC::Ordered | FloatCC::Unordered | FloatCC::Equal | FloatCC::NotEqual), .. }
                    if self.numbers.contains(&args[0]) && self.numbers.contains(&args[1]) && (args[0] == args[1] || matches!(cond, FloatCC::Ordered | FloatCC::Unordered)) =>
                {
                    Some(matches!(cond, FloatCC::Ordered | FloatCC::Equal))
                }
                _ => None,
            }
        });
        holds.map(|holds| holds != opposite)
    }

    fn forget(&mut self, to: usize) {
        for (value, condition) in self.log.drain(to..) {
            if condition {
                self.known.remove(&value);
            } else {
                self.numbers.remove(&value);
            }
        }
    }
}

/// Whether a comparison only holds between numbers.
fn is_ordered(cond: FloatCC) -> bool {
    use FloatCC::*;
    matches!(cond, Ordered | Equal | OrderedNotEqual | LessThan | LessThanOrEqual | GreaterThan | GreaterThanOrEqual)
}

fn is_zero(func: &Function, value: Value) -> bool {
    matches!(func.dfg.value_def(value), ValueDef::Result(inst, _) if matches!(func.dfg.insts[inst], InstructionData::UnaryImm { opcode: Opcode::Iconst, imm } if imm.bits() == 0))
}

/// Removes branches and traps whose condition is known where they stand. Whether any was: then blocks may be left that
/// nothing leads to, and the control flow graph is out of date.
pub fn known_branches(func: &mut Function, cfg: &ControlFlowGraph, domtree: &DominatorTree) -> bool {
    let Some(entry) = func.layout.entry_block() else { return false };
    let mut children: FxHashMap<Block, Vec<Block>> = FxHashMap::default();
    for &block in domtree.cfg_rpo() {
        if let Some(above) = domtree.idom(block) {
            children.entry(above).or_default().push(block);
        }
    }
    enum Step {
        Enter(Block),
        Leave(usize),
    }
    let mut facts = Facts::default();
    let mut changed = false;
    let mut todo = alloc::vec![Step::Enter(entry)];
    while let Some(step) = todo.pop() {
        let block = match step {
            Step::Enter(block) => block,
            Step::Leave(to) => {
                facts.forget(to);
                continue;
            }
        };
        todo.push(Step::Leave(facts.log.len()));
        // The branch may be decided by now. Then the graph still has both ways, and what it says of this one holds or this
        // one is never reached.
        let mut above = cfg.pred_iter(block);
        if let (Some(pred), None) = (above.next(), above.next())
            && let InstructionData::Brif { arg, blocks, .. } = func.dfg.insts[pred.inst]
        {
            let [then, other] = blocks.map(|call| call.block(&func.dfg.value_lists));
            if then != other {
                facts.learn(func, arg, block == then);
            }
        }
        let mut pos = FuncCursor::new(func).at_top(block);
        while let Some(inst) = pos.next_inst() {
            match pos.func.dfg.insts[inst] {
                InstructionData::Brif { arg, blocks, .. } => {
                    if let Some(holds) = facts.ask(pos.func, arg) {
                        let to: BlockCall = blocks[!holds as usize];
                        let args: Vec<BlockArg> = to.args(&pos.func.dfg.value_lists).collect();
                        let to = to.block(&pos.func.dfg.value_lists);
                        let to = BlockCall::new(to, args, &mut pos.func.dfg.value_lists);
                        pos.func.dfg.insts[inst] = InstructionData::Jump { opcode: Opcode::Jump, destination: to };
                        changed = true;
                    }
                }
                // Not by way of an integer register.
                InstructionData::Store { opcode: Opcode::Store, args: [value, _], .. } => {
                    if let ValueDef::Result(from, _) = pos.func.dfg.value_def(value)
                        && let InstructionData::LoadNoOffset { opcode: Opcode::Bitcast, arg, .. } = pos.func.dfg.insts[from]
                        && pos.func.dfg.value_type(arg) == F64
                        && pos.func.dfg.value_type(value) == I64
                    {
                        pos.func.dfg.inst_args_mut(inst)[0] = arg;
                    }
                }
                InstructionData::CondTrap { opcode, arg, .. } => {
                    let on = opcode == Opcode::Trapnz;
                    if facts.ask(pos.func, arg) == Some(!on) {
                        pos.remove_inst_and_step_back();
                        changed = true;
                    } else {
                        facts.learn(pos.func, arg, !on);
                    }
                }
                _ => {}
            }
        }
        if let Some(below) = children.get(&block) {
            todo.extend(below.iter().rev().map(|&block| Step::Enter(block)));
        }
    }
    changed
}
