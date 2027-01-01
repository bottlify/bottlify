/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The memory of one request: everything a translation makes is laid one after another and let go
//! of at once, as the next request begins. Nothing is kept between two.
use core::alloc::{GlobalAlloc, Layout};
use core::cell::UnsafeCell;
use core::ptr::null_mut;

const PAGE: usize = 65536;

pub struct Scratch {
    /// Where the next block goes, and where the last one began.
    at: UnsafeCell<(usize, usize)>,
}

// The module has one thread and no reentrant call.
unsafe impl Sync for Scratch {}

extern "C" {
    static __heap_base: u8;
}

impl Scratch {
    pub const fn new() -> Self {
        Self { at: UnsafeCell::new((0, 0)) }
    }

    /// Lets go of everything. Nothing made before may be read after.
    pub fn clear(&self) {
        unsafe { *self.at.get() = (Self::start(), 0) };
    }

    /// Where the module's own statics and stack end.
    fn start() -> usize {
        core::ptr::addr_of!(__heap_base) as usize
    }

    fn room(end: usize) -> bool {
        let held = core::arch::wasm32::memory_size(0) * PAGE;
        end <= held
            || core::arch::wasm32::memory_grow(0, (end - held).div_ceil(PAGE)) != usize::MAX
    }
}

unsafe impl GlobalAlloc for Scratch {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let at = &mut *self.at.get();
        // Before the first request there is no place yet.
        let start = at.0.max(Self::start()).next_multiple_of(layout.align());
        let Some(end) = start.checked_add(layout.size()).filter(|&end| Self::room(end)) else {
            return null_mut();
        };
        *at = (end, start);
        start as *mut u8
    }

    unsafe fn dealloc(&self, _: *mut u8, _: Layout) {}

    /// The last block grows where it is: a list being written is nearly always the last.
    unsafe fn realloc(&self, block: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        let at = &mut *self.at.get();
        if block as usize == at.1 && Self::room(at.1 + size) {
            at.0 = at.1 + size;
            return block;
        }
        let moved = self.alloc(Layout::from_size_align_unchecked(size, layout.align()));
        if !moved.is_null() {
            core::ptr::copy_nonoverlapping(block, moved, layout.size().min(size));
        }
        moved
    }
}
