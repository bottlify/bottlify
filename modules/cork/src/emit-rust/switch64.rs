/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! switch64 - the switches of long mode (`region-switch64.js`): through a table of quadwords, or of
//! doublewords from a base - the image's (MSVC) or the table's own (GCC, Clang). What is read is
//! checked where the region runs: a table read wrong sends the jump out of it, never astray.

use super::*;

/// How far from the jump a case may lie where the table's base is what a register happened to hold:
/// past any function.
const CASE_REACH: i64 = 1 << 20;

/// Whether an instruction writes a register other than `reg` and nothing else.
fn leaves(one: &Ins, reg: i8) -> bool {
    plain(one) && one.ops[0].reg != reg
}

/// Whether a compare's operand is the one a switch's index was made of.
fn same(tested: &Operand, compared: &Operand) -> bool {
    match (tested.kind, compared.kind) {
        (REG, REG) => tested.reg == compared.reg && compared.size >= 4,
        (MEM, MEM) => {
            let of = |one: &Operand| (one.size, one.base, one.index, one.scale, one.disp(),
                one.segment());
            of(tested) == of(compared) && !tested.rip() && !compared.rip()
        }
        _ => false,
    }
}

impl Former {
    pub(super) fn switch_table_long(&mut self, index: usize) -> bool {
        let block = self.blocks[index];
        let last = block.count - 1;
        let jump = self.one(block.first + last);
        let operand = jump.ops[0];
        if operand.kind != MEM {
            return self.relative_table(&block, &jump);
        }
        let Ok(address) = u32::try_from(operand.disp()) else { return false };
        if operand.size != 8 || operand.base >= 0 || operand.index < 0 || operand.scale != 8
            || operand.rip() || !operand.long() || operand.segmented() {
            return false;
        }
        let Some(count) = self.count_of(&block, operand.index, last) else { return false };
        if !self.has_room(count, jump.eip) {
            return false;
        }
        let first = self.table_entries.n;
        for k in 0..count {
            let at = address.wrapping_add(8 * k);
            if self.dword(at.wrapping_add(4)) != 0 {
                self.table_entries.n = first;
                return false;
            }
            let entry = self.dword(at);
            self.table_entries.push(entry);
        }
        self.tables.push(Table { index: operand.index as u8, address, first: first as u32, count,
            wide: true, before: 0 });
        true
    }

    /// How many entries a table read at `up_to` may have by its index: by a mask in the block, or
    /// by a compare on the way into it.
    fn count_of(&self, block: &Forming, index: i8, up_to: u32) -> Option<u32> {
        if let Some(mask) = self.masked(block, index, up_to).filter(|&mask| mask < SWITCH_ENTRIES) {
            return Some(mask + 1);
        }
        let tested = self.tested(block, index, up_to)?;
        self.bound_of(block, &tested, same)
    }

    /// What the bound's compare is of: the register or the memory the index was widened or loaded
    /// from in the block, or the index itself; none where something else writes what it is made of.
    fn tested(&self, block: &Forming, index: i8, up_to: u32) -> Option<Operand> {
        for at in 0..up_to {
            let one = self.one(block.first + at);
            let [into, from, _] = one.ops;
            if matches!(one.op, MOVSXD | MOV) && into.kind == REG && into.reg == index
                && from.size == 4 && (from.kind == REG || from.kind == MEM && !from.rip()) {
                let (first, second) = if from.kind == REG { (from.reg, -1) }
                    else { (from.base, from.index) };
                return (self.preserves(block, at + 1..up_to, index, -1)
                    && self.preserves(block, 0..at, first, second)).then_some(from);
            }
        }
        self.preserves(block, 0..up_to, index, -1)
            .then_some(Operand { kind: REG, size: 8, reg: index, ..NONE })
    }

    /// The one address `base` is made from rip in the region, none or more than one aside.
    fn unique_base(&self, base: i8) -> Option<i64> {
        let mut found = None;
        for block in self.blocks.items() {
            for k in block.first..block.first + block.count {
                let one = self.one(k);
                if one.op != LEA || !one.ops[0].is_reg(8) || one.ops[0].reg != base
                    || !one.ops[1].rip() {
                    continue;
                }
                let next = one.ops[1].disp();
                if found.is_some_and(|value| value != next) {
                    return None;
                }
                found = Some(next);
            }
        }
        found
    }

    /// What the program's register held as the region was formed first, noted as asked for.
    fn base_of(&mut self, reg: i8) -> Option<i64> {
        let told = self.asked.bases;
        let &[reg, value] = told.items().iter().find(|base| base[0] == reg as u32)?;
        if !self.based.items().iter().any(|base| base[0] == reg) {
            self.based.push([reg, value]);
        }
        Some(value as i64)
    }

    /// `jmp r` after `r = [b + i*4 + d]`, sign-extended or not, and `add r, b`, where b is made by
    /// a `lea b, [rip + x]` of the block or was set before it.
    fn relative_table(&mut self, block: &Forming, jump: &Ins) -> bool {
        let target = jump.ops[0];
        let last = block.count - 1;
        if !target.is_reg(8) || last < 2 {
            return false;
        }
        let r = target.reg;
        let one = |f: &Former, at: u32| f.one(block.first + at);
        let add = one(self, last - 1);
        if add.op != ADD || !add.ops[0].is_reg(8) || add.ops[0].reg != r || !add.ops[1].is_reg(8) {
            return false;
        }
        let base = add.ops[1].reg;
        // The load, past what writes neither.
        let Some(at) = (0..last - 1).rev().find(|&at| {
            let one = one(self, at);
            !leaves(&one, r) || one.ops[0].reg == base
        }) else { return false };
        let load = one(self, at);
        let [into, from, _] = load.ops;
        if !matches!(load.op, MOVSXD | MOV) || into.kind != REG || into.reg != r
            || from.kind != MEM || from.size != 4 || from.base != base || from.scale != 4
            || from.index < 0 || !from.long() || from.segmented() {
            return false;
        }
        let made = (0..at).rev().map(|at| one(self, at))
            .find(|one| one.ops[0].kind == REG && one.ops[0].reg == base);
        let mut guessed = false;
        let value = match made {
            Some(made) if made.op == LEA && made.ops[1].rip() && made.ops[0].size == 8 => {
                Some(made.ops[1].disp())
            }
            Some(_) => return false,
            // Set before the block, as Clang takes it out of an interpreter's loop: the one of the
            // region's, or what the register holds, which is a guess.
            None => self.unique_base(base).or_else(|| {
                guessed = true;
                self.base_of(base)
            }),
        };
        const END: i64 = 1 << 32;
        let Some(value) = value.filter(|value| (0..END).contains(value)) else { return false };
        // The index stays as the load took it up to the jump, or is the load's own register.
        let index = from.index;
        if !self.preserves(block, at + 1..last - 1, base, r)
            || !self.preserves(block, at + 1..last - 1, index, -1) {
            return false;
        }
        let Some(count) = self.count_of(block, index, at) else { return false };
        let address = value + from.disp();
        let end = address + 4 * count as i64;
        if address < 0 || end > END || !self.has_room(count, jump.eip) {
            return false;
        }
        let first = self.table_entries.n;
        for k in 0..count {
            let entry = self.dword(address as u32 + 4 * k);
            let landing = value + if load.op == MOVSXD { entry as i32 as i64 } else { entry as i64 };
            // No case is the base itself or lies in the table: zeros and small numbers there are
            // another's data.
            let astray = guessed && (entry == 0 || (landing - jump.eip as i64).abs() > CASE_REACH
                || (address..end).contains(&landing));
            if !(0..END).contains(&landing) || astray {
                self.table_entries.n = first;
                return false;
            }
            self.table_entries.push(landing as u32);
        }
        self.tables.push(Table { index: index as u8, address: address as u32, first: first as u32,
            count, wide: false, before: if r == index { load.eip + 1 } else { 0 } });
        true
    }
}
