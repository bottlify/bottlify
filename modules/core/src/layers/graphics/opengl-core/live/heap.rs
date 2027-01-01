/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The heap of a compilation: `Vec`, `String` and `Box` of the GLSL front end. The run's memory is
//! taken by the chunk, a call into the host each, and given out by moving a place in it; all the
//! chunks go back as the last of what is in them does. So nothing that outlives a compilation is to
//! be in it: an executable and what it names are places of their own (`glsl.rs` reserve).
use core::alloc::{GlobalAlloc, Layout};
use core::cell::UnsafeCell;
use super::emit;

const CHUNK: usize = 64 * 1024;
/// The chunk before it, at the start of each.
const HEAD: usize = 16;

struct State {
    chunk: usize,
    at: usize,
    end: usize,
    alive: usize,
}
pub(super) struct Heap(UnsafeCell<State>);
// An instance is one thread's.
unsafe impl Sync for Heap {}

#[global_allocator]
static HEAP: Heap = Heap(UnsafeCell::new(State { chunk: 0, at: 0, end: 0, alive: 0 }));

impl State {
    unsafe fn take(&mut self, layout: Layout) -> Option<usize> {
        let first = self.at.checked_add(layout.align() - 1)? & !(layout.align() - 1);
        if self.chunk != 0 && first.checked_add(layout.size())? <= self.end {
            self.at = first + layout.size();
            return Some(first);
        }
        let bytes = layout.size().checked_add(HEAD + layout.align())?.max(CHUNK);
        let chunk = emit(38, core::ptr::null(), bytes as u32, 0) as usize;
        if chunk == 0 { return None; }
        (chunk as *mut usize).write(self.chunk);
        self.chunk = chunk;
        self.end = chunk + bytes;
        let first = (chunk + HEAD + layout.align() - 1) & !(layout.align() - 1);
        self.at = first + layout.size();
        Some(first)
    }
    unsafe fn give(&mut self) {
        while self.chunk != 0 {
            let before = (self.chunk as *const usize).read();
            emit(39, core::ptr::null(), self.chunk as u32, 0);
            self.chunk = before;
        }
        self.at = 0;
        self.end = 0;
    }
}

unsafe impl GlobalAlloc for Heap {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let s = &mut *self.0.get();
        let Some(at) = s.take(layout) else { return core::ptr::null_mut(); };
        s.alive += 1;
        at as *mut u8
    }
    unsafe fn dealloc(&self, at: *mut u8, layout: Layout) {
        let s = &mut *self.0.get();
        s.alive -= 1;
        if s.alive == 0 {
            s.give();
        } else if at as usize + layout.size() == s.at {
            s.at = at as usize;
        }
    }
    // The last one grows where it is: a text written piece by piece is not copied each time.
    unsafe fn realloc(&self, at: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        let s = &mut *self.0.get();
        let from = at as usize;
        if from + layout.size() == s.at && from.checked_add(size).is_some_and(|end| end <= s.end) {
            s.at = from + size;
            return at;
        }
        let to = self.alloc(Layout::from_size_align_unchecked(size, layout.align()));
        if !to.is_null() {
            core::ptr::copy_nonoverlapping(at, to, layout.size().min(size));
            self.dealloc(at, layout);
        }
        to
    }
}

/// Lists and texts made, grown, kept and dropped by chance, each told from the rest by what is in
/// it: for the test of this file (`heap.test.js`). Answers how many were not as they were left.
#[no_mangle]
pub extern "C" fn heap_check(seed: u32, steps: u32) -> u32 {
    use alloc::{boxed::Box, string::String, vec::Vec};
    let mut seed = seed;
    let mut next = |below: u32| {
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        (seed >> 8) % below
    };
    let mut held: Vec<(u32, Vec<u32>, String, Box<u64>)> = Vec::new();
    let mut wrong = 0;
    for step in 0..steps {
        match next(4) {
            0 if !held.is_empty() => {
                let at = next(held.len() as u32) as usize;
                let (mark, list, text, one) = held.swap_remove(at);
                let whole = list.iter().enumerate().all(|(k, &v)| v == mark ^ k as u32)
                    && text.bytes().all(|b| b == b'a' + (mark % 26) as u8)
                    && *one == mark as u64;
                wrong += !whole as u32;
            }
            1 if !held.is_empty() => {
                let at = next(held.len() as u32) as usize;
                let (mark, list, text, _) = &mut held[at];
                for _ in 0..next(3000) {
                    list.push(*mark ^ list.len() as u32);
                    text.push((b'a' + (*mark % 26) as u8) as char);
                }
            }
            _ => held.push((step, Vec::new(), String::new(), Box::new(step as u64))),
        }
    }
    wrong
}
