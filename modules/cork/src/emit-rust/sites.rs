/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */


//! sites - a region with a callee several calls share copied for the loops that call it.

use crate::arena::{Arena, Vek, T};
use crate::edges::Index;
use crate::shape::{Block, Exit, Region, SITE};

const SITES: u64 = 31;
pub const SITE_BLOCKS: i32 = 24;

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
            if first + count > self.region.targets.t.len() {
                crate::out_of_room();
            }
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
