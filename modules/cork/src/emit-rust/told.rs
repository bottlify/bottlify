/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */


//! told - a region as the words that tell it: one JavaScript formed, read here, and one formed
//! here (`form.rs`), written for JavaScript.

use crate::arena::{Arena, Vek, T};
use crate::decode::{decode, Decoded, Ins};
use crate::form::outside;
use crate::shape::{Block, Exit, Kind, Region, Table};
use crate::sites::SITE_BLOCKS;
use crate::tables::*;
use crate::Why;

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
    // A site's own list may stand beside the one told, and a copied block's.
    let most = words.len().saturating_sub(6 * count) * 2 + SITE_BLOCKS as usize * 16 + 64;
    let mut targets: Vek<u64> = arena.list(most);
    let mut tables: Vek<Table> = arena.list(64);
    let mut table_entries: Vek<u32> = arena.list(words.len());
    // The last, given back past what the code has.
    let mut ins: Vek<Ins> = arena.list(code.len() + 1);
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
    arena.trim(&mut ins);
    Ok(Region { entry, blocks, ins, targets, tables, table_entries, bytes: code.len(), full: false,
        hash: [0; 2], pages: Vek::none(), reads: Vek::none(), granted: Vek::none(),
        sources: Vek::none(), source_bytes: T::none() })
}

/// Beside an exit's kind: what the run was seen to do there.
const PREDICTED: u32 = 0x100;
const QUIET: u32 = 0x200;
const STUB: u32 = 0x400;

/// The words `read_formed` reads, of a region formed here.
pub fn tell(arena: &mut Arena, region: &Region) -> Vek<u32> {
    // The slot a block's last call goes through, where it was one of an import's stub.
    let stub = |block: &Block| region.code(block).last().filter(|last| last.stub)
        .map(|last| last.ops[0].value);
    let held = |block: &Block| 7 + block.exit.count as usize
        + if block.exit.table > 0 { 2 + region.entries(block.exit.table).len() } else { 0 };
    let mut words = arena.list(2 + region.blocks.items().iter().map(held).sum::<usize>());
    words.push(region.entry);
    words.push(region.blocks.len() as u32);
    for block in region.blocks.items() {
        let exit = &block.exit;
        words.push(block.start as u32);
        words.push(block.end as u32);
        words.push(exit.kind as u32 | if exit.predicted { PREDICTED } else { 0 }
            | if exit.quiet { QUIET } else { 0 } | (exit.cold as u32) << 16
            | if stub(block).is_some() { STUB } else { 0 });
        words.push(exit.next as u32);
        if let Some(slot) = stub(block) {
            words.push(slot);
        }
        words.push(exit.count as u32);
        region.targets(block).iter().for_each(|&target| { words.push(target as u32); });
        let entries = if exit.table > 0 { region.entries(exit.table) } else { &[] };
        words.push(entries.len() as u32);
        if exit.table > 0 {
            let table = &region.tables[exit.table - 1];
            words.push(table.index as u32);
            words.push(table.address);
            entries.iter().for_each(|&entry| { words.push(entry); });
        }
    }
    words
}
