/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! A few dwords the engine stores into the program's memory, with one look at what says whether it
//! may: the frame's entry, its state (Cellar's `frame-words.js`) and its pages' flags (cork's
//! `pages.js`), as a store of translated code looks. Anything out of the ordinary - a frame put
//! out, trimmed, still a file's or no one's, a page closed, held, watched or with code on it, bytes
//! over a frame's edge - is left, nothing stored, to the long way in JavaScript.

#![no_std]

use core::ptr::write;
use core::sync::atomic::{AtomicI32, AtomicI64, AtomicU8, Ordering::SeqCst};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    loop {}
}

/// Where a space's words lie, as Cellar tells them (`Frames.tell`), each the number of a word.
const TABLE: u32 = 1; // Cellar: rust/src/space.rs TABLE
/// The words of an entry of the table: 1, or 2.
const ENTRY: u32 = 2; // Cellar: rust/src/space.rs ENTRY
const COUNT: u32 = 3; // Cellar: rust/src/space.rs COUNT
const DIRECTORY: u32 = 4; // Cellar: rust/src/space.rs DIRECTORY
/// Before what Cellar tells, which grows with it (`word-stores.js`): the word the pages' flags
/// begin at, and the low half of the entry frame 0 has while no one's.
const FLAGS: u32 = 2;
const NO_ONES: u32 = 1;

/// An entry's flags: a page of it is closed, the next frame lies elsewhere, and out or trimmed.
const CHECK: i32 = 1; // Cellar: src/frame-table.js FRAME_CHECK
const SEAM: i32 = 2; // Cellar: src/frame-table.js FRAME_SEAM
const OUT: i32 = 8; // Cellar: src/frame-table.js FRAME_OUT
const TRIMMED: i32 = 16; // Cellar: src/frame-table.js FRAME_TRIMMED
const AWAY: i32 = OUT | TRIMMED;
/// A page's flags a store does not go by: closed, code there, a watch to mark.
const ASKED: u8 = 1 | 2 | 4;
/// A frame's state: a file's or another source's, written since, its program's own.
const SOURCE: i32 = 64; // Cellar: src/frame-words.js SOURCE
const DIRTY: i32 = 128; // Cellar: src/frame-words.js DIRTY
const OWN: i32 = 256; // Cellar: src/frames.js OWN
/// Frames in a chunk of states, and the words of a state and of a page of the memory.
const CHUNK_SHIFT: u32 = 12; // Cellar: rust/src/space.rs CHUNK_SHIFT
const FRAME_WORDS: u32 = 4; // Cellar: rust/src/space.rs FRAME_WORDS
const PAGE_WORDS: u32 = 16384; // Cellar: rust/src/space.rs PAGE_WORDS

#[inline(always)]
fn place(word: u32) -> usize {
    word as usize * 4
}

#[inline(always)]
unsafe fn load(word: u32) -> i32 {
    AtomicI32::from_ptr(place(word) as *mut i32).load(SeqCst)
}

/// Stores the first `count` of four dwords at `address`, and says whether it did.
#[no_mangle]
pub unsafe extern "C" fn words(
    told: u32, address: f64, count: u32, a: i32, b: i32, c: i32, d: i32,
) -> i32 {
    let at = address as u64;
    let frame = (at >> 16) as u32;
    let length = count * 4;
    if at & 3 != 0 || at >> 16 >= load(told + COUNT) as u32 as u64
        || (at as u32 & 0xffff) + length > 0x10000
    {
        return 0;
    }
    let size = load(told + ENTRY) as u32;
    let entry_at = place(load(told + TABLE) as u32 + frame * size);
    // Whole in one load: another thread may put a new one in.
    let entry = if size == 1 {
        AtomicI32::from_ptr(entry_at as *mut i32).load(SeqCst) as i64
    } else {
        AtomicI64::from_ptr(entry_at as *mut i64).load(SeqCst)
    };
    let low = entry as i32;
    let no_ones = load(told - NO_ONES).wrapping_sub((frame << 16) as i32) | CHECK;
    if low & AWAY != 0 || low & !SEAM == no_ones {
        return 0;
    }
    let flags = place(load(told - FLAGS) as u32);
    let first = (at >> 12) as usize;
    let last = ((at + length as u64 - 1) >> 12) as usize;
    let seen = AtomicU8::from_ptr((flags + first) as *mut u8).load(SeqCst)
        | AtomicU8::from_ptr((flags + last) as *mut u8).load(SeqCst);
    if seen & ASKED != 0 {
        return 0;
    }
    let chunk = load(load(told + DIRECTORY) as u32 + (frame >> CHUNK_SHIFT)) as u32;
    if chunk != 0 {
        let state = load(chunk * PAGE_WORDS
            + (frame & ((1 << CHUNK_SHIFT) - 1)) * FRAME_WORDS);
        if state & (SOURCE | DIRTY | OWN) == SOURCE {
            return 0;
        }
    }
    let delta = entry & !0xffff;
    let to = if size == 1 {
        (at as u32).wrapping_add(delta as u32) as usize
    } else {
        at.wrapping_add(delta as u64) as usize
    } as *mut i32;
    write(to, a);
    if count > 1 {
        write(to.wrapping_add(1), b);
    }
    if count > 2 {
        write(to.wrapping_add(2), c);
    }
    if count > 3 {
        write(to.wrapping_add(3), d);
    }
    1
}
