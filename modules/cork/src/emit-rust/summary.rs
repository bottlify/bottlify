/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! summary - what publishing asks of a region, as the words a store keeps of it
//! (`runtime/summary.js`, `runtime/region-words.js`): a header of counts, then its blocks, pages,
//! predictions, tables, stubs, the bytes read, its calls and the starts that do nothing.

use crate::arena::{Arena, Vek, T};
use crate::decode::{Ins, IMM, REL};
use crate::edges::Index;
use crate::shape::{Block, Kind, Region};
use crate::tables::*;
use crate::x87_plan::{analyse, facts_of};
use crate::x87_stack::{top_of, State};

/// The header's places.
mod part {
    pub const BLOCKS: usize = 0;
    pub const PAGES: usize = 1;
    pub const NAMED: usize = 2;
    pub const TABLES: usize = 3;
    pub const HELPERS: usize = 4;
    pub const SOURCES: usize = 5;
    pub const CALLS: usize = 6;
    pub const EMPTIES: usize = 7;
    /// The words of the C runtime functions formed in: how often each, and its name.
    pub const CRT: usize = 8;
    pub const FLAGS: usize = 9;
    pub const BYTES: usize = 10;
    pub const HEADER: usize = 11;
}

/// What a page is to a region, and what the region is: with x87, through esp.
const OWN: u32 = 1;
const READ: u32 = 2;
const FORMABLE: u32 = 4;
const X87_CODE: u32 = 1;
const STACK: u32 = 2;

/// Whether an instruction reaches memory through esp alone.
fn through_esp(one: &Ins) -> bool {
    matches!(one.op, PUSH | CALL | PUSHAD | PUSHF | ENTER)
        || one.ops[..one.n as usize].iter().any(|operand| operand.on_stack())
}

/// What a call of `block` alone does: the jumps it goes through and what its `ret` pops, or 0
/// where it does anything (`emptyCode` of `region.js`).
fn empty_code(region: &Region, index: &Index, block: &Block) -> u32 {
    let mut at = block;
    for jumps in 0..4 {
        let [one] = region.code(at) else { return 0 };
        if one.narrow {
            return 0;
        }
        if one.op == RET {
            let popped = if one.n > 0 && one.ops[0].kind == IMM { one.ops[0].value } else { 0 };
            return if popped % 4 == 0 && popped <= 248 { jumps << 6 | (popped / 4 + 1) } else { 0 };
        }
        if one.op != JMP || one.ops[0].kind != REL {
            return 0;
        }
        let next = index.get(one.ops[0].disp() as u64);
        if next < 0 {
            return 0;
        }
        at = &region.blocks.items()[next as usize];
    }
    0
}

/// The import slots its calls were formed as a routine through, each once by address.
pub fn slots_of(region: &Region) -> impl Iterator<Item = u32> + '_ {
    let mut last = 0;
    core::iter::from_fn(move || {
        last = region.called.items().iter().filter_map(|call| call.routine)
            .map(|routine| routine.slot).filter(|&slot| slot > last).min()?;
        Some(last)
    })
}

/// Each routine made by its name, in the order they are met (`putCrt`).
fn routines_made(region: &Region, out: &mut Vek<u32>) {
    let made = || region.ins.items().iter().filter(|one| one.op == CRT)
        .map(|one| &ROUTINES[one.routine().kind as usize]);
    for (nth, what) in made().enumerate() {
        if made().take(nth).any(|before| before.does == what.does) {
            continue;
        }
        out.push(made().filter(|other| other.does == what.does).count() as u32);
        out.push(what.name.len() as u32);
        what.name.iter().for_each(|&letter| { out.push(letter as u32); });
    }
}

/// The summary of a region formed here, entered at an x87 top. `stubs`: the import stubs its calls
/// go through, each once in order.
pub fn summarise(arena: &mut Arena, region: &Region, stubs: &[[u32; 2]], entry_top: u32)
    -> T<u32>
{
    let facts = facts_of(region);
    let blocks = region.blocks.items();
    let index = Index::over(arena, region.blocks);
    let ends: T<State> = if facts.active {
        analyse(arena, region, &index, facts, entry_top as i32, true, false).ends
    } else {
        T::none()
    };
    let most = part::HEADER + 6 * blocks.len() + region.granted.n + region.reads.n + region.pages.n
        + region.targets.n + 3 * region.tables.n + 2 * stubs.len() + 3 * region.sources.n
        + 3 * region.called.len() + 20 * ROUTINES.len();
    let mut out: Vek<u32> = arena.list(most);
    (0..part::HEADER).for_each(|_| { out.push(0); });
    for block in blocks {
        out.push(block.start as u32);
        out.push(block.end as u32);
    }
    out[part::BLOCKS] = blocks.len() as u32;
    let mut from = out.n;
    let mut counted = |out: &mut Vek<u32>, part: usize, width: usize| {
        out[part] = ((out.n - from) / width) as u32;
        from = out.n;
    };
    let (own, reads, formable) = (region.pages.items(), region.reads.items(),
        region.granted.items());
    let word = |page: u32| page << 3 | if own.contains(&page) { OWN } else { 0 }
        | if reads.contains(&page) { READ } else { 0 };
    formable.iter().for_each(|&page| { out.push(word(page) | FORMABLE); });
    reads.iter().filter(|page| !formable.contains(page))
        .for_each(|&page| { out.push(word(page)); });
    own.iter().filter(|page| !formable.contains(page) && !reads.contains(page))
        .for_each(|&page| { out.push(word(page)); });
    counted(&mut out, part::PAGES, 1);
    for block in blocks {
        if block.exit.predicted {
            region.targets(block).iter().for_each(|&target| { out.push(target as u32); });
        }
        if block.exit.quiet {
            out.push(0);
        }
    }
    counted(&mut out, part::NAMED, 1);
    let table = |out: &mut Vek<u32>, address: u32, length: u32| {
        [address, 0, length].iter().for_each(|&word| { out.push(word); });
    };
    region.tables.items().iter().for_each(|one| table(&mut out, one.address, one.bytes()));
    slots_of(region).for_each(|slot| table(&mut out, slot, region.slot_bytes()));
    counted(&mut out, part::TABLES, 3);
    stubs.iter().flatten().for_each(|&word| { out.push(word); });
    counted(&mut out, part::HELPERS, 2);
    region.sources.items().iter().for_each(|&[at, length]| table(&mut out, at, length));
    counted(&mut out, part::SOURCES, 3);
    for (i, block) in blocks.iter().enumerate().filter(|(_, block)| block.exit.kind == Kind::Call) {
        // Long mode's may go past the 4 GiB its code lies in, where nothing is formed.
        let Ok(target) = u32::try_from(region.targets(block)[0]) else { continue };
        out.push(target);
        // One more than the top it is made at, and 0 where the region has no x87 to move it.
        out.push(if !facts.active { 0 } else if ends[i] < 0 { entry_top + 1 }
            else { top_of(ends[i]) as u32 + 1 });
    }
    counted(&mut out, part::CALLS, 2);
    for block in blocks.iter().filter(|one| matches!(one.exit.kind, Kind::Ret | Kind::Jump)) {
        let code = empty_code(region, &index, block);
        if code != 0 {
            out.push(block.start as u32);
            out.push(code);
        }
    }
    counted(&mut out, part::EMPTIES, 2);
    routines_made(region, &mut out);
    counted(&mut out, part::CRT, 1);
    out[part::FLAGS] = if facts.active { X87_CODE } else { 0 }
        | if region.ins.items().iter().any(through_esp) { STACK } else { 0 };
    out[part::BYTES] = region.bytes as u32;
    out.t.part(0, out.n)
}
