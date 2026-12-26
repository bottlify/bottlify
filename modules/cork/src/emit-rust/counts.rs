/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! counts - what a profiling run counts (`blockProfile`): each block's executions, and how calls,
//! returns and jumps went. Nothing is emitted for it in any other run.

use crate::body::{op, EMPTY, LOAD, LOAD_I64, STORE, STORE_I64};
use crate::form::apart;
use crate::places::{block_slot, entry_hash};
use crate::region::{name, Emitter};
use crate::shape::guest_of;

pub use crate::places::mechanism;

/// The profile's room: a slot a block, of its address, its executions and whether others share it;
/// the mechanisms' quadwords; then where the transfer went, an address and a count.
const SLOTS: u32 = block_slot::COUNT_OF * block_slot::BYTES;
pub const TARGETS: u32 = SLOTS + mechanism::COUNT * 8;

/// Where a mechanism's count lies past the profile's beginning.
pub fn place_of(mechanism: u32) -> u32 {
    SLOTS + 8 * mechanism
}

impl Emitter<'_> {
    pub fn count(&mut self, mechanism: u32) {
        if self.cfg.counts != 0 {
            let at = self.cfg.counts + place_of(mechanism);
            self.at_tables();
            self.at_tables().at(LOAD_I64, at).i64(1).op(op::ADD_64).at(STORE_I64, at);
        }
    }

    /// Counts a call that leaves its region by why its callee was not formed in.
    pub fn count_apart(&mut self) {
        let exit = &self.region.blocks[self.block_index].exit;
        self.count(match exit.apart {
            0 if exit.predicted => mechanism::APART_MISSED,
            0 => mechanism::APART_FULL,
            apart::ELSEWHERE => mechanism::APART_TRANSLATED,
            why => mechanism::APART_BLOCKS - 1 + why as u32,
        });
    }

    /// Counts a block's executions: one, or as many as the local `times` holds.
    pub fn count_block(&mut self, start: u64, times: Option<u32>) {
        if self.cfg.counts == 0 {
            return;
        }
        let start = guest_of(start) as i32;
        let slot = start.wrapping_mul(entry_hash::FACTOR) as u32 >> entry_hash::BLOCK_SHIFT;
        let at = self.cfg.counts + block_slot::BYTES * slot;
        self.at_tables();
        self.at_tables().at(LOAD, at + block_slot::COUNT);
        match times {
            Some(times) => self.b.get(times),
            None => self.b.i32(1),
        };
        self.b.op(op::ADD).at(STORE, at + block_slot::COUNT);
        self.at_tables().at(LOAD, at + block_slot::START).i32(start).op(op::NE);
        self.open_if(name::ANY, EMPTY);
        self.at_tables();
        self.at_tables().at(LOAD, at + block_slot::SHARED);
        self.at_tables().at(LOAD, at + block_slot::START).i32(0).op(op::NE).op(op::OR).at(STORE, at + block_slot::SHARED);
        self.at_tables().i32(start).at(STORE, at + block_slot::START);
        self.close();
    }
}
