/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! far - the code addresses of long mode (`emit/integer.js`): a target is a quadword, the region's
//! own addresses lie in one 4 GiB block, and what leaves the block is left to the host.

use crate::body::{op, EMPTY, LOAD_I64};
use crate::counts::mechanism;
use crate::decode::{Operand, ARITH_FLAGS, IMM};
use crate::region::{exit, local, name, Emitter, Pushed, RARE};
use crate::shape::Kind;
use crate::width::LONG_WIDE;

impl Emitter<'_> {
    /// Pushes a code address as RIP holds it: the region's are offsets in the code's block.
    pub fn code_address(&mut self, at: u32) {
        self.b.long((self.cfg.code_block as i64) << 32 | at as i64);
    }

    /// Opens what is done for a target outside the code's block.
    fn open_outside(&mut self, target: u32) {
        let block = self.cfg.code_block as i32;
        self.b.get(target).i64(32).op(op::SHR_U_64).i64(block).op(op::NE_64);
        self.open_guard(name::ANY);
    }

    /// What follows, up to `close_beyond`, leaves before the instruction: for a target past the
    /// space, or any outside the 4 GiB of a process that has no other block.
    fn open_beyond(&mut self, target: u32) {
        if self.in_space() {
            self.b.get(target).long(1 << self.cfg.space_bits).op(op::GE_U_64);
            self.open_if(name::ANY, EMPTY);
        }
    }

    /// Whether the space has another block the target may lie in: the instruction is then finished
    /// and left by `exit_far`.
    fn close_beyond(&mut self) -> bool {
        if self.in_space() {
            self.close();
        }
        self.in_space()
    }

    /// Leaves, the instruction done, for a target in another block of the space.
    fn exit_far(&mut self, target: u32) {
        self.b.get(target).op(op::WRAP).set(local::EIP);
        self.charge();
        self.exit_with_kind(exit::UNTRANSLATED, 0, ARITH_FLAGS, Pushed::Far(target));
    }

    /// Makes the target on the stack a doubleword; one outside the block leaves.
    pub fn near_target(&mut self) {
        if !self.is_long() {
            return;
        }
        self.b.set(LONG_WIDE);
        self.open_outside(LONG_WIDE);
        self.open_beyond(LONG_WIDE);
        self.exit_before(exit::UNTRANSLATED, RARE);
        if self.close_beyond() {
            self.exit_far(LONG_WIDE);
        }
        self.close();
        self.b.get(LONG_WIDE).op(op::WRAP);
    }

    /// Whether a call's target is tested after its predictions: one of them is the whole
    /// quadword's, so a call that takes it pays no test.
    pub fn far_past_prediction(&self) -> bool {
        let exit = &self.region.blocks[self.block_index].exit;
        self.is_long() && exit.kind == Kind::Indirect && exit.predicted
    }

    /// Reads a call's target into the count, whole beside it where it is tested after the push.
    pub fn call_target(&mut self) {
        if self.far_past_prediction() || self.is_long() && self.in_space() {
            self.b.tee(LONG_WIDE).op(op::WRAP);
            if self.far_past_prediction() && self.block_retired - self.block_carried == 1 {
                // Its way out leaves at the block's start, which then is no entry.
                self.no_way_in(self.block_index as i32);
            }
        } else {
            self.near_target();
        }
        self.b.set(local::COUNT);
    }

    /// Leaves for a call's target outside the block, its return address pushed: in a space the
    /// call made, else as before it.
    pub fn leave_far_call(&mut self) {
        self.open_outside(LONG_WIDE);
        self.open_beyond(LONG_WIDE);
        self.add_stack(8);
        self.exit_before(exit::UNTRANSLATED, RARE);
        if self.close_beyond() {
            self.exit_far(LONG_WIDE);
        }
        self.close();
    }

    /// The same past the push, of a call with no prediction.
    pub fn leave_pushed_call(&mut self) {
        if self.is_long() && self.in_space() && !self.far_past_prediction() {
            self.leave_far_call();
        }
    }

    /// A `ret`: the quadword is compared with each address it may go back to in the region, which
    /// says too that it lies in the block; only one that is none of them is tested against it.
    pub fn return_long(&mut self, dst: &Operand) {
        let popped = 8 + if dst.kind == IMM { dst.value as i32 } else { 0 };
        self.stack_access(8);
        self.b.get(local::ADDR);
        self.load_guest(LOAD_I64, self.cfg.ram_base);
        self.b.tee(local::T64B).op(op::WRAP).set(local::EIP);
        let own = self.region.blocks[self.block_index].start;
        let mut row = self.returns.first(self.layout.edges.original.get(own));
        if self.cfg.hash && row >= 0 {
            self.return_to_call(popped);
        }
        while row >= 0 {
            let (at, next) = self.returns.row(row);
            self.b.get(local::T64B);
            self.code_address(at as u32);
            self.b.op(op::EQ_64);
            self.open_if(name::ANY, EMPTY);
            self.add_stack(popped);
            self.charge();
            let retired = core::mem::replace(&mut self.block_retired, 0);
            self.count(mechanism::RET_FORMED);
            self.jump_to(at);
            self.block_retired = retired;
            self.close();
            row = next;
        }
        self.open_outside(local::T64B);
        self.open_beyond(local::T64B);
        // In 4 GiB no such address is one: #GP. A space's interpreter says what it is.
        let (kind, vector) = if self.in_space() { (exit::UNTRANSLATED, RARE) } else { (exit::FAULT, 13) };
        self.exit_before(kind, vector);
        if self.close_beyond() {
            self.add_stack(popped);
            self.exit_far(local::T64B);
        }
        self.close();
        self.add_stack(popped);
        self.charge();
        self.return_out();
        self.dead = true;
    }
}
