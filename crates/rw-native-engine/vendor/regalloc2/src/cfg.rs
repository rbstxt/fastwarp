/*
 * Released under the terms of the Apache 2.0 license with LLVM
 * exception. See `LICENSE` for details.
 */

//! Lightweight CFG analyses.

use crate::alloc::vec::Vec;

use crate::{postorder, Block, Function, Inst, PRegSet, ProgPoint, RegAllocError, VecExt};
use smallvec::{smallvec, SmallVec};

#[derive(Debug, Default)]
pub struct CFGInfoCtx {
    visited: Vec<bool>,
    backedge: Vec<u32>,
}

#[derive(Debug, Default)]
pub struct CFGInfo {
    /// Postorder traversal of blocks.
    pub postorder: Vec<Block>,
    /// For each instruction, the block it belongs to.
    pub insn_block: Vec<Block>,
    /// For each block, the first instruction.
    pub block_entry: Vec<ProgPoint>,
    /// For each block, the last instruction.
    pub block_exit: Vec<ProgPoint>,
    /// For each block, what is the approximate loop depth?
    ///
    /// This measure is fully precise iff the input CFG is reducible
    /// and blocks are in RPO, so that loop backedges are precisely
    /// those whose block target indices are less than their source
    /// indices. Otherwise, it will be approximate, but should still
    /// be usable for heuristic purposes.
    pub approx_loop_depth: Vec<u32>,
    /// Whether each block is cold.
    pub cold: Vec<bool>,
    /// Is any block cold?
    pub any_cold: bool,
    /// The cold blocks but for those where code gets past without a call: see `stay_aside`.
    pub aside: Vec<bool>,
}

impl CFGInfo {
    pub fn new<F: Function>(f: &F) -> Result<Self, RegAllocError> {
        let mut ctx = CFGInfoCtx::default();
        let mut this = Self::default();
        this.init(f, &mut ctx)?;
        Ok(this)
    }

    pub fn init<F: Function>(&mut self, f: &F, ctx: &mut CFGInfoCtx) -> Result<(), RegAllocError> {
        let nb = f.num_blocks();

        postorder::calculate(
            nb,
            f.entry_block(),
            &mut ctx.visited,
            &mut self.postorder,
            |block| f.block_succs(block),
        )?;

        let insn_block = self.insn_block.repopulate(f.num_insts(), Block::invalid());
        let block_entry = self
            .block_entry
            .repopulate(nb, ProgPoint::before(Inst::invalid()));
        let block_exit = self
            .block_exit
            .repopulate(nb, ProgPoint::before(Inst::invalid()));
        let (backedge_in, backedge_out) = ctx.backedge.repopulate(nb * 2, 0).split_at_mut(nb);
        let cold = self.cold.repopulate(nb, false);
        let mut any_cold = false;

        for block in 0..f.num_blocks() {
            let block = Block::new(block);
            for inst in f.block_insns(block).iter() {
                insn_block[inst.index()] = block;
            }
            block_entry[block.index()] = ProgPoint::before(f.block_insns(block).first());
            block_exit[block.index()] = ProgPoint::after(f.block_insns(block).last());
            let block_is_cold = f.is_block_cold(block);
            cold[block.index()] = block_is_cold;
            any_cold |= block_is_cold;

            // Check critical edge condition: if there is more than
            // one predecessor, each must have only one successor
            // (this block).
            let preds = f.block_preds(block).len() + if block == f.entry_block() { 1 } else { 0 };
            if preds > 1 {
                for &pred in f.block_preds(block) {
                    let succs = f.block_succs(pred).len();
                    if succs > 1 {
                        return Err(RegAllocError::CritEdge(pred, block));
                    }
                }
            }

            // Check branch-arg condition: if any successors have more
            // than one predecessor (given above, there will only be
            // one such successor), then the last instruction of this
            // block (the branch) cannot have any args other than the
            // blockparams.
            let mut require_no_branch_args = false;
            for &succ in f.block_succs(block) {
                let preds = f.block_preds(succ).len() + if succ == f.entry_block() { 1 } else { 0 };
                if preds > 1 {
                    require_no_branch_args = true;
                    break;
                }
            }
            if require_no_branch_args {
                let last = f.block_insns(block).last();
                if !f.inst_operands(last).is_empty() {
                    return Err(RegAllocError::DisallowedBranchArg(last));
                }
            }

            for &succ in f.block_succs(block) {
                if succ.index() <= block.index() {
                    backedge_in[succ.index()] += 1;
                    backedge_out[block.index()] += 1;
                }
            }
        }

        self.any_cold = any_cold;
        if any_cold {
            propagate_cold(f, cold);
        }
        stay_aside(f, cold, self.aside.repopulate(nb, false));

        let approx_loop_depth = self.approx_loop_depth.cleared();
        let mut backedge_stack: SmallVec<[u32; 4]> = smallvec![];
        let mut cur_depth = 0;
        for block in 0..nb {
            if backedge_in[block] > 0 {
                cur_depth += 1;
                backedge_stack.push(backedge_in[block]);
            }

            approx_loop_depth.push(cur_depth);

            while backedge_stack.len() > 0 && backedge_out[block] > 0 {
                backedge_out[block] -= 1;
                *backedge_stack.last_mut().unwrap() -= 1;
                if *backedge_stack.last().unwrap() == 0 {
                    cur_depth -= 1;
                    backedge_stack.pop();
                }
            }
        }

        Ok(())
    }

    /// The loop depth to use when weighing spill costs in `block`.
    ///
    /// Cold blocks are weighted as if they were outside of every loop, so that
    /// their uses don't make hot code pay to keep values in registers.
    pub fn spill_weight_loop_depth(&self, block: Block) -> u32 {
        if self.cold[block.index()] {
            0
        } else {
            self.approx_loop_depth[block.index()]
        }
    }
}

/// Marks blocks as cold that only lie between cold ones: those that are entered only from cold blocks (not counting
/// the back edges of loops), and those that only lead to cold ones. The client marks single blocks, and an empty one
/// in between that counts as hot would have every value that is in memory around it loaded and stored again.
///
/// A loop whose way in is cold, but the only way there is, does not count as cold: a call before the first round, say,
/// is made once, while the rounds need their values in registers.
fn propagate_cold<F: Function>(f: &F, cold: &mut [bool]) {
    let all = |blocks: &[Block], cold: &[bool]| !blocks.is_empty() && blocks.iter().all(|b| cold[b.index()]);
    let entry = f.entry_block().index();
    // Where code only gets when a branch goes to the cold side, and not to one that is not cold.
    let mut avoidable = alloc::vec![false; cold.len()];
    for b in 0..cold.len() {
        let mut entered = false;
        avoidable[b] = b != entry
            && f.block_preds(Block::new(b)).iter().filter(|p| p.index() < b).all(|p| {
                entered = true;
                avoidable[p.index()] || cold[b] && !all(f.block_succs(*p), cold)
            })
            && entered;
    }
    // Blocks come in reverse postorder, so one turn does nearly all; more only matter where one rule helps the other.
    for _ in 0..3 {
        let mut changed = false;
        for b in 0..cold.len() {
            if !cold[b] && b != entry {
                let mut entered = false;
                let from_cold = f.block_preds(Block::new(b)).iter().all(|p| {
                    if p.index() >= b {
                        return avoidable[b] || cold[p.index()];
                    }
                    entered = true;
                    cold[p.index()]
                });
                if entered && from_cold {
                    cold[b] = true;
                    changed = true;
                }
            }
        }
        for b in (0..cold.len()).rev() {
            if !cold[b] && b != entry && all(f.block_succs(Block::new(b)), cold) {
                cold[b] = true;
                changed = true;
            }
        }
        if !changed {
            break;
        }
    }
}

/// Finds the cold blocks where values are to be kept apart from hot code: those that lie on no way from hot code to
/// hot code without a call. On such a way (a second test before a slow path, say) values best stay in the registers
/// they have before and after it; they are saved and loaded again where the way to the call leaves it.
fn stay_aside<F: Function>(f: &F, cold: &[bool], aside: &mut [bool]) {
    aside.copy_from_slice(cold);
    let none = PRegSet::empty();
    let calls = |b: usize| f.block_insns(Block::new(b)).iter().any(|inst| f.inst_clobbers(inst) != none);
    // First those that hot code gets to without a call, then those of them that lead back to it.
    for b in 0..cold.len() {
        if cold[b] && f.block_preds(Block::new(b)).iter().any(|p| !aside[p.index()]) && !calls(b) {
            aside[b] = false;
        }
    }
    for b in (0..cold.len()).rev() {
        if cold[b] && !aside[b] {
            // Through the back edge of a cold loop nothing is known yet; its other ways out decide.
            aside[b] = !f.block_succs(Block::new(b)).iter().any(|s| !aside[s.index()] && s.index() > b);
        }
    }
}
