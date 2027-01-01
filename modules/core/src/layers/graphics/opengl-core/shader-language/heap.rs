/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Small memory for what compiles shaders, cut from blocks of the run's own memory: nothing is
//! held while no shader is, and nothing waits for a collector.
//!
//! What one instance of a module makes another may let go of, as the contexts of a run share its
//! objects: then they share one heap too (`share`).

use core::alloc::{GlobalAlloc, Layout};
use core::cell::UnsafeCell;
use core::ptr::null_mut;

/// Where the blocks come from: at 8 bytes at least, null where there is no room.
pub trait Blocks {
    unsafe fn take(bytes: usize) -> *mut u8;
    unsafe fn give(block: *mut u8);
}

const BLOCK: usize = 64 * 1024;
/// The sizes cut from a block are the powers of two from 16 bytes to 16 KiB.
const SIZES: usize = 11;

struct State {
    /// The pieces given back, by size, each naming the next.
    free: [*mut u8; SIZES],
    /// What is left of the last block, and the blocks, each naming the one before it.
    at: *mut u8,
    left: usize,
    blocks: *mut u8,
    alive: usize,
}

pub struct Heap<B> {
    own: UnsafeCell<State>,
    /// The heap of every instance of a run, null for one alone.
    shared: UnsafeCell<*mut State>,
    from: core::marker::PhantomData<B>,
}

/// The bytes of a heap's state; zeros are an empty one's.
pub const STATE_BYTES: usize = core::mem::size_of::<State>().next_multiple_of(16);

/// The instances of a run are one thread's.
unsafe impl<B> Sync for Heap<B> {}

impl<B: Blocks> Heap<B> {
    pub const fn new() -> Self {
        let free = [null_mut(); SIZES];
        let state = State { free, at: null_mut(), left: 0, blocks: null_mut(), alive: 0 };
        Heap {
            own: UnsafeCell::new(state),
            shared: UnsafeCell::new(null_mut()),
            from: core::marker::PhantomData,
        }
    }

    /// Goes over to a heap others have, before anything is made of its own.
    pub unsafe fn share(&self, state: *mut u8) {
        *self.shared.get() = state.cast();
    }

    #[allow(clippy::mut_from_ref)]
    unsafe fn state(&self) -> &mut State {
        let shared = *self.shared.get();
        &mut *if shared.is_null() { self.own.get() } else { shared }
    }
}

fn size_of(layout: Layout) -> usize {
    layout.size().max(layout.align()).max(16).next_power_of_two()
}

fn class(size: usize) -> usize {
    size.trailing_zeros() as usize - 4
}

unsafe impl<B: Blocks> GlobalAlloc for Heap<B> {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let size = size_of(layout);
        if class(size) >= SIZES {
            return B::take(layout.size());
        }
        let state = self.state();
        let free = state.free[class(size)];
        if !free.is_null() {
            state.free[class(size)] = *(free as *mut *mut u8);
            state.alive += 1;
            return free;
        }
        if state.left < size {
            let block = B::take(BLOCK);
            if block.is_null() {
                return block;
            }
            *(block as *mut *mut u8) = state.blocks;
            state.blocks = block;
            state.at = block.add(16);
            state.left = BLOCK - 16;
        }
        let made = state.at;
        state.at = made.add(size);
        state.left -= size;
        state.alive += 1;
        made
    }

    unsafe fn dealloc(&self, at: *mut u8, layout: Layout) {
        let size = size_of(layout);
        if class(size) >= SIZES {
            return B::give(at);
        }
        let state = self.state();
        *(at as *mut *mut u8) = state.free[class(size)];
        state.free[class(size)] = at;
        state.alive -= 1;
        if state.alive == 0 {
            let mut block = state.blocks;
            while !block.is_null() {
                let before = *(block as *mut *mut u8);
                B::give(block);
                block = before;
            }
            *state = Heap::<B>::new().own.into_inner();
        }
    }

    unsafe fn realloc(&self, at: *mut u8, layout: Layout, bytes: usize) -> *mut u8 {
        let wanted = Layout::from_size_align_unchecked(bytes, layout.align());
        if class(size_of(layout)) < SIZES && size_of(wanted) == size_of(layout) {
            return at;
        }
        let made = self.alloc(wanted);
        if !made.is_null() {
            core::ptr::copy_nonoverlapping(at, made, layout.size().min(bytes));
            self.dealloc(at, layout);
        }
        made
    }
}
