/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! integer - each instruction's code (`emit/integer.js`): its operands read, the operation, its
//! flags recorded, the result written.

use crate::body::{op, EMPTY, LOAD, LOAD_16U, LOAD_8U, LOAD_I64, STORE, STORE_16, STORE_8, STORE_I64};
use crate::counts::mechanism;
use crate::decode::{Ins, Operand, ARITH_FLAGS, CF, IMM, MEM, NONE, OF, REG, REL, SEG};
use crate::flags::{self, width_code, MASKS, SIGN_BITS};
use crate::shape::Block;
use crate::memory::{Held, PLAIN, STORE_ONLY, THROUGH};
use crate::region::{call_stack, exit, lazy, local, name, Emitter, MemPlan, Pushed, Refused};
use crate::tables::*;
use crate::width::LONG_WIDE;

/// Pushes or pops in a row: where the first is among the block's, how many, and the local their
/// addresses are from.
#[derive(Clone, Copy)]
pub struct StackRun {
    push: bool,
    from: usize,
    length: usize,
    base: u32,
}

/// One of them.
struct RunAccess {
    base: u32,
    offset: u32,
    last: bool,
    moves: i32,
}

/// The operations of an operand's size: a quadword's, or the doubleword's narrower ones are done by.
pub struct Ops {
    pub add: u8,
    pub sub: u8,
    pub and: u8,
    pub or: u8,
    pub xor: u8,
    pub shl: u8,
    pub shr_s: u8,
    pub shr_u: u8,
    pub eqz: u8,
}

const NARROW: Ops = Ops { add: op::ADD, sub: op::SUB, and: op::AND, or: op::OR, xor: op::XOR,
    shl: op::SHL, shr_s: op::SHR_S, shr_u: op::SHR_U, eqz: op::EQZ };
const WHOLE: Ops = Ops { add: op::ADD_64, sub: op::SUB_64, and: op::AND_64, or: op::OR_64,
    xor: op::XOR_64, shl: op::SHL_64, shr_s: op::SHR_S_64, shr_u: op::SHR_U_64,
    eqz: op::EQZ_64 };

pub fn ops_of(size: u8) -> &'static Ops {
    if size == 8 { &WHOLE } else { &NARROW }
}

/// The scratch a value of a size is held in across a write.
pub fn held(size: u8) -> u32 {
    if size == 8 { local::T64B } else { local::T1 }
}

/// A shift's count is taken by so many bits.
pub fn count_mask(size: u8) -> i32 {
    if size == 8 { 63 } else { 31 }
}

pub fn load_of(size: u8) -> crate::body::Access {
    match size {
        1 => LOAD_8U,
        2 => LOAD_16U,
        8 => LOAD_I64,
        _ => LOAD,
    }
}

pub fn store_of(size: u8) -> crate::body::Access {
    match size {
        1 => STORE_8,
        2 => STORE_16,
        8 => STORE_I64,
        _ => STORE,
    }
}

impl Emitter<'_> {
    /// Emits the current instruction. What it leaves undone the block's exit does.
    pub fn emit_instruction(&mut self, live: bool) {
        let one = *self.current();
        let (dst, src) = (&one.ops[0], &one.ops[1]);
        if one.near && one.memory && !matches!(one.op, LEA | LEAVE) {
            // Sixteen bits of address are met in `lea` alone.
            self.refuse(Refused::NoLowering);
            return;
        }
        if self.cfg.atomic && one.memory && (one.lock || one.op == XCHG) {
            self.locked(&one, live);
            return;
        }
        match one.op {
            NOP | JCC => {}
            OUT if one.opcode != 0xef || one.ops[1].size != 4 || self.cfg.trap_port == 0 => {
                self.refuse(Refused::NoLowering);
            }
            OUT => {
                self.push_register(2);
                self.b.i32(0xffff).op(op::AND).i32(self.cfg.trap_port as i32).op(op::NE);
                self.open_if(name::ANY, EMPTY);
                self.exit_before(exit::UNTRANSLATED, 0);
                self.close();
                self.call_host();
            }
            HLT => {
                self.exit_at(one.next() as u64, exit::HALT, 0);
                self.dead = true;
            }
            ADD | ADC | SUB | SBB | CMP => self.arithmetic(&one, live),
            AND | OR | XOR | TEST => self.logic(&one, live),
            SHL | SAL | SHR | SAR => self.shift(&one, live),
            IMUL if one.n > 1 => self.imul(&one, live),
            XADD => self.arithmetic(&one, live),
            JMP => self.jump(dst),
            RET => self.ret(dst),
            // Every segment lies at zero: a register of one takes nothing and answers a constant.
            MOV if dst.kind == SEG => {}
            MOV if src.kind == SEG => {
                let size = if dst.kind == REG && !one.narrow { 4 } else { dst.size };
                self.prepare(dst, THROUGH);
                let selector = Operand { kind: IMM, value: SELECTORS[src.value as usize], ..NONE };
                self.write_op(&Operand { size, ..*dst }, &selector, false);
            }
            PUSH if dst.kind == SEG => {
                self.b.i32(SELECTORS[dst.value as usize] as i32);
                self.push(one.size);
            }
            POP if dst.kind == SEG => self.add_stack(one.size as i32),
            MOV => {
                if dst.kind == MEM {
                    self.prepare(dst, STORE_ONLY);
                } else {
                    self.prepare(src, THROUGH);
                }
                let offset = self.begin_write(dst);
                self.read_op(src);
                self.finish_write(dst, offset, src.kind == REG || src.kind == MEM);
            }
            PUSH => {
                self.prepare(dst, THROUGH);
                self.read_op(dst);
                self.push(dst.size);
            }
            POP => {
                self.stack_access(dst.size);
                if let Some(run) = self.stack_run(false) {
                    let esp = self.register(4);
                    self.b.get(esp);
                    self.load_guest(LOAD, self.cfg.ram_base + run.offset);
                    self.b.set(held(dst.size));
                    if run.last {
                        self.add_stack(run.moves);
                    }
                    self.b.get(held(dst.size));
                    self.finish_write(dst, 0, false);
                    return;
                }
                self.b.get(local::ADDR);
                self.load_guest(load_of(dst.size), self.cfg.ram_base);
                self.b.set(held(dst.size));
                if dst.kind == MEM {
                    // By the pointer as it is after the pop, which moves only once the store is
                    // known to be let through.
                    let up = if dst.base == 4 { dst.size as u32 } else { 0 };
                    let to = dst.at(dst.value.wrapping_add(up));
                    self.prepare(&to, STORE_ONLY);
                    let offset = self.begin_write(&to);
                    self.b.get(held(dst.size));
                    self.finish_write(&to, offset, false);
                    self.add_stack(dst.size as i32);
                    return;
                }
                self.add_stack(dst.size as i32);
                self.b.get(held(dst.size));
                self.finish_write(dst, 0, false);
            }
            CALL => self.call(&one),
            MOVZX | MOVSX => {
                self.prepare(src, THROUGH);
                self.read_op(src);
                if one.op == MOVSX {
                    self.b.op(if src.size == 1 { op::EXTEND8_S } else { op::EXTEND16_S });
                }
                if dst.size == 8 {
                    self.b.op(if one.op == MOVSX { op::EXTEND_S } else { op::EXTEND_U });
                }
                self.finish_write(dst, 0, one.op == MOVZX);
            }
            MOVSXD => {
                // Into a doubleword it is a move.
                self.prepare(src, THROUGH);
                self.read_op(src);
                if dst.size == 8 {
                    self.b.op(op::EXTEND_S);
                }
                self.finish_write(dst, 0, true);
            }
            LEA => {
                // No segment has a say in it: nothing is read there.
                if dst.size == 8 {
                    self.emit_whole_address(&src.unsegmented());
                } else {
                    self.emit_address(&src.unsegmented());
                }
                self.finish_write(dst, 0, false);
            }
            INC | DEC => {
                if live && self.flags_after & CF != 0 {
                    self.carry_into_word();
                }
                self.prepare(dst, THROUGH);
                self.read_op(dst);
                self.keep_value(live, one.size);
                let offset = self.begin_write(dst);
                let ops = ops_of(one.size);
                let (opcode, kind) = if one.op == INC { (ops.add, flags::INC) }
                    else { (ops.sub, flags::DEC) };
                self.get_value(live, one.size);
                self.number(1, one.size);
                self.b.op(opcode);
                self.mask(one.size);
                if live {
                    self.record(kind, one.size);
                }
                self.finish_write(dst, offset, false);
            }
            NEG => {
                self.prepare(dst, THROUGH);
                self.read_op(dst);
                self.set_operand(local::OP2, one.size);
                let offset = self.begin_write(dst);
                self.number(0, one.size);
                self.get_operand(local::OP2, one.size);
                self.b.op(ops_of(one.size).sub);
                self.mask(one.size);
                if live {
                    self.record(flags::NEG, one.size);
                }
                self.finish_write(dst, offset, false);
            }
            NOT => {
                self.prepare(dst, THROUGH);
                let offset = self.begin_write(dst);
                self.read_op(dst);
                self.number(-1, one.size);
                self.b.op(ops_of(one.size).xor);
                self.mask(one.size);
                self.finish_write(dst, offset, false);
            }
            CRT => self.routine(&one),
            op if X87.contains(&op) => self.emit_x87(live),
            op if SIMD.contains(&op) || MMX.contains(&op) => self.emit_simd(live),
            op if STRINGS.contains(&op) => self.string(&one),
            other if other == IMUL || REST.contains(&other) => self.rest(&one, live),
            other if RARE.contains(&other) => self.rare(&one, live),
            _ => self.refuse(Refused::NoLowering),
        }
    }

    fn jump(&mut self, dst: &Operand) {
        if dst.kind == REL {
            return;
        }
        let by_entry = !self.is_long() && self.cases_by_entry();
        self.prepare(dst, THROUGH);
        self.read_op(dst);
        if self.is_long() && self.region.blocks[self.block_index].exit.table != 0 {
            // A target that names a case is near: only a jump out pays the test.
            self.b.set(LONG_WIDE);
            self.switch_cases();
            self.b.get(LONG_WIDE);
            self.near_target();
            self.b.set(local::EIP);
        } else {
            self.near_target();
            self.b.set(local::EIP);
            if !by_entry {
                self.switch_cases();
            }
        }
        self.exit_dynamic(exit::UNTRANSLATED);
        self.dead = true;
    }

    fn ret(&mut self, dst: &Operand) {
        if self.is_long() {
            return self.return_long(dst);
        }
        self.stack_access(4);
        self.b.get(local::ADDR);
        self.load_guest(LOAD, self.cfg.ram_base);
        self.b.set(local::EIP);
        let more = if dst.kind == IMM { dst.value as i32 } else { 0 };
        self.add_stack(4 + more);
        self.charge();
        let own = self.region.blocks[self.block_index].start;
        let mut row = self.returns.first(self.layout.edges.original.get(own));
        if self.cfg.hash && row >= 0 {
            self.return_to_call(0);
        }
        while row >= 0 {
            let (at, next) = self.returns.row(row);
            self.b.get(local::EIP).i32(at as u32 as i32).op(op::EQ);
            self.open_if(name::ANY, EMPTY);
            self.count(mechanism::RET_FORMED);
            self.jump_to(at);
            self.close();
            row = next;
        }
        self.return_out();
        self.dead = true;
    }

    /// Goes back to the call waiting on the return stack, where the address is its own; `popped`,
    /// what the stack pointer moves by on this way alone.
    pub fn return_to_call(&mut self, popped: i32) {
        self.at_state(call_stack::DEPTH).tee(local::T1);
        self.open_if(name::ANY, EMPTY);
        self.b.get(local::T1).i32(2).op(op::SHL);
        self.into_state(call_stack::STACK - 4);
        if self.is_long() {
            self.b.op(op::EXTEND_U);
            if self.cfg.code_block != 0 {
                self.code_address(0);
                self.b.op(op::OR_64);
            }
            self.b.get(local::T64B).op(op::EQ_64);
        } else {
            self.b.get(local::EIP).op(op::EQ);
        }
        self.open_if(name::ANY, EMPTY);
        if popped > 0 {
            self.add_stack(popped);
        }
        self.return_out();
        self.close();
        self.close();
    }

    fn call(&mut self, one: &Ins) {
        let dst = &one.ops[0];
        if dst.kind != REL {
            self.prepare(dst, THROUGH);
            self.read_op(dst);
            self.call_target();
        }
        if self.is_long() {
            self.code_address(one.next());
            self.push(8);
        } else {
            self.b.i32(one.next() as i32);
            self.push(4);
        }
        if one.stub {
            self.block_retired += 1;
        }
        if dst.kind != REL {
            self.leave_pushed_call();
        }
        if dst.kind == REL {
            if dst.value == one.next() && !one.narrow {
                return;
            }
            let way = self.way_at(dst.value as u64);
            if self.layout.edges.get(way) >= 0 {
                self.count(mechanism::CALL_FORMED);
                if self.stale_check {
                    self.stale_check = false;
                    self.emit_stale_exit(dst.value as u64);
                }
                return;
            }
        }
        let next = one.next() as u64;
        let back = self.way_at(next);
        let predicted = self.region.blocks[self.block_index].exit.predicted;
        if self.comes_back && self.layout.edges.get(back) >= 0 && !predicted {
            let direct = dst.kind == REL;
            self.call_and_return(next, direct.then_some(dst.value), (!direct).then_some(one.eip));
            return;
        }
        if dst.kind == REL {
            self.count(mechanism::CALL_LEFT);
            self.count_apart();
            self.exit_at(dst.value as u64, exit::UNTRANSLATED, 0);
        } else {
            self.go_to_predicted();
            if self.far_past_prediction() {
                self.leave_far_call();
            }
            self.sample(one.eip, None);
            self.count(mechanism::CALL_LEFT);
            self.count_apart();
            self.b.get(local::COUNT).set(local::EIP);
            self.exit_dynamic(exit::UNTRANSLATED);
        }
        self.dead = true;
    }

    pub fn add_stack(&mut self, delta: i32) {
        let esp = self.register(4);
        self.b.get(esp);
        self.number(delta, self.cfg.width.slot as u8);
        self.b.op(ops_of(self.cfg.width.slot as u8).add).set(esp);
    }

    /// A constant of an operand's size.
    pub fn number(&mut self, value: i32, size: u8) {
        if size == 8 { self.b.i64(value) } else { self.b.i32(value) };
    }

    /// Sets an operand of the record from the value pushed, of `size` bytes: long mode's is a
    /// quadword, a narrower value extended.
    pub fn set_operand(&mut self, to: u32, size: u8) {
        if self.is_long() && size < 8 {
            self.b.op(op::EXTEND_U);
        }
        self.b.set(to);
    }

    pub fn get_operand(&mut self, from: u32, size: u8) {
        self.b.get(from);
        if self.is_long() && size < 8 {
            self.b.op(op::WRAP);
        }
    }

    /// Keeps the value pushed that an instruction works on: in the record where its flags are read,
    /// else beside it, as a record before may be read still.
    pub fn keep_value(&mut self, live: bool, size: u8) {
        if live {
            self.set_operand(local::OP1, size);
        } else {
            self.b.set(held(size));
        }
    }

    pub fn get_value(&mut self, live: bool, size: u8) {
        if live {
            self.get_operand(local::OP1, size);
        } else {
            self.b.get(held(size));
        }
    }

    /// Pushes an operand's address in 64 bits, or in the 32 its prefix leaves of it.
    pub fn emit_whole_address(&mut self, operand: &Operand) {
        let mut pushed = false;
        for (r, scale) in [(operand.base, 1), (operand.index, operand.scale)] {
            if r < 0 {
                continue;
            }
            let whole = self.register(r);
            self.b.get(whole);
            if scale > 1 {
                self.b.i64(scale.trailing_zeros() as i32).op(op::SHL_64);
            }
            if pushed {
                self.b.op(op::ADD_64);
            }
            pushed = true;
        }
        let disp = self.whole_disp(operand);
        if disp != 0 || !pushed {
            self.b.long(disp);
            if pushed {
                self.b.op(op::ADD_64);
            }
        }
        if !operand.long() {
            self.b.long(0xffff_ffff).op(op::AND_64);
        }
        if operand.segmented() {
            let base = if operand.fs() { self.cfg.at().fs_base } else { self.cfg.at().gs_base };
            let offset = self.cfg.state + base;
            self.push_state().at(LOAD_I64, offset).op(op::ADD_64);
        }
    }

    /// A push of long mode's.
    fn push_long(&mut self, size: u8) {
        let value = if size == 8 { local::T64B } else { local::T2 };
        self.b.set(value);
        if self.loose {
            self.stack_low(size);
            self.loose_access(true);
        } else {
            let rsp = self.register(4);
            self.b.get(rsp).i64(size as i32).op(op::SUB_64);
            self.keep_whole();
            self.check_held(size, true, Held::Window);
            self.note_store(size);
        }
        self.b.get(local::ADDR).get(value);
        self.store_guest(store_of(size), self.cfg.ram_base);
        self.add_stack(-(size as i32));
    }

    /// Pushes an operand's address.
    pub fn emit_address(&mut self, operand: &Operand) {
        let mut pushed = false;
        if operand.base >= 0 {
            self.push_register(operand.base);
            pushed = true;
        }
        if operand.index >= 0 {
            self.push_register(operand.index);
            if operand.scale > 1 {
                self.b.i32(operand.scale.trailing_zeros() as i32).op(op::SHL);
            }
            if pushed {
                self.b.op(op::ADD);
            }
            pushed = true;
        }
        if operand.value != 0 || !pushed {
            self.b.i32(operand.value as i32);
            if pushed {
                self.b.op(op::ADD);
            }
        }
        if operand.short() {
            self.b.i32(0xffff).op(op::AND);
        }
        if operand.fs() {
            self.at_state(self.cfg.at().fs_base).op(op::ADD);
        } else if self.is_long() && operand.segmented() {
            self.at_state(self.cfg.at().gs_base).op(op::ADD);
        }
    }

    pub fn read_op(&mut self, operand: &Operand) {
        match operand.kind {
            REG => {
                let r = operand.reg;
                if operand.size == 1 && !operand.high && self.has_byte(r) {
                    let byte = self.byte_local(r);
                    self.b.get(byte);
                    return;
                }
                if operand.size == 8 {
                    let whole = self.register(r);
                    self.b.get(whole);
                    return;
                }
                self.push_register(r);
                if operand.size == 1 {
                    if operand.high {
                        self.b.i32(8).op(op::SHR_U);
                    }
                    self.b.i32(0xff).op(op::AND);
                } else if operand.size == 2 {
                    self.b.i32(0xffff).op(op::AND);
                }
            }
            IMM if operand.size == 8 => {
                self.b.long(operand.disp());
            }
            IMM => {
                self.b.i32(operand.value as i32);
            }
            _ => {
                let offset = self.access_address(operand);
                self.load_guest(load_of(operand.size), offset);
            }
        }
    }

    /// Readies a write: a store is looked at for code and its address pushed.
    pub fn begin_write(&mut self, operand: &Operand) -> u32 {
        if operand.kind != MEM {
            return 0;
        }
        self.note_store(operand.size);
        self.access_address(operand)
    }

    pub fn finish_write(&mut self, operand: &Operand, offset: u32, exact: bool) {
        if operand.kind == REG {
            self.write_reg(operand, exact);
        } else {
            self.store_guest(store_of(operand.size), offset);
        }
    }

    /// Stores the value pushed to a register: `exact` where it has no bits past the size.
    pub fn write_reg(&mut self, &Operand { reg, size, high, .. }: &Operand, exact: bool) {
        if self.is_long() {
            return self.write_long(reg, size, high, exact);
        }
        if size == 1 && !high && self.owing {
            if !exact {
                self.b.i32(0xff).op(op::AND);
            }
            let byte = self.byte_local(reg);
            self.b.set(byte);
            self.owed_bytes |= 1 << reg;
            self.held_bytes &= !(1 << reg);
            return;
        }
        if size == 4 {
            self.owed_bytes &= !(1 << reg);
            self.held_bytes &= !(1 << reg);
            let whole = self.register(reg);
            self.b.set(whole);
            return;
        }
        let whole = self.register(reg);
        if !high && self.widened_next(reg, size) {
            self.b.set(whole);
            return;
        }
        self.b.set(local::T0).get(whole);
        let kept = if size == 2 { 0xffff0000u32 } else if high { 0xffff00ff } else { 0xffffff00 };
        self.b.i32(kept as i32).op(op::AND).get(local::T0);
        if !exact {
            self.b.i32(if size == 2 { 0xffff } else { 0xff }).op(op::AND);
        }
        if size == 1 && high {
            self.b.i32(8).op(op::SHL);
        }
        self.b.op(op::OR).set(whole);
    }

    /// The same of a register of long mode: a doubleword clears the half above it, what is narrower
    /// is put in the quadword.
    fn write_long(&mut self, reg: i8, size: u8, high: bool, exact: bool) {
        let whole = self.register(reg);
        if size == 4 {
            self.b.op(op::EXTEND_U);
        }
        if size >= 4 {
            self.b.set(whole);
            return;
        }
        self.b.set(local::T0).get(whole);
        let kept = if size == 2 { !0xffff } else if high { !0xff00 } else { !0xff };
        self.b.i64(kept).op(op::AND_64).get(local::T0);
        if !exact {
            self.b.i32(if size == 2 { 0xffff } else { 0xff }).op(op::AND);
        }
        if size == 1 && high {
            self.b.i32(8).op(op::SHL);
        }
        self.b.op(op::EXTEND_U).op(op::OR_64).set(whole);
    }

    /// Whether the register's upper bits are written over, by a `movzx` or `movsx` of itself,
    /// before anything reads them.
    fn widened_next(&self, reg: i8, size: u8) -> bool {
        if self.cfg.precise {
            return false;
        }
        let block = &self.region.blocks[self.block_index];
        for one in self.region.code(block).iter().skip(self.at + 1).take(4) {
            let (to, from) = (&one.ops[0], &one.ops[1]);
            if matches!(one.op, MOVZX | MOVSX) && to.is_reg(4) && to.reg == reg
                && from.is_reg(size) && from.reg == reg && !from.high {
                return true;
            }
            let over = matches!(one.op, MOV | ADD | SUB | AND | OR | XOR | CMP | TEST | INC | DEC
                | NOT | NEG | SHL | SHR | SAR | LEA | MOVZX | MOVSX | IMUL);
            if !over || one.repeats() || names(one, reg) {
                return false;
            }
        }
        false
    }

    pub fn mask(&mut self, size: u8) {
        if size < 4 {
            self.b.i32(MASKS[width_code(size) as usize]).op(op::AND);
        }
    }

    /// Pushes the value on wasm's stack to the guest's.
    pub fn push(&mut self, size: u8) {
        if self.is_long() {
            return self.push_long(size);
        }
        self.b.set(local::T2);
        if let Some(run) = self.stack_run(true) {
            self.loose_access(true);
            self.b.get(run.base).get(local::T2);
            self.store_guest(store_of(size), self.cfg.ram_base + run.offset);
            if run.last {
                let esp = self.register(4);
                self.b.get(run.base).set(esp);
            }
            return;
        }
        let esp = self.register(4);
        self.b.get(esp).i32(size as i32).op(op::SUB).set(local::ADDR);
        if self.loose {
            self.loose_access(true);
        } else {
            self.check_access(size, true);
            self.note_store(size);
        }
        self.b.get(local::ADDR).get(local::T2);
        self.store_guest(store_of(size), self.cfg.ram_base);
        self.b.get(local::ADDR).set(esp);
    }

    /// The run of pushes or pops the current instruction is in, where it has three or more: the
    /// pointer is moved once for them all.
    fn stack_run(&mut self, push: bool) -> Option<RunAccess> {
        if !self.loose {
            return None;
        }
        let block = self.region.blocks[self.block_index];
        let held = self.stack_run.filter(|run| run.push == push && self.at > run.from
            && self.at < run.from + run.length);
        let run = match held {
            Some(run) => run,
            None => {
                let length = self.stack_run_length(&block, push);
                if length < 3 {
                    return None;
                }
                let base = if push {
                    if self.run_local < 0 {
                        self.run_local = self.new_local(crate::body::I32) as i32;
                    }
                    self.run_local as u32
                } else {
                    self.register(4)
                };
                let run = StackRun { push, from: self.at, length, base };
                self.stack_run = Some(run);
                if push {
                    let esp = self.register(4);
                    self.b.get(esp).i32(4 * length as i32).op(op::SUB).set(base);
                }
                run
            }
        };
        let j = self.at - run.from;
        let place = if push { run.length - 1 - j } else { j };
        Some(RunAccess { base: run.base, offset: 4 * place as u32, last: j == run.length - 1,
            moves: 4 * run.length as i32 })
    }

    fn stack_run_length(&self, block: &Block, push: bool) -> usize {
        let code = self.region.code(block);
        let mut j = self.at;
        while j < code.len() {
            let one = &code[j];
            if let (true, MemPlan::Window(which)) = (j > self.at, self.mem_plan) {
                if self.plans[which].has_checks(j) {
                    break;
                }
            }
            let operand = &one.ops[0];
            if push && one.op == CALL && operand.kind == REL {
                j += 1;
                break;
            }
            let plain = operand.is_reg(4) && operand.reg != 4
                || push && operand.kind == IMM && operand.size == 4;
            if one.op != if push { PUSH } else { POP } || !plain {
                break;
            }
            j += 1;
        }
        j - self.at
    }

    fn arithmetic(&mut self, one: &Ins, live: bool) {
        let (dst, src) = (&one.ops[0], &one.ops[1]);
        let size = one.size;
        let ops = ops_of(size);
        let from = if dst.kind == MEM { dst } else { src };
        if !live && matches!(one.op, ADD | SUB) {
            self.prepare(from, THROUGH);
            let offset = self.begin_write(dst);
            self.read_op(dst);
            self.read_op(src);
            self.b.op(if one.op == ADD { ops.add } else { ops.sub });
            self.mask(size);
            self.finish_write(dst, offset, false);
            return;
        }
        let with_carry = matches!(one.op, ADC | SBB);
        if with_carry {
            self.push_flag(CF);
            self.b.set(local::CIN);
        }
        self.prepare(from, THROUGH);
        self.read_op(dst);
        self.set_operand(local::OP1, size);
        self.read_op(src);
        self.set_operand(local::OP2, size);
        if one.op == CMP && self.owes_result && live {
            self.owe_result(size);
            return;
        }
        if one.op == XADD {
            let offset = self.begin_write(src);
            self.get_operand(local::OP1, size);
            self.finish_write(src, offset, false);
        }
        let offset = if one.op == CMP { 0 } else { self.begin_write(dst) };
        let opcode = if matches!(one.op, ADD | ADC | XADD) { ops.add } else { ops.sub };
        self.get_operand(local::OP1, size);
        self.get_operand(local::OP2, size);
        self.b.op(opcode);
        if with_carry {
            self.b.get(local::CIN);
            if size == 8 {
                self.b.op(op::EXTEND_U);
            }
            self.b.op(opcode);
        }
        self.mask(size);
        if live || one.op == CMP {
            self.record(match one.op {
                ADD | XADD => flags::ADD,
                ADC => flags::ADC,
                SBB => flags::SBB,
                _ => flags::SUB,
            }, size);
        }
        if one.op == CMP {
            self.b.drop();
            return;
        }
        self.finish_write(dst, offset, false);
    }

    fn logic(&mut self, one: &Ins, live: bool) {
        let (dst, src) = (&one.ops[0], &one.ops[1]);
        self.prepare(if dst.kind == MEM { dst } else { src }, THROUGH);
        let offset = if one.op == TEST { 0 } else { self.begin_write(dst) };
        self.read_op(dst);
        self.read_op(src);
        let ops = ops_of(one.size);
        self.b.op(match one.op {
            AND | TEST => ops.and,
            OR => ops.or,
            _ => ops.xor,
        });
        if live || one.op == TEST {
            self.record(flags::LOGIC, one.size);
        }
        if one.op == TEST {
            self.b.drop();
            return;
        }
        self.finish_write(dst, offset, false);
    }

    fn shift(&mut self, one: &Ins, live: bool) {
        let (dst, count) = (&one.ops[0], &one.ops[1]);
        let size = one.size;
        let bits = size as i32 * 8;
        let fixed = one.shift_count();
        // Long mode's doubleword register is written by a shift of nothing too, its upper half gone.
        let anyway = self.is_long() && size == 4 && dst.kind == REG;
        if fixed == 0 {
            if anyway {
                self.write_op(dst, dst, true);
            }
            return;
        }
        let ops = ops_of(size);
        let left = matches!(one.op, SHL | SAL);
        let arith = one.op == SAR;
        self.prepare(dst, PLAIN);
        if fixed < 0 && !live && dst.kind == REG {
            return self.shift_by_cl(one);
        }
        if fixed < 0 && live {
            self.materialise();
        }
        self.read_op(dst);
        if arith && size < 4 {
            self.b.op(if size == 1 { op::EXTEND8_S } else { op::EXTEND16_S });
        }
        self.keep_value(live, size);
        if fixed < 0 {
            self.read_op(count);
            self.b.i32(count_mask(size)).op(op::AND).set(local::COUNT).get(local::COUNT).i32(0).op(op::NE);
            self.open_if(name::ANY, EMPTY);
        } else {
            self.b.i32(fixed).set(local::COUNT);
        }
        let offset = self.begin_write(dst);
        self.get_value(live, size);
        self.b.get(local::COUNT);
        if size == 8 {
            self.b.op(op::EXTEND_U);
        }
        if left {
            self.b.op(ops.shl);
            if size < 4 {
                self.b.i32(0).i32(-1).get(local::COUNT).i32(bits).op(op::GE_U).op(op::SELECT)
                    .op(op::AND);
            }
        } else {
            self.b.op(if arith { ops.shr_s } else { ops.shr_u });
        }
        self.mask(size);
        if live {
            self.record(flags::SHIFT, size);
        }
        self.finish_write(dst, offset, false);
        if live {
            self.b.get(local::FLAGS).i32(!(CF | OF) as i32).op(op::AND).set(local::FLAGS);
            self.get_operand(local::OP1, size);
            if left && size == 8 {
                self.b.i64(64).get(local::COUNT).op(op::EXTEND_U).op(op::SUB_64);
            } else if left {
                self.b.i32(bits).get(local::COUNT).op(op::SUB);
            } else {
                self.b.get(local::COUNT).i32(1).op(op::SUB);
                if size == 8 {
                    self.b.op(op::EXTEND_U);
                }
            }
            self.b.op(if arith { ops.shr_s } else { ops.shr_u });
            if size == 8 {
                self.b.op(op::WRAP);
            }
            self.b.i32(1).op(op::AND);
            self.b.set(local::T1).get(local::T1);
            self.or_flag(CF);
            if left {
                self.top_bit(local::RES, size);
                self.b.get(local::T1).op(op::XOR);
                self.or_flag(OF);
            } else if !arith {
                self.top_bit(local::OP1, size);
                self.or_flag(OF);
            }
        }
        if fixed < 0 {
            if anyway {
                self.b.otherwise();
                let offset = self.begin_write(dst);
                self.get_value(live, size);
                self.finish_write(dst, offset, true);
            }
            self.close();
            if live {
                // Whether the shift happened is dynamic: the record is unknown here.
                self.pending = None;
            }
        }
    }

    /// A register's shift by `cl` with no flag to keep: one by zero is like any other, and wasm
    /// takes the count as x86 does, so there is no branch.
    fn shift_by_cl(&mut self, one: &Ins) {
        let (dst, count, size) = (&one.ops[0], one.ops[1].reg, one.size);
        let ops = ops_of(size);
        let arith = one.op == SAR;
        self.read_op(dst);
        if arith && size < 4 {
            self.b.op(if size == 1 { op::EXTEND8_S } else { op::EXTEND16_S });
        }
        // No bit past the count's own is looked at, so `cl` is not cut out of its register.
        if self.has_byte(count) {
            let byte = self.byte_local(count);
            self.b.get(byte);
        } else {
            self.push_register(count);
        }
        if size == 8 {
            self.b.op(op::EXTEND_U);
        }
        self.b.op(if matches!(one.op, SHL | SAL) { ops.shl } else if arith { ops.shr_s }
            else { ops.shr_u });
        self.mask(size);
        self.finish_write(dst, 0, false);
    }

    pub fn top_bit(&mut self, value: u32, size: u8) {
        if size == 8 {
            self.b.get(value).i64(0).op(op::LT_S_64);
            return;
        }
        self.get_operand(value, size);
        self.b.i32(SIGN_BITS[width_code(size) as usize]).op(op::AND).i32(0).op(op::NE);
    }

    fn read_signed(&mut self, operand: &Operand, size: u8) {
        self.read_op(operand);
        if size == 2 {
            self.b.op(op::EXTEND16_S);
        }
    }

    fn imul(&mut self, one: &Ins, live: bool) {
        let size = one.size;
        let dst = &one.ops[0];
        let a = if one.n == 3 { &one.ops[1] } else { dst };
        let c = &one.ops[one.n as usize - 1];
        self.prepare(if a.kind == MEM { a } else { c }, PLAIN);
        if size == 8 {
            return self.product_low(dst, a, c, live);
        }
        if !live {
            self.read_op(a);
            self.read_op(c);
            self.b.op(op::MUL).set(local::T1).get(local::T1);
            self.mask(size);
            self.finish_write(dst, 0, false);
            return;
        }
        self.read_signed(a, size);
        self.b.op(op::EXTEND_S);
        self.read_signed(c, size);
        self.b.op(op::EXTEND_S).op(op::MUL_64).set(local::T64);
        self.b.get(local::T64).op(op::WRAP);
        self.mask(size);
        self.finish_write(dst, 0, false);
        self.eager_write(CF | OF);
        let rest = 64 - size as i32 * 8;
        self.b.get(local::T64).i64(rest).op(op::SHL_64).i64(rest).op(op::SHR_S_64)
            .get(local::T64).op(op::NE_64);
        self.b.set(local::T1).get(local::T1);
        self.or_flag(CF);
        self.b.get(local::T1);
        self.or_flag(OF);
    }

    /// Ends the record for flags written to the word, those in `mask` cleared there.
    pub fn eager_write(&mut self, mask: u32) {
        let undefined = if self.cfg.precise { 0 } else { self.current().u as u32 };
        let left = ARITH_FLAGS & !mask & !undefined;
        if left & self.flags_after == 0 {
            self.b.i32(0).set(local::KIND);
            self.pending = Some(flags::Record::EAGER);
        } else {
            self.materialise();
        }
        self.b.get(local::FLAGS).i32(!mask as i32).op(op::AND).set(local::FLAGS);
    }

    /// A switch's cases the region holds, each by the table's own entry, read untested: whether
    /// they went so.
    fn cases_by_entry(&mut self) -> bool {
        let table = self.region.blocks[self.block_index].exit.table;
        if table == 0 || self.cfg.check_reads {
            return false;
        }
        let held = self.region.tables[table - 1];
        if !self.fixed_open(held.address as u64 + 4 * held.count as u64) {
            return false;
        }
        let region = self.region;
        let entries = region.entries(table);
        let edges = self.layout.edges;
        let here = |entry: u32| edges.get(entry as u64) >= 0;
        let arms = entries.iter().filter(|&&entry| here(entry)).count();
        if arms == 0 {
            return false;
        }
        self.charge();
        self.open(name::SWITCH_OUT, EMPTY);
        for k in (0..arms).rev() {
            self.open(name::ENTRY + k as u32, EMPTY);
        }
        let mut depths = self.arena.room(entries.len());
        let mut arm = 0;
        for (i, &entry) in entries.iter().enumerate() {
            depths[i] = self.depth_of(if here(entry) { arm += 1; name::ENTRY + arm - 1 }
                else { name::SWITCH_OUT }) as i32;
        }
        let index = self.register(held.index as i8);
        let out = self.depth_of(name::SWITCH_OUT);
        self.b.get(index).br_table(depths.items(), out as i32);
        for (i, &entry) in entries.iter().enumerate() {
            if !here(entry) {
                continue;
            }
            self.close();
            self.b.i32(held.address.wrapping_add(4 * i as u32) as i32);
            self.load_guest(LOAD, self.cfg.ram_base);
            self.b.i32(entry as i32).op(op::EQ);
            self.open_if(name::ANY, EMPTY);
            self.jump_to(entry as u64);
            self.close();
            let out = self.depth_of(name::SWITCH_OUT);
            self.b.br(out);
        }
        self.close();
        true
    }

    /// Pushes the register a switch's table is indexed by, its low half: it only picks the case
    /// the target is compared with.
    fn push_switch_index(&mut self, table: u8) {
        let index = self.register(self.region.tables[table - 1].index as i8);
        self.b.get(index);
        self.narrow();
    }

    /// Keeps a switch's index before the instruction that reads its table, which may write the
    /// index's register over.
    pub fn keep_switch_index(&mut self, one: &Ins) {
        let table = self.region.blocks[self.block_index].exit.table;
        if table != 0 && self.region.tables[table - 1].before == one.eip.wrapping_add(1) {
            self.push_switch_index(table);
            let kept = self.lazy(lazy::SWITCH_INDEX);
            self.b.set(kept);
        }
    }

    /// The same once the target is read: the index picks the case it is compared with.
    fn switch_cases(&mut self) {
        let table = self.region.blocks[self.block_index].exit.table;
        if table == 0 {
            return;
        }
        let region = self.region;
        let entries = region.entries(table);
        let mut cases = self.arena.list(entries.len());
        for &entry in entries {
            if self.layout.edges.get(entry as u64) >= 0 && !cases.items().contains(&entry) {
                cases.push(entry);
            }
        }
        if cases.n == 0 {
            return;
        }
        self.charge();
        self.open(name::SWITCH_OUT, EMPTY);
        for k in (0..cases.n).rev() {
            self.open(name::ENTRY + k as u32, EMPTY);
        }
        let mut depths = self.arena.room(entries.len());
        for (i, &entry) in entries.iter().enumerate() {
            let own = cases.items().iter().position(|&case| case == entry);
            depths[i] = self.depth_of(own.map_or(name::SWITCH_OUT, |k| name::ENTRY + k as u32)) as i32;
        }
        if region.tables[table - 1].before == 0 {
            self.push_switch_index(table);
        } else {
            let kept = self.lazy(lazy::SWITCH_INDEX);
            self.b.get(kept);
        }
        let out = self.depth_of(name::SWITCH_OUT);
        self.b.br_table(depths.items(), out as i32);
        for k in 0..cases.n {
            self.close();
            if self.is_long() {
                self.b.get(LONG_WIDE);
                self.code_address(cases[k]);
                self.b.op(op::EQ_64);
            } else {
                self.b.get(local::EIP).i32(cases[k] as i32).op(op::EQ);
            }
            self.open_if(name::ANY, EMPTY);
            self.jump_to(cases[k] as u64);
            self.close();
            let out = self.depth_of(name::SWITCH_OUT);
            self.b.br(out);
        }
        self.close();
    }

    pub fn exit_dynamic(&mut self, kind: u32) {
        self.charge();
        self.exit_with_kind(kind, 0, ARITH_FLAGS, Pushed::Nothing);
    }
}

/// Whether an instruction names a register, in an operand or an address.
fn names(one: &Ins, reg: i8) -> bool {
    one.ops[..one.n as usize].iter().any(|operand| match operand.kind {
        REG => operand.reg == reg,
        MEM => one.op != LEA || operand.base == reg || operand.index == reg,
        IMM => false,
        _ => true,
    })
}
