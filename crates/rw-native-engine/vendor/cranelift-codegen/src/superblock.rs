//! FastWarp: a few passes. The first, `thread_choices`, takes the detour out of loops in scripts that can stop in the middle:
//! see there. The others let the usual way through an innermost loop profit from what it has already found out.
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
//!
//! `join_blocks` and `unused_ways` tidy up before: the first makes one block of those that only follow one another, the second
//! leaves out what is computed for nothing, with the branches in it.
//!
//! `same_params` leaves out parameters of blocks that only stand for another value. After the copies there are many: a
//! block that several ways led to before has one way left.

use crate::cursor::{Cursor, FuncCursor};
use crate::dominator_tree::DominatorTree;
use crate::flowgraph::ControlFlowGraph;
use crate::inst_predicates::has_lowering_side_effect;
use crate::ir::condcodes::{CondCode, FloatCC, IntCC};
use crate::ir::instructions::BlockCall;
use crate::ir::{Block, BlockArg, Function, Inst, InstBuilder, InstructionData, Opcode, Value, ValueDef};
use crate::ir::types::{F64, I32, I64};
use crate::loop_analysis::LoopAnalysis;
use crate::{FxHashMap, FxHashSet};
use alloc::vec::Vec;

/// What is copied of one loop has at most so many instructions.
const MOST_OF_LOOP: usize = 2000;
/// And of all loops of a function together.
const MOST_OF_FUNCTION: usize = 20000;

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

    carry_out(func, domtree, &plans);
    true
}

fn carry_out(func: &mut Function, domtree: &DominatorTree, plans: &[Plan]) {
    let mut copied: FxHashMap<Block, usize> = FxHashMap::default();
    for (i, plan) in plans.iter().enumerate() {
        copied.extend(plan.copied.iter().map(|&block| (block, i)));
    }
    let mut preds: FxHashMap<Block, Vec<(Inst, usize)>> = FxHashMap::default();
    let mut outside: FxHashMap<Value, Vec<Inst>> = FxHashMap::default();
    let in_loop: FxHashMap<Block, usize> = plans.iter().enumerate().flat_map(|(i, plan)| if plan.leads.is_some() { &plan.copied } else { &plan.blocks }.iter().map(move |&block| (block, i))).collect();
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
    for plan in plans {
        splitter.split(plan);
    }
}

struct Plan {
    /// All of the loop; for `thread_choices` only the blocks whose way changes.
    blocks: Vec<Block>,
    /// Cold blocks of the loop.
    cold: FxHashSet<Block>,
    /// Blocks on the usual way that a cold one leads to.
    joined: FxHashSet<Block>,
    /// What can come after these before the next round.
    copied: Vec<Block>,
    /// Where the copy of a single block always leads: the number of its destination. Then it is as cold as the original.
    leads: Option<usize>,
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
    Some(Plan { blocks: blocks.to_vec(), cold, joined, copied, leads: None })
}

/// What is copied of blocks that only decide where to go on, in instructions, and how often that is repeated.
const MOST_OF_CHOICE: usize = 8;
const MOST_ROUNDS: usize = 6;

/// Leads the ways into a block that only chooses, for which the choice is known, to where they go. Whether anything was
/// changed. That helps where:
/// - all of a script that can stop in the middle is one loop around a `br_table`: each round of the script's own loops
///   goes through that, with a number that was a constant the line before;
/// - a comparison is one test, another for NaN and a call, and what comes of it is tested again where they meet;
/// - a loop goes on until a variable is set, which most ways through it do not do.
pub fn thread_choices(func: &mut Function, mut renew: impl FnMut(&mut Function) -> (ControlFlowGraph, DominatorTree)) -> bool {
    let mut left = MOST_OF_FUNCTION;
    for round in 0..MOST_ROUNDS {
        let (cfg, domtree) = renew(func);
        let mut plans = Vec::new();
        // Each block takes part in one plan of a round.
        let mut busy = FxHashSet::default();
        for &block in domtree.cfg_rpo() {
            let Some((ways, way, size)) = known_ways(func, &cfg, &domtree, block) else { continue };
            if size > left || busy.contains(&block) || ways.iter().any(|from| busy.contains(from)) {
                continue;
            }
            left -= size;
            busy.insert(block);
            busy.extend(ways.iter().copied());
            let of_one = |block| core::iter::once(block).collect::<FxHashSet<Block>>();
            plans.push(Plan { blocks: ways.clone(), cold: ways.into_iter().collect(), joined: of_one(block), copied: alloc::vec![block], leads: Some(way) });
        }
        if plans.is_empty() {
            return round > 0;
        }
        carry_out(func, &domtree, &plans);
    }
    true
}

/// Joins blocks that only follow one another: the one ends with a jump to the other, and nothing else leads there. Where a
/// comparison is made of several blocks, its answer would else be a parameter of one and the choice in the next.
pub fn join_blocks(func: &mut Function, cfg: &ControlFlowGraph, domtree: &DominatorTree) -> bool {
    let mut joined = false;
    for &block in domtree.cfg_rpo() {
        // Joined to the one before it by now.
        if !func.layout.is_block_inserted(block) {
            continue;
        }
        while let Some(last) = func.layout.last_inst(block)
            && let InstructionData::Jump { destination, .. } = func.dfg.insts[last]
        {
            let next = destination.block(&func.dfg.value_lists);
            if next == block || cfg.pred_iter(next).count() != 1 || func.layout.is_cold(next) != func.layout.is_cold(block) {
                break;
            }
            // `get_exception_handler_address` names the block of such a call.
            let end = func.layout.last_inst(next).map(|inst| func.dfg.insts[inst].opcode());
            if matches!(end, Some(Opcode::TryCall | Opcode::TryCallIndirect)) {
                break;
            }
            let args: Option<Vec<Value>> = destination.args(&func.dfg.value_lists).map(|arg| arg.as_value()).collect();
            let Some(args) = args else { break };
            func.layout.remove_inst(last);
            let params = func.dfg.detach_block_params(next);
            for (i, arg) in args.into_iter().enumerate() {
                let param = params.get(i, &func.dfg.value_lists).unwrap();
                func.dfg.change_to_alias(param, arg);
            }
            while let Some(inst) = func.layout.first_inst(next) {
                func.layout.remove_inst(inst);
                func.layout.append_inst(inst, block);
            }
            func.layout.remove_block(next);
            joined = true;
        }
    }
    if joined {
        func.dfg.resolve_all_aliases();
    }
    joined
}

/// The blocks from which the choice at the end of this one always goes the same way, which way, and how much there is to
/// copy. Only the first such way.
fn known_ways(func: &Function, cfg: &ControlFlowGraph, domtree: &DominatorTree, block: Block) -> Option<(Vec<Block>, usize, usize)> {
    let last = func.layout.last_inst(block)?;
    let choice = match func.dfg.insts[last] {
        InstructionData::Brif { arg, .. } | InstructionData::BranchTable { arg, .. } => arg,
        _ => return None,
    };
    if func.dfg.num_block_params(block) == 0 {
        return None;
    }
    let mut size = 0;
    for inst in func.layout.block_insts(block) {
        size += 1;
        let opcode = func.dfg.insts[inst].opcode();
        if size > MOST_OF_CHOICE || inst != last && (opcode.can_trap() || opcode.can_load() || opcode.can_store() || opcode.other_side_effects() || opcode.is_call()) {
            return None;
        }
    }
    let mut ways: Vec<(Block, usize)> = Vec::new();
    for pred in cfg.pred_iter(block) {
        if pred.block == block || ways.iter().any(|(from, _)| *from == pred.block) {
            continue;
        }
        let mut found = None;
        for (i, call) in func.dfg.insts[pred.inst].branch_destination(&func.dfg.jump_tables, &func.dfg.exception_tables).iter().enumerate() {
            if call.block(&func.dfg.value_lists) != block {
                continue;
            }
            let args: Vec<BlockArg> = call.args(&func.dfg.value_lists).collect();
            let entry = Entry { func, cfg, block, args: &args, from: (pred.inst, i) };
            let way = match entry.known_value(choice, 0) {
                Some(value) => match func.dfg.insts[last] {
                    InstructionData::BranchTable { table, .. } => {
                        let ways = func.dfg.jump_tables[table].all_branches().len() as u64;
                        if value + 1 < ways { value as usize + 1 } else { 0 }
                    }
                    _ => (value == 0) as usize,
                },
                None => match entry.as_last_time(domtree, last, choice) {
                    Some(way) => way,
                    None => {
                        found = None;
                        break;
                    }
                },
            };
            if found.is_some_and(|other| other != way) {
                found = None;
                break;
            }
            found = Some(way);
        }
        if let Some(way) = found {
            ways.push((pred.block, way));
        }
    }
    // A loop is not to get a second way into its middle: then all that come to it from outside go the new way, or none.
    let outside = |from: Block| !domtree.block_dominates(block, from);
    let mut above: Vec<Block> = cfg.pred_iter(block).map(|pred| pred.block).collect();
    let around = above.iter().any(|&from| !outside(from));
    above.retain(|&from| outside(from));
    let mut seen = FxHashSet::default();
    for &(_, way) in &ways {
        if !seen.insert(way) {
            continue;
        }
        let of_it: Vec<Block> = ways.iter().filter(|(_, other)| *other == way).map(|(from, _)| *from).collect();
        if !around || above.iter().all(|from| of_it.contains(from)) || of_it.iter().all(|&from| !outside(from)) {
            return Some((of_it, way, size));
        }
    }
    None
}

/// A way into a block.
struct Entry<'a> {
    func: &'a Function,
    cfg: &'a ControlFlowGraph,
    block: Block,
    args: &'a [BlockArg],
    /// The branch, and which of its destinations.
    from: (Inst, usize),
}

impl Entry<'_> {
    /// The bits of a value of this block, or of one from before it, if they are always the same for who comes this way.
    fn known_value(&self, value: Value, depth: usize) -> Option<u64> {
        let func = self.func;
        let ty = func.dfg.value_type(value);
        let bits = ty.bits();
        if depth > 4 || !(ty.is_int() || ty == F64) || bits > 64 {
            return None;
        }
        let cut = |x: u64| if bits < 64 { x & ((1 << bits) - 1) } else { x };
        let of = |value| self.known_value(value, depth + 1);
        let inst = match func.dfg.value_def(value) {
            ValueDef::Param(home, i) if home == self.block => {
                return match self.args.get(i)? {
                    BlockArg::Value(arg) => constant(func, *arg).or_else(|| self.decided(*arg)),
                    _ => None,
                };
            }
            ValueDef::Result(inst, _) => inst,
            _ => return None,
        };
        match func.dfg.insts[inst] {
            InstructionData::UnaryImm { .. } | InstructionData::UnaryIeee64 { .. } => constant(func, value),
            InstructionData::Unary { opcode: Opcode::Uextend, arg } => of(arg),
            InstructionData::Unary { opcode: Opcode::Ireduce, arg } => Some(cut(of(arg)?)),
            InstructionData::LoadNoOffset { opcode: Opcode::Bitcast, arg, .. } if bits == 64 => of(arg),
            InstructionData::IntCompare { opcode: Opcode::Icmp, args: [a, b], cond } => {
                let width = func.dfg.value_type(a).bits();
                let (a, b) = (of(a)?, of(b)?);
                let signed = |x: u64| (x << (64 - width)) as i64;
                Some(match cond {
                    IntCC::Equal => a == b,
                    IntCC::NotEqual => a != b,
                    IntCC::SignedLessThan => signed(a) < signed(b),
                    IntCC::SignedGreaterThanOrEqual => signed(a) >= signed(b),
                    IntCC::SignedGreaterThan => signed(a) > signed(b),
                    IntCC::SignedLessThanOrEqual => signed(a) <= signed(b),
                    IntCC::UnsignedLessThan => a < b,
                    IntCC::UnsignedGreaterThanOrEqual => a >= b,
                    IntCC::UnsignedGreaterThan => a > b,
                    IntCC::UnsignedLessThanOrEqual => a <= b,
                } as u64)
            }
            _ => None,
        }
    }

    /// What a comparison came to, if one of the last branches on this way asked for it.
    fn decided(&self, value: Value) -> Option<u64> {
        let func = self.func;
        let (asked, opposite) = Facts::strip(func, value);
        // Only then it is 1 where it holds.
        if !Facts::default().is_flag(func, asked) || !func.dfg.value_type(value).is_int() {
            return None;
        }
        let (mut inst, mut way) = self.from;
        for _ in 0..4 {
            if let InstructionData::Brif { arg, blocks: [then, other], .. } = func.dfg.insts[inst]
                && then.block(&func.dfg.value_lists) != other.block(&func.dfg.value_lists)
            {
                let (condition, turned) = Facts::strip(func, arg);
                if let Some(contrary) = is_same_test(func, condition, asked) {
                    let holds = (way == 0) != turned;
                    return Some(u64::from((holds != opposite) != contrary));
                }
            }
            let block = func.layout.inst_block(inst)?;
            let mut above = self.cfg.pred_iter(block);
            let (Some(pred), None) = (above.next(), above.next()) else { return None };
            inst = pred.inst;
            way = func.dfg.insts[inst].branch_destination(&func.dfg.jump_tables, &func.dfg.exception_tables).iter().position(|call| call.block(&func.dfg.value_lists) == block)?;
        }
        None
    }

    /// The way that was gone the last time, if all of what the choice looks at is still as it was then: in a loop, around
    /// which the way comes that is always gone when the loop goes on.
    fn as_last_time(&self, domtree: &DominatorTree, last: Inst, choice: Value) -> Option<usize> {
        let func = self.func;
        let from = func.layout.inst_block(self.from.0)?;
        if !self.is_unchanged(choice, 0) {
            return None;
        }
        let ways = func.dfg.insts[last].branch_destination(&func.dfg.jump_tables, &func.dfg.exception_tables);
        let blocks: Vec<Block> = ways.iter().map(|call| call.block(&func.dfg.value_lists)).collect();
        blocks.iter().position(|&to| {
            if blocks.iter().filter(|&&other| other == to).count() > 1 {
                return false;
            }
            let mut above = self.cfg.pred_iter(to);
            to != self.block && above.next().is_some() && above.next().is_none() && domtree.block_dominates(to, from)
        })
    }

    fn is_unchanged(&self, value: Value, depth: usize) -> bool {
        let func = self.func;
        match func.dfg.value_def(value) {
            ValueDef::Param(home, i) if home == self.block => self.args.get(i) == Some(&BlockArg::Value(value)),
            ValueDef::Result(inst, _) if func.layout.inst_block(inst) == Some(self.block) => depth < 4 && func.dfg.inst_args(inst).iter().all(|&arg| self.is_unchanged(arg, depth + 1)),
            // From above the loop.
            _ => true,
        }
    }
}

fn constant(func: &Function, value: Value) -> Option<u64> {
    let bits = func.dfg.value_type(value).bits();
    match func.dfg.value_def(value) {
        ValueDef::Result(inst, _) => match func.dfg.insts[inst] {
            InstructionData::UnaryImm { opcode: Opcode::Iconst, imm } => Some(if bits < 64 { imm.bits() as u64 & ((1 << bits) - 1) } else { imm.bits() as u64 }),
            InstructionData::UnaryIeee64 { opcode: Opcode::F64const, imm } => Some(imm.bits()),
            InstructionData::LoadNoOffset { opcode: Opcode::Bitcast, arg, .. } if bits == 64 && func.dfg.value_type(arg).bits() == 64 => constant(func, arg),
            _ => None,
        },
        _ => None,
    }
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
            if plan.leads.is_none() || func.layout.is_cold(block) {
                func.layout.set_cold(copy);
            }
            copy_of.insert(block, copy);
            for i in 0..func.dfg.num_block_params(block) {
                let param = func.dfg.block_params(block)[i];
                let ty = func.dfg.value_type(param);
                values.insert(param, func.dfg.append_block_param(copy, ty));
            }
            let mut next = func.layout.first_inst(block);
            while let Some(inst) = next {
                next = func.layout.next_inst(inst);
                let new = match plan.leads {
                    // With a list of arguments of its own. A jump table would not be copied, but shared.
                    Some(way) if next.is_none() => {
                        let to = func.dfg.insts[inst].branch_destination(&func.dfg.jump_tables, &func.dfg.exception_tables)[way];
                        let destination = to.deep_clone(&mut func.dfg.value_lists);
                        func.dfg.make_inst(InstructionData::Jump { opcode: Opcode::Jump, destination })
                    }
                    _ => func.dfg.clone_inst(inst),
                };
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
    /// Whole numbers that are below a constant, taken as unsigned: the number, what it was made of, the constant.
    below: Vec<(Value, (Value, u32), u64)>,
    /// What was added, to take it back.
    log: Vec<Fact>,
}

enum Fact {
    Condition(Value),
    Number(Value),
    Below,
}

/// A 32-bit number as another one and a constant that was added.
fn parts(func: &Function, value: Value) -> (Value, u32) {
    let ValueDef::Result(inst, _) = func.dfg.value_def(value) else { return (value, 0) };
    let InstructionData::Binary { opcode, args: [a, b] } = func.dfg.insts[inst] else { return (value, 0) };
    match (opcode, constant(func, a), constant(func, b)) {
        (Opcode::Iadd, _, Some(k)) => (a, k as u32),
        (Opcode::Iadd, Some(k), _) => (b, k as u32),
        (Opcode::Isub, _, Some(k)) => (a, (k as u32).wrapping_neg()),
        _ => (value, 0),
    }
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
        self.log.push(Fact::Condition(condition));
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
            InstructionData::IntCompare { args: [a, b], cond, .. } if func.dfg.value_type(a) == I32 => {
                let most = match (if holds { cond } else { cond.complement() }, constant(func, b)) {
                    (IntCC::UnsignedLessThan, Some(k)) => k as u32 as u64,
                    (IntCC::UnsignedLessThanOrEqual, Some(k)) => k as u32 as u64 + 1,
                    _ => return,
                };
                self.below.push((a, parts(func, a), most));
                self.log.push(Fact::Below);
            }
            _ => {}
        }
    }

    /// For the 32-bit sum of a constant and a list position times the size of an item, where the position is known to
    /// be so small that nothing is lost at 32 bits: position, shift and constant.
    fn place(&self, func: &Function, sum: Value) -> Option<(Value, u32, u32)> {
        let (scaled, base) = parts(func, sum);
        let ValueDef::Result(inst, _) = func.dfg.value_def(scaled) else { return None };
        let InstructionData::Binary { opcode: Opcode::Ishl, args: [index, by] } = func.dfg.insts[inst] else { return None };
        let by = constant(func, by).filter(|&by| by <= 3)? as u32;
        let made = parts(func, index);
        let &(index, _, most) = self.below.iter().find(|b| b.0 == index || b.1 == made)?;
        ((most << by) + base as u64 <= 1 << 31).then_some((index, by, base))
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
        self.log.push(Fact::Number(value));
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
        for fact in self.log.drain(to..) {
            match fact {
                Fact::Condition(value) => drop(self.known.remove(&value)),
                Fact::Number(value) => drop(self.numbers.remove(&value)),
                Fact::Below => drop(self.below.pop()),
            }
        }
    }
}

/// Whether two comparisons come to the same (`false`) or to the opposite (`true`). What is computed twice is still two
/// values when choices are looked for.
fn is_same_test(func: &Function, a: Value, b: Value) -> Option<bool> {
    if a == b {
        return Some(false);
    }
    let (ValueDef::Result(a, _), ValueDef::Result(b, _)) = (func.dfg.value_def(a), func.dfg.value_def(b)) else { return None };
    match (func.dfg.insts[a], func.dfg.insts[b]) {
        (InstructionData::FloatCompare { args: [x, y], cond, .. }, InstructionData::FloatCompare { args, cond: other, .. }) => {
            let cond = if args == [x, y] { cond } else if args == [y, x] { cond.swap_args() } else { return None };
            (cond == other).then_some(false).or((cond.complement() == other).then_some(true))
        }
        (InstructionData::IntCompare { args: [x, y], cond, .. }, InstructionData::IntCompare { args, cond: other, .. }) => {
            let cond = if args == [x, y] { cond } else if args == [y, x] { cond.swap_args() } else { return None };
            (cond == other).then_some(false).or((cond.complement() == other).then_some(true))
        }
        _ => None,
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
                // The address of a list item in 64 bits, which a load or store takes over as a whole.
                InstructionData::Unary { opcode: Opcode::Uextend, arg } if pos.func.dfg.value_type(arg) == I32 && pos.func.dfg.value_type(pos.func.dfg.first_result(inst)) == I64 => {
                    if let Some((index, by, base)) = facts.place(pos.func, arg) {
                        let wide = pos.ins().uextend(I64, index);
                        let by = pos.ins().iconst(I32, by as i64);
                        let scaled = pos.ins().ishl(wide, by);
                        let base = pos.ins().iconst(I64, base as i64);
                        pos.func.dfg.insts[inst] = InstructionData::Binary { opcode: Opcode::Iadd, args: [scaled, base] };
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

/// Leaves out parameters of blocks that get the same value from everywhere, and those that always get the same as another one
/// of their block. `remove_constant_phis` only knows values that are no parameters themselves. A value and its copy are both
/// alive for a while, and in a loop that hands both on each round moves one of them, often through memory.
pub fn same_params(func: &mut Function, domtree: &DominatorTree) -> bool {
    let mut ways: FxHashMap<Block, Vec<(Inst, usize)>> = FxHashMap::default();
    for &block in domtree.cfg_rpo() {
        let Some(inst) = func.layout.last_inst(block) else { continue };
        for (i, call) in func.dfg.insts[inst].branch_destination(&func.dfg.jump_tables, &func.dfg.exception_tables).iter().enumerate() {
            if call.len(&func.dfg.value_lists) != 0 {
                ways.entry(call.block(&func.dfg.value_lists)).or_default().push((inst, i));
            }
        }
    }
    let mut stands: FxHashMap<Value, Value> = FxHashMap::default();
    let find = |stands: &FxHashMap<Value, Value>, mut value: Value| {
        while let Some(&other) = stands.get(&value) {
            value = other;
        }
        value
    };
    // What each way hands over, one after the other.
    let mut given: Vec<Option<Value>> = Vec::new();
    loop {
        let mut changed = false;
        for &block in domtree.cfg_rpo().skip(1) {
            let Some(ways) = ways.get(&block) else { continue };
            let params = func.dfg.block_params(block);
            given.clear();
            for &(inst, i) in ways {
                let call = func.dfg.insts[inst].branch_destination(&func.dfg.jump_tables, &func.dfg.exception_tables)[i];
                given.extend(call.args(&func.dfg.value_lists).map(|arg| match arg {
                    BlockArg::Value(value) => Some(find(&stands, func.dfg.resolve_aliases(value))),
                    _ => None,
                }));
            }
            for (j, &param) in params.iter().enumerate() {
                if stands.contains_key(&param) {
                    continue;
                }
                let mut only = None;
                let one = given.chunks_exact(params.len()).all(|way| match way[j] {
                    None => false,
                    Some(value) => value == param || *only.get_or_insert(value) == value,
                });
                let same = if one { only } else {
                    params[..j].iter().enumerate().find(|&(i, other)| {
                        given.chunks_exact(params.len()).all(|way| way[j].is_some() && (way[i] == way[j] || way[i] == Some(*other) && way[j] == Some(param)))
                            && !stands.contains_key(other)
                            && func.dfg.value_type(*other) == func.dfg.value_type(param)
                    }).map(|(_, other)| *other)
                };
                if let Some(same) = same {
                    stands.insert(param, same);
                    changed = true;
                }
            }
        }
        if !changed {
            break;
        }
    }
    if stands.is_empty() {
        return false;
    }
    for (&block, ways) in &ways {
        let params = func.dfg.block_params(block).to_vec();
        if !params.iter().any(|param| stands.contains_key(param)) {
            continue;
        }
        for &(inst, i) in ways {
            let dfg = &mut func.dfg;
            let call = &mut dfg.insts[inst].branch_destination_mut(&mut dfg.jump_tables, &mut dfg.exception_tables)[i];
            let args: Vec<BlockArg> = call.args(&dfg.value_lists).zip(&params).filter(|(_, param)| !stands.contains_key(param)).map(|(arg, _)| arg).collect();
            *call = BlockCall::new(block, args, &mut dfg.value_lists);
        }
        // From the right: each one removed moves what is after it.
        for param in params.iter().rev().filter(|param| stands.contains_key(param)) {
            func.dfg.remove_block_param(*param);
            func.dfg.change_to_alias(*param, find(&stands, *param));
        }
    }
    true
}

/// Leaves out parameters of blocks that nothing uses, and then the branches whose two ways do nothing and meet with the same
/// values. An addition is followed by a look whether it gave NaN, and by another way to add if so: when the sum is
/// overwritten before anything reads it, only the branch still holds on to all that. (V8 calls it an unused diamond.)
pub fn unused_ways(func: &mut Function, cfg: &ControlFlowGraph, domtree: &DominatorTree) -> bool {
    let Some(entry) = func.layout.entry_block() else { return false };
    // Values that something with an effect needs, and what those are made of.
    let mut needed: FxHashSet<Value> = FxHashSet::default();
    let mut todo: Vec<Value> = Vec::new();
    for &block in domtree.cfg_rpo() {
        for inst in func.layout.block_insts(block) {
            let opcode = func.dfg.insts[inst].opcode();
            if matches!(opcode, Opcode::TryCall | Opcode::TryCallIndirect) {
                todo.extend(func.dfg.inst_values(inst));
            } else if opcode.is_terminator() || has_lowering_side_effect(func, inst) {
                todo.extend(func.dfg.inst_args(inst));
            }
        }
    }
    while let Some(value) = todo.pop() {
        if !needed.insert(value) {
            continue;
        }
        match func.dfg.value_def(value) {
            ValueDef::Result(inst, _) => todo.extend(func.dfg.inst_args(inst)),
            ValueDef::Param(block, i) if block != entry => {
                for pred in cfg.pred_iter(block) {
                    for call in func.dfg.insts[pred.inst].branch_destination(&func.dfg.jump_tables, &func.dfg.exception_tables) {
                        if call.block(&func.dfg.value_lists) == block
                            && let Some(BlockArg::Value(arg)) = call.args(&func.dfg.value_lists).nth(i)
                        {
                            todo.push(arg);
                        }
                    }
                }
            }
            _ => {}
        }
    }
    let mut changed = false;
    for &block in domtree.cfg_rpo().skip(1) {
        let params = func.dfg.block_params(block).to_vec();
        if params.iter().all(|param| needed.contains(param)) {
            continue;
        }
        let mut seen = FxHashSet::default();
        for pred in cfg.pred_iter(block) {
            if !seen.insert(pred.inst) {
                continue;
            }
            let dfg = &mut func.dfg;
            for call in dfg.insts[pred.inst].branch_destination_mut(&mut dfg.jump_tables, &mut dfg.exception_tables) {
                if call.block(&dfg.value_lists) == block {
                    let args: Vec<BlockArg> = call.args(&dfg.value_lists).zip(&params).filter(|(_, param)| needed.contains(param)).map(|(arg, _)| arg).collect();
                    *call = BlockCall::new(block, args, &mut dfg.value_lists);
                }
            }
        }
        for param in params.iter().rev().filter(|param| !needed.contains(param)) {
            func.dfg.remove_block_param(*param);
        }
        changed = true;
    }
    if changed {
        for &block in domtree.cfg_rpo() {
            let mut next = func.layout.first_inst(block);
            while let Some(inst) = next {
                next = func.layout.next_inst(inst);
                let results = func.dfg.inst_results(inst);
                if !results.is_empty()
                    && results.iter().all(|result| !needed.contains(result))
                    && !func.dfg.insts[inst].opcode().is_terminator()
                    && !has_lowering_side_effect(func, inst)
                {
                    func.layout.remove_inst(inst);
                }
            }
        }
    }
    for &block in domtree.cfg_rpo() {
        let Some(last) = func.layout.last_inst(block) else { continue };
        let InstructionData::Brif { blocks: [then, other], .. } = func.dfg.insts[last] else { continue };
        let (Some(a), Some(b)) = (leads_to(func, cfg, then), leads_to(func, cfg, other)) else { continue };
        if a == b {
            let args: Vec<BlockArg> = a.1.into_iter().map(BlockArg::Value).collect();
            let destination = BlockCall::new(a.0, args, &mut func.dfg.value_lists);
            func.dfg.insts[last] = InstructionData::Jump { opcode: Opcode::Jump, destination };
            changed = true;
        }
    }
    changed
}

/// Where a way ends up behind blocks that do nothing, and with which values, if those are not made on the way.
fn leads_to(func: &Function, cfg: &ControlFlowGraph, call: BlockCall) -> Option<(Block, Vec<Value>)> {
    let lists = &func.dfg.value_lists;
    let mut to = call.block(lists);
    let mut args: Vec<Value> = call.args(lists).map(|arg| arg.as_value()).collect::<Option<_>>()?;
    for _ in 0..4 {
        if cfg.pred_iter(to).count() != 1 {
            break;
        }
        let last = func.layout.last_inst(to)?;
        let InstructionData::Jump { destination, .. } = func.dfg.insts[last] else { break };
        if func.layout.block_insts(to).any(|inst| inst != last && has_lowering_side_effect(func, inst)) {
            break;
        }
        let params = func.dfg.block_params(to);
        let next: Option<Vec<Value>> = destination.args(lists).map(|arg| {
            let arg = arg.as_value()?;
            match func.dfg.value_def(arg) {
                ValueDef::Param(home, i) if home == to => Some(args[i]),
                ValueDef::Result(inst, _) if func.layout.inst_block(inst) == Some(to) => None,
                _ => Some(arg),
            }
        }).collect();
        // A value of this block: then it is only skipped by both ways or by none.
        let Some(next) = next else { break };
        debug_assert_eq!(params.len(), args.len());
        args = next;
        to = destination.block(lists);
    }
    Some((to, args))
}

/// Puts arms that call something, where the other way does not, out of the way of the loop around them. In between, a call takes
/// all registers for floats from the loop's values, however seldom it is made: they would stay in memory for all of the loop.
/// That a branch leads away from calls is a good guess in general (Ball and Larus, "Branch Prediction for Free", 1993).
pub fn calls_aside(func: &mut Function, cfg: &ControlFlowGraph, domtree: &DominatorTree, loops: &LoopAnalysis) {
    if loops.loops().next().is_none() {
        return;
    }
    #[derive(Clone, Copy, Default)]
    struct Below {
        calls: bool,
        /// A loop, or the way to the next round of the one around.
        rounds: bool,
    }
    let mut children: FxHashMap<Block, Vec<Block>> = FxHashMap::default();
    let mut below: FxHashMap<Block, Below> = FxHashMap::default();
    for &block in domtree.cfg_postorder() {
        let own = Below {
            // Or whatever way it goes on: a way that only may call has a branch of its own to the call.
            calls: func.layout.block_insts(block).any(|inst| func.dfg.insts[inst].opcode().is_call()) || cfg.succ_iter(block).next().is_some() && cfg.succ_iter(block).all(|next| below.get(&next).is_some_and(|b| b.calls)),
            rounds: loops.is_loop_header(block).is_some() || cfg.succ_iter(block).any(|next| loops.is_loop_header(next).is_some() && domtree.block_dominates(next, block)),
        };
        // What it dominates comes before it.
        let all = below.entry(block).or_default();
        *all = Below { calls: own.calls, rounds: all.rounds || own.rounds };
        let all = *all;
        if let Some(above) = domtree.idom(block) {
            children.entry(above).or_default().push(block);
            // What comes after the loop is not of it.
            if loops.innermost_loop(above) == loops.innermost_loop(block) || loops.is_loop_header(block).is_some() {
                let above = below.entry(above).or_default();
                above.rounds |= all.rounds;
            }
        }
    }
    let mut aside = Vec::new();
    for &block in domtree.cfg_rpo() {
        let Some(around) = loops.innermost_loop(block) else { continue };
        let Some(inst) = func.layout.last_inst(block) else { continue };
        let InstructionData::Brif { blocks, .. } = func.dfg.insts[inst] else { continue };
        let ways = blocks.map(|call| call.block(&func.dfg.value_lists));
        if func.layout.is_cold(block) || ways[0] == ways[1] {
            continue;
        }
        let of = |way: Block| (domtree.idom(way) == Some(block) && cfg.pred_iter(way).count() == 1 && loops.innermost_loop(way) == Some(around)).then(|| below[&way]);
        for [way, other] in [ways, [ways[1], ways[0]]] {
            if of(way).is_some_and(|w| w.calls && !w.rounds) && !of(other).is_some_and(|o| o.calls && !o.rounds) && !func.layout.is_cold(other) && loops.innermost_loop(other).is_some() {
                aside.push(way);
            }
        }
    }
    // In a loop with rounds that call nothing, all that is on no such round.
    for around in loops.loops() {
        let usual = |block: Block| loops.is_in_loop(block, around) && !func.layout.is_cold(block) && (loops.innermost_loop(block) != Some(around) || !func.layout.block_insts(block).any(|inst| func.dfg.insts[inst].opcode().is_call()));
        let header = loops.loop_header(around);
        if !usual(header) {
            continue;
        }
        let (mut from, mut todo) = (FxHashSet::default(), alloc::vec![header]);
        from.insert(header);
        while let Some(block) = todo.pop() {
            todo.extend(cfg.succ_iter(block).filter(|next| usual(*next) && from.insert(*next)));
        }
        let mut to: FxHashSet<Block> = cfg.pred_iter(header).map(|pred| pred.block).filter(|pred| from.contains(pred)).collect();
        if to.is_empty() {
            continue;
        }
        todo.extend(&to);
        while let Some(block) = todo.pop() {
            if block != header {
                todo.extend(cfg.pred_iter(block).map(|pred| pred.block).filter(|pred| from.contains(pred) && to.insert(*pred)));
            }
        }
        for &block in domtree.cfg_rpo() {
            if loops.innermost_loop(block) == Some(around) && !to.contains(&block) && !func.layout.is_cold(block) {
                func.layout.set_cold(block);
            }
        }
    }
    while let Some(block) = aside.pop() {
        if !func.layout.is_cold(block) {
            func.layout.set_cold(block);
        }
        aside.extend(children.get(&block).into_iter().flatten().filter(|next| loops.innermost_loop(**next) == loops.innermost_loop(block)));
    }
}
