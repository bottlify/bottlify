/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Transform feedback of what a geometry or a tessellation shader makes: its vertices lie in a pass's
//! buffer already, and one more pass for each target writes them there. How many there are only the
//! device knows, so it counts them, for each feedback object; the queries are told as occlusion is,
//! and a draw of what was captured takes its count from there.
use super::capture::MOST_BYTES;
use super::geometry::{passes, run, vertex_fields, Between, GROUP};
use super::*;
use shader_language::wgsl_passes::{captured_words, evaluation_registers};

const NUMBERS: &str = "@group(0) @binding(0) var<uniform> params: array<vec4u, 2>;";

/// Whether a draw's vertices are captured, or a query counts its primitives.
pub fn wanted(s: &State) -> bool {
    buffer::feedback_running(s) || queries::primitives(s)
}

/// The vertices of a primitive of the last stage before the fragments, and whether they are by a list.
fn made(exe: &Executable) -> (u32, bool) {
    match (exe.linked.geometry, exe.linked.tessellated.layout) {
        (Some(of), _) => (of.output_vertices, true),
        (_, Some(of)) => (match tessellation::primitive(&of) { 0 => 1, 1 => 2, _ => 3 }, false),
        _ => (1, false),
    }
}

/// The list a draw of the program in use ends as, where a stage after the vertices makes it.
pub fn makes(s: &State) -> Option<u32> {
    let exe = active(s).filter(|_| through(s))?;
    Some(match made(exe).0 { 1 => 0, 2 => 1, _ => 4 })
}

/// The text of one of these passes and what its entry point is called.
pub fn write_fixed(s: &State) -> (String, &'static str) {
    let kind = s[PIPE + 7];
    if kind & raster::TOLD != 0 { return (passes::kept(1, NUMBERS), "tellKept"); }
    if kind & raster::RECALLS != 0 { return (passes::recalled(1, NUMBERS), "recallKept"); }
    let Some(exe) = active(s) else { return (String::new(), "") };
    let (width, listed) = made(exe);
    let fields = fields(s, exe).len();
    let words = captured_words(&exe.linked, kind & 3, fields);
    let registers = if listed {
        1 + vertex_fields(s, exe)
    } else {
        evaluation_registers(&exe.linked).len()
    };
    (passes::keep(&passes::Kept { registers, width, listed, words: &words }, 1, NUMBERS),
        "keepVertices")
}

/// After the passes of a draw: `from` its vertices and the arguments it is drawn by, `lists` where
/// its primitives are by one, `most` how many vertices that may be.
pub unsafe fn keep(
    s: &mut State, exe: &Executable, from: [[u32; 3]; 2], lists: Option<[u32; 3]>, most: u32,
) -> Option<()> {
    let (width, _) = made(exe);
    let filled = Between::Filled.hold(s, buffer::CAPTURES as u64 * 4);
    let mut numbers = [0, 0, 0, 0, 0, width, 0, 0];
    if buffer::feedback_running(s) {
        let strides = feedback_strides(s)?;
        let (capture, first, room) = buffer::count_on_device(s);
        // A list starts a primitive at the vertex that gives its flat values.
        let turned = (lists.is_some() && raster::last(s)) as u32;
        for (k, &stride) in strides.iter().enumerate().filter(|one| *one.1 != 0) {
            let [id, offset, _] = buffer::indexed_range(s, 0x8c8e, k);
            let held = buffer::store_length(s, id as usize).unwrap_or(0) & !3;
            if held as u64 > MOST_BYTES {
                lose("a capture after a geometry shader: into a buffer larger than a device binds");
                return None;
            }
            buffer::device_write(s, id as usize);
            numbers = [capture, first as u32, room, stride / 4, offset / 4, width, turned, 0];
            let given = [from[0], from[1], filled, [id, 0, held], lists.unwrap_or_default()];
            let given = &given[..4 + lists.is_some() as usize];
            let kind = if lists.is_some() { raster::KEEPS } else { raster::KEEPS_TESSELLATED };
            run(s, kind | k as u32, 0x8000_0000 | exe.serial, &numbers, given,
                most.div_ceil(GROUP))?;
        }
    }
    let told = Between::Told.hold(s, 32);
    run(s, raster::TOLD, 0, &numbers, &[from[1], filled, told], 1)?;
    for serial in queries::told_later(s) {
        if serial != 0 { emit(100, core::ptr::null(), told[0], serial); }
    }
    Some(())
}

/// The arguments of a draw of what a capture has, `first` its first vertex or index.
pub unsafe fn recall(s: &mut State, first: u32) -> Option<()> {
    let (capture, mode) = buffer::recalled(s)?;
    let [less, each, makes] = match mode {
        0 => [0, 1, 1],
        1 => [0, 2, 2],
        2 | 3 => [1, 1, 2],
        4 => [0, 3, 3],
        5 | 6 | 9 => [2, 1, 3],
        7 => [0, 4, 6],
        8 => [2, 2, 6],
        10 => [0, 4, 4],
        11 => [3, 1, 4],
        12 => [0, 6, 6],
        _ => [0, 1, 0],
    };
    if matches!(mode, 2 | 13) {
        lose("a loop or a strip with adjacency of what transform feedback captured after a geometry or \
            a tessellation shader: its last primitive is by a count only the device knows");
    }
    let filled = Between::Filled.hold(s, buffer::CAPTURES as u64 * 4);
    let args = Between::Recalled.hold(s, 52);
    let times = s[instances::COUNT] + 1;
    run(s, raster::RECALLS, 0, &[capture, less, each, makes, times, first, 0, 0], &[filled, args], 1)
}
