//! FastWarp: leaves out moves whose target already holds the value whichever way the code came there, and writes to
//! spill slots that are never read. `redundant_moves` sees one block at a time, and forgets everything where ways meet:
//! code full of tests has blocks of a few instructions, each of which would load what the one before had, or write back
//! what it had just loaded.

use super::{Edits, Env};
use crate::{Allocation, Block, Edit, FxHashMap, Function, OperandKind, PReg, PRegSet, ProgPoint, SpillSlot};
use alloc::vec;
use alloc::vec::Vec;

/// What happens in a block, for this. An edit has its place in the list of all.
enum Step {
    /// Registers that get other values.
    Regs(PRegSet),
    Slot(SpillSlot),
    /// A slot that an instruction reads.
    Read(SpillSlot),
    Move(usize),
}

/// Registers and slots that hold the same value, sorted.
type Same = Vec<(PReg, SpillSlot)>;

fn forget_reg(same: &mut Same, reg: PReg) {
    same.retain(|pair| pair.0 != reg);
}

fn forget_slot(same: &mut Same, slot: SpillSlot) {
    same.retain(|pair| pair.1 != slot);
}

fn note(same: &mut Same, pair: (PReg, SpillSlot)) {
    if let Err(at) = same.binary_search(&pair) {
        same.insert(at, pair);
    }
}

/// Whether the target of a move has the value already. Notes what holds the same from then on.
fn step(same: &mut Same, from: Allocation, to: Allocation) -> bool {
    match (from.as_reg(), from.as_stack(), to.as_reg(), to.as_stack()) {
        (Some(reg), _, _, Some(slot)) => {
            if same.binary_search(&(reg, slot)).is_ok() {
                return true;
            }
            forget_slot(same, slot);
            note(same, (reg, slot));
        }
        (_, Some(slot), Some(reg), _) => {
            if same.binary_search(&(reg, slot)).is_ok() {
                return true;
            }
            forget_reg(same, reg);
            // And the other slots that this one is known to be the same as.
            let others: Vec<SpillSlot> = match same.iter().find(|pair| pair.1 == slot) {
                Some(&(other, _)) => same.iter().filter(|pair| pair.0 == other).map(|pair| pair.1).collect(),
                None => vec![slot],
            };
            for slot in others {
                note(same, (reg, slot));
            }
        }
        (Some(reg), _, Some(other), _) => {
            let slots: Vec<SpillSlot> = same.iter().filter(|pair| pair.0 == reg).map(|pair| pair.1).collect();
            if slots.iter().any(|&slot| same.binary_search(&(other, slot)).is_ok()) {
                return true;
            }
            forget_reg(same, other);
            for slot in slots {
                note(same, (other, slot));
            }
        }
        (.., Some(slot)) => forget_slot(same, slot),
        _ => {}
    }
    false
}

impl<'a, F: Function> Env<'a, F> {
    pub fn leave_out_known_moves(&mut self, edits: &mut Edits) {
        let is_slot = |env: &Self, a: Allocation| a.is_stack() || a.as_reg().is_some_and(|reg| env.pregs[reg.index()].is_stack);
        if !edits.iter().any(|(_, Edit::Move { from, to })| is_slot(self, *from) || is_slot(self, *to)) {
            return;
        }
        // Registers that stand for places on the stack are not told apart here.
        if self.pregs.iter().any(|preg| preg.is_stack) {
            return;
        }
        let moves: Vec<(ProgPoint, Allocation, Allocation)> = edits.iter().map(|&(pos, Edit::Move { from, to })| (pos.pos, from, to)).collect();
        let blocks = self.func.num_blocks();
        let order: Vec<Block> = self.cfginfo.postorder.iter().rev().copied().collect();

        // What happens in each block.
        let mut steps: Vec<Vec<Step>> = Vec::new();
        steps.resize_with(blocks, Vec::new);
        let mut scratch = PRegSet::empty();
        for reg in self.env.scratch_by_class.iter().flatten() {
            scratch.add(*reg);
        }
        for &block in &order {
            let insns = self.func.block_insns(block);
            let list = &mut steps[block.index()];
            let mut at = moves.partition_point(|m| m.0 < ProgPoint::before(insns.first()));
            let mut regs = PRegSet::empty();
            let settle = |list: &mut Vec<Step>, regs: &mut PRegSet| {
                if *regs != PRegSet::empty() {
                    list.push(Step::Regs(*regs));
                    *regs = PRegSet::empty();
                }
            };
            for inst in insns.iter() {
                let mut take = |list: &mut Vec<Step>, regs: &mut PRegSet, upto: ProgPoint| {
                    while at < moves.len() && moves[at].0 <= upto {
                        settle(list, regs);
                        list.push(Step::Move(at));
                        at += 1;
                    }
                };
                take(list, &mut regs, ProgPoint::before(inst));
                let first = list.len();
                for (i, op) in self.func.inst_operands(inst).iter().enumerate() {
                    let alloc = self.get_alloc(inst, i);
                    match (op.kind(), alloc.as_reg(), alloc.as_stack()) {
                        (OperandKind::Def, Some(reg), _) => regs.add(reg),
                        (OperandKind::Def, _, Some(slot)) => list.push(Step::Slot(slot)),
                        (OperandKind::Use, _, Some(slot)) => list.insert(first, Step::Read(slot)),
                        _ => {}
                    }
                }
                regs.union_from(self.func.inst_clobbers(inst));
                regs.union_from(scratch);
                take(list, &mut regs, ProgPoint::after(inst));
            }
            settle(list, &mut regs);
        }

        // Forward: what holds the same. Nothing is said of a way that was not looked at yet.
        let mut ends: Vec<Option<Same>> = vec![None; blocks];
        let begin = |ends: &[Option<Same>], block: Block| -> Same {
            if block == self.func.entry_block() {
                return Same::new();
            }
            let mut all: Option<Same> = None;
            for end in self.func.block_preds(block).iter().filter_map(|pred| ends[pred.index()].as_ref()) {
                match &mut all {
                    None => all = Some(end.clone()),
                    Some(all) => all.retain(|pair| end.binary_search(pair).is_ok()),
                }
            }
            all.unwrap_or_default()
        };
        let mut left_out = vec![false; moves.len()];
        loop {
            let mut changed = false;
            for &block in &order {
                let mut same = begin(&ends, block);
                for step_ in &steps[block.index()] {
                    match *step_ {
                        Step::Regs(regs) => same.retain(|pair| !regs.contains(pair.0)),
                        Step::Slot(slot) => forget_slot(&mut same, slot),
                        Step::Read(_) => {}
                        Step::Move(i) => left_out[i] = step(&mut same, moves[i].1, moves[i].2),
                    }
                }
                if ends[block.index()].as_ref() != Some(&same) {
                    ends[block.index()] = Some(same);
                    changed = true;
                }
            }
            if !changed {
                break;
            }
        }

        // Backward: which slots are still read.
        let mut number: FxHashMap<SpillSlot, usize> = FxHashMap::default();
        for &(_, from, to) in &moves {
            for slot in from.as_stack().into_iter().chain(to.as_stack()) {
                let next = number.len();
                number.entry(slot).or_insert(next);
            }
        }
        let words = number.len().div_ceil(64);
        let mut read = vec![0u64; words * blocks];
        let mut now = vec![0u64; words];
        loop {
            let mut changed = false;
            for &block in order.iter().rev() {
                now.fill(0);
                for succ in self.func.block_succs(block) {
                    for (now, there) in now.iter_mut().zip(&read[succ.index() * words..]) {
                        *now |= there;
                    }
                }
                for step in steps[block.index()].iter().rev() {
                    match *step {
                        Step::Read(slot) => {
                            if let Some(&n) = number.get(&slot) {
                                now[n / 64] |= 1 << (n % 64);
                            }
                        }
                        Step::Slot(slot) => {
                            if let Some(&n) = number.get(&slot) {
                                now[n / 64] &= !(1 << (n % 64));
                            }
                        }
                        Step::Move(i) if !left_out[i] => {
                            let (_, from, to) = moves[i];
                            if let Some(slot) = to.as_stack() {
                                let n = number[&slot];
                                now[n / 64] &= !(1 << (n % 64));
                            }
                            if let Some(slot) = from.as_stack() {
                                let n = number[&slot];
                                now[n / 64] |= 1 << (n % 64);
                            }
                        }
                        _ => {}
                    }
                }
                let old = &mut read[block.index() * words..][..words];
                if *old != *now {
                    old.copy_from_slice(&now);
                    changed = true;
                }
            }
            if !changed {
                break;
            }
        }
        for &block in &order {
            now.fill(0);
            for succ in self.func.block_succs(block) {
                for (now, there) in now.iter_mut().zip(&read[succ.index() * words..]) {
                    *now |= there;
                }
            }
            for step in steps[block.index()].iter().rev() {
                match *step {
                    Step::Read(slot) => {
                        if let Some(&n) = number.get(&slot) {
                            now[n / 64] |= 1 << (n % 64);
                        }
                    }
                    Step::Slot(slot) => {
                        if let Some(&n) = number.get(&slot) {
                            now[n / 64] &= !(1 << (n % 64));
                        }
                    }
                    Step::Move(i) if !left_out[i] => {
                        let (_, from, to) = moves[i];
                        if let Some(slot) = to.as_stack() {
                            let n = number[&slot];
                            if now[n / 64] & 1 << (n % 64) == 0 {
                                left_out[i] = true;
                                continue;
                            }
                            now[n / 64] &= !(1 << (n % 64));
                        }
                        if let Some(slot) = from.as_stack() {
                            let n = number[&slot];
                            now[n / 64] |= 1 << (n % 64);
                        }
                    }
                    _ => {}
                }
            }
        }
        edits.keep(|i| !left_out[i]);
        self.output.stats.edits_count = edits.len();
    }
}
