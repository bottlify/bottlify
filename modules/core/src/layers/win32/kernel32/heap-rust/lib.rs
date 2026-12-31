/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The heap's small blocks moved between a class's cache, which the guest takes from, and the
//! slabs' free cells: `refill` and `drain` of `slab-rows.js`, which are the reference, over the
//! same rows. A place is told by the number of its 32-bit word in the run's memory, so a build
//! for either width of memory takes one form. Called with the heap's lock held, on the thread
//! that has the rows. What the guest may have written over - the cache - is taken as said by
//! nobody: a count past its room is a full cache's, an address that names no cell nothing.

#![no_std]

use core::ptr::{copy, read, write};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    loop {}
}

/// A slab's row, by word (`ROW` of `slab-rows.js`); its stack of free cells is after it.
const BASE: u32 = 0;
const SLOTS: u32 = 1;
const CELL: u32 = 2;
const CELLS: u32 = 3;
const NEXT: u32 = 4;
const FREED: u32 = 5;
const KIND: u32 = 6;
const LISTED: u32 = 7;
const BEFORE: u32 = 8;
const AFTER: u32 = 9;
const TOUCHED: u32 = 10;
const STACK: u32 = 16;
/// A class's words: the last of its slabs with a free cell.
const LAST: u32 = 0;
/// The end of the slabs a drain touched: no row's number.
const END: u32 = 1;
/// A cache: how many it holds, its cells' size, and the entries, a cell and its word's address.
const ENTRIES: u32 = 2;
const CACHE: u32 = 127;
const SLAB_SHIFT: u32 = 14;
/// The bits of a slab's number the second level of the directory takes.
const CHUNK_SHIFT: u32 = 10;

fn word(at: u32) -> *mut u32 {
    (at as usize * 4) as *mut u32
}

unsafe fn get(at: u32) -> u32 {
    read(word(at))
}

unsafe fn set(at: u32, value: u32) {
    write(word(at), value)
}

/// Where a slab's stack has its `index`th free cell.
fn stack(row: u32, index: u32) -> *mut u16 {
    ((row + STACK) as usize * 4 + index as usize * 2) as *mut u16
}

/// Takes a slab out of its class's list where it is the last.
unsafe fn unlist(kind: u32, row: u32) {
    let before = get(row + BEFORE);
    set(kind + LAST, before);
    if before != 0 {
        set(before + AFTER, 0);
    }
    set(row + LISTED, 0);
}

unsafe fn list(row: u32) {
    if get(row + LISTED) != 0 {
        return;
    }
    let kind = get(row + KIND);
    let last = get(kind + LAST);
    set(row + LISTED, 1);
    set(row + BEFORE, last);
    set(row + AFTER, 0);
    if last != 0 {
        set(last + AFTER, row);
    }
    set(kind + LAST, row);
}

/// Cells from the class's slabs into its cache until it holds `most`. How many it holds: fewer
/// where no slab has one.
///
/// # Safety
/// The places are the caller's own, and nothing else writes them meanwhile.
#[no_mangle]
pub unsafe extern "C" fn refill(kind: u32, area: u32, most: u32) -> u32 {
    let mut count = get(area);
    while count < most {
        let row = get(kind + LAST);
        if row == 0 {
            break;
        }
        let mut freed = get(row + FREED);
        let mut next = get(row + NEXT);
        let base = get(row + BASE);
        let slots = get(row + SLOTS);
        let cell = get(row + CELL);
        let cells = get(row + CELLS);
        while count < most && (freed > 0 || next < cells) {
            let index = if freed > 0 {
                freed -= 1;
                read(stack(row, freed)) as u32
            } else {
                next += 1;
                next - 1
            };
            set(area + ENTRIES + count * 2, base + index * cell);
            set(area + ENTRIES + count * 2 + 1, slots + index * 2);
            count += 1;
        }
        set(row + FREED, freed);
        set(row + NEXT, next);
        if freed == 0 && next == cells {
            unlist(kind, row);
        }
    }
    set(area, count);
    count
}

/// The oldest `most` cells of a cache back to their slabs. The slabs touched, the last first,
/// each by `TOUCHED` of the one before it, `END` after all.
///
/// # Safety
/// As `refill`'s.
#[no_mangle]
pub unsafe extern "C" fn drain(area: u32, directory: u32, from: u32, span: u32, most: u32) -> u32 {
    let said = get(area);
    let count = if said < CACHE { said } else { CACHE };
    let taken = if count < most { count } else { most };
    let mut touched = END;
    for i in 0..taken {
        let address = get(area + ENTRIES + i * 2);
        let offset = address.wrapping_sub(from);
        if offset >= span {
            continue;
        }
        let slab = offset >> SLAB_SHIFT;
        let chunk = get(directory + (slab >> CHUNK_SHIFT));
        let row = if chunk == 0 { 0 } else { get(chunk + (slab & ((1 << CHUNK_SHIFT) - 1))) };
        if row == 0 {
            continue;
        }
        let within = address - get(row + BASE);
        let cell = get(row + CELL);
        let index = if cell == 0 { continue } else { within / cell };
        let freed = get(row + FREED);
        let cells = get(row + CELLS);
        if index * cell != within || index >= cells || freed >= cells {
            continue;
        }
        write(stack(row, freed), index as u16);
        set(row + FREED, freed + 1);
        list(row);
        if get(row + TOUCHED) == 0 {
            set(row + TOUCHED, touched);
            touched = row;
        }
    }
    let kept = count - taken;
    copy(word(area + ENTRIES + taken * 2), word(area + ENTRIES), kept as usize * 2);
    set(area, kept);
    touched
}
