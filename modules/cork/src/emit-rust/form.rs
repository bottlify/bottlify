/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! form - the blocks a region is made of (`region.js`): the walk from its entry, the callees
//! taken in with it, and what the runtime keeps of it - its hash, its pages, the bytes it was
//! read from.

use crate::arena::{Arena, Vek, T};
use crate::decode::{decode, Decoded, Ins, Operand, IMM, MEM, NONE, REG, REL};
use crate::shape::{Block, Exit, Kind, Region, Table};
use crate::tables::*;
use crate::Why;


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

/// What a region is formed under, as JavaScript tells it in words: the blocks and bytes it may
/// have, how many stops and the stops, how many pages and those no code is formed on.
#[derive(Clone, Copy)]
pub struct Asked {
    pub blocks: usize,
    pub bytes: usize,
    /// Code others hold, or that a region was to be formed without: not gone into.
    pub stops: T<u32>,
    pub shut: T<u32>,
}

impl Asked {
    pub fn plain() -> Self {
        Asked { blocks: REGION_BLOCKS, bytes: REGION_BYTES, stops: T::none(), shut: T::none() }
    }

    pub fn of(words: T<u32>) -> Self {
        let stops = words[2] as usize;
        Asked { blocks: words[0] as usize, bytes: words[1] as usize, stops: words.part(3, stops),
            shut: words.part(4 + stops, words[3 + stops] as usize) }
    }
}

struct Former {
    asked: Asked,
    entry: u32,
    /// Formed for another to emit: no operation is refused for what the emitter here lacks.
    alone: bool,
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
    /// Two blocks share bytes.
    overlapping: bool,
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

    fn zeros(&mut self, eip: u32) -> bool {
        self.read(eip) == 0 && self.read(eip + 1) == 0
    }

    fn translatable(&mut self, address: u32) -> bool {
        let open = !self.asked.shut.items().contains(&(address >> 12));
        if open {
            add_page(&mut self.granted, address >> 12);
        }
        open
    }

    fn stopped(&self, address: u32) -> bool {
        self.asked.stops.items().contains(&address)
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
            _ if one.faults == TRAPS => self.set_exit(exit, Kind::Trap, next, &[]),
            _ if one.faults == INVALID => self.set_exit(exit, Kind::Fault, next, &[]),
            LOOP => self.set_exit(exit, Kind::Loop, next, &[target, next]),
            HLT => self.set_exit(exit, Kind::Hlt, next, &[]),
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
            while self.heads[queue] >= 0 {
                let at = self.heads[queue];
                let Pending { exit, next, level, target, callees } = self.pending[at];
                let exit = self.exits[exit];
                self.depth = level;
                self.calling = callees;
                let table = exit.table > 0;
                let resume = !callees && !table
                    && matches!(exit.kind, Kind::Ret | Kind::Indirect | Kind::Call
                        | Kind::Hlt | Kind::Trap);
                let count = exit.count as u32;
                let place = if callees || table { target } else { count.wrapping_sub(target + 1) };
                self.candidate = if resume { exit.next } else { self.targets[exit.first + place] } as u32;
                if resume || target + 1 == count {
                    self.heads[queue] = next;
                    if next < 0 {
                        self.tails[queue] = -1;
                    }
                } else {
                    self.pending[at].target += 1;
                }
                if resume || exit.cold & 1 << place == 0 {
                    return true;
                }
            }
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
            if !self.translatable(start) {
                return false;
            }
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
                if !self.exit_of(&one, exit) {
                    continue;
                }
                let way = self.exits[exit];
                match way.kind {
                    Kind::Jump | Kind::Jcc | Kind::Loop => {
                        for k in 0..way.count as u32 {
                            let to = self.targets[way.first + k] as u32;
                            if way.kind != Kind::Jcc || !cold(to, one.eip) {
                                self.work.push(to);
                            }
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
        if !self.translatable(target) {
            return;
        }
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

    /// The block that holds an address, or -1: the last begun before it, until two share bytes.
    fn containing(&self, address: u32) -> i32 {
        let holds = |block: usize| {
            address >= self.blocks[block].start && address < self.blocks[block].end
        };
        if self.overlapping {
            return (0..self.blocks.n).find(|&block| holds(block)).map_or(-1, |block| block as i32);
        }
        let before = self.place(address.wrapping_add(1));
        let block = if before == 0 { return -1 } else { self.sorted[before - 1] };
        if holds(block as usize) { block as i32 } else { -1 }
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
        for one in code.items()[..code.len() - 1].iter().rev() {
            let (into, by) = (&one.ops[0], &one.ops[1]);
            if one.op == AND && into.is_reg(4) && into.reg == operand.index && by.kind == IMM {
                let count = by.value.wrapping_add(1);
                if count == 0 || count > SWITCH_ENTRIES {
                    return false;
                }
                return self.take_table(jump, count);
            }
            if !(plain(one) && into.reg != operand.index) {
                break;
            }
        }
        // Else by a compare in a block that branches here: of the index itself, or of the memory a
        // `mov` at this block's start loads it from. Writes to other registers may stand between.
        let load = &code[0];
        let loads = code.len() > 1 && load.op == MOV && load.ops[0].is_reg(4)
            && load.ops[0].reg == operand.index && load.ops[1].kind == MEM;
        if !preserves(&code.items()[loads as usize..code.len() - 1], operand.index, -1) {
            return false;
        }
        let tested = if loads { load.ops[1] }
            else { Operand { kind: REG, size: 4, reg: operand.index, ..NONE } };
        let held = if loads { tested.base } else { operand.index };
        for k in 0..self.blocks.n {
            let guard = self.blocks[k];
            let way = self.exits[guard.exit];
            let falls = way.next as u32 == block.start;
            let jumps = way.count > 0 && self.targets[way.first] as u32 == block.start;
            if way.kind != Kind::Jcc || !falls && !jumps {
                continue;
            }
            let looked = self.ins.t.part(guard.first as usize, guard.count as usize);
            let last = looked.len() - 1;
            let Some(at) = (0..last).rev().find(|&at| looked[at].w != 0) else { continue };
            let compare = &looked[at];
            let above = match looked[last].cc {
                ABOVE if falls => 1,
                NOT_BELOW if falls => 0,
                NOT_ABOVE if jumps => 1,
                BELOW if jumps => 0,
                _ => continue,
            };
            if compare.op != CMP || compare.ops[1].kind != IMM {
                continue;
            }
            // An operand's segment is not told apart here.
            if compare.odd && tested.kind == MEM && compare.ops[0].kind == MEM
                || loads && load.odd {
                self.nope(Why::Forming, jump.eip);
                return false;
            }
            if compare.ops[0] != tested
                || !preserves(&looked.items()[at + 1..last], held, tested.index) {
                continue;
            }
            let count = compare.ops[1].value as u64 + above;
            if count > 0 && count <= SWITCH_ENTRIES as u64 {
                return self.take_table(jump, count as u32);
            }
        }
        false
    }

    /// The `count` entries of the table a jump goes through, read as data.
    fn take_table(&mut self, jump: &Ins, count: u32) -> bool {
        let operand = jump.ops[0];
        if self.table_entries.n + count as usize > self.table_entries.t.len()
            || self.tables.n == self.tables.t.len() {
            self.nope(Why::Room, jump.eip);
            return false;
        }
        let first = self.table_entries.n as u32;
        for k in 0..count {
            let at = operand.value.wrapping_add(4 * k);
            let entry = (0..4).fold(0, |entry, byte| {
                entry | (self.read(at.wrapping_add(byte)) as u32) << (8 * byte)
            });
            self.table_entries.push(entry);
        }
        self.tables.push(Table { index: operand.index as u8, address: operand.value, first,
            count });
        true
    }

    /// Forms a block; whether the region's caps cut it.
    fn form_block(&mut self, start: u32, bytes: &mut usize, bytes_most: usize) -> bool {
        let index = self.add_block(start);
        let exit = self.blocks[index].exit;
        let mut eip = start;
        let after = self.place(start.wrapping_add(1));
        let limit = if after < self.sorted.n { self.blocks[self.sorted[after] as usize].start as u64 }
            else { u64::MAX };
        loop {
            if eip != start && (eip as u64 == limit
                || self.overlapping && (self.starts[self.find(eip)].block != 0
                    || self.containing(eip) >= 0)
                || self.depth == 0 && eip != self.entry && self.stopped(eip)) {
                self.set_exit(exit, Kind::Fallthrough, eip, &[eip]);
                self.follow(exit, false);
                return false;
            }
            if self.ins.n >= INSTRUCTION_LIMIT || *bytes >= bytes_most {
                self.set_exit(exit, Kind::Cut, eip, &[]);
                return true;
            }
            let one = match self.decode(eip) {
                Decoded::One(one) => one,
                Decoded::Refused if self.alone => {
                    self.set_exit(exit, Kind::Refused, eip, &[]);
                    return false;
                }
                Decoded::Refused => {
                    self.nope(Why::Undecodable, eip);
                    return false;
                }
            };
            let end = eip as u64 + one.length as u64;
            if end > u32::MAX as u64 {
                self.nope(Why::Forming, eip);
                return false;
            }
            if !self.alone && (one.op >= MINE || one.odd) {
                self.nope(Why::Operation, one.op as u32);
                return false;
            }
            if !self.alone && outside(&one) {
                self.nope(Why::Form, one.op as u32);
                return false;
            }
            if one.op == CALL {
                self.look_at_callee(&one);
            }
            // Two instructions of zeros in a row are a page's fill, not code.
            if one.length == 2 && self.zeros(eip) {
                let count = self.blocks[index].count;
                let before = if count > 0 { Some(self.ins[self.ins.n - 1]) } else { None };
                match before {
                    _ if !self.alone => self.nope(Why::Undecodable, eip),
                    Some(before) if before.length == 2 && self.zeros(before.eip) => {
                        self.ins.n -= 1;
                        self.blocks[index].count = count - 1;
                        self.blocks[index].end = before.eip;
                        *bytes -= 2;
                        self.set_exit(exit, Kind::Refused, before.eip, &[]);
                        return false;
                    }
                    _ => {}
                }
            }
            if self.why.0 != Why::Emitted {
                return false;
            }
            self.ins.push(one);
            self.blocks[index].count += 1;
            *bytes += one.length as usize;
            eip = end as u32;
            self.blocks[index].end = eip;
            self.overlapping |= end > limit;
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
            } else if matches!(kind, Kind::Jump | Kind::Jcc | Kind::Loop) {
                if self.depth > 0 && kind == Kind::Jcc {
                    let way = self.exits[exit];
                    self.exits[exit].cold = (0..2u32).fold(0, |bits, k| {
                        bits | (cold(self.targets[way.first + k] as u32, one.eip) as u8) << k
                    });
                }
                self.follow(exit, false);
            } else if one.op == CALL || kind == Kind::Trap && one.opcode != INT3 {
                self.follow(exit, false);
                if kind == Kind::Call {
                    self.follow(exit, true);
                }
            }
            return false;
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
        if leaf && (self.stopped(start) || !self.is_leaf(start, self.depth <= 1))
            || self.why.0 != Why::Emitted {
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
        let inside = self.containing(start);
        if inside >= 0 {
            if self.split(inside as usize, start) {
                return;
            }
            // A jump into an instruction: the bytes are two blocks', each its own way.
            self.overlapping = true;
        }
        let twice = 1 + (self.depth == 0) as usize;
        let blocks_most = self.asked.blocks * twice;
        if self.blocks.n >= blocks_most {
            *capped = true;
            return;
        }
        if !self.translatable(start)
            || self.depth == 0 && start != self.entry && self.stopped(start) {
            return;
        }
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
        *capped |= self.form_block(start, bytes, self.asked.bytes * twice);
    }
}

/// The forms of the slice's operations it leaves out.
pub fn outside(one: &Ins) -> bool {
    let kind = one.ops[0].kind;
    match one.op {
        IMUL => one.n == 1,
        PUSH | POP => kind == MEM || one.narrow,
        CALL | JMP | RET | JCC => one.narrow || one.rep && one.op != RET,
        _ => false,
    }
}

/// The conditions a switch's bound is tested by, as a `jcc`'s last four bits.
const BELOW: u8 = 2;
const NOT_BELOW: u8 = 3;
const NOT_ABOVE: u8 = 6;
const ABOVE: u8 = 7;

/// An instruction's `faults` (`decode/table.js`): it goes to the host, or always faults.
const TRAPS: u8 = 2;
const INVALID: u8 = 3;
const INT3: u16 = 0xcc;

/// Whether a conditional branch of a callee goes too far to be followed: to code kept apart for
/// being seldom run.
fn cold(target: u32, eip: u32) -> bool {
    (target as i64 - eip as i64).abs() > COLD_REACH
}

/// Whether an instruction writes a register and nothing else but flags.
fn plain(one: &Ins) -> bool {
    matches!(one.op, MOV | MOVZX | MOVSX | LEA | ADD | SUB | AND | OR | XOR | INC | DEC | NOT | NEG
        | SHL | SHR | SAR | IMUL) && one.ops[0].kind == REG && !(one.op == IMUL && one.n == 1)
}

/// Whether instructions write other registers alone.
fn preserves(code: &[Ins], first: i8, second: i8) -> bool {
    code.iter().all(|one| plain(one) && one.ops[0].reg != first && one.ops[0].reg != second)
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

/// The region from `entry`, or why it is not the slice's. `alone`: for another to emit.
pub fn form(arena: &mut Arena, code: T<u8>, at: u32, entry: u32, asked: Asked, alone: bool)
    -> Result<Region, (Why, u32)>
{
    let mut f = Former {
        alone,
        asked,
        entry,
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
        overlapping: false,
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

/// Whether the caps cut a block where a stop now is: formed with the stop first, the region would
/// have gone on elsewhere.
pub fn moved(region: &Region, asked: &Asked) -> bool {
    region.full && region.blocks.items().iter().any(|block| {
        block.exit.kind == Kind::Cut && asked.stops.items().contains(&(block.end as u32))
    })
}
