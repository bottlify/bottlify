/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */


//! shape - what a region is, formed here (`form.rs`) or told by JavaScript (`told.rs`): its
//! blocks, their ways out, its switches' tables.

use crate::arena::{Vek, T};
use crate::decode::{Called, Ins};

/// Past this a block's start names a copy of it: the copy's number times this, and the address.
pub const SITE: u64 = 1 << 48;

pub fn guest_of(key: u64) -> u32 {
    key as u32
}

#[derive(Clone, Copy, PartialEq)]
pub enum Kind {
    None,
    Fallthrough,
    Jcc,
    Jump,
    Call,
    Indirect,
    Ret,
    Hlt,
    /// Where forming stopped: the code goes on past it.
    Cut,
    /// To the host, by a write to its port, which comes back past it.
    Trap,
    /// A `loop` or `jecxz`; an instruction the processor faults on; bytes that are none.
    Loop,
    Fault,
    Refused,
}

/// A block's way out: its targets lie in the region's list, its switch's table by its number.
#[derive(Clone, Copy)]
pub struct Exit {
    pub kind: Kind,
    /// Its last instruction is a call through a register or memory.
    pub calls: bool,
    /// Its targets are callees the run was seen to go to.
    pub predicted: bool,
    /// Sampled enough: noted no more.
    pub quiet: bool,
    /// By a target's place, those left as cold code.
    pub cold: u8,
    /// Why its callees are not in the region (`form::apart`), 0 where nothing said.
    pub apart: u8,
    pub table: u8,
    pub count: u16,
    pub first: u32,
    pub next: u64,
}

impl Exit {
    pub const NONE: Self = Exit { kind: Kind::None, calls: false, predicted: false, quiet: false,
        cold: 0, apart: 0, table: 0, count: 0, first: 0, next: 0 };
}

#[derive(Clone, Copy)]
pub struct Block {
    pub start: u64,
    pub end: u64,
    /// Its instructions in the region's.
    pub first: u32,
    pub count: u32,
    pub exit: Exit,
}

/// A switch's jump table: the register it goes by, where it lies and what it holds.
#[derive(Clone, Copy)]
pub struct Table {
    pub index: u8,
    pub address: u32,
    pub first: u32,
    pub count: u32,
    /// Its entries are quadwords; and where the index is read, one more, where the register is
    /// written over before the jump, else 0.
    pub wide: bool,
    pub before: u32,
}

impl Table {
    pub fn bytes(&self) -> u32 {
        self.count * if self.wide { 8 } else { 4 }
    }
}

#[derive(Clone, Copy)]
pub struct Region {
    pub entry: u32,
    /// Its code is long mode's.
    pub long: bool,
    pub blocks: T<Block>,
    pub ins: Vek<Ins>,
    pub targets: Vek<u64>,
    /// Its calls formed as something else.
    pub called: T<Called>,
    pub tables: Vek<Table>,
    pub table_entries: Vek<u32>,
    pub bytes: usize,
    pub full: bool,
    /// The two lanes of its bytes' hash.
    pub hash: [u32; 2],
    /// Its own pages, all it was formed over, those it was granted: a count, then the pages.
    pub pages: Vek<u32>,
    pub reads: Vek<u32>,
    pub granted: Vek<u32>,
    /// The spans of bytes read: a start, a length.
    pub sources: Vek<[u32; 2]>,
    /// Those bytes, one span after another.
    pub source_bytes: T<u8>,
}

impl Region {
    /// How long the slot of an import is.
    pub fn slot_bytes(&self) -> u32 {
        if self.long { 8 } else { 4 }
    }

    pub fn targets(&self, block: &Block) -> &[u64] {
        &self.targets.t.items()[block.exit.first as usize..][..block.exit.count as usize]
    }

    /// The addresses a switch's table holds, by the table's number.
    pub fn entries(&self, table: u8) -> &[u32] {
        let table = &self.tables[table - 1];
        &self.table_entries.t.items()[table.first as usize..][..table.count as usize]
    }

    pub fn code(&self, block: &Block) -> &[Ins] {
        &self.ins.t.items()[block.first as usize..][..block.count as usize]
    }

    /// The addresses of the callee a block's call has in the region.
    pub fn callees(&self, block: &Block) -> &[u64] {
        if block.exit.kind == Kind::Call || block.exit.predicted { self.targets(block) } else { &[] }
    }

    /// The ways on from a block without leaving its function.
    pub fn each_way(&self, block: &Block, mut to: impl FnMut(u64)) {
        match block.exit.kind {
            Kind::Fallthrough | Kind::Jcc | Kind::Jump | Kind::Loop => self.targets(block).iter()
                .for_each(|&target| to(target)),
            Kind::Indirect if block.exit.table > 0 => self.targets(block).iter()
                .for_each(|&target| to(target)),
            Kind::Call | Kind::Trap => to(block.exit.next),
            Kind::Indirect if block.exit.calls => to(block.exit.next),
            _ => {}
        }
    }
}
