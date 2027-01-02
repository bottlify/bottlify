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
#[path = "../d3d10/blocks-rust/decode.rs"]
mod decode;
mod blits;
mod clears;
mod copies;
mod counts;
mod declare;
mod depths;
mod device;
mod doubles;
mod dxbc;
mod fetch;
mod frame;
mod geometry;
#[path = "../gpu-core/heap.rs"]
mod heap;
mod held;
mod indirect;
mod instructions;
#[path = "../shader-core/ir.rs"]
mod ir;
mod kin;
mod library;
mod link;
mod making;
mod memory;
mod objects;
mod passes;
mod pipeline;
mod returns;
mod said;
mod setting;
mod sampling;
mod shader;
mod shown;
mod sm4;
mod staged;
mod stages;
mod standins;
#[path = "../gpu-core/table.rs"]
mod table;
mod tessellation;
#[path = "../shader-core/tessellator.rs"]
mod tessellator;
mod texels;
mod textures;
mod translate;
#[path = "../shader-core/wgsl.rs"]
mod wgsl;
mod wire;
mod writes;

use staged::Bytes;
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
    /// Calls of the program's ring, by slot.
    calls: [u32; 128],
    /// What the host unmapped, by how it was mapped.
    unmaps: [u32; 8],
}
static mut CORE: Core = Core { device: None, room: Vec::new(), calls: [0; 128],
    unmaps: [0; 8] };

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
pub extern "C" fn begin(can: u32, textures: u32, side: u32, volume_side: u32, layers: u32) {
    let bit = |at: u32| can >> at & 1 != 0;
    core().device = Some(Device::new(Can { dual_source: bit(0), clips: bit(1),
        blends_floats: bit(2), compressed: bit(3), depth32_stencil: bit(4), tier1: bit(5),
        draws_rg11b10: bit(6), filters_floats: bit(7), numbers: bit(8), compressed_volumes: bit(9),
        unclips: bit(10), floors: bit(11), keeps: bit(12), textures, side, volume_side, layers }));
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
/// A number no object has, for one to be made under.
#[no_mangle]
pub extern "C" fn name() -> u32 {
    device().name()
}
/// All that is bound and set put aside, and what was before taken up, or nothing of zero: where the
/// first is.
#[no_mangle]
pub extern "C" fn exchange(next: u32) -> u32 {
    device().exchange(next)
}
/// What was put aside is not asked for again; of zero, what is bound and set now.
#[no_mangle]
pub extern "C" fn forget(at: u32) {
    device().forget(at);
}
#[no_mangle]
pub extern "C" fn let_go(number: u32) {
    device().let_go(number);
}
/// One let go of that is there yet, as a view sees it or it is bound, is the program's again.
#[no_mangle]
pub extern "C" fn take_back(number: u32) {
    device().take_back(number);
}
/// So many of the bytes the host is given into a buffer.
#[no_mangle]
pub extern "C" fn update(number: u32, offset: u32, bytes: u32) {
    device().update(number, offset, Bytes::Given, bytes);
}
/// The same into a subresource of a texture. The room has where: whether there is a box and its
/// six, the bytes from a row to the next and from a slice to the next.
#[no_mangle]
pub extern "C" fn update_texture(number: u32, subresource: u32, bytes: u32) {
    let words = given(9);
    let area = (words[0] != 0).then(|| core::array::from_fn(|at| words[1 + at]));
    device().update_texture(number, subresource, area, [words[7], words[8]], Bytes::Given, bytes);
}
/// A subresource of a texture the program wrote into in its own memory, at `place`.
#[no_mangle]
pub extern "C" fn unmap_texture(number: u32, subresource: u32, place: f64) {
    device().unmap_texture(number, subresource, place as u64);
}
/// A buffer the program wrote into at `place`, or of zero where it was last: as the ring's own.
#[no_mangle]
pub extern "C" fn unmap(number: u32, place: f64, how: u32) {
    core().unmaps[how as usize & 7] += 1;
    device().unmap(number, place as u64, how);
}
/// Whether a map of a resource waits for bytes on their way. What the frame being made is to bring
/// it goes now.
#[no_mangle]
pub extern "C" fn lands(number: u32, others: bool) -> bool {
    device().lands(number, others)
}
/// A part of a subresource into another: the room has where it goes, whether there is a box of the
/// source, and its six words.
#[no_mangle]
pub extern "C" fn copy(to: u32, into: u32, from: u32, of: u32) {
    let w = given(10);
    let area = (w[3] != 0).then(|| core::array::from_fn(|at| w[4 + at]));
    device().copy((from, of, area), (to, into, [w[0], w[1], w[2]]));
}
#[no_mangle]
pub extern "C" fn copy_all(to: u32, from: u32) {
    device().copy_all(to, from);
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
/// The buffers vertices are streamed out into from here on, and where in each: so many of both.
#[no_mangle]
pub extern "C" fn stream_to(count: usize) {
    let (buffers, offsets) = given(count * 2).split_at(count);
    device().stream_to(buffers, offsets);
}
/// A draw of what was last streamed into the first stream's buffer.
#[no_mangle]
pub extern "C" fn draw_auto() {
    device().draw_auto();
}
/// A texture as the GPU has it, for another device to open. None is zero.
#[no_mangle]
pub extern "C" fn texture_of(number: u32) -> u32 {
    device().texture_of(number)
}
/// What a stage no record names is bound, 3 the compute, 4 the hull and 5 the domain one: of 0 its
/// shader, 1 constants, 2 views, 3 samplers, 4 constants in part. The room has the first slot, how
/// many words, and the objects; of the last, then the first constant seen of each, and how many.
#[no_mangle]
pub extern "C" fn set_stage(stage: usize, what: u32, count: usize) {
    device().set_stage(stage, what, given(count + 2));
}
/// What a stage writes through from a slot on: the room has the views, and the count each goes on
/// from.
#[no_mangle]
pub extern "C" fn set_written(stage: usize, first: usize, count: usize) {
    let (views, counts) = given(count * 2).split_at(count);
    device().set_written(stage, first, views, counts);
}
#[no_mangle]
pub extern "C" fn dispatch(x: u32, y: u32, z: u32) {
    device().dispatch(frame::Grid::Of([x, y, z]));
}
/// The same whose counts are in a buffer.
#[no_mangle]
pub extern "C" fn dispatch_indirect(buffer: u32, offset: u32) {
    device().dispatch_indirect(buffer, offset);
}
#[no_mangle]
pub extern "C" fn draw_indirect(indexed: bool, buffer: u32, offset: u32) {
    device().draw_indirect(indexed, buffer, offset);
}
/// All a view written through reaches, cleared to four values: the room has them, floats as bits.
#[no_mangle]
pub extern "C" fn clear_written(view: u32, float: bool) {
    let values = given(4);
    device().clear_written(view, core::array::from_fn(|at| values[at]), float);
}
/// The count of an append view into a buffer.
#[no_mangle]
pub extern "C" fn copy_count(to: u32, offset: u32, view: u32) {
    device().copy_count(to, offset, view);
}
/// What the streams have counted, asked for under a number of the host's.
#[no_mangle]
pub extern "C" fn stream_counts(number: u32) {
    device().stream_counts(number);
}
/// One of those, -1 while it is on its way, -2 where it is lost.
#[no_mangle]
pub extern "C" fn stream_count(number: u32, at: u32) -> f64 {
    match device().streamed.get(&number) {
        Some(Some(words)) => words.get(at as usize).copied().unwrap_or(0) as f64,
        Some(None) => -2.0,
        None => -1.0,
    }
}
#[no_mangle]
pub extern "C" fn forget_streams(number: u32) {
    device().streamed.remove(&number);
}
/// What a geometry shader streams out, in the room. Whether it was a declaration.
#[no_mangle]
pub extern "C" fn stream_out(number: u32, words: usize) -> bool {
    device().set_stream_out(number, given(words))
}
/// The room's records, `words` of them, given the numbers after them of the objects they name. How
/// many calls they are.
#[no_mangle]
pub extern "C" fn name_objects(words: usize, objects: usize) -> u32 {
    given(words + objects);
    let Core { room, calls, .. } = core();
    // Given by the host, which wrote all of it.
    let all = unsafe { core::slice::from_raw_parts_mut(room.as_mut_ptr(), words + objects) };
    let (records, objects) = all.split_at_mut(words);
    device::name_objects(records, objects, calls)
}
/// The calls of a slot so far; from past the last of those, a buffer's unmaps by how it was mapped.
#[no_mangle]
pub extern "C" fn calls_of(slot: usize) -> u32 {
    let Core { calls, unmaps, .. } = core();
    calls.iter().chain(unmaps.iter()).nth(slot).copied().unwrap_or(0)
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
    device().frame.waits()
}
/// The same of a frame whose back buffer is to be seen.
#[no_mangle]
pub extern "C" fn present(number: u32) -> bool {
    device().present(number);
    device().frame.waits()
}
/// The bytes held of a kind (`held.rs`), and past those the ones given back and free.
#[no_mangle]
pub extern "C" fn held(kind: usize) -> f64 {
    device().held().get(kind).copied().unwrap_or_else(|| HEAP.free()) as f64
}
/// The number of the frame being made, and of the last that has gone.
#[no_mangle]
pub extern "C" fn frame() -> u32 {
    device().frame.number
}
#[no_mangle]
pub extern "C" fn frame_gone() -> u32 {
    device().frame.first() - 1
}
#[no_mangle]
pub extern "C" fn waits() -> bool {
    device().frame.waits()
}
/// What was asked of the table aside is there, or never will be.
#[no_mangle]
pub extern "C" fn done(kind: u32, number: u32, made: bool) {
    if kind == table::Kind::Pipeline as u32 || kind == table::Kind::Compute as u32 {
        device().compiled(number, made);
    } else {
        device().read(number, made);
    }
}
