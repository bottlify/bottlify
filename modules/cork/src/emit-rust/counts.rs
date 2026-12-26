/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! counts - what a profiling run counts (`blockProfile`): each block's executions, and how calls,
//! returns and jumps went. Nothing is emitted for it in any other run.

use crate::body::{op, EMPTY, LOAD, LOAD_I64, STORE, STORE_I64};
use crate::form::apart;
use crate::region::{name, Emitter};
use crate::shape::guest_of;

/// What is counted beside the blocks (`Mechanism` of `runtime/layout.js`).
pub mod mechanism {
    pub const TRANSFER: u32 = 0;
    pub const CALL_FORMED: u32 = 1;
    pub const CALL_REL: u32 = 2;
    pub const CALL_INDIRECT: u32 = 3;
    pub const CALL_LEFT: u32 = 4;
    pub const CALL_PREDICTED: u32 = 5;
    pub const CALL_ELSEWHERE: u32 = 6;
    pub const RET_FORMED: u32 = 7;
    pub const RET_TO_CALL: u32 = 8;
    pub const RET_LEFT: u32 = 9;
    pub const RDTSC: u32 = 10;
    /// A call whose callee is not in the region, by why: the first five reasons follow it.
    pub const APART: u32 = 10;
    pub const APART_FULL: u32 = 16;
    pub const APART_MISSED: u32 = 17;
    pub const EMPTY_RETURN: u32 = 18;
    pub const CALL_LINKED: u32 = 19;
    pub const JUMP_LOOP: u32 = 20;
    pub const JUMP_DISPATCH: u32 = 21;
    pub const JUMP_OUT: u32 = 22;
    pub const APART_TRANSLATED: u32 = 23;
    pub const WINDOW_HIT: u32 = 24;
}

/// The profile's room: a slot a block, of its address, its executions and whether others share it;
/// the mechanisms' quadwords; then where the transfer went, an address and a count.
const SLOTS: u32 = 1 << 20;
const SLOT: u32 = 12;
const MECHANISMS: u32 = 32;
pub const TARGETS: u32 = SLOTS * SLOT + MECHANISMS * 8;
pub const TARGET_SLOT: i32 = 8;
pub const SLOT_FACTOR: i32 = 0x9e3779b1u32 as i32;
pub const SLOT_SHIFT: i32 = 12;

/// Where a mechanism's count lies past the profile's beginning.
pub fn place_of(mechanism: u32) -> u32 {
    SLOTS * SLOT + 8 * mechanism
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
            why => mechanism::APART + why as u32,
        });
    }

    /// Counts a block's executions: one, or as many as the local `times` holds.
    pub fn count_block(&mut self, start: u64, times: Option<u32>) {
        if self.cfg.counts == 0 {
            return;
        }
        let start = guest_of(start) as i32;
        let slot = start.wrapping_mul(SLOT_FACTOR) as u32 >> SLOT_SHIFT;
        let at = self.cfg.counts + SLOT * slot;
        self.at_tables();
        self.at_tables().at(LOAD, at + 4);
        match times {
            Some(times) => self.b.get(times),
            None => self.b.i32(1),
        };
        self.b.op(op::ADD).at(STORE, at + 4);
        self.at_tables().at(LOAD, at).i32(start).op(op::NE);
        self.open_if(name::ANY, EMPTY);
        self.at_tables();
        self.at_tables().at(LOAD, at + 8);
        self.at_tables().at(LOAD, at).i32(0).op(op::NE).op(op::OR).at(STORE, at + 8);
        self.at_tables().i32(start).at(STORE, at);
        self.close();
    }
}
