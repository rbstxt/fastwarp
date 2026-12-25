/*
 * This file was initially derived from the files
 * `js/src/jit/BacktrackingAllocator.h` and
 * `js/src/jit/BacktrackingAllocator.cpp` in Mozilla Firefox, and was
 * originally licensed under the Mozilla Public License 2.0. We
 * subsequently relicensed it to Apache-2.0 WITH LLVM-exception (see
 * https://github.com/bytecodealliance/regalloc2/issues/7).
 *
 * Since the initial port, the design has been substantially evolved
 * and optimized.
 */

//! Spillslot allocation.

use super::{
    AllocRegResult, Env, LiveBundleIndex, LiveBundleVec, LiveRangeKey, PRegIndex, RegTraversalIter, SpillSetIndex,
    SpillSlotData, SpillSlotIndex, VRegIndex,
};
use crate::{Allocation, FxHashMap, FxHashSet, Function, ProgPoint, SpillSlot};
use alloc::vec::Vec;

impl<'a, F: Function> Env<'a, F> {
    pub fn try_allocating_regs_for_spilled_bundles(&mut self) {
        trace!("allocating regs for spilled bundles");
        let mut scratch = core::mem::take(&mut self.ctx.scratch_conflicts);
        let mut in_memory = Vec::new();
        for i in 0..self.ctx.spilled_bundles.len() {
            let bundle = self.ctx.spilled_bundles[i]; // don't borrow self

            if self.ctx.bundles[bundle].ranges.is_empty() {
                continue;
            }

            let class = self.ctx.spillsets[self.ctx.bundles[bundle].spillset].class;
            let hint = self.ctx.spillsets[self.ctx.bundles[bundle].spillset]
                .hint
                .as_valid();

            // This may be an empty-range bundle whose ranges are not
            // sorted; sort all range-lists again here.
            self.ctx.bundles[bundle]
                .ranges
                .sort_unstable_by_key(|entry| entry.range.from);

            let mut success = false;
            self.ctx.output.stats.spill_bundle_reg_probes += 1;
            let limit = self.bundles[bundle].limit.map(|l| l as usize);
            // Nothing lives in a register past a call that clobbers them all, so none has to be tried.
            let probes = if self.full_clobbers_in(bundle).next().is_some() {
                0
            } else {
                usize::MAX
            };
            for preg in RegTraversalIter::new(self.env, class, None, hint, bundle.index(), limit)
                .take(probes)
            {
                trace!("trying bundle {:?} to preg {:?}", bundle, preg);
                let preg_idx = PRegIndex::new(preg.index());
                // Only a conflict-free register is taken, so stop at the
                // first conflict with a nonzero spill weight.
                if let AllocRegResult::Allocated(_) =
                    self.try_to_allocate_bundle_to_reg(bundle, preg_idx, Some(0), &mut scratch)
                {
                    self.ctx.output.stats.spill_bundle_reg_success += 1;
                    success = true;
                    break;
                }
            }

            if !success && !self.ctx.bundles[bundle].cached_stack() {
                in_memory.push(bundle);
            } else if !success {
                trace!(
                    "spilling bundle {:?}: marking spillset {:?} as required",
                    bundle,
                    self.ctx.bundles[bundle].spillset
                );
                self.ctx.spillsets[self.ctx.bundles[bundle].spillset].required = true;
            }
        }
        self.keep_in_free_regs(&in_memory, &mut scratch);
        self.ctx.scratch_conflicts = scratch;
    }

    /// FastWarp: all that is left of a value between its uses is one bundle, and that rarely finds a register that is free
    /// all the time. Here each piece between two uses is tried by itself, so that a value that is needed again a few
    /// instructions later is not loaded from where it was just stored. Only what is free is taken.
    fn keep_in_free_regs(&mut self, in_memory: &[LiveBundleIndex], scratch: &mut LiveBundleVec) {
        let mut gaps = Vec::new();
        for &bundle in in_memory {
            // What is cold, and what is found no register for.
            let spillset = self.ctx.bundles[bundle].spillset;
            let before = self.ctx.bundles.len();
            for gap in self.gaps_of(bundle) {
                let ranges = &self.ctx.bundles[gap].ranges;
                let (first, last) = (ranges.first().unwrap().range, ranges.last().unwrap().range);
                let cfg = &self.ctx.cfginfo;
                let depth = cfg.approx_loop_depth[cfg.insn_block[first.from.inst().index()].index()];
                if self.full_clobbers_in(gap).next().is_some() {
                    self.ctx.spillsets[spillset].required = true;
                } else {
                    gaps.push((core::cmp::Reverse(depth), last.to.to_index() - first.from.to_index(), gap));
                }
            }
            if self.ctx.bundles.len() > before || gaps.last().is_none_or(|gap| gap.2 != bundle) {
                self.ctx.spillsets[spillset].required = true;
            }
        }
        gaps.sort_unstable();

        // The registers in which the value comes and goes on: then nothing has to be moved at all.
        let mut beside: FxHashMap<(VRegIndex, ProgPoint, bool), LiveBundleIndex> = FxHashMap::default();
        let mut seen: FxHashSet<VRegIndex> = FxHashSet::default();
        for &(_, _, gap) in &gaps {
            let vreg = self.ctx.ranges[self.ctx.bundles[gap].ranges[0].index].vreg;
            if seen.insert(vreg) {
                for entry in &self.ctx.vregs[vreg].ranges {
                    let range = &self.ctx.ranges[entry.index];
                    beside.insert((vreg, range.range.from, true), range.bundle);
                    beside.insert((vreg, range.range.to, false), range.bundle);
                }
            }
        }
        for (_, _, gap) in gaps {
            let ranges = &self.ctx.bundles[gap].ranges;
            let vreg = self.ctx.ranges[ranges[0].index].vreg;
            let (from, to) = (ranges.first().unwrap().range.from, ranges.last().unwrap().range.to);
            let class = self.ctx.spillsets[self.ctx.bundles[gap].spillset].class;
            let limit = self.ctx.bundles[gap].limit.map(|l| l as usize);
            let reg_of = |bundle: Option<&LiveBundleIndex>| self.ctx.bundles[*bundle.filter(|bundle| bundle.is_valid())?].allocation.as_reg();
            let came = reg_of(beside.get(&(vreg, from, false)));
            let goes = reg_of(beside.get(&(vreg, to, true)));
            let mut found = false;
            let saved = &self.env.non_preferred_regs_by_class[class as usize];
            let all = RegTraversalIter::new(self.env, class, None, None, gap.index(), limit);
            let near = came.into_iter().chain(goes).filter(|preg| preg.hw_enc() < limit.unwrap_or(usize::MAX));
            for preg in near.chain(all) {
                // Not one that would first have to be saved for the caller.
                if saved.contains(preg) && self.ctx.pregs[preg.index()].allocations.btree.is_empty() {
                    continue;
                }
                let reg = PRegIndex::new(preg.index());
                if let AllocRegResult::Allocated(_) = self.try_to_allocate_bundle_to_reg(gap, reg, Some(0), scratch) {
                    found = true;
                    break;
                }
            }
            if !found {
                let spillset = self.ctx.bundles[gap].spillset;
                self.ctx.spillsets[spillset].required = true;
            }
        }
    }

    pub fn spillslot_can_fit_spillset(
        &mut self,
        spillslot: SpillSlotIndex,
        spillset: SpillSetIndex,
    ) -> bool {
        !self.ctx.spillslots[spillslot.index()]
            .ranges
            .btree
            .contains_key(&LiveRangeKey::from_range(
                &self.ctx.spillsets[spillset].range,
            ))
    }

    pub fn allocate_spillset_to_spillslot(
        &mut self,
        spillset: SpillSetIndex,
        spillslot: SpillSlotIndex,
    ) {
        self.ctx.spillsets[spillset].slot = spillslot;

        let res = self.ctx.spillslots[spillslot.index()].ranges.btree.insert(
            LiveRangeKey::from_range(&self.ctx.spillsets[spillset].range),
            spillset,
        );

        debug_assert!(res.is_none());
    }

    pub fn allocate_spillslots(&mut self) {
        const MAX_ATTEMPTS: usize = 10;

        for spillset in 0..self.ctx.spillsets.len() {
            trace!("allocate spillslot: {}", spillset);
            let spillset = SpillSetIndex::new(spillset);
            if !self.ctx.spillsets[spillset].required {
                continue;
            }
            let class = self.ctx.spillsets[spillset].class as usize;
            // Try a few existing spillslots.
            let mut i = self.ctx.slots_by_class[class].probe_start;
            let mut success = false;
            // Never probe the same element more than once: limit the
            // attempt count to the number of slots in existence.
            for _attempt in
                0..core::cmp::min(self.ctx.slots_by_class[class].slots.len(), MAX_ATTEMPTS)
            {
                // Note: this indexing of `slots` is always valid
                // because either the `slots` list is empty and the
                // iteration limit above consequently means we don't
                // run this loop at all, or else `probe_start` is
                // in-bounds (because it is made so below when we add
                // a slot, and it always takes on the last index `i`
                // after this loop).
                let spillslot = self.ctx.slots_by_class[class].slots[i];

                if self.spillslot_can_fit_spillset(spillslot, spillset) {
                    self.allocate_spillset_to_spillslot(spillset, spillslot);
                    success = true;
                    self.ctx.slots_by_class[class].probe_start = i;
                    break;
                }

                i = self.ctx.slots_by_class[class].next_index(i);
            }

            if !success {
                // Allocate a new spillslot.
                let spillslot = SpillSlotIndex::new(self.ctx.spillslots.len());
                self.ctx.spillslots.push(SpillSlotData {
                    ranges: self.ctx.scratch_spillset_pool.pop().unwrap_or_default(),
                    alloc: Allocation::none(),
                    slots: self.func.spillslot_size(self.ctx.spillsets[spillset].class) as u32,
                });
                self.ctx.slots_by_class[class].slots.push(spillslot);
                self.ctx.slots_by_class[class].probe_start =
                    self.ctx.slots_by_class[class].slots.len() - 1;

                self.allocate_spillset_to_spillslot(spillset, spillslot);
            }
        }

        // Assign actual slot indices to spillslots.
        for i in 0..self.ctx.spillslots.len() {
            self.ctx.spillslots[i].alloc = self.allocate_spillslot(self.ctx.spillslots[i].slots);
        }

        trace!("spillslot allocator done");
    }

    pub fn allocate_spillslot(&mut self, size: u32) -> Allocation {
        let mut offset = self.ctx.output.num_spillslots as u32;
        // Align up to `size`.
        debug_assert!(size.is_power_of_two());
        offset = (offset + size - 1) & !(size - 1);
        let slot = if self.func.multi_spillslot_named_by_last_slot() {
            offset + size - 1
        } else {
            offset
        };
        offset += size;
        self.ctx.output.num_spillslots = offset as _;
        Allocation::stack(SpillSlot::new(slot as usize))
    }
}
