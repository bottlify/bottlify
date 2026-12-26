/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! transfer - the functions a batch's module has of its own beside its regions': the transfer that
//! finds a region by the entry hash, what a miss of it runs, and the guest's calls (`finishModule`
//! and `addResume` of `emit/module.js`, `emit/calls.js`).

use crate::arena::{Arena, Vek};
use crate::batch::Shape;
use crate::body::{op, Access, Body, RangeAt, Wide, EMPTY, I32, I64, LOAD, LOAD_16U, LOAD_8U, LOAD_I64,
    STORE, STORE_I64};
use crate::config::Config;
use crate::counts::{self, mechanism};
use crate::memory::FRAME_ENTRY_BITS;
use crate::module::Function;
use crate::region::{call_stack, exit, local, PARAMS, RANGE};
use crate::roster::{Roster, SCRATCHES};

/// A region's address goes to the slot of its 8 KiB, then to one near it (`runtime/layout.js`).
const HASH_BLOCK: i32 = 13;
const HASH_FACTOR: i32 = 0x9e3779b1u32 as i32;
const HASH_WITHIN: i32 = 1023;
const HASH_NEAR: i32 = 16;
const SLOT_BYTES: i32 = 12;
/// A slot's words past its key: the table index, the label, the x87 top and the empty code; one
/// quadword, as two words read are of two entries.
const SLOT_INDEX: u32 = 4;
const SLOT_LABEL: u32 = 8;
const SLOT_TOP: u32 = 10;
const SLOT_EMPTY: u32 = 11;
const SLOT_WORD: Access = Access(LOAD_I64.0, 2);
/// A slot whose region is compiled for any x87 top.
const ANY_TOP: i32 = 8;
/// Where in the table the interpreter's tier is, and what it answers at an address with an entry.
const TIER_SLOT: i32 = 0;
const TIER_ENTRY: i32 = 8;
const INTERPRETED: i32 = 6;
/// The ways a check of transfers is told of.
const LINKED: i32 = 0;
const TAIL: i32 = 1;
const EMPTY_CODE: i32 = 2;

/// A function being written, and how it reaches the state and the tables.
struct Own<'a> {
    b: Body,
    cfg: &'a Config,
    shape: &'a Shape,
    /// The process's range comes in a parameter, as a region's does; else by its global.
    ranged: bool,
    roster: Roster,
}

/// The module's own functions, in the order of their indices. `arms`: each job's function, or 0.
pub fn functions(arena: &mut Arena, cfg: &Config, shape: &Shape, arms: &[u32]) -> Vek<Function> {
    let mut out = arena.list(4);
    if !shape.hashed {
        return out;
    }
    // Where each arm goes: a job not emitted to the table's way, past them all.
    let mut depths = arena.table(arms.len(), arms.len() as i32);
    for (k, _) in arms.iter().enumerate().filter(|(_, &function)| function != 0) {
        depths[k] = k as i32;
    }
    let mut own = |arena: &mut Arena, ranged: bool, params: u32, room: usize, locals: &[u8],
        write: &dyn Fn(&mut Own)|
    {
        let mut b = Body::new(arena, room, 64 + arms.len());
        // Long mode's registers take the parameters.
        let ranged = ranged && cfg.width.bits == 32;
        let mut roster = Roster::new(arena, params, locals.len() + SCRATCHES);
        locals.iter().for_each(|&kind| { roster.push(kind); });
        b.wide = cfg.memory64.then_some(Wide { roster,
            range: cfg.placed.then_some(if ranged { RangeAt::Local(RANGE) }
                else { RangeAt::Global(0) }) });
        let mut one = Own { b, cfg, shape, ranged, roster };
        write(&mut one);
        let made = Function::of(arena, roster.kinds().items(), one.b);
        out.push(made);
    };
    own(arena, cfg.placed, PARAMS, 4096 + 24 * arms.len(), &[I32; 5],
        &|e| e.transfer(arms, depths.items()));
    if shape.resume {
        own(arena, false, 1, 1024, &[I32, I32], &|e| e.resume());
    }
    if shape.call_return {
        for sampled in [false, true] {
            if !sampled || shape.profile {
                own(arena, cfg.placed, PARAMS, 2048, &[I32, I32, I64], &|e| e.guest_call(sampled));
            }
        }
    }
    out
}

impl Own<'_> {
    // --- The state and the tables, wherever the process's lie.

    fn range(&mut self) {
        if self.cfg.memory64 {
            // The code's addresses are offsets from the range, which each access adds: a zero in its
            // place, never one with a constant stored before it.
            self.b.byte(0x41).byte(0);
        } else if self.ranged {
            self.b.get(RANGE);
        } else {
            self.b.ranged = true;
            self.b.global_get(0);
        }
    }

    fn base(&mut self, global: u32) -> &mut Body {
        if self.cfg.moved {
            self.range();
        } else if self.cfg.shared {
            self.b.global_get(global);
        } else {
            self.b.i32(0);
        }
        &mut self.b
    }

    /// Where the stack pointer lies in the state.
    fn esp_at(&self) -> u32 {
        4 * self.cfg.width.slot
    }

    fn state(&mut self) -> &mut Body {
        self.base(self.cfg.state_global)
    }

    fn load_state(&mut self, access: Access, offset: u32) -> &mut Body {
        let offset = self.cfg.state + offset;
        self.state().at(access, offset)
    }

    /// Stores what is on the stack over the state's place.
    fn store_state(&mut self, offset: u32) -> &mut Body {
        self.b.at(STORE, self.cfg.state + offset)
    }

    fn is_long(&self) -> bool {
        self.cfg.width.bits == 64
    }

    /// The same of a register's width.
    fn store_register(&mut self, offset: u32) {
        self.b.at(if self.is_long() { STORE_I64 } else { STORE }, self.cfg.state + offset);
    }

    fn load_register(&mut self, offset: u32) {
        self.load_state(if self.is_long() { LOAD_I64 } else { LOAD }, offset);
    }

    /// Adds where the state or the tables begin to the distance on the stack.
    fn into(&mut self, global: u32) {
        if self.cfg.shared || self.cfg.moved && !self.cfg.memory64 {
            self.base(global).op(op::ADD);
        }
    }

    /// Loads from a table of the process's, the distance into it on the stack.
    fn load_ranged(&mut self, access: Access, table: u32) {
        if self.cfg.placed && !self.cfg.memory64 {
            self.range();
            self.b.op(op::ADD);
        }
        self.b.at(access, table);
    }

    fn pass(&mut self, from: u32) {
        (from..PARAMS).for_each(|param| { self.b.get(param); });
    }

    /// The registers the parameters carry, into the state.
    fn store_registers(&mut self) {
        let slot = self.cfg.width.slot;
        for (k, &r) in self.cfg.width.carried.iter().enumerate() {
            self.state().get(2 + k as u32);
            self.store_register(slot * r as u32);
        }
    }

    /// All a region's parameters carry, as its epilogue leaves it.
    fn write_carried(&mut self, eip: u32) {
        self.store_registers();
        for offset in [self.cfg.at().eip, self.cfg.at().previous_ip] {
            self.state().get(eip);
            if self.is_long() {
                self.b.op(op::EXTEND_U);
                if self.cfg.code_block != 0 {
                    self.b.long((self.cfg.code_block as i64) << 32).op(op::OR_64);
                }
            }
            self.store_register(offset);
        }
        self.state();
        self.load_state(LOAD, self.cfg.at().counter);
        self.load_state(LOAD, self.cfg.at().origin).op(op::ADD).get(local::BUDGET).op(op::SUB);
        self.store_state(self.cfg.at().counter);
        self.state().get(local::BUDGET);
        self.store_state(self.cfg.at().origin);
    }

    // --- The entry hash.

    /// The first slot of an address.
    fn first_slot(&mut self, address: u32) -> &mut Body {
        self.b.get(address).i32(HASH_BLOCK).op(op::SHR_U).i32(HASH_FACTOR).op(op::MUL)
            .i32(self.shape.hash_shift as i32).op(op::SHR_U).i32(!HASH_WITHIN).op(op::AND)
            .get(address).i32(HASH_FACTOR).op(op::MUL).i32(22).op(op::SHR_U).op(op::OR)
    }

    fn slot_place(&mut self, to: u32) {
        self.b.i32(SLOT_BYTES).op(op::MUL).i32(self.shape.hash as i32).op(op::ADD);
        self.into(self.cfg.tables_global);
        self.b.set(to);
    }

    /// Tells the check of a slot about to be gone through; `word`: the slot's quadword, where it
    /// is read already.
    fn check_slot(&mut self, path: i32, eip: u32, slot: u32, word: Option<u32>) {
        self.b.i32(path).global_get(self.cfg.caller).get(eip).i32(-1).get(slot);
        match word {
            Some(word) => self.b.get(word),
            None => self.b.get(slot).at(SLOT_WORD, SLOT_INDEX),
        };
        self.b.call(self.cfg.check);
    }

    /// What an untranslated exit with budget left goes on to: the region its EIP, in the label's
    /// place, has in the hash. A miss leaves as the region would have.
    fn transfer(&mut self, arms: &[u32], depths: &[i32]) {
        let (eip, index, slot_at) = (local::LABEL, PARAMS, PARAMS + 1);
        let (key, looks) = (PARAMS + 2, PARAMS + 3);
        let placed = self.shape.place > 0;
        if self.shape.call_return {
            self.back_to_call(eip, index);
        }
        self.b.block(EMPTY).block(EMPTY);
        // An empty slot's key is 0: a call through a null pointer is no entry.
        self.b.get(eip).op(op::EQZ).br_if(1);
        if self.shape.call_return {
            // A `ret` no call waited for ends its slice at the return address.
            self.b.get(local::BUDGET).i32(0).op(op::LE_S).br_if(1);
        }
        self.first_slot(eip).set(index).i32(0).set(looks);
        // The first slot before the loop, which only a collision enters.
        self.probe(0);
        self.b.loops();
        let slots = 1u32 << (32 - self.shape.hash_shift);
        self.b.get(index).i32(1).i32(HASH_WITHIN + 2).get(looks).i32(1).op(op::ADD).tee(looks)
            .i32(HASH_NEAR).op(op::LT_U).op(op::SELECT).op(op::ADD).i32(slots as i32 - 1)
            .op(op::AND).set(index);
        self.probe(1);
        self.b.br(0).end().end();
        if self.cfg.counts != 0 {
            // And where to, by the target's slot, whose address another may write over.
            self.count(mechanism::TRANSFER, 1);
            let at = self.cfg.counts + counts::TARGETS;
            self.b.get(eip).i32(counts::SLOT_FACTOR).op(op::MUL).i32(counts::SLOT_SHIFT)
                .op(op::SHR_U).i32(counts::TARGET_SLOT).op(op::MUL);
            self.into(self.cfg.tables_global);
            self.b.tee(key).get(eip).at(STORE, at).get(key).get(key).at(LOAD, at + 4).i32(1)
                .op(op::ADD).at(STORE, at + 4);
        }
        self.count_transfer();
        if !self.shape.cross_tail_calls {
            // HACK until iOS ships https://github.com/WebKit/WebKit/pull/76671: a tail call into
            // another instance faults, so the host's loop enters a region of another module.
            if placed {
                self.b.get(slot_at).at(LOAD, SLOT_INDEX).global_get(self.shape.base).op(op::SUB)
                    .i32(self.shape.place as i32).op(op::GE_U).when(EMPTY);
            }
            self.crossed(slot_at);
            self.write_carried(eip);
            self.b.i32(exit::UNTRANSLATED as i32).leave();
            if placed {
                self.b.end();
            }
        }
        // Long mode's empty functions are entered as any other: their `ret` pops a quadword.
        if self.shape.call_return && !self.is_long() {
            self.empty_return(slot_at, key);
        }
        // Past what a memory64's stores so far park their values in.
        let word = if self.shape.check { self.roster.push(I64) } else { 0 };
        if self.shape.check {
            // Goes by the very index and label the check saw.
            self.b.get(slot_at).at(SLOT_WORD, SLOT_INDEX).set(word);
            self.check_slot(TAIL, eip, slot_at, Some(word));
            self.b.get(word).i64(32).op(op::SHR_U_64).op(op::WRAP).i32(0xffff).op(op::AND);
        } else {
            self.b.get(slot_at).at(LOAD_16U, SLOT_LABEL);
        }
        self.b.set(eip);
        if placed {
            self.table_index(slot_at, word);
            self.b.global_get(self.shape.base).op(op::SUB).tee(index)
                .i32(self.shape.place as i32).op(op::LT_U).when(EMPTY);
            self.arms(arms, depths, index);
            self.b.otherwise();
            self.crossed(slot_at);
            self.b.end();
        }
        if self.shape.cross_tail_calls {
            self.pass(0);
            self.table_index(slot_at, word);
            self.b.byte(0x13).u32(self.shape.region_type).u32(0);
        } else {
            // Only a job of this module not emitted comes here; `eip` holds the label by now.
            self.b.get(slot_at).at(LOAD, 0).set(eip);
            self.write_carried(eip);
            self.b.i32(exit::UNTRANSLATED as i32).leave();
        }
        self.b.end();
        self.write_carried(eip);
        if self.shape.resume {
            self.b.get(local::BUDGET).return_call(self.shape.resume_index);
        } else {
            self.b.i32(exit::UNTRANSLATED as i32);
        }
    }

    /// Looks at the slot of an index: out by `depth` and one where it is the address's, by
    /// `depth` and two where it is empty.
    fn probe(&mut self, depth: u32) {
        let (eip, index, slot_at, key) = (local::LABEL, PARAMS, PARAMS + 1, PARAMS + 2);
        self.b.get(index);
        self.slot_place(slot_at);
        self.b.get(slot_at).at(LOAD, 0).tee(key).get(eip).op(op::EQ).when(EMPTY);
        self.b.get(slot_at).at(LOAD_8U, SLOT_TOP).tee(key).i32(ANY_TOP).op(op::EQ).when(I32)
            .i32(1).otherwise().get(key);
        self.load_state(LOAD_8U, self.cfg.at().x87_top).op(op::EQ).end().br_if(depth + 1);
        self.b.get(eip).set(key).end().get(key).op(op::EQZ).br_if(depth + 1);
    }

    fn table_index(&mut self, slot_at: u32, word: u32) {
        if self.shape.check {
            self.b.get(word).op(op::WRAP);
        } else {
            self.b.get(slot_at).at(LOAD, SLOT_INDEX);
        }
    }

    /// A direct tail call by the arm: an engine's indirect one costs several times that.
    fn arms(&mut self, arms: &[u32], depths: &[i32], index: u32) {
        let count = arms.len() as i32;
        (0..=count).for_each(|_| { self.b.block(EMPTY); });
        self.b.get(index).br_table(depths, count);
        for &function in arms {
            self.b.end();
            if function != 0 {
                self.pass(0);
                self.b.return_call(function);
            }
        }
        self.b.end();
    }

    /// Counts what left the module through the table, for the runtime's merges.
    fn crossed(&mut self, slot_at: u32) {
        if self.shape.place > 0 {
            let (crossings, crossed_to) = (self.shape.base + 2, self.shape.base + 3);
            self.b.global_get(crossings).i32(1).op(op::ADD).global_set(crossings)
                .get(slot_at).at(LOAD, SLOT_INDEX).global_set(crossed_to);
        }
    }

    // --- The guest's calls.

    /// A target the innermost call waits at is that call's `ret`.
    fn back_to_call(&mut self, target: u32, depth: u32) {
        self.load_state(LOAD, call_stack::DEPTH).tee(depth).when(EMPTY);
        self.load_waiting(depth);
        self.b.get(target).op(op::EQ).when(EMPTY);
        self.count_answer();
        self.begin_answer(depth);
        self.b.get(local::BUDGET);
        self.finish_answer();
        self.b.end().end();
    }

    /// One more, or `by`, of what a profiling run counts.
    fn count(&mut self, mechanism: u32, by: i32) {
        if self.cfg.counts != 0 {
            let at = self.cfg.counts + counts::place_of(mechanism);
            self.base(self.cfg.tables_global);
            self.base(self.cfg.tables_global).at(LOAD_I64, at).i64(by).op(op::ADD_64)
                .at(STORE_I64, at);
        }
    }

    fn count_transfer(&mut self) {
        if self.cfg.transfers != 0 {
            let at = self.cfg.transfers;
            self.base(self.cfg.tables_global);
            self.base(self.cfg.tables_global).at(LOAD, at).i32(1).op(op::ADD).at(STORE, at);
        }
    }

    /// Counts a `ret` that answered a call, no longer as one that left.
    fn count_answer(&mut self) {
        self.count(mechanism::RET_TO_CALL, 1);
        if self.cfg.counts != 0 {
            self.load_state(LOAD, call_stack::COUNTED).when(EMPTY);
            self.count(mechanism::RET_LEFT, -1);
            self.state().i32(0);
            self.store_state(call_stack::COUNTED).end();
        }
    }

    /// Pushes the address the innermost call waits at.
    fn load_waiting(&mut self, depth: u32) {
        self.b.get(depth).i32(2).op(op::SHL);
        self.into(self.cfg.state_global);
        self.b.at(LOAD, self.cfg.state + call_stack::STACK - 4);
    }

    /// Takes the innermost call off the stack; what is left of the budget is pushed between this
    /// and `finish_answer`.
    fn begin_answer(&mut self, depth: u32) {
        self.state().get(depth).i32(1).op(op::SUB);
        self.store_state(call_stack::DEPTH);
        self.store_registers();
        self.state();
    }

    fn finish_answer(&mut self) {
        self.store_state(call_stack::BUDGET).i32(exit::RETURNED as i32).leave();
    }

    /// The `ret` of a function that does nothing, done here where it goes back to the call that
    /// waits: the address read from the guest's stack, on pages it can read.
    fn empty_return(&mut self, slot_at: u32, code: u32) {
        let (esp, depth) = (PARAMS + 3, PARAMS + 4);
        self.b.get(slot_at).at(LOAD_8U, SLOT_EMPTY).tee(code).when(EMPTY);
        self.load_state(LOAD, call_stack::DEPTH).tee(depth).when(EMPTY);
        self.load_state(LOAD, self.esp_at()).tee(esp).i32(12).op(op::SHR_U);
        self.load_ranged(LOAD_8U, self.cfg.page_flags);
        self.b.get(esp).i32(3).op(op::ADD).i32(12).op(op::SHR_U);
        self.load_ranged(LOAD_8U, self.cfg.page_flags);
        self.b.op(op::OR).i32(self.cfg.shut).op(op::AND).op(op::EQZ);
        // One that spans two frames takes the ordinary way.
        self.b.get(esp).i32(0xffff).op(op::AND).i32(0xfffc).op(op::LE_U).op(op::AND).when(EMPTY);
        self.load_waiting(depth);
        self.b.get(esp);
        if self.cfg.memory64 {
            // Its frame's delta is of 8 bytes, and the sum a whole place.
            self.b.op(op::EXTEND_U).get(esp).i32(16).op(op::SHR_U).i32(3).op(op::SHL);
            self.load_ranged(LOAD_I64, self.cfg.mmu);
            self.b.i64(!FRAME_ENTRY_BITS).op(op::AND_64).op(op::ADD_64)
                .at_place(LOAD, self.cfg.ram_base);
        } else {
            if !self.cfg.flat {
                self.b.get(esp).i32(16).op(op::SHR_U).i32(2).op(op::SHL);
                self.load_ranged(LOAD, self.cfg.mmu);
                self.b.i32(!FRAME_ENTRY_BITS).op(op::AND).op(op::ADD);
            }
            self.b.at(LOAD, self.cfg.ram_base);
        }
        self.b.op(op::EQ).when(EMPTY);
        if self.shape.check {
            self.check_slot(EMPTY_CODE, local::LABEL, slot_at, None);
        }
        self.count(mechanism::EMPTY_RETURN, 1);
        // The low six bits are the dwords popped and one, the rest the instructions run.
        self.state().get(esp).get(code).i32(63).op(op::AND).i32(2).op(op::SHL).op(op::ADD);
        self.store_state(self.esp_at());
        self.begin_answer(depth);
        self.b.get(local::BUDGET).get(code).i32(6).op(op::SHR_U).i32(1).op(op::ADD).op(op::SUB);
        self.finish_answer();
        self.b.end().end().end().end();
    }

    /// The module's guest call, the target in the label's place, the return address in the state
    /// page. Past the thread's depth or its budget it leaves for the host, which every call that
    /// waits passes up.
    fn guest_call(&mut self, sampled: bool) {
        let (target, depth, slot, word) = (local::LABEL, PARAMS, PARAMS + 1, PARAMS + 2);
        if sampled {
            self.sample(depth, target);
        }
        self.b.block(EMPTY);
        self.load_state(LOAD, call_stack::DEPTH).tee(depth);
        self.load_state(LOAD, call_stack::SHORT).op(op::ADD).i32(call_stack::LIMIT)
            .op(op::GE_U).br_if(0);
        self.b.get(local::BUDGET).i32(0).op(op::LE_S).br_if(0).get(depth).i32(2).op(op::SHL);
        self.into(self.cfg.state_global);
        self.load_state(LOAD, call_stack::NEXT);
        self.store_state(call_stack::STACK);
        self.state().get(depth).i32(1).op(op::ADD);
        self.store_state(call_stack::DEPTH);
        if self.shape.place == 0 {
            self.first_slot(target);
            self.slot_place(slot);
            self.b.block(EMPTY).get(slot).at(LOAD, 0).get(target).op(op::NE).br_if(0);
            self.b.get(slot).at(SLOT_WORD, SLOT_INDEX).tee(word).i64(48).op(op::SHR_U_64)
                .op(op::WRAP).i32(ANY_TOP).op(op::NE).when(EMPTY);
            self.b.get(word).i64(48).op(op::SHR_U_64).op(op::WRAP);
            self.load_state(LOAD_8U, self.cfg.at().x87_top).op(op::NE).br_if(1);
            // The keys of an empty slot and of a removed one.
            self.b.get(target).i32(1).op(op::ADD).i32(1).op(op::LE_U).br_if(1).end();
            if self.shape.check {
                self.check_slot(LINKED, target, slot, Some(word));
            }
            self.count(mechanism::CALL_LINKED, 1);
            self.count_transfer();
            self.b.get(word).i64(32).op(op::SHR_U_64).op(op::WRAP).i32(0xffff).op(op::AND);
            self.pass(1);
            self.b.get(word).op(op::WRAP);
            // A plain call into another instance is sound where a tail call is not.
            let tail = self.shape.cross_tail_calls;
            self.b.byte(if tail { 0x13 } else { 0x11 }).u32(self.shape.region_type).u32(0);
            if !tail {
                self.b.leave();
            }
            self.b.end();
        }
        self.b.get(target);
        self.pass(1);
        self.b.return_call(self.cfg.transfer).end();
        self.write_carried(target);
        self.b.i32(exit::UNTRANSLATED as i32);
    }

    /// The call's address and target into the call profile, one call in 64 (`sampleCall`).
    fn sample(&mut self, scratch: u32, target: u32) {
        let at = self.cfg.profile;
        self.state().at(LOAD, at).when(EMPTY);
        self.state();
        self.state().at(LOAD, at + 4).tee(scratch).i32(1).op(op::ADD).at(STORE, at + 4);
        self.b.get(scratch).i32(HASH_FACTOR).op(op::MUL).i32(26).op(op::SHR_U).op(op::EQZ)
            .when(EMPTY).get(scratch).i32(6).op(op::SHR_U).i32(15).op(op::AND).i32(3)
            .op(op::SHL);
        self.into(self.cfg.state_global);
        self.b.tee(scratch);
        self.load_state(LOAD, call_stack::SITE).at(STORE, at + 8).get(scratch).get(target)
            .at(STORE, at + 12).end().end();
    }

    // --- A miss of the hash.

    /// Runs the interpreter's tier in place of leaving, the budget its one parameter: where the
    /// tier stops at an address with an entry, the transfer again.
    fn resume(&mut self) {
        let (budget, code, left) = (0, 1, 2);
        self.load_state(LOAD, self.cfg.at().record[0]).tee(code).when(EMPTY);
        // The record folded into the word the tier reads.
        self.state().get(code);
        for k in 1..4 {
            self.load_register(self.cfg.at().record[k]);
        }
        self.load_state(LOAD, self.cfg.at().record[4]);
        self.load_state(LOAD, self.cfg.at().eflags);
        self.b.call(self.cfg.materialise);
        self.store_state(self.cfg.at().eflags);
        self.state().i32(0);
        self.store_state(self.cfg.at().record[0]).end();
        self.b.get(budget).i32(TIER_SLOT).byte(0x11).u32(self.shape.tier_type).u32(0).tee(code)
            .op(op::EQZ).when(EMPTY).i32(exit::UNTRANSLATED as i32).leave().end();
        self.b.get(budget).get(code).i32(8).op(op::SHR_U).op(op::SUB).set(left);
        self.b.get(code).i32(0xff).op(op::AND).i32(TIER_ENTRY).op(op::EQ).get(left).i32(0)
            .op(op::GT_S).op(op::AND);
        if self.cfg.flat && self.cfg.loose {
            // The tier may have moved esp off the thread's stack, where a region's plain stores
            // are not to go.
            self.load_state(LOAD, self.esp_at());
            self.load_state(LOAD, self.cfg.at().stack_lo).op(op::SUB);
            self.load_state(LOAD, self.cfg.at().stack_hi);
            self.load_state(LOAD, self.cfg.at().stack_lo).op(op::SUB).op(op::GT_U);
            if self.is_long() {
                self.load_state(LOAD, self.esp_at() + 4).op(op::OR);
            }
            self.b.op(op::EQZ).op(op::AND);
        }
        if self.cfg.space_bits > 32 {
            // An entry in the other of a space's code blocks is its own runtime's.
            self.load_register(self.cfg.at().eip);
            self.b.i64(32).op(op::SHR_U_64).long(self.cfg.code_block as i64).op(op::EQ_64)
                .op(op::AND);
        }
        self.b.when(EMPTY);
        self.state().get(left);
        self.store_state(self.cfg.at().origin);
        self.load_state(LOAD, self.cfg.at().eip).get(left);
        for &r in self.cfg.width.carried {
            self.load_register(self.cfg.width.slot * r as u32);
        }
        if self.cfg.placed && !self.is_long() {
            // The place itself, a memory64's too: what the transfer's last parameter takes.
            self.b.ranged = true;
            self.b.global_get(0);
        }
        self.b.return_call(self.cfg.transfer).end();
        self.b.get(code).i32(0xff).op(op::AND).i32(8).op(op::SHL).i32(INTERPRETED).op(op::OR);
    }
}
