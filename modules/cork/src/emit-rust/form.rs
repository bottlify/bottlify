/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! form - the blocks a region is made of (`region.js`): the walk from its entry, the callees
//! taken in with it, a callee's copies for the loops that call it, and what the runtime keeps of
//! it - its hash, its pages, the bytes it was read from.

use crate::arena::{Arena, Vek, T};
use crate::decode::{decode, Decoded, Ins, IMM, MEM, REG, REL};
use crate::edges::Index;
use crate::tables::*;
use crate::Why;

/// Past this a block's start names a copy of it: the copy's number times this, and the address.
pub const SITE: u64 = 1 << 48;
const SITES: u64 = 31;
const SITE_BLOCKS: i32 = 24;

const REGION_BLOCKS: usize = 128;
const REGION_BYTES: usize = 8192;
const LEAF_BLOCKS: usize = 16;
const LEAF_BYTES: usize = 512;
const COLD_REACH: i64 = 4096;
const BLOCK_LIMIT: usize = REGION_BLOCKS + 32 * LEAF_BLOCKS;
const INSTRUCTION_LIMIT: usize = REGION_BYTES + 32 * LEAF_BYTES;
const SWITCH_ENTRIES: u32 = 1024;
/// The targets exits may name: two each, and those of the switches.
const TARGETS: usize = 8 * BLOCK_LIMIT + 8 * SWITCH_ENTRIES as usize;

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
    /// A write to a port, which may be the host's call.
    Trap,
    /// Where forming stopped: the code goes on past it.
    Cut,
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
    pub table: u8,
    pub count: u16,
    pub first: u32,
    pub next: u64,
}

impl Exit {
    pub const NONE: Self = Exit { kind: Kind::None, calls: false, predicted: false, quiet: false,
        cold: 0, table: 0, count: 0, first: 0, next: 0 };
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
}

#[derive(Clone, Copy)]
pub struct Region {
    pub entry: u32,
    pub blocks: T<Block>,
    pub ins: Vek<Ins>,
    pub targets: Vek<u64>,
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
    fn each_way(&self, block: &Block, mut to: impl FnMut(u64)) {
        match block.exit.kind {
            Kind::Fallthrough | Kind::Jcc | Kind::Jump => self.targets(block).iter()
                .for_each(|&target| to(target)),
            Kind::Indirect if block.exit.table > 0 => self.targets(block).iter()
                .for_each(|&target| to(target)),
            Kind::Call | Kind::Trap => to(block.exit.next),
            Kind::Indirect if block.exit.calls => to(block.exit.next),
            _ => {}
        }
    }
}

fn add_page(pages: &mut Vek<u32>, page: u32) {
    if !pages.items().iter().rev().any(|&held| held == page) {
        pages.push(page);
    }
}

/// An exit looked at: the next of its queue, the depth of its function, its next target's
/// number, and whether it is a call's callees.
#[derive(Clone, Copy)]
struct Pending {
    exit: u32,
    next: i32,
    level: u32,
    target: u32,
    callees: bool,
}

/// A block being formed: its exit among the exits, since a split hands it on.
#[derive(Clone, Copy)]
struct Forming {
    start: u32,
    end: u32,
    first: u32,
    count: u32,
    exit: u32,
}

#[derive(Clone, Copy)]
struct Start {
    address: u32,
    link: u16,
    block: u16,
    promised: bool,
}

const BUCKETS: usize = 1024;

struct Former {
    code: T<u8>,
    at: u32,
    ins: Vek<Ins>,
    blocks: Vek<Forming>,
    exits: Vek<Exit>,
    targets: Vek<u64>,
    tables: Vek<Table>,
    table_entries: Vek<u32>,
    pending: Vek<Pending>,
    heads: [i32; 3],
    tails: [i32; 3],
    /// The blocks by address.
    sorted: Vek<u16>,
    starts: Vek<Start>,
    buckets: T<u16>,
    spans: Vek<[u32; 2]>,
    reads: Vek<u32>,
    granted: Vek<u32>,
    last_page: u32,
    seen: Vek<u32>,
    work: Vek<u32>,
    why: (Why, u32),
    depth: u32,
    calling: bool,
    candidate: u32,
}

impl Former {
    /// The region is the other emitter's: the first reason stands.
    fn nope(&mut self, why: Why, detail: u32) {
        if self.why.0 == Why::Emitted {
            self.why = (why, detail);
        }
    }

    fn source(&self, address: u32) -> u8 {
        // Bytes past the code read as `hlt`, so a region never runs off into them.
        let offset = address.wrapping_sub(self.at) as usize;
        if offset < self.code.len() { self.code[offset] } else { 0xf4 }
    }

    fn read(&mut self, address: u32) -> u8 {
        let page = address >> 12;
        if page != self.last_page {
            self.last_page = page;
            add_page(&mut self.reads, page);
        }
        let n = self.spans.n;
        let into = if n == 0 { u32::MAX } else { address.wrapping_sub(self.spans[n - 1][0]) };
        if n > 0 && address >= self.spans[n - 1][0] && into <= self.spans[n - 1][1] {
            if into == self.spans[n - 1][1] {
                self.spans[n - 1][1] += 1;
            }
        } else {
            if n == self.spans.t.len() {
                merge(&mut self.spans);
            }
            self.spans.push([address, 1]);
        }
        self.source(address)
    }

    fn decode(&mut self, eip: u32) -> Decoded {
        decode(&mut |address| self.read(address), eip)
    }

    fn translatable(&mut self, address: u32) {
        add_page(&mut self.granted, address >> 12);
    }

    fn bucket(address: u32) -> usize {
        (address.wrapping_mul(0x9e3779b1) >> 12) as usize % BUCKETS
    }

    /// The row of a start, or 0.
    fn find(&self, address: u32) -> usize {
        let mut at = self.buckets[Self::bucket(address)] as usize;
        while at != 0 && self.starts[at].address != address {
            at = self.starts[at].link as usize;
        }
        at
    }

    fn row(&mut self, address: u32) -> usize {
        let found = self.find(address);
        if found != 0 {
            return found;
        }
        let bucket = Self::bucket(address);
        let link = self.buckets[bucket];
        let at = self.starts.push(Start { address, link, block: 0, promised: false });
        self.buckets[bucket] = at as u16;
        at
    }

    fn place(&self, at: u32) -> usize {
        self.sorted.items().partition_point(|&block| self.blocks[block as usize].start < at)
    }

    fn new_exit(&mut self) -> u32 {
        let first = self.targets.n as u32;
        self.targets.push(0);
        self.targets.push(0);
        self.exits.push(Exit { kind: Kind::None, first, ..Exit::NONE })
            as u32
    }

    fn set_exit(&mut self, exit: u32, kind: Kind, next: u32, targets: &[u32]) {
        let one = &mut self.exits[exit];
        *one = Exit { kind, calls: false, count: targets.len() as u16, next: next as u64, ..*one };
        let first = one.first as usize;
        for (k, &target) in targets.iter().enumerate() {
            self.targets[first + k] = target as u64;
        }
    }

    /// The way out an instruction is, told to `exit`; false where it is none.
    fn exit_of(&mut self, one: &Ins, exit: u32) -> bool {
        let next = one.next();
        let rel = one.n > 0 && one.ops[0].kind == REL;
        let target = one.ops[0].value;
        match one.op {
            HLT => self.set_exit(exit, Kind::Hlt, next, &[]),
            OUT => self.set_exit(exit, Kind::Trap, next, &[]),
            JMP if rel => self.set_exit(exit, Kind::Jump, next, &[target]),
            JMP => self.set_exit(exit, Kind::Indirect, next, &[]),
            CALL if rel && target == next && !one.narrow => return false,
            CALL if rel => self.set_exit(exit, Kind::Call, next, &[target]),
            CALL => {
                self.set_exit(exit, Kind::Indirect, next, &[]);
                self.exits[exit].calls = true;
            }
            RET => self.set_exit(exit, Kind::Ret, next, &[]),
            JCC => self.set_exit(exit, Kind::Jcc, next, &[target, next]),
            _ => return false,
        }
        true
    }

    fn follow(&mut self, exit: u32, callees: bool) {
        let level = self.depth + callees as u32;
        let queue = level.min(2) as usize;
        let row = self.pending.push(Pending { exit, next: -1, level, target: 0, callees }) as i32;
        if self.tails[queue] >= 0 {
            self.pending[self.tails[queue]].next = row;
        } else {
            self.heads[queue] = row;
        }
        self.tails[queue] = row;
    }

    /// The next address to form a block at, or none.
    fn next(&mut self) -> bool {
        for queue in 0..3 {
            let at = self.heads[queue];
            if at < 0 {
                continue;
            }
            let Pending { exit, next, level, target, callees } = self.pending[at];
            let exit = self.exits[exit];
            self.depth = level;
            self.calling = callees;
            let table = exit.table > 0;
            let resume = !callees && !table
                && matches!(exit.kind, Kind::Ret | Kind::Indirect | Kind::Call | Kind::Hlt);
            let count = exit.count as u32;
            self.candidate = if resume { exit.next }
                else { self.targets[exit.first + if callees || table { target }
                    else { count - target - 1 }] } as u32;
            if resume || target + 1 == count {
                self.heads[queue] = next;
                if next < 0 {
                    self.tails[queue] = -1;
                }
            } else {
                self.pending[at].target += 1;
            }
            return true;
        }
        false
    }

    /// Whether the function at `target` is small enough to form with its caller: its blocks'
    /// starts are then in `seen`.
    fn is_leaf(&mut self, target: u32, calls: bool) -> bool {
        self.seen.n = 0;
        self.work.n = 0;
        self.work.push(target);
        let mut bytes = 0;
        let exit = 0;
        while self.work.n > 0 {
            self.work.n -= 1;
            let start = self.work[self.work.n];
            if self.seen.items().contains(&start) {
                continue;
            }
            if self.seen.n >= LEAF_BLOCKS {
                return false;
            }
            self.translatable(start);
            self.seen.push(start);
            let mut eip = start;
            loop {
                let one = match self.decode(eip) {
                    Decoded::One(one) => one,
                    Decoded::Refused => {
                        return false;
                    }
                };
                if one.lock && one.op >= MINE {
                    self.nope(Why::Operation, one.op as u32);
                }
                bytes += one.length as usize;
                if bytes > LEAF_BYTES {
                    return false;
                }
                eip = one.next();
                if one.op == LOOP || one.faults != 0 && one.faults != 4 && one.op != HLT {
                    if one.op != LOOP {
                        return false;
                    }
                    self.work.push(one.ops[0].value);
                    self.work.push(eip);
                    break;
                }
                if !self.exit_of(&one, exit) {
                    continue;
                }
                let way = self.exits[exit];
                match way.kind {
                    Kind::Jump | Kind::Jcc => {
                        for k in 0..way.count as u32 {
                            let to = self.targets[way.first + k] as u32;
                            if way.kind == Kind::Jcc
                                && (to as i64 - one.eip as i64).abs() > COLD_REACH {
                                self.nope(Why::Forming, one.eip);
                            }
                            self.work.push(to);
                        }
                        break;
                    }
                    Kind::Ret => break,
                    Kind::Indirect if !way.calls => break,
                    Kind::Call | Kind::Indirect => {
                        if calls && self.seen.n < LEAF_BLOCKS {
                            if !self.seen.items().contains(&eip) {
                                self.seen.push(eip);
                            }
                            continue;
                        }
                        return false;
                    }
                    _ => return false,
                }
            }
        }
        true
    }

    /// A call's target: a runtime helper or an import's stub is formed otherwise than the slice
    /// has it.
    fn look_at_callee(&mut self, call: &Ins) {
        let operand = &call.ops[0];
        if operand.kind == MEM && operand.base < 0 && operand.index < 0 {
            self.nope(Why::Forming, call.eip);
        }
        if operand.kind != REL {
            return;
        }
        let target = operand.value;
        self.translatable(target);
        let mut head = [0; 16];
        for (at, byte) in head.iter_mut().enumerate() {
            *byte = self.read(target.wrapping_add(at as u32));
        }
        for look in &LOOKS {
            let (mut fnv, mut position) = (0x811c9dc5u32, 0x050c5d1fu32);
            let mut masks = look.masks.iter().peekable();
            for at in 0..look.length {
                let mut byte = head[at as usize];
                if masks.peek() == Some(&&at) {
                    byte = 0;
                    masks.next();
                }
                fnv = (fnv ^ byte as u32).wrapping_mul(0x01000193);
                position = (position ^ (byte ^ at) as u32).wrapping_mul(0x01000193);
            }
            if look.keys.contains(&((position ^ fnv >> 16) & 0x3fffffff)) {
                self.nope(Why::Helper, call.eip);
            }
        }
        if let Decoded::One(jump) = self.decode(target) {
            if jump.op == JMP && jump.ops[0].kind == MEM && jump.ops[0].base < 0
                && jump.ops[0].index < 0 {
                self.nope(Why::Forming, call.eip);
            }
        }
        if !call.narrow {
            self.decode(target);
        }
    }

    fn add_block(&mut self, start: u32) -> usize {
        let exit = self.new_exit();
        let at = self.place(start);
        let index = self.blocks.push(Forming { start, end: start, first: self.ins.n as u32,
            count: 0, exit });
        let row = self.row(start);
        self.starts[row].block = index as u16 + 1;
        let n = self.sorted.n;
        self.sorted.push(0);
        self.sorted.t.items_mut().copy_within(at..n, at + 1);
        self.sorted[at] = index as u16;
        index
    }

    /// Cuts a block in two at an instruction's start; false where none starts there.
    fn split(&mut self, index: usize, at: u32) -> bool {
        let block = self.blocks[index];
        let before = (0..block.count).find(|&k| self.ins[block.first + k].eip == at).unwrap_or(0);
        if before == 0 {
            return false;
        }
        let tail = self.add_block(at);
        let fresh = self.blocks[tail].exit;
        self.blocks[tail] = Forming { start: at, first: block.first + before,
            count: block.count - before, ..block };
        self.set_exit(fresh, Kind::Fallthrough, at, &[at]);
        self.blocks[index] = Forming { end: at, count: before, exit: fresh, ..block };
        true
    }

    /// The table an indirect jump goes by, where a mask before it bounds its index.
    fn switch_table(&mut self, index: usize) -> bool {
        let block = self.blocks[index];
        let code = self.ins.t.part(block.first as usize, block.count as usize);
        let jump = &code[code.len() - 1];
        let operand = jump.ops[0];
        if operand.size != 4 || operand.base >= 0 || operand.index < 0 || operand.scale != 4 {
            return false;
        }
        let plain = |one: &Ins| matches!(one.op, MOV | MOVZX | MOVSX | LEA | ADD | SUB | AND | OR
            | XOR | INC | DEC | NOT | NEG | SHL | SHR | SAR | IMUL);
        for one in code.items()[..code.len() - 1].iter().rev() {
            let (into, by) = (&one.ops[0], &one.ops[1]);
            if one.op == AND && into.is_reg(4) && into.reg == operand.index && by.kind == IMM {
                let count = by.value.wrapping_add(1);
                if count == 0 || count > SWITCH_ENTRIES {
                    return false;
                }
                let first = self.table_entries.n as u32;
                if self.table_entries.n + count as usize > self.table_entries.t.len()
                    || self.tables.n == self.tables.t.len() {
                    self.nope(Why::Room, jump.eip);
                    return false;
                }
                for k in 0..count {
                    let at = operand.value.wrapping_add(4 * k);
                    let entry = (0..4).fold(0, |entry, byte| {
                        entry | (self.read(at.wrapping_add(byte)) as u32) << (8 * byte)
                    });
                    self.table_entries.push(entry);
                }
                self.tables.push(Table { index: operand.index as u8, address: operand.value,
                    first, count });
                return true;
            }
            if !(plain(one) && into.kind == REG && into.reg != operand.index) {
                break;
            }
        }
        // Bounded by a compare in the block before, or not at all.
        let load = &code[0];
        let loads = code.len() > 1 && load.op == MOV && load.ops[0].is_reg(4)
            && load.ops[0].reg == operand.index && load.ops[1].kind == MEM;
        let kept = code.items()[loads as usize..code.len() - 1].iter().all(|one| {
            plain(one) && one.ops[0].kind == REG && one.ops[0].reg != operand.index
        });
        if kept && self.blocks.items().iter().any(|block| self.exits[block.exit].kind == Kind::Jcc) {
            self.nope(Why::Forming, jump.eip);
        }
        false
    }

    fn form_block(&mut self, start: u32, bytes: &mut usize, bytes_most: usize) {
        let index = self.add_block(start);
        let exit = self.blocks[index].exit;
        let mut eip = start;
        let after = self.place(start.wrapping_add(1));
        let limit = if after < self.sorted.n { self.blocks[self.sorted[after] as usize].start as u64 }
            else { u64::MAX };
        loop {
            if eip != start && eip as u64 == limit {
                self.set_exit(exit, Kind::Fallthrough, eip, &[eip]);
                self.follow(exit, false);
                return;
            }
            if self.ins.n >= INSTRUCTION_LIMIT || *bytes >= bytes_most {
                self.nope(Why::Forming, eip);
                return;
            }
            let one = match self.decode(eip) {
                Decoded::One(one) => one,
                Decoded::Refused => {
                    self.nope(Why::Undecodable, eip);
                    return;
                }
            };
            let end = eip as u64 + one.length as u64;
            if end > u32::MAX as u64 || end > limit {
                self.nope(Why::Forming, eip);
                return;
            }
            if one.op >= MINE || one.odd {
                self.nope(Why::Operation, one.op as u32);
                return;
            }
            if outside(&one) {
                self.nope(Why::Form, one.op as u32);
                return;
            }
            if one.op == CALL {
                self.look_at_callee(&one);
            }
            if one.length == 2 && self.read(eip) == 0 && self.read(eip + 1) == 0 {
                self.nope(Why::Undecodable, eip);
            }
            if self.why.0 != Why::Emitted {
                return;
            }
            self.ins.push(one);
            self.blocks[index].count += 1;
            *bytes += one.length as usize;
            eip = end as u32;
            self.blocks[index].end = eip;
            if !self.exit_of(&one, exit) {
                continue;
            }
            let kind = self.exits[exit].kind;
            if kind == Kind::Indirect && one.op == JMP && one.ops[0].kind == MEM
                && one.ops[0].index >= 0 && self.switch_table(index) {
                let number = self.tables.n as u8;
                let table = self.tables[number - 1];
                let first = self.targets.n;
                for k in 0..table.count {
                    let target = self.table_entries[table.first + k] as u64;
                    if !self.targets.items()[first..].contains(&target) {
                        self.targets.push(target);
                    }
                }
                let count = (self.targets.n - first) as u16;
                self.exits[exit] = Exit { table: number, first: first as u32, count,
                    ..self.exits[exit] };
                self.follow(exit, false);
            } else if matches!(kind, Kind::Jump | Kind::Jcc) {
                if self.depth > 0 && kind == Kind::Jcc
                    && (one.ops[0].value as i64 - one.eip as i64).abs() > COLD_REACH {
                    self.nope(Why::Forming, one.eip);
                }
                self.follow(exit, false);
            } else if one.op == CALL {
                self.follow(exit, false);
                if kind == Kind::Call {
                    self.follow(exit, true);
                }
            }
            return;
        }
    }

    fn run(&mut self, entry: u32) -> (usize, bool) {
        let mut bytes = 0;
        let mut capped = false;
        self.candidate = entry;
        loop {
            let start = self.candidate;
            self.form_at(start, &mut bytes, &mut capped);
            if self.why.0 != Why::Emitted || self.blocks.n >= BLOCK_LIMIT || !self.next() {
                break;
            }
        }
        (bytes, capped || self.blocks.n >= BLOCK_LIMIT)
    }

    /// Forms the block at `start`, where the region has none and has room for it.
    fn form_at(&mut self, start: u32, bytes: &mut usize, capped: &mut bool) {
        let leaf = self.calling;
        if leaf && !self.is_leaf(start, self.depth <= 1) || self.why.0 != Why::Emitted {
            return;
        }
        let row = self.find(start);
        if row != 0 && self.starts[row].block != 0 {
            return;
        }
        if row == 0 && self.starts.n > BLOCK_LIMIT {
            *capped = true;
            return;
        }
        let before = self.place(start.wrapping_add(1));
        if before > 0 {
            let inside = self.sorted[before - 1] as usize;
            if start < self.blocks[inside].end {
                if !self.split(inside, start) {
                    self.nope(Why::Forming, start);
                }
                return;
            }
        }
        let twice = 1 + (self.depth == 0) as usize;
        let blocks_most = REGION_BLOCKS * twice;
        if self.blocks.n >= blocks_most {
            *capped = true;
            return;
        }
        self.translatable(start);
        if leaf && !(row != 0 && self.starts[row].promised) {
            let owed = self.starts.items()[1..].iter().filter(|start| start.block == 0).count();
            let mut more = 0;
            for k in 0..self.seen.n {
                more += (self.find(self.seen[k]) == 0) as usize;
            }
            if self.blocks.n + owed + more > blocks_most || self.starts.n + more > BLOCK_LIMIT + 1 {
                *capped = true;
                return;
            }
            for k in 0..self.seen.n {
                let row = self.row(self.seen[k]);
                self.starts[row].promised = true;
            }
        }
        self.form_block(start, bytes, REGION_BYTES * twice);
    }
}

/// The forms of the slice's operations it leaves out.
fn outside(one: &Ins) -> bool {
    let kind = one.ops[0].kind;
    match one.op {
        IMUL => one.n == 1,
        PUSH | POP => kind == MEM || one.narrow,
        OUT => one.opcode != 0xef || one.ops[1].size != 4,
        CALL | JMP | RET | JCC => one.narrow || one.rep && one.op != RET,
        _ => false,
    }
}

/// Puts the spans in order and joins those that touch.
fn merge(spans: &mut Vek<[u32; 2]>) {
    spans.t.items_mut()[..spans.n].sort_unstable_by_key(|span| span[0]);
    let mut n = 0;
    for k in 0..spans.n {
        let [start, length] = spans[k];
        if n > 0 && start - spans[n - 1][0] <= spans[n - 1][1] {
            spans[n - 1][1] = spans[n - 1][1].max(start - spans[n - 1][0] + length);
        } else {
            spans[n] = [start, length];
            n += 1;
        }
    }
    spans.n = n;
}

/// The region from `entry`, or why it is not the slice's.
pub fn form(arena: &mut Arena, code: T<u8>, at: u32, entry: u32) -> Result<Region, (Why, u32)> {
    let mut f = Former {
        code,
        at,
        ins: arena.list(INSTRUCTION_LIMIT),
        blocks: arena.list(BLOCK_LIMIT + 1),
        exits: arena.list(BLOCK_LIMIT + 2),
        targets: arena.list(TARGETS),
        tables: arena.list(64),
        table_entries: arena.list(8 * SWITCH_ENTRIES as usize),
        pending: arena.list(2 * BLOCK_LIMIT + 2),
        heads: [-1; 3],
        tails: [-1; 3],
        sorted: arena.list(BLOCK_LIMIT + 1),
        starts: arena.list(BLOCK_LIMIT + 2),
        buckets: arena.table(BUCKETS, 0),
        spans: arena.list(BLOCK_LIMIT),
        reads: arena.list(1024),
        granted: arena.list(1024),
        last_page: u32::MAX,
        seen: arena.list(LEAF_BLOCKS + 2),
        work: arena.list(4 * LEAF_BYTES),
        why: (Why::Emitted, 0),
        depth: 0,
        calling: false,
        candidate: entry,
    };
    // Row 0 is no start, and exit 0 the one a leaf's instructions are looked at with.
    f.starts.push(Start { address: 0, link: 0, block: 0, promised: false });
    f.new_exit();
    let (bytes, full) = f.run(entry);
    if f.why.0 != Why::Emitted {
        return Err(f.why);
    }
    let mut blocks: T<Block> = arena.room(f.sorted.n);
    for k in 0..f.sorted.n {
        let Forming { start, end, first, count, exit } = f.blocks[f.sorted[k] as usize];
        blocks[k] = Block { start: start as u64, end: end as u64, first, count,
            exit: f.exits[exit] };
    }
    // The hash asks for its bytes as the walk did.
    let (mut fnv, mut position, mut place) = (0x811c9dc5u32, 0x050c5d1fu32, 0u32);
    let mut mix = |f: &mut Former, start: u32, end: u32| {
        for address in start..end {
            let byte = f.read(address) as u32;
            fnv = (fnv ^ byte).wrapping_mul(0x01000193);
            position = (position ^ byte ^ place & 0xff).wrapping_mul(0x01000193);
            place += 1;
        }
    };
    for block in blocks.items() {
        mix(&mut f, block.start as u32, block.end as u32);
    }
    for k in 0..f.tables.n {
        let table = f.tables[k];
        mix(&mut f, table.address, table.address + 4 * table.count);
    }
    let mut pages: Vek<u32> = arena.list(2 * BLOCK_LIMIT);
    let mut span = |start: u32, end: u32| {
        if end > start {
            (start >> 12..=(end - 1) >> 12).for_each(|page| add_page(&mut pages, page));
        }
    };
    blocks.items().iter().for_each(|block| span(block.start as u32, block.end as u32));
    f.tables.items().iter().for_each(|table| span(table.address, table.address + 4 * table.count));
    pages.items().iter().for_each(|&page| add_page(&mut f.reads, page));
    merge(&mut f.spans);
    let length = f.spans.items().iter().map(|span| span[1] as usize).sum();
    let mut source_bytes: T<u8> = arena.room(length);
    let mut from = 0;
    for &[start, count] in f.spans.items() {
        for k in 0..count {
            source_bytes[from] = f.source(start + k);
            from += 1;
        }
    }
    Ok(Region {
        entry,
        blocks,
        ins: f.ins,
        targets: f.targets,
        tables: f.tables,
        table_entries: f.table_entries,
        bytes,
        full,
        hash: [position, fnv],
        pages,
        reads: f.reads,
        granted: f.granted,
        sources: f.spans,
        source_bytes,
    })
}

/// A region JavaScript formed, from the words that tell it - the entry, how many blocks, and
/// each: its start and end, its exit's kind and next, its targets, its switch - and the code of
/// its blocks, one after another. The instructions are decoded here.
pub fn read_formed(arena: &mut Arena, words: T<u32>, code: T<u8>) -> Result<Region, (Why, u32)> {
    let mut at = 0;
    let mut next = || {
        at += 1;
        words[at - 1]
    };
    let entry = next();
    let count = next() as usize;
    let mut blocks: T<Block> = arena.room(count);
    let mut ins: Vek<Ins> = arena.list(code.len() + 1);
    let mut targets: Vek<u64> = arena.list(words.len() + count * SITE_BLOCKS as usize + 64);
    let mut tables: Vek<Table> = arena.list(64);
    let mut table_entries: Vek<u32> = arena.list(words.len());
    let mut from = 0;
    for k in 0..count {
        let (start, end) = (next(), next());
        let first = ins.n as u32;
        let mut eip = start;
        while eip != end {
            let read = &mut |address: u32| {
                let offset = address.wrapping_sub(start) as usize + from;
                if offset < code.len() { code[offset] } else { 0xf4 }
            };
            let Decoded::One(one) = decode(read, eip) else {
                return Err((Why::Undecodable, eip));
            };
            if one.op >= MINE || one.odd {
                return Err((Why::Operation, one.op as u32));
            }
            if outside(&one) {
                return Err((Why::Form, one.op as u32));
            }
            eip = one.next();
            if eip.wrapping_sub(start) > end.wrapping_sub(start) {
                return Err((Why::Forming, one.eip));
            }
            ins.push(one);
        }
        from += end.wrapping_sub(start) as usize;
        let told = next();
        let kind = match told & 0xff {
            1 => Kind::Fallthrough,
            2 => Kind::Jcc,
            3 => Kind::Jump,
            4 => Kind::Call,
            5 => Kind::Indirect,
            6 => Kind::Ret,
            7 => Kind::Hlt,
            8 => Kind::Cut,
            9 => Kind::Trap,
            _ => return Err((Why::Forming, start)),
        };
        let after = next();
        if told & STUB != 0 {
            // The call as it is made: through the slot, at its own address and of its length.
            let slot = next();
            let bytes = [0xff, 0x15, slot as u8, (slot >> 8) as u8, (slot >> 16) as u8,
                (slot >> 24) as u8];
            let held = ins[ins.n - 1];
            let through = decode(&mut |address| bytes[address.wrapping_sub(held.eip) as usize % 6],
                held.eip);
            let Decoded::One(through) = through else {
                return Err((Why::Undecodable, held.eip));
            };
            let last = ins.n - 1;
            ins[last] = Ins { length: held.length, stub: true, ..through };
        }
        let held = next();
        let place = targets.n as u32;
        for _ in 0..held {
            targets.push(next() as u64);
        }
        let entries = next();
        let mut table = 0;
        if entries > 0 {
            if tables.n == tables.t.len() {
                return Err((Why::Room, start));
            }
            let (index, address) = (next() as u8, next());
            let first = table_entries.n as u32;
            for _ in 0..entries {
                table_entries.push(next());
            }
            table = tables.push(Table { index, address, first, count: entries }) as u8 + 1;
        }
        let calls = ins.n as u32 > first && ins[ins.n - 1].op == CALL;
        blocks[k] = Block {
            start: start as u64, end: end as u64, first, count: ins.n as u32 - first,
            exit: Exit { kind, calls, predicted: told & PREDICTED != 0, quiet: told & QUIET != 0,
                cold: (told >> 16) as u8, table, count: held as u16, first: place,
                next: after as u64 },
        };
        if blocks[k].count == 0 {
            return Err((Why::Forming, start));
        }
    }
    Ok(Region { entry, blocks, ins, targets, tables, table_entries, bytes: code.len(), full: false,
        hash: [0; 2], pages: Vek::none(), reads: Vek::none(), granted: Vek::none(),
        sources: Vek::none(), source_bytes: T::none() })
}

/// Beside an exit's kind: what the run was seen to do there.
const PREDICTED: u32 = 0x100;
const QUIET: u32 = 0x200;
const STUB: u32 = 0x400;

/// A callee that several calls share, given a copy of its own at a loop's call.
struct Siting {
    region: Region,
    index: Index,
    /// By a block: the calls that go to it.
    sharing: T<i32>,
    looped: T<i32>,
    /// By a callee: its row of `bodies` and one, below 0 until its body is found.
    row: T<i32>,
    words: usize,
    bodies: T<u32>,
    work: T<i32>,
    above: T<i32>,
    size: i32,
    copies: u64,
}

impl Siting {
    fn callee_of(&self, block: &Block, k: usize) -> i32 {
        if self.index.get(block.exit.next) < 0 {
            return -1;
        }
        self.index.get(self.region.callees(block)[k])
    }

    fn body_of(&mut self, callee: i32) -> usize {
        if self.row[callee] > 0 {
            return (self.row[callee] - 1) as usize * self.words;
        }
        self.row[callee] = -self.row[callee];
        let at = (self.row[callee] - 1) as usize * self.words;
        let mut left = 1;
        self.bodies[at + (callee >> 5) as usize] |= 1 << (callee & 31);
        self.work[0] = callee;
        while left > 0 {
            left -= 1;
            let block = self.region.blocks[self.work[left]];
            let (region, index, mut bodies, mut work) = (self.region, self.index, self.bodies,
                self.work);
            region.each_way(&block, |way| {
                let to = index.get(way);
                if to >= 0 && bodies[at + (to >> 5) as usize] >> (to & 31) & 1 == 0 {
                    bodies[at + (to >> 5) as usize] |= 1 << (to & 31);
                    work[left] = to;
                    left += 1;
                }
            });
        }
        at
    }

    fn holds(&self, body: usize, block: usize) -> bool {
        self.bodies[body + (block >> 5)] >> (block & 31) & 1 != 0
    }

    /// A callee called once from a loop is in the loop.
    fn reach(&mut self) {
        let count = self.region.blocks.len();
        let mut changed = true;
        while changed {
            changed = false;
            for at in 0..count {
                let size = self.looped[at];
                let block = self.region.blocks[at];
                let calls = if size > 0 { self.region.callees(&block).len() } else { 0 };
                for k in 0..calls {
                    let callee = self.callee_of(&block, k);
                    if callee < 0 || self.sharing[callee] != 1 {
                        continue;
                    }
                    let body = self.body_of(callee);
                    for b in 0..count {
                        if self.holds(body, b) && (self.looped[b] == 0 || self.looped[b] > size) {
                            self.looped[b] = size;
                            changed = true;
                        }
                    }
                }
            }
        }
    }

    /// The copies a callee takes with those it calls, or -1.
    fn parts(&mut self, callee: i32, deep: usize) -> i32 {
        let body = self.body_of(callee);
        let mut out = 1;
        self.above[deep] = callee;
        for b in 0..self.region.blocks.len() {
            if !self.holds(body, b) {
                continue;
            }
            let block = self.region.blocks[b];
            if block.start == self.region.entry as u64 || block.exit.table > 0 {
                return -1;
            }
            self.size += 1;
            for k in 0..self.region.callees(&block).len() {
                let inner = self.callee_of(&block, k);
                if inner < 0 {
                    continue;
                }
                if self.holds(body, inner as usize)
                    || self.above.items()[..deep].contains(&inner) {
                    return -1;
                }
                let more = self.parts(inner, deep + 1);
                if more < 0 {
                    return -1;
                }
                out += more;
            }
        }
        out
    }

    fn keyed(&self, address: u64, body: usize, shift: u64) -> u64 {
        let at = self.index.get(address);
        if at >= 0 && self.holds(body, at as usize) { address + shift } else { address }
    }

    fn copy(&mut self, callee: i32, into: &mut Vek<Block>) -> u64 {
        self.copies += 1;
        let shift = self.copies * SITE;
        let body = self.body_of(callee);
        for b in 0..self.region.blocks.len() {
            if !self.holds(body, b) {
                continue;
            }
            let block = self.region.blocks[b];
            let calls = self.region.callees(&block).len();
            let from = block.exit.first as usize;
            let count = block.exit.count as usize;
            let first = self.region.targets.n;
            self.region.targets.n += count;
            for k in 0..count {
                let target = self.region.targets[from + k];
                let inner = if k < calls { self.callee_of(&block, k) } else { -1 };
                self.region.targets[first + k] = if inner >= 0 { self.copy(inner, into) }
                    else { self.keyed(target, body, shift) };
            }
            into.push(Block {
                start: block.start + shift,
                end: block.end + shift,
                exit: Exit { next: self.keyed(block.exit.next, body, shift), first: first as u32,
                    ..block.exit },
                ..block
            });
        }
        self.region.blocks[callee].start + shift
    }
}

/// The region with a callee several calls share copied for the loops that call it.
pub fn sited(arena: &mut Arena, region: &Region, index: Index) -> Region {
    let count = region.blocks.len();
    let mut s = Siting {
        region: *region, index, sharing: arena.table(count, 0), looped: T::none(),
        row: T::none(), words: count.div_ceil(32), bodies: T::none(), work: T::none(),
        above: T::none(), size: 0, copies: 0,
    };
    let mut shared = false;
    for block in region.blocks.items() {
        for k in 0..region.callees(block).len() {
            let callee = s.callee_of(block, k);
            if callee >= 0 {
                s.sharing[callee] += 1;
                shared |= s.sharing[callee] > 1;
            }
        }
    }
    if !shared {
        return *region;
    }
    s.looped = innermost_loops(arena, region, &index);
    s.row = arena.table(count, 0);
    let mut callees = 0;
    for i in 0..count {
        if s.sharing[i] > 0 {
            callees += 1;
            s.row[i] = -callees;
        }
    }
    s.bodies = arena.table(callees as usize * s.words, 0);
    s.work = arena.table(count, 0);
    s.above = arena.table(callees as usize + 1, 0);
    s.reach();
    // The calls in the smallest loops first.
    let mut sites: Vek<i32> = arena.list(count);
    for i in 0..count {
        if s.looped[i] > 0 && !region.callees(&region.blocks[i]).is_empty() {
            let mut at = sites.push(i as i32);
            while at > 0 && s.looped[sites[at - 1]] > s.looped[i] {
                sites[at] = sites[at - 1];
                at -= 1;
            }
            sites[at] = i as i32;
        }
    }
    let mut room = SITE_BLOCKS;
    let mut blocks: Vek<Block> = arena.list(count + SITE_BLOCKS as usize);
    blocks.t.items_mut()[..count].copy_from_slice(region.blocks.items());
    blocks.n = count;
    for &at in sites.items() {
        let site = region.blocks[at];
        for k in 0..region.callees(&site).len() {
            let callee = s.callee_of(&site, k);
            if callee < 0 || s.sharing[callee] == 1 {
                continue;
            }
            let body = s.body_of(callee);
            if s.holds(body, at as usize) {
                continue;
            }
            s.size = 0;
            let parts = s.parts(callee, 0);
            if parts < 0 || s.size > room || s.copies + parts as u64 > SITES {
                continue;
            }
            room -= s.size;
            s.sharing[callee] -= 1;
            // The site's own list of targets, made with its first copy.
            if blocks[at].exit.first == site.exit.first {
                let first = s.region.targets.n as u32;
                for &target in region.targets(&site) {
                    s.region.targets.push(target);
                }
                blocks[at].exit.first = first;
            }
            let own = region.blocks[callee].start;
            let from = blocks[at].exit.first as usize;
            let place = (from..).find(|&place| s.region.targets[place] == own).unwrap_or(from);
            s.region.targets[place] = s.copy(callee, &mut blocks);
        }
    }
    if blocks.n == count {
        return *region;
    }
    Region { blocks: blocks.t.part(0, blocks.n), targets: s.region.targets, ..*region }
}

/// The size of the innermost loop each block is in, or 0.
fn innermost_loops(arena: &mut Arena, region: &Region, index: &Index) -> T<i32> {
    let blocks = region.blocks;
    let count = blocks.len();
    let mut out: T<i32> = arena.table(count, 0);
    let mut first: T<i32> = arena.table(count + 1, 0);
    for i in 0..count {
        let mut ways = 0;
        region.each_way(&blocks[i], |_| ways += 1);
        first[i + 1] = first[i] + ways;
    }
    let mut to: T<i32> = arena.table(first[count] as usize, 0);
    for i in 0..count {
        let mut at = first[i];
        region.each_way(&blocks[i], |way| {
            to[at] = index.get(way);
            at += 1;
        });
    }
    let mut member: T<i32> = arena.room(count);
    for i in 0..count {
        member[i] = i as i32;
    }
    let mut found: T<i32> = arena.table(count, 0);
    let mut ranges: T<i32> = arena.table(2 * (count + 1), 0);
    let mut g = Components {
        first, to, among: arena.table(count, 0), order: arena.table(count, 0),
        low: arena.table(count, 0), cursor: arena.table(count, 0),
        parent: arena.table(count, 0), stack: arena.table(count, 0),
    };
    ranges[1] = count as i32;
    let mut left = 1;
    let mut id = 1;
    while left > 0 {
        left -= 1;
        let (start, end) = (ranges[2 * left], ranges[2 * left + 1]);
        for k in start..end {
            g.among[member[k]] = id;
            g.order[member[k]] = 0;
        }
        let old = left;
        left = g.find(id, member, start, end, &mut found, &mut ranges, left);
        for k in start..end {
            member[k] = found[k];
        }
        for l in old..left {
            ranges[2 * l + 1] = without_head(blocks, &mut g, &mut member, ranges[2 * l],
                ranges[2 * l + 1], &mut out);
        }
        id += 1;
    }
    out
}

/// Leaves a loop's head out of it, so that the loops inside it are found next.
fn without_head(blocks: T<Block>, g: &mut Components, member: &mut T<i32>, start: i32, end: i32,
    out: &mut T<i32>) -> i32
{
    for k in start..end {
        out[member[k]] = end - start;
        g.order[member[k]] = -1;
    }
    for from in 0..blocks.len() {
        let mut w = g.first[from];
        while g.order[from] >= 0 && w < g.first[from + 1] {
            if g.to[w] >= 0 && g.order[g.to[w]] < 0 {
                g.order[g.to[w]] = -2;
            }
            w += 1;
        }
    }
    let mut head = start;
    for k in start + 1..end {
        let (at, best) = (member[k], member[head]);
        if g.order[at] < g.order[best]
            || g.order[at] == g.order[best] && blocks[at].start < blocks[best].start {
            head = k;
        }
    }
    for k in start..end {
        g.order[member[k]] = 0;
    }
    member.items_mut().swap(end as usize - 1, head as usize);
    end - 1
}

struct Components {
    first: T<i32>,
    to: T<i32>,
    among: T<i32>,
    order: T<i32>,
    low: T<i32>,
    cursor: T<i32>,
    parent: T<i32>,
    stack: T<i32>,
}

impl Components {
    fn goes_to(&self, from: i32, at: i32) -> bool {
        (self.first[from]..self.first[from + 1]).any(|w| self.to[w] == at)
    }

    /// The strongly connected parts of the members in a range, those that loop put to `ranges`.
    #[allow(clippy::too_many_arguments)]
    fn find(&mut self, id: i32, member: T<i32>, start: i32, end: i32, found: &mut T<i32>,
        ranges: &mut T<i32>, mut loops: usize) -> usize
    {
        let (mut count, mut open, mut put) = (0, 0, start);
        for k in start..end {
            let mut at = if self.order[member[k]] == 0 { member[k] } else { -1 };
            if at >= 0 {
                self.parent[at] = -1;
            }
            while at >= 0 {
                if self.order[at] == 0 {
                    count += 1;
                    self.order[at] = count;
                    self.low[at] = count;
                    self.cursor[at] = self.first[at];
                    self.stack[open] = at;
                    open += 1;
                }
                if self.cursor[at] < self.first[at + 1] {
                    let next = self.to[self.cursor[at]];
                    self.cursor[at] += 1;
                    if next >= 0 && self.among[next] == id {
                        if self.order[next] == 0 {
                            self.parent[next] = at;
                            at = next;
                        } else {
                            self.low[at] = self.low[at].min(self.order[next]);
                        }
                    }
                    continue;
                }
                let back = self.parent[at];
                if self.low[at] == self.order[at] {
                    let from = put;
                    loop {
                        open -= 1;
                        let one = self.stack[open];
                        found[put] = one;
                        put += 1;
                        self.among[one] = 0;
                        if one == at {
                            break;
                        }
                    }
                    if put - from > 1 || self.goes_to(at, at) {
                        ranges[2 * loops] = from;
                        ranges[2 * loops + 1] = put;
                        loops += 1;
                    }
                }
                if back >= 0 {
                    self.low[back] = self.low[back].min(self.low[at]);
                }
                at = back;
            }
        }
        loops
    }
}
