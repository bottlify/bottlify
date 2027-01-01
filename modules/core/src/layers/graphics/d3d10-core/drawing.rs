/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Direct3D 10 and 11's ordinary drawing in Rust, whole: a program's objects and the calls of its
//! command ring, made into the calls of one narrow table (`../gpu-core`). It knows neither
//! JavaScript nor WebGPU; `README.md` has what it cannot do yet.
#![no_std]
// The stages that are not drawn with yet, and the requests of the shaders asked for alone.
#![allow(dead_code)]
extern crate alloc;

mod bindings;
mod blits;
mod copies;
mod counts;
mod declare;
mod device;
mod doubles;
mod dxbc;
mod fetch;
mod frame;
#[path = "../gpu-core/heap.rs"]
mod heap;
mod instructions;
#[path = "../shader-core/ir.rs"]
mod ir;
mod library;
mod link;
mod making;
mod memory;
mod objects;
mod pipeline;
mod returns;
mod said;
mod sampling;
mod shader;
mod shown;
mod sm4;
mod staged;
mod stages;
mod standins;
#[path = "../gpu-core/table.rs"]
mod table;
mod texels;
mod textures;
mod translate;
#[path = "../shader-core/wgsl.rs"]
mod wgsl;
mod wire;

use alloc::vec::Vec;
use device::Device;
use making::Can;
use wire::Request;

#[global_allocator]
static HEAP: heap::Heap = heap::Heap::new();

#[panic_handler]
fn panic(of: &core::panic::PanicInfo) -> ! {
    let (file, line) = of.location().map_or(("", 0), |at| (at.file(), at.line()));
    said::cannot(&alloc::format!("a mistake of its own at {file}:{line}"))
}

/// The module's one device, and the room what it is given lies in.
struct Core {
    device: Option<Device>,
    room: Vec<u32>,
}
static mut CORE: Core = Core { device: None, room: Vec::new() };

fn core() -> &'static mut Core {
    // The module has one thread, and the host calls it from no call of its own.
    unsafe { &mut *core::ptr::addr_of_mut!(CORE) }
}
fn device() -> &'static mut Device {
    match &mut core().device {
        Some(device) => device,
        None => said::cannot("a call before `begin`"),
    }
}

/// The device, for what the GPU can do: a bit each, in the order `drawing.mjs` has.
#[no_mangle]
pub extern "C" fn begin(can: u32, textures: u32) {
    let bit = |at: u32| can >> at & 1 != 0;
    core().device = Some(Device::new(Can { dual_source: bit(0), clips: bit(1),
        blends_floats: bit(2), compressed: bit(3), depth32_stencil: bit(4), tier1: bit(5),
        draws_rg11b10: bit(6), filters_floats: bit(7), unclips: bit(8), floors: bit(9),
        textures }));
}

/// Room for the words of the next call. It is the same room each time.
#[no_mangle]
pub extern "C" fn room(words: usize) -> *mut u32 {
    let room = &mut core().room;
    room.clear();
    room.reserve(words);
    room.as_mut_ptr()
}
fn given(words: usize) -> &'static [u32] {
    let room = &core().room;
    if words > room.capacity() {
        said::cannot("more words than there was room for");
    }
    unsafe { core::slice::from_raw_parts(room.as_ptr(), words) }
}

/// An object of the description in the room, under the program's number. Whether it was one.
#[no_mangle]
pub extern "C" fn make(kind: u32, number: u32, words: usize) -> bool {
    given(words);
    let mut request = unsafe { Request::at(core().room.as_ptr(), words) };
    device().make(kind, number, &mut request)
}
#[no_mangle]
pub extern "C" fn let_go(number: u32) {
    device().let_go(number);
}
/// The room's bytes into a buffer.
#[no_mangle]
pub extern "C" fn update(number: u32, offset: u32, bytes: usize) {
    let words = given(bytes.div_ceil(4));
    // Words are bytes one after another.
    let bytes = unsafe { core::slice::from_raw_parts(words.as_ptr().cast(), bytes) };
    device().update(number, offset, bytes);
}
/// The room's bytes into a subresource of a texture, after the words that say where: whether there
/// is a box and its six, the bytes from a row to the next and from a slice to the next.
#[no_mangle]
pub extern "C" fn update_texture(number: u32, subresource: u32, bytes: usize) {
    const WHERE: usize = 9;
    let words = given(WHERE + bytes.div_ceil(4));
    // Words are bytes one after another.
    let texels = unsafe {
        core::slice::from_raw_parts(words[WHERE..].as_ptr().cast(), bytes)
    };
    let area = (words[0] != 0).then(|| core::array::from_fn(|at| words[1 + at]));
    device().update_texture(number, subresource, area, [words[7], words[8]], texels);
}
/// A subresource of a texture the program wrote into in its own memory, at `place`.
#[no_mangle]
pub extern "C" fn unmap_texture(number: u32, subresource: u32, place: u32) {
    device().unmap_texture(number, subresource, place);
}
/// Whether a map of a resource waits for bytes on their way. What the frame being made is to bring
/// it goes now.
#[no_mangle]
pub extern "C" fn lands(number: u32) -> bool {
    device().lands(number)
}
/// A part of a subresource into another: the room has where it goes, whether there is a box of the
/// source, and its six words. Whether it was made: one of bytes still on their way to the program
/// is asked for again once they are there.
#[no_mangle]
pub extern "C" fn copy(to: u32, into: u32, from: u32, of: u32) -> bool {
    if device().is_early(to, from) {
        return false;
    }
    let w = given(10);
    let area = (w[3] != 0).then(|| core::array::from_fn(|at| w[4 + at]));
    device().copy((from, of, area), (to, into, [w[0], w[1], w[2]]));
    true
}
#[no_mangle]
pub extern "C" fn copy_all(to: u32, from: u32) -> bool {
    if device().is_early(to, from) {
        return false;
    }
    device().copy_all(to, from);
    true
}
/// The levels a view has below its first, each out of the one above.
#[no_mangle]
pub extern "C" fn make_levels(view: u32) {
    device().make_levels(view);
}
#[no_mangle]
pub extern "C" fn resolve(to: u32, into: u32, from: u32, of: u32, format: u32) {
    device().resolve((from, of), (to, into), format);
}
/// The samples that pass are counted from here on, under a number of the program's.
#[no_mangle]
pub extern "C" fn count_from(query: u32) {
    device().counts.begin(query);
}
#[no_mangle]
pub extern "C" fn count_to(query: u32) {
    device().counts.end(query);
}
/// What was counted, -1 while it is on its way, -2 where it is lost.
#[no_mangle]
pub extern "C" fn counted(query: u32) -> f64 {
    device().counts.counted(query)
}
#[no_mangle]
pub extern "C" fn forget_count(query: u32) {
    device().counts.forget(query);
}
/// The room's records, made in order. Whether each was one.
#[no_mangle]
pub extern "C" fn play(words: usize) -> bool {
    device().play(given(words))
}
/// The frame is whole. Whether it waits: it goes as the last of its pipelines is there.
#[no_mangle]
pub extern "C" fn finish() -> bool {
    device().finish(table::NONE);
    device().waits()
}
/// The same of a frame whose back buffer is to be seen.
#[no_mangle]
pub extern "C" fn present(number: u32) -> bool {
    device().present(number);
    device().waits()
}
#[no_mangle]
pub extern "C" fn waits() -> bool {
    device().waits()
}
/// What was asked of the table aside is there, or never will be.
#[no_mangle]
pub extern "C" fn done(kind: u32, number: u32, made: bool) {
    if kind == table::Kind::Pipeline as u32 {
        device().compiled(number, made);
    } else {
        device().read(number, made);
    }
}
