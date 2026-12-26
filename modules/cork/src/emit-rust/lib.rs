/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! emit-rust - the 32-bit translator, from a region's bytes to its wasm
//! module, with nothing done in JavaScript in between.
//!
//! A trial of the emitter written in Rust: it forms, lays out, plans and emits a region as
//! `region.js` and `emit/` do, byte for byte: whole (`emit`), under the plainest options, or one
//! JavaScript formed (`emit_formed`), under those a run uses (`config.rs`). A region with a
//! runtime helper's body or a shape it has no code for is answered as not its own, with the
//! reason; an instruction neither emitter has code for is left before it, as JavaScript does.
//!
//! It runs in the guest's own memory, its statics, its stack and its tables' room where it is
//! told, and reads the code where it lies. A region's tables are taken from one arena by moving
//! an index, which the next region sets back.

#![no_std]

mod arena;
mod body;
mod compares;
mod config;
mod crt;
mod decode;
mod edges;
mod flags;
mod form;
mod helpers;
mod live;
mod integer;
mod locked;
mod memory;
mod mmx;
mod module;
mod packed;
mod plan;
mod rare;
mod region;
mod rest;
mod shape;
mod simd;
mod sites;
mod stops;
mod strings;
mod summary;
// An operation matched by its range is named nowhere else.
#[allow(dead_code)]
#[rustfmt::skip]
mod tables;
mod told;
mod x87;
mod x87_plan;
mod x87_precise;
mod x87_stack;

use arena::{Arena, Vek, T};
use shape::Region;
use core::ptr::{addr_of, addr_of_mut};

/// A fault of this emitter's own: JavaScript reads the line and the file's name.
#[panic_handler]
fn panic(info: &core::panic::PanicInfo) -> ! {
    if let Some(at) = info.location() {
        let file = at.file();
        unsafe {
            (&mut *addr_of_mut!(OUT))[1..4].copy_from_slice(&[at.line(), file.as_ptr() as u32,
                file.len() as u32]);
        }
    }
    core::arch::wasm32::unreachable()
}

/// Leaves a region whose tables pass the room, from wherever that is met: JavaScript reads why.
#[cold]
pub(crate) fn out_of_room() -> ! {
    unsafe { (*addr_of_mut!(OUT))[0] = Why::Room as u32 };
    core::arch::wasm32::unreachable()
}

/// Why a region is not this emitter's, the answer's first word: 0 when it is.
#[derive(Clone, Copy, PartialEq)]
#[repr(u32)]
pub enum Why {
    Emitted = 0,
    /// Bytes that decode to nothing, or run past an instruction's length.
    Undecodable = 1,
    /// Forming met what it leaves to the other: a far branch, a cut, an overlap.
    Forming = 2,
    /// The call's target may be a runtime helper.
    Helper = 3,
    /// A shape of the region or its flow it has no code for.
    Shape = 4,
    /// A table past its room.
    Room = 5,
}

/// The answer's words, which JavaScript reads: why, the place it was refused
/// at, the module's place and length, then the summary.
const ANSWER: usize = 43;
static mut OUT: [u32; ANSWER] = [0; ANSWER];
static mut ARENA: Arena = Arena::new();
/// The same of the region formed last, that region, and where the room past it begins.
static mut FORMED: [u32; ANSWER] = [0; ANSWER];
static mut KEPT: Option<(Region, usize)> = None;
/// A region is being emitted: still so as the next begins where the last one was left halfway.
static mut WITHIN: bool = false;

/// What a module is emitted under, where JavaScript writes it.
static mut CONFIG: [u32; config::WORDS] = [0; config::WORDS];

/// Where the words of a module's configuration go.
#[no_mangle]
pub extern "C" fn config_at() -> *mut u32 {
    addr_of_mut!(CONFIG) as *mut u32
}

/// Readies the room for a region JavaScript formed: `words` that tell it, then `bytes` of its
/// code. Answers where they go.
#[no_mangle]
pub extern "C" fn input(words: usize, bytes: usize) -> *mut u8 {
    let arena = unsafe { &mut *addr_of_mut!(ARENA) };
    arena.clear();
    arena.room::<u32>(words + bytes.div_ceil(4)).address() as *mut u8
}

/// Emits the region put in at `at` (`input`) under the configuration's words; answers `Why`.
/// `copies`: with the function of its loops' blocks.
#[no_mangle]
pub extern "C" fn emit_formed(at: *mut u8, words: usize, bytes: usize, copies: u32) -> u32 {
    let (arena, out) = unsafe { (&mut *addr_of_mut!(ARENA), &mut *addr_of_mut!(OUT)) };
    let config = config::Config::of(unsafe { &*addr_of!(CONFIG) });
    let told = T::over(at as *mut u32, words);
    let code = T::over(unsafe { at.add(4 * words) }, bytes);
    begin();
    let (why, detail) = region::translate_formed(arena, config, told, code, copies != 0, out);
    unsafe { WITHIN = false };
    out[0] = why as u32;
    out[1] = detail;
    out[0]
}

/// Forms the region at `entry` and keeps it, for `emit_kept` and `tell_kept`, under the conditions
/// `words` tell (`Asked` of `form.rs`, put in by `input`). The code is the `length` bytes at `from`,
/// the first of them at `at` for the guest, or read where the `length` words there say (`Live`).
/// Answers `Why`; at `formed_at`: that,
/// whether it is to be formed again and the stops it has (`Left`), its summary entered at the x87
/// top `top`, how many stops a first forming gave it of code never run and of code held, what
/// `marks_of` says of it, and what is kept of it.
#[no_mangle]
pub extern "C" fn form_region(from: *mut u8, length: usize, at: u32, entry: u32, top: u32,
    asked: *mut u32, words: usize) -> u32
{
    let (arena, out) = unsafe { (&mut *addr_of_mut!(ARENA), &mut *addr_of_mut!(FORMED)) };
    unsafe { KEPT = None };
    let asked = form::Asked::of(T::over(asked, words));
    let mut live;
    let text = if asked.live {
        live = live::Live::of(arena, T::over(from as *mut u32, length));
        form::Text::Live(&mut live)
    } else {
        form::Text::Copied { code: T::over(from, length), at }
    };
    let formed = if asked.first { form::form_first(arena, text, entry, top, asked) }
        else { form::form(arena, text, entry, asked, true).map(|(one, left)| (one, left, [0; 2])) };
    let (why, detail) = match formed {
        Ok((region, left, given)) => {
            let summary = summary::summarise(arena, &region, left.stubs.items(), top);
            out[4] = left.moved as u32;
            out[5] = left.stops.t.address();
            out[6] = left.stops.n as u32;
            out[7] = summary.address();
            out[8] = summary.len() as u32;
            out[9..11].copy_from_slice(&given);
            out[11] = marks_of(&region);
            region::keep(&region, out);
            unsafe { KEPT = Some((region, arena.mark())) };
            (Why::Emitted, 0)
        }
        Err(why) => why,
    };
    out[0] = why as u32;
    out[1] = detail;
    out[0]
}

/// What a region is that JavaScript asks before it takes it: one some block of which ends at bytes
/// that are no instruction; and one with no code where it is entered.
fn marks_of(region: &Region) -> u32 {
    let blocks = region.blocks.items();
    let refused = blocks.iter().any(|block| block.exit.kind == shape::Kind::Refused);
    let code = blocks.iter().any(|block| block.start == region.entry as u64 && block.count > 0);
    refused as u32 | (!code as u32) << 1
}

/// Readies the room for the list of runtime functions a call is formed as, `words` that tell it:
/// answers where they go. What was held is let go.
#[no_mangle]
pub extern "C" fn helpers_input(words: usize) -> *mut u32 {
    let arena = unsafe { &mut *addr_of_mut!(ARENA) };
    unsafe { KEPT = None };
    arena.found(false);
    arena.room::<u32>(words).address() as *mut u32
}

/// Takes that list, `count` functions in the order they are looked for (`take` of `helpers.rs`),
/// which lies below all else from now on: whether it has room for it.
#[no_mangle]
pub extern "C" fn helpers_told(at: *mut u32, words: usize, count: usize, any: u32) -> u32 {
    let arena = unsafe { &mut *addr_of_mut!(ARENA) };
    let all = arena.room(count);
    arena.found(true);
    helpers::take(T::over(at, words), all, any != 0) as u32
}

/// Where the words of a region formed here are.
#[no_mangle]
pub extern "C" fn formed_at() -> *const u32 {
    addr_of!(FORMED) as *const u32
}

/// The region formed last, and the room again as it was when that was whole: what an emitting that
/// refused it, or fell, had taken is given back.
fn kept(arena: &mut Arena) -> Region {
    let Some((region, mark)) = (unsafe { *addr_of!(KEPT) }) else { unreachable!() };
    arena.clear();
    arena.back_to(mark);
    region
}

/// Emits the region formed last, as `emit_formed` does one it is told. It can be asked again,
/// under other words of the configuration.
#[no_mangle]
pub extern "C" fn emit_kept(copies: u32) -> u32 {
    let (arena, out) = unsafe { (&mut *addr_of_mut!(ARENA), &mut *addr_of_mut!(OUT)) };
    let config = config::Config::of(unsafe { &*addr_of!(CONFIG) });
    let region = kept(arena);
    begin();
    let (why, detail) = region::translate_kept(arena, config, &region, copies != 0, out);
    unsafe { WITHIN = false };
    out[0] = why as u32;
    out[1] = detail;
    out[0]
}

/// Keeps the region formed last beside those held before it, for `take_held`, while others are
/// formed: answers where it lies, 0 where all of them would take more than `most` bytes. What was
/// told of it besides (`formed_at`) is gone, and its records, which are made again of the bytes
/// read of it as it is emitted: those take a tenth of their room.
#[no_mangle]
pub extern "C" fn hold(most: usize) -> u32 {
    let arena = unsafe { &mut *addr_of_mut!(ARENA) };
    let region = kept(arena);
    unsafe { KEPT = None };
    arena.clear();
    let from = arena.mark();
    // Each goes down over what lay before it, in the order they lie in.
    let held = Region {
        blocks: arena.settle(region.blocks),
        source_bytes: arena.settle(region.source_bytes),
        targets: settled(arena, region.targets),
        tables: settled(arena, region.tables),
        table_entries: settled(arena, region.table_entries),
        sources: settled(arena, region.sources),
        called: arena.settle(region.called),
        ins: Vek::none(), pages: Vek::none(), reads: Vek::none(), granted: Vek::none(),
        ..region
    };
    let mut at: T<Region> = arena.room(1);
    at[0] = held;
    if arena.mark() > most {
        arena.back_to(from);
        return 0;
    }
    arena.keep(true);
    at.address()
}

fn settled<E: Copy>(arena: &mut Arena, list: Vek<E>) -> Vek<E> {
    Vek { t: arena.settle(list.t.part(0, list.n)), n: list.n }
}

/// Gives back what the regions held took: none of them is emitted after.
#[no_mangle]
pub extern "C" fn let_go() {
    let arena = unsafe { &mut *addr_of_mut!(ARENA) };
    unsafe { KEPT = None };
    arena.keep(false);
}

/// Makes a region held the one `emit_kept` emits.
#[no_mangle]
pub extern "C" fn take_held(at: *const Region) {
    let arena = unsafe { &mut *addr_of_mut!(ARENA) };
    let mut region = unsafe { *at };
    arena.clear();
    region.targets = form::with_room(arena, region.targets.items());
    let text = form::Text::Read { spans: region.sources.t, bytes: region.source_bytes };
    let count = region.blocks.items().iter().map(|block| block.count as usize).sum();
    region.decode(arena, text, count);
    unsafe { KEPT = Some((region, arena.mark())) };
}

/// Tells the region formed last to JavaScript, which emits it where this one has no code for it:
/// the words' place and count at the third and fourth of `formed_at`.
#[no_mangle]
pub extern "C" fn tell_kept() {
    let (arena, out) = unsafe { (&mut *addr_of_mut!(ARENA), &mut *addr_of_mut!(FORMED)) };
    let region = kept(arena);
    let words = told::tell(arena, &region);
    out[2] = words.t.address();
    out[3] = words.n as u32;
}

/// A region's emitting begins: the last one may have been left halfway.
fn begin() {
    if unsafe { WITHIN } {
        region::close_all();
    }
    unsafe { WITHIN = true };
}

/// Gives the emitter the room its tables are taken from, its stack of `stack` bytes below it.
#[no_mangle]
pub extern "C" fn place(at: *mut u8, bytes: usize, stack: usize) {
    unsafe {
        STACK_END = at as usize - stack;
        (*addr_of_mut!(ARENA)).place(at, bytes)
    }
}

/// Where the stack ends: what is written past it is the statics.
static mut STACK_END: usize = 0;
/// More than any function takes that a walk calls.
const STACK_SPARE: usize = 8192;

/// Leaves the region where a walk that goes into itself has the stack nearly spent.
pub(crate) fn deeper() {
    let here = 0u8;
    if core::hint::black_box(addr_of!(here)) as usize - unsafe { STACK_END } < STACK_SPARE {
        out_of_room();
    }
}

/// Where the answer's words are.
#[no_mangle]
pub extern "C" fn answer_at() -> *const u32 {
    addr_of!(OUT) as *const u32
}

/// The most the arena has held.
#[no_mangle]
pub extern "C" fn arena_most() -> usize {
    unsafe { (*addr_of!(ARENA)).most }
}

/// Emits the region at `entry` of the `length` bytes of code at `from`, whose guest address is
/// `at`; answers `Why`, the answer's words written.
#[no_mangle]
pub extern "C" fn emit(from: *mut u8, length: usize, at: u32, entry: u32, ram_size: u32) -> u32 {
    // One thread, one call at a time, and nothing here calls back in: the only borrows of these.
    let (arena, out) = unsafe { (&mut *addr_of_mut!(ARENA), &mut *addr_of_mut!(OUT)) };
    arena.clear();
    let code = T::over(from, length);
    let (why, detail) = region::translate(arena, code, at, entry, ram_size, out);
    out[0] = why as u32;
    out[1] = detail;
    out[0]
}
