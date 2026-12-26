/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! edges - a region's ways from block to block (`emit/edges.js`, `BlockIndex` of `region.js`),
//! and the order its blocks are laid out in, with its loops (`structureOf` of
//! `emit/region.js`).

use crate::arena::{Arena, Vek, T};
use crate::shape::{Block, Kind, Region, SITE};

pub const JUMP: u8 = 1;
pub const FLAGS: u8 = 2;
pub const WINDOW: u8 = 4;
pub const RESET: u8 = 8;
pub const TEST: u8 = 16;
pub const HINT: u8 = 32;

/// Which block starts at an address.
#[derive(Clone, Copy)]
pub struct Index {
    blocks: T<Block>,
    mask: u32,
    rows: T<i32>,
}

impl Index {
    pub fn over(arena: &mut Arena, blocks: T<Block>) -> Self {
        let count = blocks.len() as u32;
        let mask = (2 * count + 1).next_power_of_two() - 1;
        let mut out = Index { blocks, mask, rows: arena.table((mask + 1 + count) as usize, 0) };
        for i in 0..count {
            let bucket = out.bucket(blocks[i].start);
            out.rows[mask + 1 + i] = out.rows[bucket];
            out.rows[bucket] = i as i32 + 1;
        }
        out
    }

    fn bucket(&self, start: u64) -> u32 {
        (start as u32 ^ (start >> 48) as u32).wrapping_mul(0x9e3779b1) >> 12 & self.mask
    }

    /// The block's place, or -1.
    pub fn get(&self, start: u64) -> i32 {
        let mut at = self.rows[self.bucket(start)];
        while at > 0 {
            if self.blocks[at - 1].start == start {
                return at - 1;
            }
            at = self.rows[self.mask as i32 + at];
        }
        -1
    }
}

/// Lists of blocks, one a block: `to[first[i]..first[i + 1]]`.
#[derive(Clone, Copy)]
pub struct Paths {
    pub count: usize,
    pub first: T<i32>,
    pub to: T<i32>,
}

impl Paths {
    pub const fn none() -> Self {
        Paths { count: 0, first: T::none(), to: T::none() }
    }

    pub fn of(&self, at: usize) -> core::ops::Range<usize> {
        self.first[at] as usize..self.first[at + 1] as usize
    }
}

/// The addresses a callee's `ret` goes back to within the region, one list a block.
#[derive(Clone, Copy)]
pub struct Returns {
    head: T<i32>,
    /// An address and the next row, or -1.
    rows: Vek<(u64, i32)>,
}

impl Returns {
    fn add(&mut self, block: usize, address: u64) {
        let row = self.rows.n as i32;
        let mut at = self.head[block];
        if at < 0 {
            self.head[block] = row;
        } else {
            loop {
                if self.rows[at].0 == address {
                    return;
                }
                if self.rows[at].1 < 0 {
                    break;
                }
                at = self.rows[at].1;
            }
            self.rows[at].1 = row;
        }
        self.rows.push((address, -1));
    }

    pub fn count(&self) -> usize {
        self.rows.n
    }

    /// The first row of a block's list, by its place as formed.
    pub fn first(&self, block: i32) -> i32 {
        if block < 0 { -1 } else { self.head[block] }
    }

    pub fn row(&self, at: i32) -> (u64, i32) {
        self.rows[at]
    }
}

/// Where each callee formed in the region returns to (`inlineReturns`).
pub fn returns_of(arena: &mut Arena, region: &Region, index: &Index) -> Returns {
    let blocks = region.blocks;
    let count = blocks.len();
    let mark = arena.aside_mark();
    let seen: T<i32> = arena.aside_table(count, 0);
    let work: T<i32> = arena.aside(count);
    let mut out = Returns { head: arena.table(count, -1), rows: arena.list(count * 16 + 256) };
    for caller in 0..count {
        let block = &blocks[caller];
        let next = block.exit.next;
        if index.get(next) < 0 {
            continue;
        }
        let mark = caller as i32 + 1;
        let mut left = 0;
        let queue = move |start: u64, left: &mut usize| {
            let (mut seen, mut work) = (seen, work);
            let at = index.get(start);
            if at >= 0 && seen[at] != mark {
                seen[at] = mark;
                work[*left] = at;
                *left += 1;
            }
        };
        for &target in region.callees(block) {
            queue(target, &mut left);
        }
        while left > 0 {
            left -= 1;
            let at = work[left] as usize;
            let on = &blocks[at];
            let goes = matches!(on.exit.kind, Kind::Fallthrough | Kind::Jump | Kind::Jcc
                | Kind::Loop);
            if on.exit.kind == Kind::Ret {
                out.add(at, next);
                continue;
            }
            if goes {
                for &target in region.targets(on) {
                    queue(target, &mut left);
                }
            }
            if if goes { on.exit.kind != Kind::Jump }
                else { !region.callees(on).is_empty() } {
                queue(on.exit.next, &mut left);
            }
        }
    }
    arena.trim(&mut out.rows);
    arena.aside_to(mark);
    out
}

/// A region's edges, each with what reads it, and the order its blocks are in.
#[derive(Clone, Copy)]
pub struct Edges {
    pub count: usize,
    pub original: Index,
    pub placed: T<i32>,
    pub order: T<i32>,
    pub first: T<i32>,
    pub exposed: T<u8>,
    pub to: T<i32>,
    pub uses: T<u8>,
    hints: Option<Paths>,
}

impl Edges {
    /// `call_return`: a call that leaves the region comes back to the block after it.
    pub fn over(arena: &mut Arena, region: &Region, original: Index, returns: &Returns,
        call_return: bool) -> Self
    {
        let blocks = region.blocks;
        let count = blocks.len();
        let mut bound = 0;
        for block in blocks.items() {
            bound += block.exit.count as usize + 1;
            if block.exit.table > 0 {
                bound += region.tables[block.exit.table - 1].count as usize;
            }
        }
        bound += returns.rows.n;
        let mut out = Edges {
            count,
            original,
            placed: arena.room(count),
            order: arena.room(count),
            first: arena.table(count + 1, 0),
            exposed: arena.table(count, 0),
            to: arena.room(bound),
            uses: arena.room(bound),
            hints: None,
        };
        let mut end = 0;
        for i in 0..count {
            let block = &blocks[i];
            let kind = block.exit.kind;
            out.order[i] = i as i32;
            out.placed[i] = i as i32;
            let branch = matches!(kind, Kind::Jcc | Kind::Loop);
            let falls = branch || kind == Kind::Fallthrough;
            let direct = falls || kind == Kind::Jump;
            let table = block.exit.table;
            let away = call_return && calls_out(region, block, &original);
            let jumps = direct || kind == Kind::Call || away 
                || kind == Kind::Indirect && (table > 0 || block.exit.predicted);
            out.exposed[i] = !direct as u8;
            for (k, &target) in region.targets(block).iter().enumerate() {
                let mut uses = TEST;
                if jumps {
                    uses |= JUMP;
                }
                if direct {
                    uses |= FLAGS;
                    if falls || k == 0 {
                        uses |= HINT;
                    }
                }
                if k == 0 && (direct || kind == Kind::Call) || k == 1 && branch {
                    uses |= WINDOW;
                }
                end = out.add(i, end, target, uses);
            }
            let mut uses = TEST;
            if branch || away || kind == Kind::Trap {
                uses |= JUMP;
            }
            if kind == Kind::Trap {
                uses |= RESET;
            }
            if falls {
                uses |= FLAGS | HINT;
            }
            end = out.add(i, end, block.exit.next, uses);
            let mut row = returns.head[i];
            while row >= 0 {
                let (back, next) = returns.row(row);
                let uses = if kind == Kind::Ret { WINDOW | JUMP | TEST } else { WINDOW };
                end = out.add(i, end, back, uses);
                row = next;
            }
            if table > 0 {
                for &entry in region.entries(table) {
                    end = out.add(i, end, entry as u64, RESET);
                }
            }
            out.first[i + 1] = end as i32;
        }
        out
    }

    fn add(&mut self, from: usize, end: usize, target: u64, uses: u8) -> usize {
        let at = self.original.get(target);
        if at < 0 {
            if uses & FLAGS != 0 {
                self.exposed[from] = 1;
            }
            return end;
        }
        self.to[end] = at;
        self.uses[end] = uses;
        end + 1
    }

    /// The block's place in the layout, or -1.
    pub fn get(&self, start: u64) -> i32 {
        let at = self.original.get(start);
        if at < 0 { -1 } else { self.placed[at] }
    }

    pub fn hints(&mut self, arena: &mut Arena) -> Paths {
        if self.hints.is_none() {
            self.hints = Some(self.lists(arena, HINT, true));
        }
        self.hints.unwrap()
    }

    /// The blocks each one goes to by the edges `mask` takes, or comes from.
    pub fn lists(&self, arena: &mut Arena, mask: u8, reverse: bool) -> Paths {
        let count = self.count;
        let mut first: T<i32> = arena.table(count + 1, 0);
        let mut to: T<i32> = arena.room(self.first[count] as usize);
        let mut end = 0;
        let edges = |from: usize| self.first[from] as usize..self.first[from + 1] as usize;
        if reverse {
            for k in 0..count {
                for e in edges(self.order[k] as usize) {
                    if self.uses[e] & mask != 0 {
                        first[self.placed[self.to[e]]] += 1;
                    }
                }
            }
            for i in 1..=count {
                first[i] += first[i - 1];
            }
            for i in (0..count).rev() {
                for e in edges(self.order[i] as usize) {
                    if self.uses[e] & mask != 0 {
                        let target = self.placed[self.to[e]];
                        first[target] -= 1;
                        to[first[target]] = i as i32;
                    }
                }
            }
        } else {
            for i in 0..count {
                for e in edges(self.order[i] as usize) {
                    if self.uses[e] & mask != 0 {
                        to[end] = self.placed[self.to[e]];
                        end += 1;
                    }
                }
                first[i + 1] = end as i32;
            }
        }
        // Each block once in a list.
        end = 0;
        let mut seen: T<i32> = arena.table(count, 0);
        for i in 0..count {
            let from = first[i] as usize;
            first[i] = end as i32;
            for at in from..first[i + 1] as usize {
                let value = to[at];
                if seen[value] != i as i32 + 1 {
                    seen[value] = i as i32 + 1;
                    to[end] = value;
                    end += 1;
                }
            }
        }
        first[count] = end as i32;
        Paths { count, first, to }
    }
}

/// Whether a block ends in a call to code outside the region.
pub fn calls_out(region: &Region, block: &Block, index: &Index) -> bool {
    match block.exit.kind {
        Kind::Call => index.get(region.targets(block)[0]) < 0,
        Kind::Indirect => block.exit.calls && block.exit.table == 0
            && !block.exit.predicted,
        _ => false,
    }
}

/// How a region's blocks are laid out.
#[derive(Clone, Copy)]
pub struct Layout {
    pub edges: Edges,
    /// By the place of a loop's head, the place of its last block, or -1.
    pub loops: T<i32>,
    pub looped: bool,
    pub reordered: bool,
    pub successors: Paths,
}

/// Lays the blocks out in the order of the control flow, each loop's together.
pub fn lay_out(arena: &mut Arena, region: &Region, edges: Edges, call_return: bool) -> Layout {
    let count = region.blocks.len();
    let mut out = Layout {
        edges, loops: arena.table(count, -1), looped: false, reordered: false,
        successors: Paths::none(),
    };
    let mut roots: Vek<i32> = arena.list(count + 1);
    roots.push(edges.original.get(region.entry as u64).max(0));
    let successors = edges.lists(arena, JUMP, false);
    for block in region.blocks.items() {
        // The block after a call that leaves the region is entered from outside.
        if block.start >= SITE {
            continue;
        }
        let leaves = !call_return && calls_out(region, block, &edges.original)
            || block.exit.kind == Kind::Trap || block.exit.predicted
                && region.targets(block).iter().all(|&to| edges.original.get(to) < 0);
        let back = if leaves { edges.original.get(block.exit.next) } else { -1 };
        if back >= 0 && !roots.items().contains(&back) {
            roots.push(back);
        }
    }
    order(arena, region, &mut out, successors, roots);
    for i in 0..count {
        out.reordered |= out.edges.order[i] != i as i32;
    }
    out.successors = if out.reordered { out.edges.lists(arena, JUMP, false) } else { successors };
    out
}

/// The most blocks past its head a loop is emitted as one with.
const LOOP_BLOCKS: usize = 32;

fn order(arena: &mut Arena, region: &Region, out: &mut Layout, successors: Paths,
    mut roots: Vek<i32>)
{
    let count = successors.count;
    if (0..count).all(|from| successors.of(from).all(|k| successors.to[k] >= from as i32)) {
        return;
    }
    let entry = roots[0];
    let mut graph = successors;
    let mut found = natural_loops(arena, &graph, roots);
    let mut virtual_ = -1;
    let nested = found.sizes[entry] != 0 && found.surrounds(entry, entry)
        && (0..found.heads).any(|k| {
            let head = found.order[k];
            head != entry && found.surrounds(head, entry)
        });
    if nested {
        // The entry heads a loop inside another: a node before it is the region's way in.
        virtual_ = count as i32;
        let of = successors.of(entry as usize);
        let used = successors.first[count] as usize;
        let mut first = arena.room(count + 2);
        let mut to = arena.room(used + of.len());
        first.items_mut()[..count + 1].copy_from_slice(&successors.first.items()[..count + 1]);
        first[count + 1] = (used + of.len()) as i32;
        for k in 0..used + of.len() {
            to[k] = successors.to[if k < used { k } else { of.start + k - used }];
        }
        graph = Paths { count: count + 1, first, to };
        roots[0] = virtual_;
        found = natural_loops(arena, &graph, roots);
    }
    let nodes = graph.count;
    let number = found.number;
    let mut waiting: T<i32> = arena.table(nodes, 0);
    for from in 0..nodes {
        for k in graph.of(from) {
            if number[graph.to[k]] > number[from] {
                waiting[graph.to[k]] += 1;
            }
        }
    }
    let mut ready: T<bool> = arena.room(nodes);
    for at in 0..nodes {
        ready[at] = waiting[at] == 0;
    }
    let mut heads: T<i32> = arena.table(nodes, 0);
    let mut left: T<i32> = arena.table(nodes, 0);
    let mut broken: T<bool> = arena.table(nodes, false);
    let mut depth = 0;
    let mut used = 0;
    let mut last = -1;
    while used < count {
        let inner = if depth > 0 { heads[depth - 1] } else { -1 };
        let fits = |at: i32| ready[at] && (inner < 0 || found.contains(inner, at));
        let fall = if last >= 0 && last != virtual_
            && matches!(region.blocks[last].exit.kind, Kind::Fallthrough | Kind::Jcc | Kind::Loop) {
            out.edges.original.get(region.blocks[last].exit.next)
        } else {
            -1
        };
        let pick = if fall >= 0 && fits(fall) { fall }
            else { (0..nodes as i32).find(|&at| fits(at)).unwrap_or(-1) };
        if pick < 0 {
            // Not met with natural loops; so that an order is always made.
            depth -= 1;
            broken[heads[depth]] = true;
            continue;
        }
        ready[pick] = false;
        if pick != virtual_ {
            out.edges.placed[pick] = used as i32;
            out.edges.order[used] = pick;
            used += 1;
        }
        last = pick;
        if found.sizes[pick] != 0 {
            heads[depth] = pick;
            left[depth] = found.sizes[pick];
            depth += 1;
        }
        for m in 0..depth {
            if found.contains(heads[m], pick) {
                left[m] -= 1;
            }
        }
        while depth > 0 && left[depth - 1] == 0 {
            depth -= 1;
        }
        for k in graph.of(pick as usize) {
            let next = graph.to[k];
            if number[next] > number[pick] {
                waiting[next] -= 1;
                if waiting[next] == 0 {
                    ready[next] = true;
                }
            }
        }
    }
    let mut singles = 0;
    let mut inside = waiting;
    inside.fill(0);
    for k in 0..found.heads {
        let head = found.order[k];
        if broken[head] || head == virtual_ {
            continue;
        }
        let first = out.edges.placed[head] as usize;
        let size = found.sizes[head] as usize;
        if size < 2 {
            heads[singles] = first as i32;
            singles += 1;
            continue;
        }
        let end = first + size - 1;
        let whole = end < count
            && (first..=end).all(|at| found.contains(head, out.edges.order[at]));
        if whole && size - 1 <= LOOP_BLOCKS {
            out.loops[first] = end as i32;
            out.looped = true;
            inside.items_mut()[first + 1..end + 1].fill(1);
        }
    }
    for n in 0..singles {
        let at = heads[n];
        if inside[at] != 0 {
            out.loops[at] = at;
            out.looped = true;
        }
    }
}

struct Loops {
    /// A block's place in reverse postorder.
    number: T<i32>,
    first: T<i32>,
    before: T<i32>,
    heads: usize,
    order: T<i32>,
    sizes: T<i32>,
    row: T<i32>,
    bits: T<u32>,
}

impl Loops {
    fn contains(&self, head: i32, at: i32) -> bool {
        self.bits[self.row[head] + (at >> 5)] >> (at & 31) & 1 != 0
    }

    /// Every way into `entry` comes from inside the loop.
    fn surrounds(&self, head: i32, entry: i32) -> bool {
        (self.first[entry]..self.first[entry + 1]).all(|k| self.contains(head, self.before[k]))
    }
}

fn natural_loops(arena: &mut Arena, successors: &Paths, roots: Vek<i32>) -> Loops {
    let count = successors.count;
    let mut rpo: T<i32> = arena.table(count, 0);
    let mut left = count;
    let mut state: T<u8> = arena.table(count, 0);
    let mut is_root: T<bool> = arena.table(count, false);
    for &root in roots.items() {
        is_root[root] = true;
    }
    let mut stack_at: T<i32> = arena.table(count, 0);
    let mut stack_next: T<i32> = arena.table(count, 0);
    for k in 0..roots.n + count {
        let start = if k < roots.n { roots[k] } else { (k - roots.n) as i32 };
        if state[start] != 0 {
            continue;
        }
        is_root[start] = true;
        let mut depth = 0i32;
        stack_at[0] = start;
        stack_next[0] = 0;
        state[start] = 1;
        while depth >= 0 {
            let at = stack_at[depth];
            let next = successors.first[at] + stack_next[depth];
            if next < successors.first[at + 1] {
                stack_next[depth] += 1;
                let to = successors.to[next];
                if state[to] == 0 {
                    state[to] = 1;
                    depth += 1;
                    stack_at[depth] = to;
                    stack_next[depth] = 0;
                }
                continue;
            }
            state[at] = 2;
            left -= 1;
            rpo[left] = at;
            depth -= 1;
        }
    }
    let mut number: T<i32> = arena.table(count, 0);
    let mut first: T<i32> = arena.table(count + 1, 0);
    for i in 0..count {
        number[rpo[i]] = i as i32;
        for k in successors.of(i) {
            first[successors.to[k] + 1] += 1;
        }
    }
    for i in 0..count {
        first[i + 1] += first[i];
    }
    let mut before: T<i32> = arena.table(first[count] as usize, 0);
    let mut cursor = stack_next;
    cursor.items_mut().copy_from_slice(&first.items()[..count]);
    for from in 0..count {
        for k in successors.of(from) {
            let to = successors.to[k];
            before[cursor[to]] = from as i32;
            cursor[to] += 1;
        }
    }
    let mut idom: T<i32> = arena.table(count, -2);
    for at in 0..count {
        if is_root[at] {
            idom[at] = -1;
        }
    }
    let mut changed = true;
    while changed {
        changed = false;
        for m in 0..count {
            let at = rpo[m];
            if is_root[at] {
                continue;
            }
            let mut dom = -2;
            for n in first[at]..first[at + 1] {
                let p = before[n];
                if idom[p] != -2 {
                    dom = if dom == -2 { p } else { meet(idom, number, p, dom) };
                }
            }
            if dom != idom[at] {
                idom[at] = dom;
                changed = true;
            }
        }
    }
    let mut index = is_root;
    index.fill(false);
    let mut heads = 0;
    let mut order = stack_next;
    for from in 0..count {
        for e in successors.of(from) {
            let head = successors.to[e];
            if !index[head] && number[head] <= number[from] && dominates(idom, head, from as i32) {
                index[head] = true;
                order[heads] = head;
                heads += 1;
            }
        }
    }
    let words = count.div_ceil(32);
    let mut bits: T<u32> = arena.table(words * heads, 0);
    let mut sizes: T<i32> = arena.table(count, 0);
    let mut row = rpo;
    for k in 0..heads {
        let head = order[k];
        row[head] = (k * words) as i32;
        let mut used = 1;
        stack_at[0] = head;
        bits[row[head] + (head >> 5)] |= 1 << (head & 31);
        let mut i = 0;
        while i < used {
            let at = stack_at[i];
            for e in first[at]..first[at + 1] {
                let from = before[e];
                if i == 0 && (number[from] < number[head] || !dominates(idom, head, from)) {
                    continue;
                }
                let word = row[head] + (from >> 5);
                let bit = 1 << (from & 31);
                if bits[word] & bit == 0 {
                    bits[word] |= bit;
                    stack_at[used] = from;
                    used += 1;
                }
            }
            i += 1;
        }
        sizes[head] = used as i32;
    }
    Loops { number, first, before, heads, order, sizes, row, bits }
}

fn meet(idom: T<i32>, number: T<i32>, a: i32, b: i32) -> i32 {
    let (mut x, mut y) = (a, b);
    while x != y {
        if x == -1 || y == -1 {
            return -1;
        }
        if number[x] > number[y] {
            x = idom[x];
        } else {
            y = idom[y];
        }
    }
    x
}

fn dominates(idom: T<i32>, a: i32, b: i32) -> bool {
    let mut at = b;
    while at >= 0 {
        if at == a {
            return true;
        }
        at = idom[at];
    }
    false
}
