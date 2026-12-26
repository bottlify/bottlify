/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! form - the blocks a region is made of (`region.js`): the walk from its entry, the callees
//! taken in with it, and what the runtime keeps of it - its hash, its pages, the bytes it was
//! read from.

use crate::arena::{Arena, Vek, T};
use crate::decode::{decode, decode_by, Called, Decoded, Ins, Operand, IMM, MEM, NONE, MM, REG, REL,
    Routine, XMM};
use crate::helpers::{self, dword, helper_at, Bytes, Helper};
use crate::live::Live;
use crate::shape::{Block, Exit, Kind, Region, Table};
use crate::sites::SITE_BLOCKS;
use crate::x87_stack::is_x87;
use crate::stops::{stops_of, Held};
use crate::told::expand;
use crate::tables::*;
use crate::Why;

#[path = "switch64.rs"]
mod switch64;

const REGION_BLOCKS: usize = 128;
const REGION_BYTES: usize = 8192;
const LEAF_BLOCKS: usize = 16;
const LEAF_BYTES: usize = 512;
const COLD_REACH: i64 = 4096;
const BLOCK_LIMIT: usize = REGION_BLOCKS + 32 * LEAF_BLOCKS;
const INSTRUCTION_LIMIT: usize = REGION_BYTES + 32 * LEAF_BYTES;
const SWITCH_ENTRIES: u32 = 1024;
/// The calls formed as something else: some hundreds is the most met, and one past it is left for
/// want of room.
const CALLS: usize = 1024;
/// Of long mode.
const REGISTERS: usize = 16;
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
    /// Of callees the run was seen to go to, or of what one of them leads to.
    predicted: bool,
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
    /// Run into by the code before it.
    fell: bool,
    /// Of a predicted callee, or promised to one.
    held: bool,
    /// What `goes_on` finds of it (`OWN`...).
    noted: u8,
}

const BUCKETS: usize = 1024;

/// What a region is formed under, as JavaScript tells it in words: the blocks and bytes it may
/// have, where the marks of code that was jumped to lie, 0 for none kept, and their mask (a byte
/// per four of code, wrapping), how many stops and the stops, how many pages and those no code is
/// formed on, of long mode how many `bases` and they, then `seen`.
#[derive(Clone, Copy)]
pub struct Asked {
    pub blocks: usize,
    pub bytes: usize,
    /// Code others hold, or that a region was to be formed without: not gone into.
    pub stops: T<u32>,
    pub shut: T<u32>,
    ran: Option<T<u8>>,
    /// Where the run was seen to go: an instruction's address, how many places and the places, one
    /// after another. A call's callees; a callee's far branch taken often; none, seen to be cold.
    seen: T<u32>,
    /// Formed for the first time: again where it is `moved`, and with the stops `held` has for it.
    pub first: bool,
    /// The code is read where it runs, `Live`'s words telling where.
    pub live: bool,
    held: Option<Held>,
    once: bool,
    /// Long mode's code; and what its registers held as it was formed first, a register and a
    /// value each, which a switch's table may lie by.
    pub long: bool,
    bases: T<[u32; 2]>,
    /// A call through an import's slot is no runtime's routine: long mode's check of the slot does
    /// not take an address past 4 GiB, which a space's may be.
    slots_shut: bool,
}

impl Asked {
    pub fn plain() -> Self {
        Asked { blocks: REGION_BLOCKS, bytes: REGION_BYTES, stops: T::none(), shut: T::none(),
            ran: None, seen: T::none(), first: false, live: false, held: None, once: false,
            long: false, bases: T::none(), slots_shut: false }
    }

    pub fn of(words: T<u32>) -> Self {
        let told = words;
        // By bits: the first forming, `once`, `live`, `long`, `slots_shut`; then where the held tables are told, 0 for none.
        let (how, held) = (told[0], told[1] as usize as *mut u32);
        let words = told.part(2, told.len() - 2);
        let stops = words[4] as usize;
        let marks = words[2] as usize as *mut u8;
        let shut = 6 + stops;
        let mut seen = shut + words[5 + stops] as usize;
        let long = how & 8 != 0;
        let mut bases = T::none();
        if long {
            let count = words[seen] as usize;
            let at = words.part(seen + 1, 2 * count).address() as usize;
            bases = T::over(at as *mut [u32; 2], count);
            seen += 1 + 2 * count;
        }
        Asked { blocks: words[0] as usize, bytes: words[1] as usize, stops: words.part(5, stops),
            shut: words.part(shut, words[5 + stops] as usize),
            long,
            bases,
            slots_shut: how & 16 != 0,
            seen: words.part(seen, words.len() - seen),
            first: how & 1 != 0,
            once: how & 2 != 0,
            live: how & 4 != 0,
            held: (told[1] != 0).then(|| Held::at(held)),
            ran: (words[2] != 0).then(|| T::over(marks, words[3] as usize + 1)) }
    }
}

/// What a region formed was left without.
#[derive(Clone, Copy)]
pub struct Left {
    /// The stops it has, those it was told and what it found never to have run, in order.
    pub stops: Vek<u32>,
    /// Formed with those stops from the start, it would have gone on elsewhere: it is to be formed
    /// again, the caps having cut it where one is, or some code taken after it was left where the
    /// order tells: by the caps, or by a switch, whose table is found by the blocks before it.
    pub moved: bool,
    /// The import stubs its calls go through, an address and a length, each once in order.
    pub stubs: Vek<[u32; 2]>,
    /// The opcodes no instruction was decoded of, in the order met, `ZEROS` for a page's fill.
    pub refused: T<u32>,
    /// The registers a switch's table was looked for by, and their values, in order.
    pub bases: T<[u32; 2]>,
}

/// Two instructions of zeros in a row, which are named by one's bytes.
const ZEROS: u32 = 0xfffe;

/// Why a callee is not in the region (`Apart` of `region.js`), by its place there and one.
pub mod apart {
    pub const BLOCKS: u8 = 1;
    pub const BYTES: u8 = 2;
    pub const SHAPE: u8 = 3;
    pub const NESTED: u8 = 4;
    pub const UNPREDICTED: u8 = 5;
    pub const ELSEWHERE: u8 = 6;
}

/// The guest's code, as bytes the first of which has the address `at`, where it runs, or what a
/// region formed read of it (`Region::sources`).
#[derive(Clone, Copy)]
pub enum Text {
    Copied { code: T<u8>, at: u32 },
    Live(*mut Live),
    Read { spans: T<[u32; 2]>, bytes: T<u8> },
}

/// The instructions met in the forming under way, by their address: a callee's are decoded to see how
/// small it is, a region's to form it and then for its records, from the same bytes each time.
struct Met {
    /// The forming's number, by which an entry is its own.
    turn: u32,
    of: [(u32, u32); MET],
    ins: [Ins; MET],
}

const MET: usize = 256;
static mut MET_NOW: Met = unsafe { core::mem::zeroed() };

fn met() -> &'static mut Met {
    unsafe { &mut *core::ptr::addr_of_mut!(MET_NOW) }
}

/// Another text's instructions from here on.
pub fn forget_met() {
    let met = met();
    met.turn = met.turn.wrapping_add(1);
    if met.turn == 0 {
        met.of.fill((0, 0));
        met.turn = 1;
    }
}

impl Text {
    /// The instruction at an address, met before or not; `count`: the bytes asked for it, in order.
    fn decode(&self, eip: u32, long: bool, count: &mut u32) -> Decoded {
        let met = met();
        let at = (eip ^ eip >> 9) as usize % MET;
        if met.of[at] == (met.turn, eip) {
            *count = met.ins[at].length as u32;
            return Decoded::One(met.ins[at]);
        }
        let one = decode_by(&mut |address| {
            *count += 1;
            self.byte(address)
        }, eip, long);
        if let Decoded::One(one) = &one {
            met.of[at] = (met.turn, eip);
            met.ins[at] = *one;
        }
        one
    }

    fn byte(&self, address: u32) -> u8 {
        match *self {
            // Bytes past the code read as `hlt`, so a region never runs off into them.
            Text::Copied { code, at } => {
                let offset = address.wrapping_sub(at) as usize;
                if offset < code.len() { code[offset] } else { 0xf4 }
            }
            Text::Live(live) => unsafe { (*live).byte(address) },
            Text::Read { spans, bytes } => {
                let mut from = 0;
                for &[start, length] in spans.items() {
                    let offset = address.wrapping_sub(start);
                    if offset < length {
                        return bytes[(from + offset) as usize];
                    }
                    from += length;
                }
                0
            }
        }
    }

    /// Whether code a region entered at `entry` has may lie there.
    fn open(&self, address: u32, entry: u32) -> bool {
        match *self {
            Text::Copied { .. } | Text::Read { .. } => true,
            Text::Live(live) => unsafe { (*live).open(address, entry) },
        }
    }

    /// The instruction a region has at an address, a call of a stub as that through its slot; one
    /// made as a routine is the call it was.
    fn one(&self, eip: u32, called: &[Called], long: bool) -> Ins {
        let Decoded::One(one) = self.decode(eip, long, &mut 0) else {
            unreachable!()
        };
        match called.iter().find(|call| call.eip == eip) {
            Some(&Called { routine: None, slot, .. }) => through_slot(&one, slot),
            _ => one,
        }
    }
}

/// `call [slot]` at a call's own place and of its length.
fn through_slot(call: &Ins, slot: u32) -> Ins {
    let bytes = slot.to_le_bytes();
    let through = decode(&mut |address| match address.wrapping_sub(call.eip) {
        0 => 0xff,
        1 => 0x15,
        at => bytes[(at as usize).wrapping_sub(2) % 4],
    }, call.eip);
    let Decoded::One(through) = through else { unreachable!() };
    Ins { length: call.length, stub: true, ..through }
}

/// A list forming works with, at the room's other end from what it answers.
fn working<E: Copy>(arena: &mut Arena, most: usize) -> Vek<E> {
    Vek { t: arena.aside(most), n: 0 }
}

/// What a call is formed as.
enum Callee {
    Itself(Ins),
    Routine,
    /// Nothing: its records are past the region's.
    Full,
}

/// How many instructions a call of a routine is formed as.
fn records_of(kind: &crate::tables::Kind) -> usize {
    let count = |bytes: &[u8]| {
        let (mut from, mut count) = (0, 0);
        while let Some(rest) = bytes.get(from..).filter(|rest| !rest.is_empty()) {
            let read = &mut |at: u32| rest.get(at as usize).copied().unwrap_or(0);
            let Decoded::One(one) = decode(read, 0) else { unreachable!() };
            from += one.length as usize;
            count += 1;
        }
        count
    };
    count(kind.lead) + (kind.does != does::NONE) as usize + count(kind.body)
}

impl Bytes for Former {
    fn read(&mut self, address: u32) -> u8 {
        Former::read(self, address)
    }

    fn glance(&self, address: u32) -> u8 {
        self.source(address)
    }
}

struct Former {
    asked: Asked,
    entry: u32,
    /// Formed for another to emit: no operation is refused for what the emitter here lacks.
    alone: bool,
    text: Text,
    /// Where each instruction starts: its record is decoded again where one is asked for, as the
    /// records of the largest region are 2 MB.
    ins: Vek<u32>,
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
    work: Vek<u64>,
    why: (Why, u32),
    depth: u32,
    calling: bool,
    /// The exit whose way or callee the candidate is.
    leaving: u32,
    /// The opcodes refused, in the order met.
    refused: Vek<u32>,
    /// Two blocks share bytes.
    overlapping: bool,
    candidate: u32,
    /// The candidate comes past the block that leads to it, or is a switch's case.
    falls: bool,
    cased: bool,
    /// Branches' targets that never ran, left out unless something runs into them or the entry's
    /// loop leaves by them; and callees that never ran, left out however they are met.
    waiting: Vek<u32>,
    unmet: Vek<u32>,
    /// The entry's loop was looked at; code that never ran is taken; some was taken after all.
    judged: bool,
    open: bool,
    late: bool,
    /// A switch's table was looked for, by the blocks formed before it.
    sought: bool,
    capped: bool,
    /// Within a predicted callee, whose blocks and bytes are counted against room of their own.
    predicting: bool,
    predicted_blocks: usize,
    predicted_bytes: usize,
    /// A leaf's far branch was seen taken often.
    heated: bool,
    /// The import stubs calls were formed through: an address, a length.
    stubs: Vek<[u32; 2]>,
    /// And the calls formed as something else, that or a runtime's routine; and how many more
    /// records those take than calls.
    called: Vek<Called>,
    extra: usize,
    /// `Left::bases`.
    based: Vek<[u32; 2]>,
}

impl Former {
    /// The region is the other emitter's: the first reason stands.
    fn nope(&mut self, why: Why, detail: u32) {
        if self.why.0 == Why::Emitted {
            self.why = (why, detail);
        }
    }

    fn source(&self, address: u32) -> u8 {
        self.text.byte(address)
    }

    /// The region's `k`th instruction as it was met.
    fn one(&self, k: u32) -> Ins {
        self.text.one(self.ins[k], self.called.items(), self.asked.long)
    }

    fn read(&mut self, address: u32) -> u8 {
        self.note(address, 1);
        self.source(address)
    }

    /// Notes so many bytes as read, 4096 at most: their pages, and the span they lie in.
    fn note(&mut self, address: u32, count: u32) {
        for page in [address >> 12, address.wrapping_add(count - 1) >> 12] {
            if page != self.last_page {
                self.last_page = page;
                add_page(&mut self.reads, page);
            }
        }
        if let Some(&[start, length]) = self.spans.items().last() {
            let into = address.wrapping_sub(start);
            if address >= start && into <= length {
                let last = self.spans.n - 1;
                self.spans[last][1] = length.max(into + count);
                return;
            }
        }
        if self.spans.n == self.spans.t.len() {
            merge(&mut self.spans);
        }
        self.spans.push([address, count]);
    }

    fn decode(&mut self, eip: u32) -> Decoded {
        let mut count = 0;
        let one = self.text.decode(eip, self.asked.long, &mut count);
        self.note(eip, count);
        one
    }

    fn ran(&self, address: u32) -> bool {
        self.asked.ran.is_none_or(|marks| marks[address as usize >> 2 & (marks.len() - 1)] > 0)
    }

    /// Whether a callee is left out for never having run, noted among them.
    fn never_met(&mut self, target: u32) -> bool {
        if self.asked.ran.is_none() {
            return false;
        }
        if self.unmet.items().contains(&target) {
            return true;
        }
        if self.open || target == self.entry || self.ran(target)
            || self.starts[self.find(target)].fell {
            return false;
        }
        let inside = self.containing(target);
        if inside >= 0 && self.blocks[inside].start != target
            && !self.waiting.items().contains(&target) {
            // Within a block formed: it runs as that does, where an instruction starts there.
            let Forming { first, count, .. } = self.blocks[inside];
            if (first..first + count).any(|k| self.ins[k] == target) {
                return false;
            }
        }
        self.unmet.push(target);
        true
    }

    /// Whether the entry's own code at `start` is left out for never having run.
    fn waits(&mut self, start: u32) -> bool {
        if self.asked.ran.is_none() {
            return false;
        }
        if self.unmet.items().contains(&start) {
            return true;
        }
        let waiting = self.waiting.items().contains(&start);
        if self.falls && waiting {
            self.goes_after_all(start);
            self.late = true;
        } else if !self.falls && (!self.open || self.cased) && !self.ran(start) {
            if !waiting {
                self.waiting.push(start);
            }
            return true;
        }
        false
    }

    fn goes_after_all(&mut self, start: u32) {
        if let Some(at) = self.waiting.items().iter().position(|&held| held == start) {
            self.waiting.n -= 1;
            self.waiting[at] = self.waiting[self.waiting.n];
        }
    }

    /// The ways on from a block in its function, `at` counting them; none past the last.
    fn way(&self, block: usize, at: u32) -> Option<u64> {
        let exit = self.exits[self.blocks[block].exit];
        match exit.kind {
            Kind::Fallthrough | Kind::Jcc | Kind::Jump | Kind::Loop => {
                (at < exit.count as u32).then(|| self.targets[exit.first + at])
            }
            Kind::Indirect if exit.table > 0 => {
                (at < exit.count as u32).then(|| self.targets[exit.first + at])
            }
            Kind::Call | Kind::Trap => (at == 0).then_some(exit.next),
            Kind::Indirect if exit.calls => (at == 0).then_some(exit.next),
            _ => None,
        }
    }

    /// Whether the region goes on where nothing jumped to: a loop is hot before it is first left,
    /// so the ways out of the entry's loop that never ran are taken with it, once, where nothing
    /// its function leaves by has run.
    fn goes_on(&mut self) -> bool {
        if self.asked.ran.is_none() || self.judged || self.waiting.n == 0 {
            return false;
        }
        self.judged = true;
        let entry = self.find(self.entry);
        if self.starts[entry].block == 0 {
            return false;
        }
        self.starts[entry].noted |= OWN;
        // The ways out of the entry's function that are no blocks.
        self.work.n = 0;
        let mut grown = true;
        while grown {
            grown = false;
            for block in 0..self.blocks.n {
                let row = self.find(self.blocks[block].start);
                if self.starts[row].noted & (OWN | SEEN) != OWN {
                    continue;
                }
                self.starts[row].noted |= SEEN;
                grown = true;
                let mut k = 0;
                while let Some(way) = self.way(block, k) {
                    k += 1;
                    let to = self.find_way(way);
                    if self.starts[to].block != 0 {
                        self.starts[to].noted |= OWN;
                    } else if !self.work.items().contains(&way) {
                        self.work.push(way);
                    }
                }
            }
        }
        // Of it, what leads back to the entry.
        grown = true;
        while grown {
            grown = false;
            for block in 0..self.blocks.n {
                let row = self.find(self.blocks[block].start);
                if self.starts[row].noted & (OWN | BACK) != OWN {
                    continue;
                }
                let mut k = 0;
                while let Some(way) = self.way(block, k) {
                    k += 1;
                    if way == self.entry as u64 || self.starts[self.find_way(way)].noted & BACK != 0 {
                        self.starts[row].noted |= BACK;
                        grown = true;
                        break;
                    }
                }
            }
        }
        if self.starts[entry].noted & BACK == 0
            || self.work.items().iter().any(|&end| self.ran(end as u32)) {
            return false;
        }
        for block in 0..self.blocks.n {
            let start = self.blocks[block].start;
            if self.starts[self.find(start)].noted & (OWN | BACK) == OWN && self.ran(start) {
                return false;
            }
        }
        let mut leaving = false;
        for block in 0..self.blocks.n {
            let row = self.find(self.blocks[block].start);
            if self.starts[row].noted & OWN == 0 || self.exits[self.blocks[block].exit].table > 0 {
                continue;
            }
            let mut k = 0;
            while let Some(way) = self.way(block, k) {
                k += 1;
                if self.waiting.items().iter().any(|&start| start as u64 == way) {
                    self.starts[row].noted |= LEAVES;
                    leaving = true;
                }
            }
        }
        if !leaving {
            return false;
        }
        self.open = true;
        self.late = true;
        self.depth = 0;
        self.predicting = false;
        for block in 0..self.blocks.n {
            if self.starts[self.find(self.blocks[block].start)].noted & LEAVES == 0 {
                continue;
            }
            let mut k = 0;
            while let Some(way) = self.way(block, k) {
                k += 1;
                u32::try_from(way).into_iter().for_each(|way| self.goes_after_all(way));
            }
            self.follow(self.blocks[block].exit, false);
        }
        true
    }

    fn zeros(&mut self, eip: u32) -> bool {
        self.read(eip) == 0 && self.read(eip + 1) == 0
    }

    fn translatable(&mut self, address: u32) -> bool {
        let open = !self.asked.shut.items().contains(&(address >> 12))
            && self.text.open(address, self.entry);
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

    /// The row of a way's target, or 0: long mode's may lie past 4 GiB.
    fn find_way(&self, to: u64) -> usize {
        u32::try_from(to).map_or(0, |to| self.find(to))
    }

    fn row(&mut self, address: u32) -> usize {
        let found = self.find(address);
        if found != 0 {
            return found;
        }
        let bucket = Self::bucket(address);
        let link = self.buckets[bucket];
        let at = self.starts.push(Start { address, link, block: 0, promised: false, fell: false,
            held: false, noted: 0 });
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

    fn set_exit(&mut self, exit: u32, kind: Kind, next: u32, targets: &[u64]) {
        let one = &mut self.exits[exit];
        *one = Exit { kind, calls: false, count: targets.len() as u16, next: next as u64, ..*one };
        let first = one.first as usize;
        for (k, &target) in targets.iter().enumerate() {
            self.targets[first + k] = target;
        }
    }

    /// The way out an instruction is, told to `exit`; false where it is none.
    fn exit_of(&mut self, one: &Ins, exit: u32) -> bool {
        let next = one.next();
        let rel = one.n > 0 && one.ops[0].kind == REL;
        let target = one.ops[0].disp() as u64;
        let after = next as u64;
        match one.op {
            _ if one.faults == TRAPS => self.set_exit(exit, Kind::Trap, next, &[]),
            _ if one.faults == INVALID => self.set_exit(exit, Kind::Fault, next, &[]),
            LOOP | LOOPE | LOOPNE | JECXZ => self.set_exit(exit, Kind::Loop, next, &[target, after]),
            HLT => self.set_exit(exit, Kind::Hlt, next, &[]),
            JMP if rel => self.set_exit(exit, Kind::Jump, next, &[target]),
            JMP => self.set_exit(exit, Kind::Indirect, next, &[]),
            CALL if rel && target == after && !one.narrow => return false,
            CALL if rel => self.set_exit(exit, Kind::Call, next, &[target]),
            CALL => {
                self.set_exit(exit, Kind::Indirect, next, &[]);
                self.exits[exit].calls = true;
            }
            RET => self.set_exit(exit, Kind::Ret, next, &[]),
            JCC => self.set_exit(exit, Kind::Jcc, next, &[target, after]),
            _ => return false,
        }
        true
    }

    fn follow(&mut self, exit: u32, callees: bool) {
        self.follow_seen(exit, callees, false);
    }

    fn follow_seen(&mut self, exit: u32, callees: bool, predicted: bool) {
        let level = self.depth + callees as u32;
        let queue = level.min(2) as usize;
        let row = self.pending.push(Pending { exit, next: -1, level, target: 0, callees,
            predicted: predicted || self.predicting }) as i32;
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
                let Pending { exit: exit_at, next, level, target, callees, predicted } =
                    self.pending[at];
                let exit = self.exits[exit_at];
                self.depth = level;
                self.calling = callees;
                self.leaving = exit_at;
                self.predicting = predicted;
                let table = exit.table > 0;
                let resume = !callees && !table
                    && matches!(exit.kind, Kind::Ret | Kind::Indirect | Kind::Call
                        | Kind::Hlt | Kind::Trap);
                let count = exit.count as u32;
                let place = if callees || table { target } else { count.wrapping_sub(target + 1) };
                let to = if resume { exit.next } else { self.targets[exit.first + place] };
                if resume || target + 1 == count {
                    self.heads[queue] = next;
                    if next < 0 {
                        self.tails[queue] = -1;
                    }
                } else {
                    self.pending[at].target += 1;
                }
                self.cased = table && !callees;
                self.falls = !callees && !table && to == exit.next
                    && matches!(exit.kind, Kind::Fallthrough | Kind::Jcc | Kind::Loop | Kind::Trap);
                if !resume && exit.cold & 1 << place != 0 {
                    continue;
                }
                // Long mode's branches may leave the 4 GiB a region's code lies in.
                let Ok(to) = u32::try_from(to) else {
                    if callees && exit.apart == 0 {
                        self.exits[exit_at].apart = apart::SHAPE;
                    }
                    continue;
                };
                self.candidate = to;
                return true;
            }
        }
        false
    }

    /// Whether the function at `target` is small enough to form with its caller: its blocks'
    /// starts are then in `seen`.
    fn is_leaf(&mut self, target: u32, calls: bool) -> Result<(), u8> {
        self.heated = false;
        let leaf = self.looks_leaf(target, calls, false);
        // Its far branches are cold, unless seen taken: it is then looked at with them.
        if self.heated { self.looks_leaf(target, calls, true) } else { leaf }
    }

    fn looks_leaf(&mut self, target: u32, calls: bool, heated: bool) -> Result<(), u8> {
        self.seen.n = 0;
        self.work.n = 0;
        self.work.push(target as u64);
        let mut bytes = 0;
        let exit = 0;
        while self.work.n > 0 {
            self.work.n -= 1;
            let Ok(start) = u32::try_from(self.work[self.work.n]) else {
                return Err(if self.seen.n >= LEAF_BLOCKS { apart::BLOCKS } else { apart::SHAPE });
            };
            if self.seen.items().contains(&start) {
                continue;
            }
            if self.seen.n >= LEAF_BLOCKS {
                return Err(apart::BLOCKS);
            }
            if !self.translatable(start) {
                return Err(apart::SHAPE);
            }
            self.seen.push(start);
            let mut eip = start;
            loop {
                let one = match self.decode(eip) {
                    Decoded::One(one) if self.translates(&one) => one,
                    _ => return Err(apart::SHAPE),
                };
                bytes += one.length as usize;
                if bytes > LEAF_BYTES {
                    return Err(apart::BYTES);
                }
                eip = one.next();
                if !self.exit_of(&one, exit) {
                    continue;
                }
                let way = self.exits[exit];
                match way.kind {
                    Kind::Jump | Kind::Jcc | Kind::Loop => {
                        for k in 0..way.count as u32 {
                            let to = self.targets[way.first + k];
                            let far = way.kind == Kind::Jcc && cold(to, one.eip);
                            let hot = far && self.hot(one.eip, to);
                            self.heated |= hot;
                            if !far || hot && heated {
                                self.work.push(to);
                            }
                        }
                        break;
                    }
                    Kind::Ret => break,
                    Kind::Indirect if !way.calls => break,
                    Kind::Call | Kind::Indirect => {
                        let more = self.seen.n < LEAF_BLOCKS;
                        if calls && more {
                            if !self.seen.items().contains(&eip) {
                                self.seen.push(eip);
                            }
                            continue;
                        }
                        return Err(if more { apart::NESTED } else { apart::BLOCKS });
                    }
                    _ => return Err(apart::SHAPE),
                }
            }
        }
        Ok(())
    }

    /// `call` as the region has it: as the runtime's routine it goes to, itself or by an import's
    /// slot; through that slot at its own place and of its length, where it goes to a stub that
    /// jumps there; or as it is.
    fn look_at_callee(&mut self, call: Ins) -> Callee {
        let operand = &call.ops[0];
        let long = self.asked.long;
        if is_slot(operand, long) && !call.narrow {
            if let Some((helper, target)) = self.helper_by_slot(operand.value, call.eip) {
                return self.as_routine(&call, helper, target, operand.value, None);
            }
        }
        if operand.kind != REL {
            return Callee::Itself(call);
        }
        let Ok(target) = u32::try_from(operand.disp()) else { return Callee::Itself(call) };
        if !self.translatable(target) {
            return Callee::Itself(call);
        }
        if let Some(helper) = self.helper_at(target, call.eip) {
            return self.as_routine(&call, helper, target, 0, None);
        }
        if self.asked.slots_shut {
            return Callee::Itself(call);
        }
        let Decoded::One(jump) = self.decode(target) else { return Callee::Itself(call) };
        let slot = jump.ops[0];
        if jump.op != JMP || jump.narrow || !is_slot(&slot, long) {
            return Callee::Itself(call);
        }
        let stub = [target, jump.length as u32];
        if let Some((helper, target)) = self.helper_by_slot(slot.value, call.eip) {
            return self.as_routine(&call, helper, target, slot.value, Some(stub));
        }
        Callee::Itself(if long { call } else { self.by_stub(call) })
    }

    /// A call of an import's stub, which jumps through its slot, as one through that slot
    /// (`thunkCall`).
    fn by_stub(&mut self, call: Ins) -> Ins {
        let target = call.ops[0].value;
        if call.ops[0].kind != REL || call.narrow || !self.translatable(target) {
            return call;
        }
        let Decoded::One(jump) = self.decode(target) else { return call };
        let slot = &jump.ops[0];
        if jump.op != JMP || jump.narrow || !is_slot(slot, false) {
            return call;
        }
        self.stubs.push([target, jump.length as u32]);
        self.called.push(Called { eip: call.eip, routine: None, slot: slot.value });
        through_slot(&call, slot.value)
    }

    /// A call of the function at `target` as what it does; its bytes decide the code as the
    /// region's own do, and so do those of the stub it was come to by.
    fn as_routine(&mut self, call: &Ins, helper: Helper, target: u32, slot: u32,
        stub: Option<[u32; 2]>) -> Callee
    {
        let kind = &ROUTINES[helper.kind as usize];
        let more = records_of(kind) - 1;
        if self.ins.n + self.extra + more >= INSTRUCTION_LIMIT {
            return Callee::Full;
        }
        let word = helper.word.filter(|_| kind.does != does::NONE).map_or(0, |at| {
            let at = target.wrapping_add(at as u32);
            let word = dword(self, at);
            // Long mode's is where it lies, from the instruction's end.
            if kind.does == does::GSCOOKIE64 { word.wrapping_add(at).wrapping_add(4) } else { word }
        });
        if let Some(stub) = stub {
            self.stubs.push(stub);
        }
        let first = target.wrapping_add(helper.first as u32);
        self.stubs.push([first, (helper.end - helper.first) as u32]);
        self.called.push(Called { eip: call.eip, slot, routine: Some(Routine { kind: helper.kind,
            lead: 0, word, slot, target: if slot == 0 { 0 } else { target } }) });
        self.extra += more;
        Callee::Routine
    }

    /// The runtime's function at `target`, if it is one.
    fn helper_at(&mut self, target: u32, eip: u32) -> Option<Helper> {
        let found = helper_at(self, target);
        // One who does not form by itself has the other form the region.
        if found.is_some() && !self.alone {
            self.nope(Why::Helper, eip);
        }
        found
    }

    /// The function an import's slot holds, where it is a runtime's with an operation of its own:
    /// it, and where it lies.
    fn helper_by_slot(&mut self, slot: u32, eip: u32) -> Option<(Helper, u32)> {
        if self.asked.slots_shut {
            return None;
        }
        let Some(target) = self.slot(slot) else { return None };
        if !self.translatable(target) {
            return None;
        }
        self.helper_at(target, eip)
            .filter(|helper| ROUTINES[helper.kind as usize].does != does::NONE)
            .map(|helper| (helper, target))
    }

    fn dword(&mut self, at: u32) -> u32 {
        dword(self, at)
    }

    /// What an import's slot holds, none for nothing or an address past 4 GiB.
    fn slot(&mut self, at: u32) -> Option<u32> {
        if self.asked.long && self.dword(at.wrapping_add(4)) != 0 {
            return None;
        }
        Some(self.dword(at)).filter(|&target| target != 0)
    }

    /// Whether the emitter has code for an instruction: at 32 bits for every one that is met.
    fn translates(&self, one: &Ins) -> bool {
        if self.asked.long {
            return translates_long(one);
        }
        // A call or a return of 16 bits, a word on the stack, is the interpreters', and so is what
        // the system's tables answer.
        !matches!(one.op, SGDT | SIDT | SLDT | STR | SMSW)
            && (!one.narrow || !matches!(one.op, CALL | RET))
    }

    /// The places the run was seen to go to from an instruction, where it was looked at.
    fn seen_from(&self, eip: u32) -> Option<T<u32>> {
        let seen = self.asked.seen;
        let mut at = 0;
        while at < seen.len() {
            let count = seen[at + 1] as usize;
            if seen[at] == eip {
                return Some(seen.part(at + 2, count));
            }
            at += 2 + count;
        }
        None
    }

    fn hot(&self, eip: u32, target: u64) -> bool {
        self.seen_from(eip).is_some_and(|places| places.items().iter()
            .any(|&place| place as u64 == target))
    }

    /// The callees an indirect call is formed with: those it was seen to go to, or the leaf its
    /// fixed slot holds.
    fn predict(&mut self, call: &Ins, exit: u32) {
        let listed = self.seen_from(call.eip);
        self.exits[exit].quiet |= listed.is_some_and(|places| places.len() == 0);
        let first = self.targets.n as u32;
        let seen = listed.is_some_and(|places| places.len() > 0);
        if let (true, Some(places)) = (seen, listed) {
            places.items().iter().for_each(|&place| { self.targets.push(place as u64); });
        } else {
            let operand = &call.ops[0];
            if !is_slot(operand, self.asked.long) {
                return;
            }
            let Some(target) = self.slot(operand.value) else { return };
            if self.stopped(target) || self.never_met(target)
                || self.is_leaf(target, false).is_err() {
                return;
            }
            self.targets.push(target as u64);
        }
        let count = (self.targets.n as u32 - first) as u16;
        self.exits[exit] = Exit { predicted: true, first, count, ..self.exits[exit] };
        self.follow_seen(exit, true, seen);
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
        let before = (0..block.count).find(|&k| self.ins[block.first + k] == at).unwrap_or(0);
        if before == 0 {
            return false;
        }
        let tail = self.add_block(at);
        let fresh = self.blocks[tail].exit;
        self.blocks[tail] = Forming { start: at, first: block.first + before,
            count: block.count - before, ..block };
        self.set_exit(fresh, Kind::Fallthrough, at, &[at as u64]);
        self.blocks[index] = Forming { end: at, count: before, exit: fresh, ..block };
        if self.starts[self.find(block.start)].held {
            let row = self.find(at);
            self.starts[row].held = true;
            self.predicted_blocks += 1;
        }
        true
    }

    /// The table an indirect jump goes by, where its index is bounded.
    fn switch_table(&mut self, index: usize) -> bool {
        self.sought = true;
        if self.asked.long { self.switch_table_long(index) } else { self.switch_table_short(index) }
    }

    fn switch_table_short(&mut self, index: usize) -> bool {
        let block = self.blocks[index];
        let last = block.count - 1;
        let jump = self.one(block.first + last);
        let operand = jump.ops[0];
        if operand.size != 4 || operand.base >= 0 || operand.index < 0 || operand.scale != 4 {
            return false;
        }
        if let Some(mask) = self.masked(&block, operand.index, last) {
            let count = mask.wrapping_add(1);
            return count != 0 && count <= SWITCH_ENTRIES && self.take_table(&jump, count);
        }
        // Else by a compare in a block that branches here: of the index itself, or of the memory a
        // `mov` at this block's start loads it from. Writes to other registers may stand between.
        let load = self.one(block.first);
        let loads = last > 0 && load.op == MOV && load.ops[0].is_reg(4)
            && load.ops[0].reg == operand.index && load.ops[1].kind == MEM;
        if !self.preserves(&block, loads as u32..last, operand.index, -1) {
            return false;
        }
        let tested = if loads { load.ops[1] }
            else { Operand { kind: REG, size: 4, reg: operand.index, ..NONE } };
        let Some(count) = self.bound_of(&block, &tested, |a, b| a == b) else { return false };
        self.take_table(&jump, count)
    }

    /// The mask an index has its low bits taken by in its own block, before the instruction at
    /// `up_to` and with writes to other registers alone past it.
    fn masked(&self, block: &Forming, index: i8, up_to: u32) -> Option<u32> {
        for k in (0..up_to).rev() {
            let one = self.one(block.first + k);
            let (into, by) = (&one.ops[0], &one.ops[1]);
            if one.op == AND && into.kind == REG && into.size >= 4 && into.reg == index
                && by.kind == IMM {
                return Some(by.value);
            }
            if !(plain(&one) && into.reg != index) {
                return None;
            }
        }
        None
    }

    /// How many entries a compare of `tested` leaves a switch, in a block that branches to this
    /// one, with nothing that writes what it is made of between.
    fn bound_of(&self, block: &Forming, tested: &Operand, same: fn(&Operand, &Operand) -> bool)
        -> Option<u32>
    {
        let start = block.start as u64;
        let held = if tested.kind == MEM { tested.base } else { tested.reg };
        for k in 0..self.blocks.n {
            let guard = self.blocks[k];
            let way = self.exits[guard.exit];
            let falls = way.next == start;
            let jumps = way.count > 0 && self.targets[way.first] == start;
            if way.kind != Kind::Jcc || !falls && !jumps {
                continue;
            }
            let last = guard.count - 1;
            let look = |at: u32| self.one(guard.first + at);
            let Some(at) = (0..last).rev().find(|&at| look(at).w != 0) else { continue };
            let compare = look(at);
            let above = match look(last).cc {
                ABOVE if falls => 1,
                NOT_BELOW if falls => 0,
                NOT_ABOVE if jumps => 1,
                BELOW if jumps => 0,
                _ => continue,
            };
            if compare.op != CMP || compare.ops[1].kind != IMM || !same(tested, &compare.ops[0])
                || !self.preserves(&guard, at + 1..last, held, tested.index) {
                continue;
            }
            let count = compare.ops[1].value as u64 + above;
            if count > 0 && count <= SWITCH_ENTRIES as u64 {
                return Some(count as u32);
            }
        }
        None
    }

    /// Whether a block's instructions of a range write other registers alone.
    fn preserves(&self, block: &Forming, mut range: core::ops::Range<u32>, first: i8, second: i8)
        -> bool
    {
        range.all(|k| {
            let one = self.one(block.first + k);
            plain(&one) && (first < 0 || one.ops[0].reg != first)
                && (second < 0 || one.ops[0].reg != second)
        })
    }

    /// Whether there is room for one table more, of `count` entries; else the region is left.
    fn has_room(&mut self, count: u32, eip: u32) -> bool {
        let room = self.table_entries.n + count as usize <= self.table_entries.t.len()
            && self.tables.n < self.tables.t.len();
        if !room {
            self.nope(Why::Room, eip);
        }
        room
    }

    /// The `count` entries of the table a jump goes through, read as data.
    fn take_table(&mut self, jump: &Ins, count: u32) -> bool {
        if !self.has_room(count, jump.eip) {
            return false;
        }
        let operand = jump.ops[0];
        let first = self.table_entries.n as u32;
        for k in 0..count {
            let entry = self.dword(operand.value.wrapping_add(4 * k));
            self.table_entries.push(entry);
        }
        self.tables.push(Table { index: operand.index as u8, address: operand.value, first,
            count, wide: false, before: 0 });
        true
    }

    /// Counts an instruction or a call in a block, its last.
    fn took(&mut self, index: usize, one: &Ins) {
        self.ins.push(one.eip);
        self.blocks[index].count += 1;
        self.blocks[index].end = one.eip.wrapping_add(one.length as u32);
        self.predicted_bytes += if self.predicting { one.length as usize } else { 0 };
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
                || self.depth == 0 && eip != self.entry 
                    && (self.stopped(eip) || self.waiting.items().contains(&eip)
                        || self.unmet.items().contains(&eip))) {
                self.set_exit(exit, Kind::Fallthrough, eip, &[eip as u64]);
                self.follow(exit, false);
                return false;
            }
            let apart = if self.predicting { 0 } else { self.predicted_bytes };
            if self.ins.n + self.extra >= INSTRUCTION_LIMIT || *bytes >= bytes_most + apart {
                self.set_exit(exit, Kind::Cut, eip, &[]);
                return true;
            }
            let mut one = match self.decode(eip) {
                Decoded::One(one) => one,
                Decoded::Refused(opcode) if self.alone => {
                    self.refused.push(opcode as u32);
                    self.set_exit(exit, Kind::Refused, eip, &[]);
                    return false;
                }
                Decoded::Refused(_) => {
                    self.nope(Why::Undecodable, eip);
                    return false;
                }
            };
            let end = eip as u64 + one.length as u64;
            if end > 1 << 32 {
                // Across the end of the 4 GiB: the interpreter's.
                self.set_exit(exit, Kind::Cut, eip, &[]);
                return false;
            }
            if end == 1 << 32 {
                self.nope(Why::Forming, eip);
                return false;
            }
            if one.op == CALL && helpers::any() {
                match self.look_at_callee(one) {
                    Callee::Itself(call) => one = call,
                    Callee::Full => {
                        self.set_exit(exit, Kind::Cut, eip, &[]);
                        return true;
                    }
                    Callee::Routine => {
                        self.took(index, &one);
                        *bytes += one.length as usize;
                        eip = end as u32;
                        continue;
                    }
                }
            } else if one.op == CALL && !self.asked.long {
                one = self.by_stub(one);
            }
            if !self.translates(&one) {
                self.set_exit(exit, Kind::Cut, eip, &[]);
                return false;
            }
            // Two instructions of zeros in a row are a page's fill, not code.
            if one.length == 2 && self.zeros(eip) {
                let count = self.blocks[index].count;
                let before = if count > 0 { Some(self.one(self.ins.n as u32 - 1)) } else { None };
                match before {
                    _ if !self.alone => self.nope(Why::Undecodable, eip),
                    Some(before) if before.length == 2 && self.zeros(before.eip) => {
                        self.ins.n -= 1;
                        self.blocks[index].count = count - 1;
                        self.blocks[index].end = before.eip;
                        *bytes -= 2;
                        self.refused.push(ZEROS);
                        self.set_exit(exit, Kind::Refused, before.eip, &[]);
                        return false;
                    }
                    _ => {}
                }
            }
            if self.why.0 != Why::Emitted {
                return false;
            }
            self.took(index, &one);
            *bytes += one.length as usize;
            eip = end as u32;
            self.overlapping |= end > limit;
            if !self.exit_of(&one, exit) {
                continue;
            }
            let kind = self.exits[exit].kind;
            // Not an import's fixed slot. Of long mode a table's entry is made an address first.
            let indexed = if one.ops[0].kind == MEM { one.ops[0].index >= 0 } else { self.asked.long };
            if kind == Kind::Indirect && one.op == JMP && indexed && self.switch_table(index) {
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
                        let target = self.targets[way.first + k];
                        bits | ((cold(target, one.eip) && !self.hot(one.eip, target)) as u8) << k
                    });
                    // Named with no target, its samples showed it cold: sampled no more.
                    self.exits[exit].quiet |= self.exits[exit].cold != 0
                        && self.seen_from(one.eip).is_some_and(|places| places.len() == 0);
                }
                self.follow(exit, false);
            } else if one.op == CALL || kind == Kind::Trap && one.opcode != INT3 {
                self.follow(exit, false);
                if kind == Kind::Call {
                    self.follow(exit, true);
                } else if kind == Kind::Indirect {
                    self.predict(&one, exit);
                    if !self.exits[exit].predicted {
                        self.exits[exit].apart = apart::UNPREDICTED;
                    }
                }
            }
            return false;
        }
    }

    fn left(&self, arena: &mut Arena, bytes: usize, full: bool) -> Left {
        let told = self.asked.stops;
        let mut stops = arena.list(told.len() + self.waiting.n + self.unmet.n);
        for list in [told.items(), self.waiting.items(), self.unmet.items()] {
            for &stop in list {
                let at = stops.items().partition_point(|&held| held < stop);
                if at == stops.n || stops[at] != stop {
                    stops.push(stop);
                    stops.t.items_mut()[at..stops.n].rotate_right(1);
                }
            }
        }
        let past = self.sought || self.capped
            || self.starts.n - 1 > self.asked.blocks.min(BLOCK_LIMIT) || bytes >= self.asked.bytes;
        let cut = |block: &Forming| self.exits[block.exit].kind == Kind::Cut
            && stops.items().binary_search(&block.end).is_ok();
        let stubs = filled(arena.settle(self.stubs.t.part(0, self.stubs.n)));
        let refused = arena.settle(self.refused.t.part(0, self.refused.n));
        let mut bases = arena.settle(self.based.t.part(0, self.based.n));
        bases.items_mut().sort_unstable();
        let moved = self.late && past || full && self.blocks.items().iter().any(cut);
        Left { stops, stubs, refused, bases, moved }
    }

    fn run(&mut self, entry: u32) -> (usize, bool) {
        let mut bytes = 0;
        let mut capped = false;
        self.candidate = entry;
        loop {
            let start = self.candidate;
            self.form_at(start, &mut bytes, &mut capped);
            if self.why.0 != Why::Emitted || self.blocks.n >= BLOCK_LIMIT
                || !(self.next() || self.goes_on() && self.next()) {
                break;
            }
        }
        self.capped = capped;
        (bytes, capped || self.blocks.n >= BLOCK_LIMIT)
    }

    /// Forms the block at `start`, where the region has none and has room for it.
    fn form_at(&mut self, start: u32, bytes: &mut usize, capped: &mut bool) {
        let leaf = self.calling;
        if leaf {
            let its = if self.stopped(start) || self.never_met(start) { Err(apart::ELSEWHERE) }
                else { self.is_leaf(start, self.depth <= 1) };
            if let Err(why) = its {
                let exit = &mut self.exits[self.leaving];
                if exit.apart == 0 {
                    exit.apart = why;
                }
                return;
            }
        }
        if self.why.0 != Why::Emitted {
            return;
        }
        let row = self.find(start);
        if row != 0 && self.starts[row].block != 0 {
            self.starts[row].fell |= self.falls;
            return;
        }
        if row == 0 && self.starts.n > BLOCK_LIMIT {
            *capped = true;
            return;
        }
        let inside = self.containing(start);
        if inside >= 0 {
            if self.split(inside as usize, start) {
                let row = self.find(start);
                self.starts[row].fell = true;
                return;
            }
        }
        if self.depth == 0 && !leaf && start != self.entry && self.waits(start) {
            return;
        }
        // A jump into an instruction: the bytes are two blocks', each its own way.
        self.overlapping |= inside >= 0;
        // The caller goes first, so its callees cannot cut its loops; a predicted callee has room
        // of its own, and its blocks are not counted against the others'.
        let twice = 1 + (self.depth == 0) as usize;
        let predicting = self.predicting;
        let (blocks_most, bytes_most) = if predicting {
            (self.asked.blocks + 32 * LEAF_BLOCKS, self.asked.bytes + 32 * LEAF_BYTES)
        } else {
            (self.asked.blocks * twice, self.asked.bytes * twice)
        };
        let blocks_now = self.blocks.n - if predicting { 0 } else { self.predicted_blocks };
        if blocks_now >= blocks_most {
            *capped = true;
            return;
        }
        if !self.translatable(start)
            || self.depth == 0 && start != self.entry && self.stopped(start) {
            return;
        }
        if leaf && !(row != 0 && self.starts[row].promised) {
            let owed = self.starts.items()[1..].iter()
                .filter(|start| start.block == 0 && (predicting || !start.held)).count();
            let mut more = 0;
            for k in 0..self.seen.n {
                more += (self.find(self.seen[k]) == 0) as usize;
            }
            if blocks_now + owed + more > blocks_most || self.starts.n + more > BLOCK_LIMIT + 1 {
                *capped = true;
                return;
            }
            for k in 0..self.seen.n {
                let row = self.row(self.seen[k]);
                self.starts[row].promised = true;
                self.starts[row].held |= predicting;
            }
        }
        let falls = self.falls;
        if predicting {
            let row = self.row(start);
            self.starts[row].held = true;
            self.predicted_blocks += 1;
        }
        *capped |= self.form_block(start, bytes, bytes_most);
        let row = self.find(start);
        self.starts[row].fell |= falls;
    }
}

/// A dword at an address of its own, as an import's slot is.
fn is_slot(operand: &Operand, long: bool) -> bool {
    operand.kind == MEM && operand.size == if long { 8 } else { 4 } && operand.base < 0
        && operand.index < 0 && !operand.segmented() && !operand.short()
        // `call [rip + d]`, within the 4 GiB its code lies in.
        && (!long || operand.long() && (0..=(1 << 32) - 8).contains(&operand.disp()))
}

/// Whether the emitter has code for one of long mode (`translatesLong` of `long-ops.js`): a block
/// ends before any other, which the interpreter runs.
fn translates_long(one: &Ins) -> bool {
    let (is, operands) = (long::OPS[one.op as usize], one.operands());
    let own = |fact: u8| is & fact != 0;
    let flat = || operands.iter().all(|one| one.kind != MEM || one.long() && !one.segmented());
    if one.lock && (!own(long::LOCKED) || !one.memory)
        || matches!(one.op, JMP | CALL) && operands[0].kind != REL && operands[0].size != 8 {
        return false;
    }
    if is_x87(one) {
        return !own(long::X87_LEFT) && flat();
    }
    if own(long::SIMD_QUAD) || one.names(XMM) || one.names(MM) {
        let quad = operands.iter().any(|one| one.is_reg(8));
        if own(long::SIMD_LEFT) || quad && !own(long::SIMD_QUAD) {
            return false;
        }
    } else if own(long::STRING) {
        return flat();
    } else if one.op == OUT {
        return operands[0].kind == REG && operands[1].size == 4;
    } else if !own(long::OWN) {
        return false;
    }
    operands.iter().all(|operand| match operand.kind {
        REG => operand.size > 0,
        XMM | MM | IMM | REL => true,
        MEM => operand.long() || one.op == LEA,
        _ => false,
    })
}

/// The conditions a switch's bound is tested by, as a `jcc`'s last four bits.
const BELOW: u8 = 2;
const NOT_BELOW: u8 = 3;
const NOT_ABOVE: u8 = 6;
const ABOVE: u8 = 7;

/// What `goes_on` notes of a block: of the entry's own function, its ways looked at, on a way back
/// to the entry, left by code that never ran.
const OWN: u8 = 1;
const SEEN: u8 = 2;
const BACK: u8 = 4;
const LEAVES: u8 = 8;

/// An instruction's `faults` (`decode/table.js`): it goes to the host, or always faults.
const TRAPS: u8 = 2;
const INVALID: u8 = 3;
const INT3: u16 = 0xcc;

/// Whether a conditional branch of a callee goes too far to be followed: to code kept apart for
/// being seldom run.
fn cold(target: u64, eip: u32) -> bool {
    (target as i64 - eip as i64).abs() > COLD_REACH
}

/// Whether an instruction writes a register and nothing else but flags.
fn plain(one: &Ins) -> bool {
    matches!(one.op, MOV | MOVZX | MOVSX | MOVSXD | LEA | ADD | SUB | AND | OR | XOR | INC | DEC | NOT | NEG
        | SHL | SHR | SAR | IMUL) && one.ops[0].kind == REG && !(one.op == IMUL && one.n == 1)
}

/// A region's hash as it is mixed (`mixLanes`).
struct Lanes {
    fnv: u32,
    position: u32,
    place: u32,
}

impl Lanes {
    fn byte(&mut self, byte: u32) {
        self.fnv = (self.fnv ^ byte).wrapping_mul(0x01000193);
        self.position = (self.position ^ byte ^ self.place & 0xff).wrapping_mul(0x01000193);
        self.place += 1;
    }

    fn word(&mut self, word: u32) {
        word.to_le_bytes().iter().for_each(|&byte| self.byte(byte as u32));
    }

    fn code(&mut self, f: &mut Former, start: u32, end: u32) {
        (start..end).for_each(|address| self.byte(f.read(address) as u32));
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

/// `form` for the first time (`runtime/first-form.js`): what never ran is left out; a region that
/// is to be formed again is, with the stops found; and one that has code others hold is, stopped
/// there. Answers how many stops it was given of code never run, and of code held.
pub fn form_first(arena: &mut Arena, text: Text, entry: u32, top: u32, asked: Asked)
    -> Result<(Region, Left, [u32; 2]), (Why, u32)>
{
    let mark = arena.mark();
    let (mut region, mut left) = form(arena, text, entry, asked, true)?;
    let unmet = if asked.ran.is_none() { 0 } else { (left.stops.n - asked.stops.len()) as u32 };
    // What a switch's table lies by is the program's as the region was formed first.
    let mut bases = [[0; 2]; REGISTERS];
    let count = left.bases.len();
    bases[..count].copy_from_slice(left.bases.items());
    let mut again = Asked { ran: None, bases: T::over(bases.as_mut_ptr(), count), ..asked };
    if left.moved {
        arena.back_to(mark);
        again.stops = arena.settle(left.stops.t.part(0, left.stops.n));
        (region, left) = form(arena, text, entry, again, true)?;
    }
    let Some(held) = asked.held else { return Ok((region, left, [unmet, 0])) };
    let stops = stops_of(arena, &region, &left, held, top, asked.once);
    let found = stops.n as u32;
    if found > 0 {
        let mut all: Vek<u32> = arena.list(stops.n + left.stops.n);
        for list in [stops, left.stops] {
            list.items().iter().for_each(|&stop| { all.push(stop); });
        }
        arena.back_to(mark);
        again.stops = arena.settle(all.t);
        (region, left) = form(arena, text, entry, again, true)?;
    }
    Ok((region, left, [unmet, found]))
}

/// The region from `entry`, or why it is not this emitter's. `alone`: for another to emit.
pub fn form(arena: &mut Arena, text: Text, entry: u32, asked: Asked, alone: bool)
    -> Result<(Region, Left), (Why, u32)>
{
    forget_met();
    let mark = arena.aside_mark();
    let mut f = Former {
        alone,
        asked,
        entry,
        text,
        ins: working(arena, INSTRUCTION_LIMIT),
        blocks: working(arena, BLOCK_LIMIT + 1),
        exits: working(arena, BLOCK_LIMIT + 2),
        targets: working(arena, TARGETS),
        tables: working(arena, 64),
        table_entries: working(arena, 8 * SWITCH_ENTRIES as usize),
        pending: working(arena, 3 * BLOCK_LIMIT + 2),
        heads: [-1; 3],
        tails: [-1; 3],
        sorted: working(arena, BLOCK_LIMIT + 1),
        starts: working(arena, BLOCK_LIMIT + 2),
        buckets: arena.aside_table(BUCKETS, 0),
        spans: working(arena, BLOCK_LIMIT),
        reads: working(arena, 1024),
        granted: working(arena, 1024),
        last_page: u32::MAX,
        seen: working(arena, LEAF_BLOCKS + 2),
        work: working(arena, TARGETS),
        why: (Why::Emitted, 0),
        depth: 0,
        calling: false,
        leaving: 0,
        refused: working(arena, BLOCK_LIMIT + 1),
        overlapping: false,
        falls: false,
        cased: false,
        waiting: working(arena, TARGETS),
        unmet: working(arena, TARGETS),
        judged: false,
        open: false,
        late: false,
        sought: false,
        capped: false,
        predicting: false,
        predicted_blocks: 0,
        predicted_bytes: 0,
        heated: false,
        stubs: working(arena, 2 * CALLS),
        called: working(arena, CALLS),
        extra: 0,
        based: working(arena, REGISTERS),
        candidate: entry,
    };
    // Row 0 is no start, and exit 0 the one a leaf's instructions are looked at with.
    f.starts.push(Start { address: 0, link: 0, block: 0, promised: false, fell: false,
            held: false, noted: 0 });
    f.new_exit();
    let (bytes, full) = f.run(entry);
    if f.why.0 != Why::Emitted {
        arena.aside_to(mark);
        return Err(f.why);
    }
    let mut blocks: T<Block> = arena.room(f.sorted.n);
    for k in 0..f.sorted.n {
        let Forming { start, end, first, count, exit } = f.blocks[f.sorted[k] as usize];
        blocks[k] = Block { start: start as u64, end: end as u64, first, count,
            exit: f.exits[exit] };
    }
    // A call none of whose callees was formed in after all goes out as any other.
    for block in blocks.items_mut() {
        let Exit { first, count, .. } = block.exit;
        let mut targets = f.targets.items()[first as usize..][..count as usize].iter();
        if block.exit.kind == Kind::Indirect && block.exit.predicted
            && !targets.any(|&target| f.starts[f.find_way(target)].block != 0) {
            block.exit = Exit { predicted: false, count: 0, ..block.exit };
        }
    }
    // The hash asks for its bytes as the walk did.
    let mut lanes = Lanes { fnv: 0x811c9dc5, position: 0x050c5d1f, place: 0 };
    for block in blocks.items() {
        lanes.code(&mut f, block.start as u32, block.end as u32);
    }
    for Block { exit, .. } in blocks.items() {
        if exit.predicted {
            f.targets.items()[exit.first as usize..][..exit.count as usize].iter()
                .for_each(|&target| lanes.word(target as u32));
        }
        if exit.quiet {
            lanes.word(0);
        }
    }
    for k in 0..f.tables.n {
        let table = f.tables[k];
        lanes.code(&mut f, table.address, table.address + table.bytes());
    }
    // The slots its calls were formed as a routine through, then each stub and routine once, by
    // its address: their bytes decide the code as the region's own do.
    let mut slot = 0;
    while let Some(next) = f.called.items().iter().filter_map(|call| call.routine)
        .map(|routine| routine.slot).filter(|&next| next > slot).min() {
        slot = next;
        lanes.code(&mut f, slot, slot.wrapping_add(if asked.long { 8 } else { 4 }));
    }
    f.stubs.t.items_mut()[..f.stubs.n].sort_unstable();
    let met = core::mem::replace(&mut f.stubs.n, 0);
    for k in 0..met {
        let [at, length] = f.stubs.t[k];
        if f.stubs.n == 0 || f.stubs[f.stubs.n - 1][0] != at {
            f.stubs.push([at, length]);
            lanes.byte(0x48);
            lanes.code(&mut f, at, at + length);
        }
    }
    let mut pages: Vek<u32> = working(arena, 2 * BLOCK_LIMIT);
    let mut span = |start: u32, end: u32| {
        if end > start {
            (start >> 12..=(end - 1) >> 12).for_each(|page| add_page(&mut pages, page));
        }
    };
    blocks.items().iter().for_each(|block| span(block.start as u32, block.end as u32));
    f.stubs.items().iter().for_each(|&[at, length]| span(at, at + length));
    f.tables.items().iter().for_each(|table| span(table.address, table.address + table.bytes()));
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
    let left = f.left(arena, bytes, full);
    let kept = |arena: &mut Arena, list: Vek<u32>| filled(arena.settle(list.t.part(0, list.n)));
    let targets = with_room(arena, f.targets.items());
    let mut region = Region {
        entry,
        long: asked.long,
        blocks,
        ins: Vek::none(),
        called: arena.settle(f.called.t.part(0, f.called.n)),
        targets,
        tables: filled(arena.settle(f.tables.t.part(0, f.tables.n))),
        table_entries: kept(arena, f.table_entries),
        bytes,
        full,
        hash: [lanes.position, lanes.fnv],
        pages: kept(arena, pages),
        reads: kept(arena, f.reads),
        granted: kept(arena, f.granted),
        sources: filled(arena.settle(f.spans.t.part(0, f.spans.n))),
        source_bytes,
    };
    arena.aside_to(mark);
    // The records, now that what found them is given back.
    region.decode(arena, text, f.ins.n + f.extra);
    Ok((region, left))
}

impl Region {
    /// The records of its instructions, by its blocks, its calls formed as something else and the
    /// code: `most` at most.
    pub fn decode(&mut self, arena: &mut Arena, text: Text, most: usize) {
        self.ins = arena.list(most);
        for block in self.blocks.items_mut() {
            let mut eip = block.start as u32;
            block.first = self.ins.n as u32;
            while eip != block.end as u32 {
                let one = text.one(eip, self.called.items(), self.long);
                match self.called.items().iter().find(|call| call.eip == eip) {
                    Some(&Called { routine: Some(routine), .. }) => {
                        let _ = expand(&mut self.ins, &one, routine, self.long);
                    }
                    _ => { self.ins.push(one); }
                }
                eip = one.next();
            }
            block.count = self.ins.n as u32 - block.first;
        }
        arena.trim(&mut self.ins);
    }
}

/// A region's targets with room for those of the callees' copies (`sites.rs`): a site's own list
/// may stand beside the one it was formed with.
pub fn with_room(arena: &mut Arena, from: &[u64]) -> Vek<u64> {
    let mut targets = arena.list(2 * from.len() + 16 * SITE_BLOCKS as usize + 64);
    from.iter().for_each(|&target| { targets.push(target); });
    targets
}

fn filled<E: Copy>(t: T<E>) -> Vek<E> {
    Vek { t, n: t.len() }
}
