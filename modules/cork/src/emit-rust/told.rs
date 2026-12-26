/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */


//! told - a region as the words that tell it: one JavaScript formed, read here, and one formed
//! here (`form.rs`), written for JavaScript.

use crate::arena::{Arena, Vek, T};
use crate::decode::{decode, decode_by, Decoded, Ins, Routine};
use crate::shape::{Block, Exit, Kind, Region, Table};
use crate::sites::SITE_BLOCKS;
use crate::tables::*;
use crate::Why;

/// A region JavaScript formed, from the words that tell it - the entry, how many blocks, and
/// each: its start and end, its exit's kind and next, its targets, its switch - and the code of
/// its blocks, one after another. The instructions are decoded here. Of `long` mode an exit's next
/// and its targets take two words each, the low one first, and a switch says how wide its entries
/// are and where its index is read, one more, or 0 for at the jump.
pub fn read_formed(arena: &mut Arena, words: T<u32>, code: T<u8>, long: bool)
    -> Result<Region, (Why, u32)>
{
    let mut at = 0;
    let mut next = || {
        at += 1;
        words[at - 1]
    };
    let entry = next();
    let count = next() as usize;
    let mut blocks: T<Block> = arena.room(count);
    // A site's own list may stand beside the one told, and a copied block's.
    let most = words.len().saturating_sub(6 * count) * 2 + SITE_BLOCKS as usize * 16 + 64;
    let mut targets: Vek<u64> = arena.list(most);
    let mut tables: Vek<Table> = arena.list(64);
    let mut table_entries: Vek<u32> = arena.list(words.len());
    // The last, given back past what the code has.
    let mut ins: Vek<Ins> = arena.list(code.len() + 2 * words.len() + 1);
    let mut from = 0;
    for k in 0..count {
        let (start, end, told) = (next(), next(), next());
        let mut address = || {
            let low = next();
            low as u64 | if long { (next() as u64) << 32 } else { 0 }
        };
        let after = address();
        let first = ins.n as u32;
        // The routines its calls are made as, by the call's address, in order.
        let mut routines = if told & ROUTINE != 0 { next() } else { 0 };
        let mut routine_at = if routines > 0 { next() } else { 0 };
        let mut eip = start;
        while eip != end {
            let read = &mut |address: u32| {
                let offset = address.wrapping_sub(start) as usize + from;
                if offset < code.len() { code[offset] } else { 0xf4 }
            };
            let Decoded::One(one) = decode_by(read, eip, long) else {
                return Err((Why::Undecodable, eip));
            };
            eip = one.next();
            if routines > 0 && one.eip == routine_at {
                let routine = Routine { kind: next() as u8, lead: 0, word: next(), slot: next(),
                    target: next() };
                expand(&mut ins, &one, routine, long)?;
                routines -= 1;
                routine_at = if routines > 0 { next() } else { 0 };
                continue;
            }
            if eip.wrapping_sub(start) > end.wrapping_sub(start) {
                return Err((Why::Forming, one.eip));
            }
            ins.push(one);
        }
        from += end.wrapping_sub(start) as usize;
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
            10 => Kind::Loop,
            11 => Kind::Fault,
            _ => return Err((Why::Forming, start)),
        };
        if told & STUB != 0 {
            // The call as it is made: through the slot, at its own address and of its length.
            let slot = next();
            let bytes = [0xff, 0x15, slot as u8, (slot >> 8) as u8, (slot >> 16) as u8,
                (slot >> 24) as u8];
            let last = ins.n - 1;
            let held = ins[last];
            let through = decode(&mut |address| bytes[address.wrapping_sub(held.eip) as usize % 6],
                held.eip);
            let Decoded::One(through) = through else {
                return Err((Why::Undecodable, held.eip));
            };
            ins[last] = Ins { length: held.length, stub: true, ..through };
        }
        let held = next();
        let place = targets.n as u32;
        for _ in 0..held {
            let low = next();
            targets.push(low as u64 | if long { (next() as u64) << 32 } else { 0 });
        }
        let entries = next();
        let mut table = 0;
        if entries > 0 {
            if tables.n == tables.t.len() {
                return Err((Why::Room, start));
            }
            let (index, address) = (next() as u8, next());
            let (wide, before) = if long { (next() == 8, next()) } else { (false, 0) };
            let first = table_entries.n as u32;
            for _ in 0..entries {
                table_entries.push(next());
            }
            table = tables.push(Table { index, address, first, count: entries, wide,
                before }) as u8 + 1;
        }
        let calls = ins.n as u32 > first && ins[ins.n - 1].op == CALL;
        blocks[k] = Block {
            start: start as u64, end: end as u64, first, count: ins.n as u32 - first,
            exit: Exit { kind, calls, predicted: told & PREDICTED != 0, quiet: told & QUIET != 0,
                apart: (told >> 24) as u8, cold: (told >> 16) as u8, table, count: held as u16, first: place,
                next: after },
        };
    }
    arena.trim(&mut ins);
    Ok(Region { entry, long, blocks, ins, targets, tables, table_entries, bytes: code.len(), full: false,
        hash: [0; 2], pages: Vek::none(), reads: Vek::none(), granted: Vek::none(),
        sources: Vek::none(), source_bytes: T::none(), called: T::none() })
}

/// The instructions a call to a runtime routine is formed as, at the call's address, the last of
/// the call's length.
pub fn expand(ins: &mut Vek<Ins>, call: &Ins, told: Routine, long: bool)
    -> Result<(), (Why, u32)>
{
    let from = ins.n;
    let kind = &ROUTINES[told.kind as usize];
    formed(ins, call, kind.lead, long)?;
    if kind.does != does::NONE {
        let lead = (ins.n - from) as u8;
        ins.push(Ins::of_routine(call, 0, Routine { lead, ..told }));
    }
    formed(ins, call, kind.body, long)?;
    let last = ins.n - 1;
    ins[last] = Ins { length: call.length, ..ins[last] };
    Ok(())
}

fn formed(ins: &mut Vek<Ins>, call: &Ins, bytes: &[u8], long: bool)
    -> Result<(), (Why, u32)>
{
    let mut from = 0;
    while from < bytes.len() {
        let read = &mut |address: u32| {
            bytes.get(address.wrapping_sub(call.eip) as usize + from).copied().unwrap_or(0)
        };
        let Decoded::One(one) = decode_by(read, call.eip, long) else {
            return Err((Why::Undecodable, call.eip));
        };
        from += one.length as usize;
        ins.push(Ins { length: 0, ..one });
    }
    Ok(())
}

/// Beside an exit's kind: what the run was seen to do there.
const PREDICTED: u32 = 0x100;
const QUIET: u32 = 0x200;
const STUB: u32 = 0x400;
/// Calls of it are made as routines, which the words tell after the exit's next.
const ROUTINE: u32 = 0x800;

/// The calls of a block made as routines, by their addresses.
fn routines_of<'a>(region: &'a Region, block: &'a Block) -> impl Iterator<Item = (u32, Routine)> + 'a {
    let code = region.code(block);
    // All that is formed for one lies at its address.
    code.iter().enumerate().filter(|&(at, one)| at == 0 || code[at - 1].eip != one.eip)
        .filter_map(|(_, one)| region.called.items().iter().find(|call| call.eip == one.eip))
        .filter_map(|call| Some((call.eip, call.routine?)))
}

/// The words `read_formed` reads, of a region formed here.
pub fn tell(arena: &mut Arena, region: &Region) -> Vek<u32> {
    // The slot a block's last call goes through, where it was one of an import's stub.
    let stub = |block: &Block| region.code(block).last().filter(|last| last.stub)
        .map(|last| last.ops[0].value);
    let width = 1 + region.long as usize;
    let held = |block: &Block| 10 + width * block.exit.count as usize + 5 * routines_of(region, block).count()
        + if block.exit.table > 0 { 4 + region.entries(block.exit.table).len() } else { 0 };
    let mut words = arena.list(2 + region.blocks.items().iter().map(held).sum::<usize>());
    words.push(region.entry);
    words.push(region.blocks.len() as u32);
    for block in region.blocks.items() {
        let exit = &block.exit;
        words.push(block.start as u32);
        words.push(block.end as u32);
        words.push(exit.kind as u32 | if exit.predicted { PREDICTED } else { 0 }
            | if exit.quiet { QUIET } else { 0 } | (exit.cold as u32) << 16 | (exit.apart as u32) << 24
            | if stub(block).is_some() { STUB } else { 0 }
            | if routines_of(region, block).next().is_some() { ROUTINE } else { 0 });
        let address = |words: &mut Vek<u32>, to: u64| {
            words.push(to as u32);
            if region.long {
                words.push((to >> 32) as u32);
            }
        };
        address(&mut words, exit.next);
        let count = routines_of(region, block).count();
        if count > 0 {
            words.push(count as u32);
            for (eip, Routine { kind, word, slot, target, .. }) in routines_of(region, block) {
                [eip, kind as u32, word, slot, target].iter()
                    .for_each(|&word| { words.push(word); });
            }
        }
        if let Some(slot) = stub(block) {
            words.push(slot);
        }
        words.push(exit.count as u32);
        region.targets(block).iter().for_each(|&target| address(&mut words, target));
        let entries = if exit.table > 0 { region.entries(exit.table) } else { &[] };
        words.push(entries.len() as u32);
        if exit.table > 0 {
            let table = &region.tables[exit.table - 1];
            words.push(table.index as u32);
            words.push(table.address);
            if region.long {
                words.push(if table.wide { 8 } else { 4 });
                words.push(table.before);
            }
            entries.iter().for_each(|&entry| { words.push(entry); });
        }
    }
    words
}
