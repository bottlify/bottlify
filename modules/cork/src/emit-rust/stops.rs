/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! stops - where a region is to stop at code other regions hold (`runtime/translated-once.js`):
//! a callee, or a loop another holds whole, is called or jumped to there and not made again.

use crate::arena::{Arena, Vek, T};
use crate::edges::Index;
use crate::form::Left;
use crate::shape::{Block, Kind, Region};
use crate::x87_plan::{analyse, facts_of};
use crate::x87_stack::{is_x87, top_of};

/// The entries that run and the code they are of, in tables the engine's thread writes as they are
/// read (`runtime/held-reader.js`): whatever lies there, a look answers and comes back.
#[derive(Clone, Copy)]
pub struct Held {
    mask: u32,
    /// Where each page of the keys, the rows and the facts lies, `NOWHERE` for one out of reach.
    keys: T<u32>,
    rows: T<u32>,
    facts: T<u32>,
}

const NOWHERE: u32 = u32::MAX;
const PAGE_SHIFT: u32 = 14;
const PAGE_WORDS: u32 = 1 << PAGE_SHIFT;
/// A row's words (`runtime/entries.js`): eight, of them its address, its marks and its life.
const ROW_SHIFT: u32 = 3;
const MARKS: u32 = 2;
const LIFE: u32 = 7;
const PROBES: u32 = 1 << 12;
const ANY_TOP: u32 = crate::places::entry_hash::ANY_TOP as u32;
/// The facts' header, whose first word is how many blocks follow it (`runtime/region-facts.js`).
const HEADER: u32 = 7;

impl Held {
    /// From the words that tell the mask, how many pages of each and their places.
    pub fn at(words: *mut u32) -> Self {
        let head = T::over(words, 4);
        let (keys, rows, facts) = (head[1] as usize, head[2] as usize, head[3] as usize);
        let words = T::over(words, 4 + keys + rows + facts);
        Held { mask: words[0], keys: words.part(4, keys), rows: words.part(4 + keys, rows),
            facts: words.part(4 + keys + rows, facts) }
    }

    fn word(pages: T<u32>, at: u32) -> u32 {
        let page = (at >> PAGE_SHIFT) as usize;
        let place = if page < pages.len() { pages[page] } else { NOWHERE };
        if place == NOWHERE {
            return 0;
        }
        // Another thread may be writing it.
        unsafe { crate::arena::place::<u32>(place).add((at & (PAGE_WORDS - 1)) as usize).read_volatile() }
    }

    /// The facts of the region with an entry at an address and top.
    fn holder(&self, address: u32, top: u32) -> Option<u32> {
        let mixed = address.wrapping_mul(0x9e3779b1);
        let mut at = (mixed ^ mixed >> 15) & self.mask;
        let mut any = None;
        for _ in 0..PROBES {
            let key = Self::word(self.keys, at);
            let row = key.wrapping_sub(1);
            if key == 0 || (row >> (PAGE_SHIFT - ROW_SHIFT)) as usize >= self.rows.len() {
                break;
            }
            let row = row << ROW_SHIFT;
            if Self::word(self.rows, row) == address {
                let its = Self::word(self.rows, row + MARKS) >> 16 & 0xff;
                if its == top {
                    return self.facts_of(row);
                }
                if its == ANY_TOP {
                    any = Some(row);
                }
            }
            at = at + 1 & self.mask;
        }
        any.and_then(|row| self.facts_of(row))
    }

    fn facts_of(&self, row: u32) -> Option<u32> {
        let facts = Self::word(self.rows, row + LIFE) >> 8;
        (facts > 0 && ((facts - 1) >> PAGE_SHIFT) < self.facts.len() as u32).then(|| facts - 1)
    }

    /// Whether that region holds the code at an address: its blocks are in the order of theirs.
    fn holds(&self, facts: u32, address: u32) -> bool {
        let word = |at: u32| Self::word(self.facts, facts & !(PAGE_WORDS - 1) | at & (PAGE_WORDS - 1));
        let first = (facts & (PAGE_WORDS - 1)) + HEADER;
        let blocks = word(facts);
        if first > PAGE_WORDS || blocks > (PAGE_WORDS - first) / 2 {
            return false;
        }
        let (mut low, mut high) = (0, blocks);
        while low < high {
            let middle = (low + high) / 2;
            let (start, end) = (word(first + 2 * middle), word(first + 2 * middle + 1));
            // An end of 4 GiB is zero in a word.
            if (end != 0 || start == 0) && end <= address {
                low = middle + 1;
            } else {
                high = middle;
            }
        }
        low < blocks && word(first + 2 * low) <= address
    }
}

/// A block a call goes to; one of a function formed into its caller.
const CALLEE: u8 = 1;
const INSIDE: u8 = 2;

/// The region's blocks as its entry's function and the callees formed in.
struct Walk<'a> {
    region: &'a Region,
    index: Index,
    flags: T<u8>,
    work: T<i32>,
    member: T<u32>,
    visit: u32,
}

impl Walk<'_> {
    fn blocks(&self) -> &[Block] {
        self.region.blocks.items()
    }

    /// The callee's blocks by its own branches, past calls: so many, in `work`.
    fn body(&mut self, root: usize) -> usize {
        self.visit += 1;
        self.work[0] = root as i32;
        self.member[root] = self.visit;
        let mut count = 1;
        let mut i = 0;
        while i < count {
            let at = self.work[i] as usize;
            self.flags[at] |= INSIDE;
            let (index, visit) = (self.index, self.visit);
            let (mut member, mut work) = (self.member, self.work);
            self.region.each_way(&self.region.blocks[at], |way| {
                let to = index.get(way);
                if to >= 0 && member[to] != visit {
                    member[to] = visit;
                    work[count] = to;
                    count += 1;
                }
            });
            i += 1;
        }
        count
    }
}

/// A bit an edge: with the returns of a callee that is shared, or a switch of more cases than the
/// region has blocks, no list has a length to give it.
struct Edges {
    words: usize,
    bits: T<u32>,
}

impl Edges {
    fn over(arena: &mut Arena, walk: &mut Walk) -> Self {
        let count = walk.blocks().len();
        let words = count.div_ceil(32);
        let mut out = Edges { words, bits: arena.table(count * words, 0) };
        let (region, index) = (walk.region, walk.index);
        for at in 0..count {
            let block = &region.blocks[at];
            region.each_way(block, |way| out.add(at, index.get(way)));
            for &callee in region.callees(block) {
                let to = index.get(callee);
                if to < 0 {
                    continue;
                }
                out.add(at, to);
                let back = index.get(block.exit.next);
                if back >= 0 {
                    for k in 0..walk.body(to as usize) {
                        let one = walk.work[k] as usize;
                        if region.blocks[one].exit.kind == Kind::Ret {
                            out.add(one, back);
                        }
                    }
                }
            }
        }
        out
    }

    fn add(&mut self, at: usize, to: i32) {
        if to >= 0 {
            self.bits[at * self.words + (to as usize >> 5)] |= 1 << (to & 31);
        }
    }

    /// The first block from `from` on that `at` goes to, or -1.
    fn next(&self, at: usize, from: usize) -> i32 {
        let mut mask = u32::MAX << (from & 31);
        for word in from >> 5..self.words {
            let bits = self.bits[at * self.words + word] & mask;
            if bits != 0 {
                return (word * 32) as i32 + bits.trailing_zeros() as i32;
            }
            mask = u32::MAX;
        }
        -1
    }
}

/// The loops, their blocks linked in a circle; -1 for one on none.
fn loops(arena: &mut Arena, walk: &mut Walk) -> T<i32> {
    let edges = Edges::over(arena, walk);
    let count = walk.blocks().len();
    let mut order: T<i32> = arena.table(count, 0);
    let mut low: T<i32> = arena.table(count, 0);
    let mut stack: T<i32> = arena.table(count, 0);
    let mut cursor: T<i32> = arena.table(count, 0);
    let mut link: T<i32> = arena.table(count, -1);
    let mut work = walk.work;
    let (mut counter, mut size) = (0, 0);
    for root in 0..count {
        if order[root] != 0 {
            continue;
        }
        let mut depth = 1;
        work[0] = root as i32;
        counter += 1;
        (order[root], low[root]) = (counter, counter);
        stack[size] = root as i32;
        size += 1;
        while depth > 0 {
            let at = work[depth - 1] as usize;
            // A block goes to the last one's place past it at most.
            let to = if (cursor[at] as usize) < count { edges.next(at, cursor[at] as usize) }
                else { -1 };
            if to >= 0 {
                cursor[at] = to + 1;
                if order[to] == 0 {
                    counter += 1;
                    (order[to], low[to]) = (counter, counter);
                    stack[size] = to;
                    size += 1;
                    work[depth] = to;
                    depth += 1;
                } else if order[to] > 0 {
                    low[at] = low[at].min(order[to]);
                }
                continue;
            }
            depth -= 1;
            if depth > 0 {
                let parent = work[depth - 1];
                low[parent] = low[parent].min(low[at]);
            }
            if low[at] == order[at] {
                let cycle = stack[size - 1] != at as i32 || edges.next(at, at) == at as i32;
                let mut last = at as i32;
                loop {
                    size -= 1;
                    let one = stack[size];
                    order[one] = -1;
                    if cycle {
                        link[one] = last;
                    }
                    last = one;
                    if last == at as i32 {
                        break;
                    }
                }
            }
        }
    }
    link
}

/// Whether the callee at a block has a loop of its own, worth keeping with its caller.
fn looping(walk: &mut Walk, at: usize, link: T<i32>) -> bool {
    let count = walk.body(at);
    (0..count).any(|i| {
        let start = walk.work[i];
        let mut other = link[start];
        while other >= 0 && walk.member[other] == walk.visit {
            if other == start {
                return true;
            }
            other = link[other];
        }
        false
    })
}

/// Whether a region holds so little of the loop round a switch that what it runs leaves it: more
/// ways cut by its room than cases come in.
fn too_small_for(arena: &mut Arena, walk: &Walk, left: &Left, block: &Block) -> bool {
    let (region, index) = (walk.region, walk.index);
    let mut cut: Vek<u64> = arena.list(region.targets.n + region.blocks.len());
    for one in walk.blocks() {
        region.each_way(one, |way| {
            if index.get(way) < 0 && !u32::try_from(way).is_ok_and(|way| left.stops.items().contains(&way))
                && !cut.items().contains(&way) {
                cut.push(way);
            }
        });
    }
    // A switch names each of its cases once.
    let cases = region.targets(block).iter().filter(|&&case| index.get(case) >= 0).count();
    cut.n > cases
}

/// The stops of a region entered at a top, in order. `once`: one too small for the cases of a
/// loop's switch stops at the switch.
pub fn stops_of(arena: &mut Arena, region: &Region, left: &Left, held: Held, entry_top: u32,
    once: bool) -> Vek<u32>
{
    let count = region.blocks.len();
    let index = Index::over(arena, region.blocks);
    let mut walk = Walk { region, index, flags: arena.table(count, 0), work: arena.table(count, 0),
        member: arena.table(count, 0), visit: 0 };
    for block in region.blocks.items() {
        for &callee in region.callees(block) {
            let to = index.get(callee);
            if to >= 0 {
                walk.flags[to] |= CALLEE;
            }
        }
    }
    for at in 0..count {
        if walk.flags[at] & CALLEE != 0 {
            walk.body(at);
        }
    }
    let link = loops(arena, &mut walk);
    let facts = facts_of(region);
    let tracked = facts.active.then(|| {
        analyse(arena, region, &index, facts, entry_top as i32, true, false).states
    });
    let mut stops: Vek<u32> = arena.list(region.ins.n + count);
    for at in 0..count {
        let block = region.blocks[at];
        let (start, flags) = (block.start as u32, walk.flags[at]);
        let state = tracked.map(|states| states[at]);
        let top = state.map_or(entry_top, |state| top_of(state) as u32);
        if state.is_some_and(|state| state < 0) {
            continue;
        }
        // Whoever holds the switch of a loop that does not fit goes on from there.
        if once && region.full && block.exit.table > 0 && flags & INSIDE == 0
            && start != region.entry && held.holder(start, top).is_some()
            && too_small_for(arena, &walk, left, &block) {
            stops.push(start);
            continue;
        }
        if flags & INSIDE != 0 && flags & CALLEE == 0 || link[at] < 0 && flags & CALLEE == 0 {
            continue;
        }
        let code = region.code(&block);
        let looked = if flags & INSIDE != 0 { 1 } else { code.len().max(1) };
        for i in 0..looked {
            if i > 0 && tracked.is_some() && is_x87(&code[i - 1]) {
                break;
            }
            let address = if i > 0 { code[i].eip } else { start };
            if address == region.entry {
                continue;
            }
            let Some(holder) = held.holder(address, top) else { continue };
            if link[at] < 0 {
                if !looping(&mut walk, at, link) {
                    stops.push(address);
                }
                continue;
            }
            // The loop is another's where it holds the start of each block of it.
            let mut other = at as i32;
            while held.holds(holder, region.blocks[other].start as u32) {
                other = link[other];
                if other == at as i32 {
                    stops.push(address);
                    break;
                }
            }
        }
    }
    // Overlapping blocks can name the same instruction.
    stops.t.items_mut()[..stops.n].sort_unstable();
    let met = core::mem::replace(&mut stops.n, 0);
    for k in 0..met {
        let stop = stops.t[k];
        if stops.n == 0 || stops[stops.n - 1] != stop {
            stops.push(stop);
        }
    }
    stops
}
