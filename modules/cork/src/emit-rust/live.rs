/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! live - a guest's code read where it lies, through its frame table, while the program runs and
//! may write it (`runtime/live-bytes.js`): a byte asked for again is the one read first, so what
//! is decoded, hashed and kept of a region is one text. And which of its pages code is formed on.

use crate::arena::{place, Arena, T};
use crate::places::{frame, page};
use core::sync::atomic::{AtomicU8, Ordering};

/// A run of bytes observed: which are, a bit each, and they.
#[derive(Clone, Copy)]
struct Run {
    number: u32,
    link: u16,
    seen: u64,
    bytes: [u8; RUN as usize],
}

const RUN: u32 = 64;
/// More than the largest region reads: past it the region is left for want of room.
const RUNS: usize = 2048;
const BUCKETS: usize = 1024;
const PAGE: u32 = 4096;

/// A frame's entry (Cellar's `frame-table.js`): pages of it may be closed; its low bits.
const FRAME_CHECK: u32 = frame::CHECK as u32;
const FRAME_BITS: u32 = frame::ENTRY_BITS as u32;
/// A page's flags (`PageFlag` of `runtime/pages.js`): no read of it; and no code formed on it, one
/// that is that, no execute or volatile.
const INACCESSIBLE: u8 = page::INACCESSIBLE as u8;
const SHUT: u8 = INACCESSIBLE | (page::NO_EXECUTE | page::VOLATILE) as u8;

/// Where no bytes are: they read as zeros.
const NOWHERE: u64 = u64::MAX;
/// Of the count of stubs' pages: they are all the pages code is formed on, whatever their flags.
const ONLY: u32 = 1 << 31;
/// The stacks' pages are told as bits, not as runs.
const AS_BITS: u32 = u32::MAX;

pub struct Live {
    ram_base: u64,
    mmu: u64,
    flags: u64,
    /// A memory of 64-bit addresses: its entries are 8 bytes, the way from the whole address, whose
    /// high half the code's is.
    wide: bool,
    high: u64,
    /// The memory's length.
    end: u64,
    /// The pages on which only what is entered there forms; or, `only`, all code is formed on.
    stubs: T<u32>,
    only: bool,
    /// The threads' stacks' pages: runs, each the first and the one past the last, ascending.
    stacks: T<u32>,
    /// Or a bit each.
    stack_bits: T<u32>,
    runs: T<Run>,
    count: usize,
    buckets: T<u16>,
    /// The run read last, and the page and where it lies.
    last: usize,
    page: u32,
    place: u64,
}

/// A byte another thread may be writing.
fn byte_at(place: u64) -> u8 {
    unsafe { AtomicU8::from_ptr(place as usize as *mut u8) }.load(Ordering::Relaxed)
}

impl Live {
    /// From the words that tell where the RAM, the frame table and the pages' flags lie, how many
    /// 64 KB the memory has, twice the code's high half and whether the memory is `wide`, how many
    /// stubs' pages and they, and how many words tell the stacks'
    /// runs and they, or `AS_BITS` and where the bits lie.
    pub fn of(arena: &mut Arena, words: T<u32>) -> Self {
        let stubs = (words[5] & !ONLY) as usize;
        let told = words[6 + stubs];
        let after = 7 + stubs;
        let (stacks, stack_bits) = if told == AS_BITS {
            (T::none(), T::over(place(words[after]), 1 << 15))
        } else {
            (words.part(after, told as usize), T::none())
        };
        let far = |word: usize| (words[word] as u64) << 2;
        Live { ram_base: far(0), mmu: far(1), flags: far(2), end: (words[3] as u64) << 16,
            wide: words[4] & 1 != 0, high: (words[4] as u64 >> 1) << 32,
            stubs: words.part(6, stubs), only: words[5] & ONLY != 0, stacks, stack_bits,
            runs: arena.aside(RUNS + 1), count: 0,
            buckets: arena.aside_table(BUCKETS, 0), last: 0, page: u32::MAX, place: NOWHERE }
    }

    pub fn byte(&mut self, address: u32) -> u8 {
        let (number, bit) = (address / RUN, address % RUN);
        if self.last == 0 || self.runs[self.last].number != number {
            self.last = self.run_of(number);
        }
        let at = self.last;
        if self.runs[at].seen >> bit & 1 == 0 {
            self.runs[at].bytes[bit as usize] = self.now(address);
            self.runs[at].seen |= 1 << bit;
        }
        self.runs[at].bytes[bit as usize]
    }

    /// The row of a run, made where there is none.
    fn run_of(&mut self, number: u32) -> usize {
        let bucket = (number.wrapping_mul(0x9e3779b1) >> 22) as usize;
        let mut at = self.buckets[bucket] as usize;
        while at != 0 && self.runs[at].number != number {
            at = self.runs[at].link as usize;
        }
        if at == 0 {
            if self.count == RUNS {
                crate::out_of_room();
            }
            self.count += 1;
            at = self.count;
            self.runs[at] = Run { number, link: self.buckets[bucket], seen: 0,
                bytes: [0; RUN as usize] };
            self.buckets[bucket] = at as u16;
        }
        at
    }

    /// The byte there now.
    fn now(&mut self, address: u32) -> u8 {
        let page = address / PAGE;
        if page != self.page {
            self.page = page;
            self.place = self.place_of(page);
        }
        if self.place == NOWHERE { 0 } else { byte_at(self.place + (address % PAGE) as u64) }
    }

    /// Where a page lies, `NOWHERE` for one closed or past the memory (`readableFrameOffset`).
    fn place_of(&self, page: u32) -> u64 {
        let size = if self.wide { 8 } else { 4 };
        let at = self.mmu + size * (page as u64 >> 4);
        let word = |k: u64| if at + size <= self.end {
            unsafe { ((at + 4 * k) as usize as *const u32).read_volatile() }
        } else {
            0
        };
        let entry = word(0);
        if entry & FRAME_CHECK != 0 && self.flags_of(page) & INACCESSIBLE != 0 {
            return NOWHERE;
        }
        let (address, way) = (page * PAGE, entry & !FRAME_BITS);
        let physical = if self.wide {
            (self.high + address as u64).wrapping_add((word(1) as u64) << 32 | way as u64)
        } else {
            address.wrapping_add(way) as u64
        };
        let place = self.ram_base.wrapping_add(physical);
        if place <= self.end - PAGE as u64 { place } else { NOWHERE }
    }

    fn flags_of(&self, page: u32) -> u8 {
        byte_at(self.flags + page as u64)
    }

    fn on_stack(&self, page: u32) -> bool {
        if self.stack_bits.len() > 0 {
            return self.stack_bits[(page >> 5) as usize] >> (page & 31) & 1 != 0;
        }
        let runs = self.stacks.items();
        runs.chunks_exact(2).any(|run| run[0] <= page && page < run[1])
    }

    /// Whether a region entered at `entry` is formed on the page of `address`: on a stub's page
    /// that page alone; code off the stacks brings in none on them (`bringsIn`, `variants.js`).
    pub fn open(&self, address: u32, entry: u32) -> bool {
        let (page, own) = (address / PAGE, entry / PAGE);
        let stubs = self.stubs.items();
        if self.only {
            return stubs.contains(&page);
        }
        let inside = if stubs.contains(&own) { page == own } else {
            !stubs.contains(&page) && (!self.on_stack(page) || self.on_stack(own))
        };
        inside && self.flags_of(page) & SHUT == 0
    }
}
