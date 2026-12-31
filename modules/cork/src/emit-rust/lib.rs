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
// The standard library names its instructions on condition still.
#![cfg_attr(target_arch = "wasm64", feature(simd_wasm64))]

mod arena;
mod batch;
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
mod counts;
mod far;
mod locked_long;
mod long;
mod memory;
mod mmx;
mod module;
mod numbering;
mod packed;
mod places;
mod plan;
mod rare;
mod region;
mod rest;
mod roster;
mod shape;
mod simd;
mod sites;
mod state;
mod stops;
mod strings;
mod summary;
// An operation matched by its range is named nowhere else.
#[allow(dead_code)]
#[rustfmt::skip]
mod tables;
mod told;
mod transfer;
mod width;
mod x87;
mod x87_plan;
mod x87_precise;
mod x87_stack;

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32 as arch;
#[cfg(target_arch = "wasm64")]
use core::arch::wasm64 as arch;

use arena::{place, told, Arena, Vek, T};
use shape::Region;
use core::ptr::{addr_of, addr_of_mut};

/// A fault of this emitter's own: JavaScript reads the line and the file's name.
#[panic_handler]
fn panic(info: &core::panic::PanicInfo) -> ! {
    if let Some(at) = info.location() {
        let file = at.file();
        unsafe {
            // Its name begins at any byte: how far into its word goes with the length.
            let name = file.as_ptr() as usize;
            (&mut *addr_of_mut!(OUT))[1..4].copy_from_slice(&[at.line(), (name >> 2) as u32,
                file.len() as u32 | (name as u32 & 3) << 16]);
        }
    }
    arch::unreachable()
}

/// Leaves a region whose tables pass the room.
#[cold]
pub(crate) fn out_of_room() -> ! {
    leave(Why::Room)
}

/// Leaves a region from wherever it is being made: JavaScript reads why.
#[cold]
pub(crate) fn leave(why: Why) -> ! {
    unsafe { (*addr_of_mut!(OUT))[0] = why as u32 };
    arch::unreachable()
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
    /// More ways out of a function than are noted (`EXITS_MOST`).
    Ways = 6,
    /// A walk that goes into itself past the stack, which no longer room for the tables mends.
    Depth = 7,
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

/// How long the memory is now, in pages: a thread's JavaScript sees one another grew as it was
/// before until it asks to grow it itself, and is given a buffer anew each time.
#[no_mangle]
pub extern "C" fn memory_pages() -> u32 {
    arch::memory_size(0) as u32
}

/// Where the words of a module's configuration go.
#[no_mangle]
pub extern "C" fn config_at() -> u32 {
    told(addr_of!(CONFIG))
}

/// The module being made, what it is told and what it answers.
static mut BATCH: Option<batch::Batch> = None;
static mut MODULE: [u32; batch::WORDS] = [0; batch::WORDS];
static mut MADE: [u32; 3] = [0; 3];

/// Where the words of a batch's module go (`batch.rs`).
#[no_mangle]
pub extern "C" fn module_at() -> u32 {
    told(addr_of!(MODULE))
}

/// Where what a call about the module answers besides lies: three words.
#[no_mangle]
pub extern "C" fn module_made() -> u32 {
    told(addr_of!(MADE))
}

/// Begins a batch's module in the `bytes` at `at`, 4 bytes aligned and its own till `module_end`,
/// as `module_at`'s words and the configuration's say; writes the configuration's indices.
/// Answers the index of the first region's function.
#[no_mangle]
pub extern "C" fn module_begin(at: u32, bytes: u32) -> u32 {
    let (arena, words) = unsafe { (&mut *addr_of_mut!(ARENA), &mut *addr_of_mut!(CONFIG)) };
    arena.clear();
    let made = batch::Batch::begin(place(at), bytes as usize, unsafe { &*addr_of!(MODULE) }, words, arena);
    let first = made.next();
    unsafe { BATCH = Some(made) };
    first
}

fn module() -> &'static mut batch::Batch {
    unsafe { (*addr_of_mut!(BATCH)).as_mut() }.unwrap_or_else(|| unreachable!())
}

/// A count of bytes as a word, all ones for one no room has.
fn whole(bytes: usize) -> u32 {
    u32::try_from(bytes).unwrap_or(u32::MAX)
}

/// The module's room is longer now, from the same place.
#[no_mangle]
pub extern "C" fn module_grow(at: u32, bytes: u32) {
    module().grow(place(at), bytes as usize);
}

/// How many bytes the room is short of for the functions of the region emitted last (`module_add`);
/// all ones where no room of the module's would do, as the emitter's own does not.
#[no_mangle]
pub extern "C" fn module_short_of() -> u32 {
    whole(unsafe { module().short_of(&*addr_of!(ARENA), &*addr_of!(OUT)) })
}

/// The same for so many functions of another's making (`module_put`), by their bytes, their hints
/// and calls together, and their hints.
#[no_mangle]
pub extern "C" fn module_short(functions: u32, bytes: u32, words: u32, hints: u32) -> u32 {
    whole(module().short(unsafe { &*addr_of!(ARENA) }, functions as usize, bytes as usize,
        (words + 10 * functions) as usize, hints as usize))
}

/// Takes the functions of the region emitted last (`emit_formed`, `emit_kept`), a job's of the
/// region at `entry`: the first one's index, the lengths of its own code and its copies' in
/// `module_made`. There is room for them (`module_short_of`).
#[no_mangle]
pub extern "C" fn module_add(job: u32, entry: u32) -> u32 {
    let (module, out) = (module(), unsafe { &*addr_of!(OUT) });
    let first = module.add(out);
    module_region(job, entry, (out[14] == 2) as u32, module.shape.hashed as u32);
    first
}

/// Room for a function of another's making: its bytes, declarations before the code, its hints
/// and the places it calls at, counted from its first byte. Answers its index, and in
/// `module_made` where the three go. There is room for it (`module_short`).
#[no_mangle]
pub extern "C" fn module_put(kind: u32, length: u32, hints: u32, calls: u32) -> u32 {
    let index = module().put(kind, length as usize, hints as usize, calls as usize);
    unsafe { MADE = module().places() };
    index
}

/// Says the last function is a job's, of the region at `entry`; or, `two`, the last two its own
/// and its copies', `own_first` as they lie. Their codes' lengths are in `module_made`.
#[no_mangle]
pub extern "C" fn module_region(job: u32, entry: u32, two: u32, own_first: u32) {
    let lengths = module().region(job, entry, two != 0, own_first != 0);
    unsafe { (&mut *addr_of_mut!(MADE))[..2].copy_from_slice(&lengths) };
}

/// Ends the module of a batch of so many jobs: 0, and where it lies and its length in
/// `module_made`, room for a record's header before it; or how many bytes the room is short of,
/// to be grown by and ended again.
#[no_mangle]
pub extern "C" fn module_end(jobs: u32) -> u32 {
    let arena = unsafe { &mut *addr_of_mut!(ARENA) };
    arena.clear();
    match module().end(arena, jobs) {
        Ok([at, length]) => {
            unsafe {
                BATCH = None;
                (&mut *addr_of_mut!(MADE))[..2].copy_from_slice(&[at, length]);
            }
            0
        }
        Err(short) => whole(short),
    }
}

/// Readies the room for a region JavaScript formed: `words` that tell it, then `bytes` of its
/// code. Answers where they go.
#[no_mangle]
pub extern "C" fn input(words: u32, bytes: u32) -> u32 {
    let arena = unsafe { &mut *addr_of_mut!(ARENA) };
    arena.clear();
    arena.room::<u32>((words + bytes.div_ceil(4)) as usize).address()
}

/// Emits the region put in at `at` (`input`) under the configuration's words; answers `Why`.
/// `copies`: with the function of its loops' blocks.
#[no_mangle]
pub extern "C" fn emit_formed(at: u32, words: u32, bytes: u32, copies: u32) -> u32 {
    let (arena, out) = unsafe { (&mut *addr_of_mut!(ARENA), &mut *addr_of_mut!(OUT)) };
    let config = config::Config::of(unsafe { &*addr_of!(CONFIG) });
    let words_told = T::over(place(at), words as usize);
    let code = T::over(place(at + words), bytes as usize);
    begin();
    let (why, detail) = region::translate_formed(arena, config, words_told, code, copies != 0, out);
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
/// `marks_of` says of it, the opcodes refused in it, why each block's callees are not in it, and
/// what is kept of it.
#[no_mangle]
pub extern "C" fn form_region(from: u32, length: u32, at: u32, entry: u32, top: u32, asked: u32,
    words: u32) -> u32
{
    let (arena, out) = unsafe { (&mut *addr_of_mut!(ARENA), &mut *addr_of_mut!(FORMED)) };
    unsafe { KEPT = None };
    let asked = form::Asked::of(T::over(place(asked), words as usize));
    let mut live;
    let text = if asked.live {
        live = live::Live::of(arena, T::over(place(from), length as usize));
        form::Text::Live(&mut live)
    } else {
        form::Text::Copied { code: T::over(place(from), length as usize), at }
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
            out[12] = left.refused.address();
            out[13] = left.refused.len() as u32;
            // By block, why its callees are not in it.
            let mut apart: T<u32> = arena.room(region.blocks.len());
            for (why, block) in apart.items_mut().iter_mut().zip(region.blocks.items()) {
                *why = block.exit.apart as u32;
            }
            out[14] = apart.address();
            (out[31], out[32]) = (left.bases.address(), left.bases.len() as u32);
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

/// What a region is that JavaScript asks before it takes it: 1 for one with no code where it is
/// entered.
fn marks_of(region: &Region) -> u32 {
    let blocks = region.blocks.items();
    !blocks.iter().any(|block| block.start == region.entry as u64 && block.count > 0) as u32
}

/// Readies the room for the list of runtime functions a call is formed as, `words` that tell it:
/// answers where they go. What was held is let go.
#[no_mangle]
pub extern "C" fn helpers_input(words: u32) -> u32 {
    let arena = unsafe { &mut *addr_of_mut!(ARENA) };
    unsafe { KEPT = None };
    arena.found(false);
    arena.room::<u32>(words as usize).address()
}

/// Takes that list, `count` functions in the order they are looked for (`take` of `helpers.rs`),
/// which lies below all else from now on: whether it has room for it.
#[no_mangle]
pub extern "C" fn helpers_told(at: u32, words: u32, count: u32, any: u32) -> u32 {
    let arena = unsafe { &mut *addr_of_mut!(ARENA) };
    let all = arena.room(count as usize);
    arena.found(true);
    helpers::take(T::over(place(at), words as usize), all, any != 0) as u32
}

/// Where the words of a region formed here are.
#[no_mangle]
pub extern "C" fn formed_at() -> u32 {
    told(addr_of!(FORMED))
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
pub extern "C" fn hold(most: u32) -> u32 {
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
    if arena.mark() > most as usize {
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
pub extern "C" fn take_held(at: u32) {
    let arena = unsafe { &mut *addr_of_mut!(ARENA) };
    let mut region = unsafe { *place::<Region>(at) };
    arena.clear();
    region.targets = form::with_room(arena, region.targets.items());
    let text = form::Text::Read { spans: region.sources.t, bytes: region.source_bytes };
    let count = region.blocks.items().iter().map(|block| block.count as usize).sum();
    form::forget_met();
    region.decode(arena, text, count);
    unsafe { KEPT = Some((region, arena.mark())) };
}

/// Tells back a region told at `at` (`input`), for the test of the words: their place and count at
/// the third and fourth of `answer_at`. Answers `Why`.
#[no_mangle]
pub extern "C" fn retell(at: u32, words: u32, bytes: u32, long: u32) -> u32 {
    let (arena, out) = unsafe { (&mut *addr_of_mut!(ARENA), &mut *addr_of_mut!(OUT)) };
    let code = T::over(place(at + words), bytes as usize);
    match told::read_formed(arena, T::over(place(at), words as usize), code, long != 0) {
        Ok(region) => {
            let words = told::tell(arena, &region);
            (out[2], out[3]) = (words.t.address(), words.n as u32);
            0
        }
        Err((why, _)) => why as u32,
    }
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
#[export_name = "place"]
pub extern "C" fn settle(at: u32, bytes: u32, stack: u32) {
    unsafe {
        STACK_END = place::<u8>(at) as usize - stack as usize;
        (*addr_of_mut!(ARENA)).place(place(at), bytes as usize)
    }
}

/// The first room, while the tables are taken from another lent beside it.
static mut HOME: Option<Arena> = None;

/// Has the tables taken from the `bytes` at `at` from here on, 16 bytes aligned: what lies in the
/// rooms before stays as it is, the region formed last and those held.
#[no_mangle]
pub extern "C" fn widen(at: u32, bytes: u32) {
    let (arena, home) = unsafe { (&mut *addr_of_mut!(ARENA), &mut *addr_of_mut!(HOME)) };
    home.get_or_insert(*arena);
    arena.place(place(at), bytes as usize);
    // Nothing of it lies here.
    unsafe { KEPT = (*addr_of!(KEPT)).map(|(region, _)| (region, 0)) };
}

/// Has them taken from the first room again. No region is held after, and none kept.
#[no_mangle]
pub extern "C" fn narrow() {
    if let Some(home) = unsafe { (*addr_of_mut!(HOME)).take() } {
        unsafe { ARENA = home };
        let_go();
        unsafe { (*addr_of_mut!(ARENA)).clear() };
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
        leave(Why::Depth);
    }
}

/// Decodes the instruction at `eip` from the fifteen bytes at `from`, of long mode where `long`:
/// its fields to `out` as words, its operands eight each from the seventeenth on, for the test
/// beside the JavaScript's. Answers how many bytes it took, or 0 where there is none, its opcode
/// the first word.
#[no_mangle]
pub extern "C" fn decode_one(from: u32, eip: u32, long: u32, out: u32) -> u32 {
    let (bytes, mut out) = (T::<u8>::over(place(from), 16), T::<u32>::over(place(out), 40));
    let read = &mut |address: u32| bytes[address.wrapping_sub(eip) as usize];
    let one = match decode::decode_by(read, eip, long != 0) {
        decode::Decoded::One(one) => one,
        decode::Decoded::Refused(opcode) => {
            out[0] = opcode as u32;
            return 0;
        }
    };
    let words = [one.opcode as u32, one.eip, one.op as u32, one.size as u32, one.n as u32,
        one.cc as u32, one.faults as u32, one.memory as u32 | (one.rep as u32) << 1
            | (one.repne as u32) << 2 | (one.narrow as u32) << 3 | (one.near as u32) << 4
            | (one.lock as u32) << 5 | (one.segment.is_some() as u32) << 6, one.rex as u32, one.r as u32,
        one.w as u32, one.u as u32];
    out.items_mut()[..words.len()].copy_from_slice(&words);
    for (k, one) in one.operands().iter().enumerate() {
        out.items_mut()[16 + 8 * k..24 + 8 * k].copy_from_slice(&[one.kind as u32, one.size as u32,
            one.reg as u32, one.base as u32, one.index as u32,
            one.scale as u32 | (one.high as u32) << 8 | (one.way as u32) << 16, one.value,
            one.upper]);
    }
    one.length as u32
}

/// Where the answer's words are.
#[no_mangle]
pub extern "C" fn answer_at() -> u32 {
    told(addr_of!(OUT))
}

/// This build is a memory's of 64-bit addresses, which is known by this alone.
#[cfg(target_arch = "wasm64")]
#[no_mangle]
pub extern "C" fn wide() {}

/// The most the arena has held.
#[no_mangle]
pub extern "C" fn arena_most() -> u32 {
    unsafe { (*addr_of!(ARENA)).most as u32 }
}

/// Emits the region at `entry` of the `length` bytes of code at `from`, whose guest address is
/// `at`; answers `Why`, the answer's words written.
#[no_mangle]
pub extern "C" fn emit(from: u32, length: u32, at: u32, entry: u32, ram_size: u32) -> u32 {
    // One thread, one call at a time, and nothing here calls back in: the only borrows of these.
    let (arena, out) = unsafe { (&mut *addr_of_mut!(ARENA), &mut *addr_of_mut!(OUT)) };
    arena.clear();
    let code = T::over(place(from), length as usize);
    let (why, detail) = region::translate(arena, code, at, entry, ram_size, out);
    out[0] = why as u32;
    out[1] = detail;
    out[0]
}
