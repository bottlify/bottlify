/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The memory of a core that keeps what it makes: pieces of set sizes, four to a doubling, each
//! given again to the next that asks for its size. Nothing waits for a collector, and the module's
//! memory is as large as what was held at once.
use core::alloc::{GlobalAlloc, Layout};
use core::cell::UnsafeCell;
use core::ptr::null_mut;

const PAGE: usize = 65536;
const SMALL: usize = 64;
/// Four sizes up to `SMALL`, and four a doubling past it.
const SIZES: usize = 4 + 4 * 26;

struct State {
    /// Pieces given back, by size, each naming the next.
    free: [*mut u8; SIZES],
    /// Where no piece was cut yet.
    at: usize,
}

pub struct Heap(UnsafeCell<State>);

// The module has one thread.
unsafe impl Sync for Heap {}

extern "C" {
    static __heap_base: u8;
}

/// The size a piece of `bytes` has, and its place among the sizes. Every one is a multiple of 16.
fn piece(bytes: usize) -> (usize, usize) {
    if bytes <= SMALL {
        let size = bytes.max(1).next_multiple_of(16);
        return (size, size / 16 - 1);
    }
    let doubling = (bytes - 1).ilog2() as usize;
    let step = 1 << (doubling - 2);
    let size = bytes.next_multiple_of(step);
    (size, 4 + (doubling - 6) * 4 + (size - (1 << doubling)) / step - 1)
}

impl Heap {
    pub const fn new() -> Self {
        Self(UnsafeCell::new(State { free: [null_mut(); SIZES], at: 0 }))
    }
}

impl Heap {
    /// The bytes given back and not asked for again: a module's memory never shrinks.
    pub fn free(&self) -> usize {
        // One thread, and no piece is given meanwhile.
        let state = unsafe { &*self.0.get() };
        state.free.iter().enumerate().map(|(place, &first)| {
            let size = if place < 4 { (place + 1) * 16 } else {
                let (doubling, steps) = ((place - 4) / 4 + 6, (place - 4) % 4 + 1);
                (1 << doubling) + (steps << (doubling - 2))
            };
            let mut pieces = 0;
            let mut next = first;
            while !next.is_null() {
                pieces += 1;
                next = unsafe { *(next as *const *mut u8) };
            }
            pieces * size
        }).sum()
    }
}

unsafe impl GlobalAlloc for Heap {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let state = &mut *self.0.get();
        let (size, place) = piece(layout.size());
        if layout.align() > 16 || place >= SIZES {
            return null_mut();
        }
        let free = state.free[place];
        if !free.is_null() {
            state.free[place] = *(free as *mut *mut u8);
            return free;
        }
        let start = state.at.max(core::ptr::addr_of!(__heap_base) as usize).next_multiple_of(16);
        let end = start + size;
        let held = core::arch::wasm32::memory_size(0) * PAGE;
        if end > held
            && core::arch::wasm32::memory_grow(0, (end - held).div_ceil(PAGE)) == usize::MAX
        {
            return null_mut();
        }
        state.at = end;
        start as *mut u8
    }

    unsafe fn dealloc(&self, block: *mut u8, layout: Layout) {
        let state = &mut *self.0.get();
        let (_, place) = piece(layout.size());
        *(block as *mut *mut u8) = state.free[place];
        state.free[place] = block;
    }

    unsafe fn realloc(&self, block: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        if piece(size).1 == piece(layout.size()).1 {
            return block;
        }
        let moved = self.alloc(Layout::from_size_align_unchecked(size, layout.align()));
        if !moved.is_null() {
            core::ptr::copy_nonoverlapping(block, moved, layout.size().min(size));
            self.dealloc(block, layout);
        }
        moved
    }
}
