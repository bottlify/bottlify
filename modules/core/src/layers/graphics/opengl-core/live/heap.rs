/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! `Vec`, `String`, `Box` and `Rc` in the run's memory (`../shader-language/heap.rs`): the shaders
//! and programs of GLSL and the texts of pipelines. The contexts of a run are instances apart
//! that share their objects, so they have one heap: the adapter keeps its state.
use super::{emit, kept_ranges};
use core::sync::atomic::{AtomicPtr, Ordering};
use shader_language::heap::{Blocks, Heap, STATE_BYTES};

struct Run;

impl Blocks for Run {
    unsafe fn take(bytes: usize) -> *mut u8 {
        // The run gives its memory by 16 bytes.
        emit(38, core::ptr::null(), bytes.next_multiple_of(16) as u32, 0) as *mut u8
    }
    unsafe fn give(block: *mut u8) {
        emit(39, core::ptr::null(), block as u32, 0);
    }
}

#[global_allocator]
static HEAP: Heap<Run> = Heap::new();

/// Of a run's state past the heap's own: where the lists of indices it keeps are
/// (`kept_ranges.rs`), which its instances share too.
static LISTS: AtomicPtr<*mut kept_ranges::Root> = AtomicPtr::new(core::ptr::null_mut());

pub fn lists() -> *mut *mut kept_ranges::Root {
    LISTS.load(Ordering::Relaxed)
}

#[no_mangle]
pub extern "C" fn heap_bytes() -> usize {
    STATE_BYTES + 16
}

/// Before anything else of an instance, with zeros for the first of a run.
#[no_mangle]
pub unsafe extern "C" fn heap_share(state: *mut u8) {
    HEAP.share(state);
    LISTS.store(state.add(STATE_BYTES).cast(), Ordering::Relaxed);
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
