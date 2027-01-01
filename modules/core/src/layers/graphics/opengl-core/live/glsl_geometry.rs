/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! A draw through a geometry shader (3.2 section 2.12), which a GPU has no stage for: four passes
//! ahead of it. The vertex shader over each vertex of each primitive (`glsl_capture.rs`), the
//! geometry shader over each primitive, and the two every such shader has (`shader-core/passes.rs`):
//! the sums of what each made and the lists of its primitives. Then as many are drawn as the sums
//! say, each vertex read where the shader left it. One draw alone has the buffers between, and then
//! the next.
#[path = "shader-core/passes.rs"]
mod passes;
use super::capture::{vertices, MOST_BYTES, SCRATCH};
use super::compute::{computes, Own};
use super::*;
use passes::Listed;
use shader_language::link_stages::Geometry;

/// What lies between the passes, by its place after the vertices taken; the adapter draws by the
/// last two (`device.mjs`).
#[derive(Clone, Copy)]
enum Between {
    Vertices = 1,
    Starts,
    Made,
    Firsts,
    Counts,
    Lists,
}
use Between::{Counts, Firsts, Lists, Made, Starts, Vertices};

/// Invocations a workgroup runs, and the most workgroups of a pass.
const GROUP: u32 = 64;
const MOST_GROUPS: u32 = 65535;

fn geometry(s: &State) -> Option<&Geometry> {
    active(s)?.linked.geometry.as_ref()
}

/// Whether the draws of the program in use go through a geometry shader.
pub fn through(s: &State) -> bool {
    s[RUNNING] | s[TABLE] != 0 && geometry(s).is_some()
}

/// Whether a mode's primitives are those its geometry shader takes, where it has one.
pub fn accepts(s: &State, mode: u32) -> bool {
    if !through(s) {
        return true;
    }
    geometry(s).is_none_or(|one| match one.input {
        "points" => mode == 0,
        "lines" => matches!(mode, 1..=3),
        "lines_adjacency" => matches!(mode, 10 | 11),
        "triangles" => matches!(mode, 4..=6),
        _ => matches!(mode, 12 | 13),
    })
}

/// The vertices a mode's primitives are as a list: whole ones with what lies beside them for a
/// geometry shader, else what is seen of them (`immediate::expanded`).
pub fn spread(s: &State, mode: u32, count: u32) -> Option<u32> {
    if mode < 10 || !through(s) {
        return immediate::expanded(mode, count);
    }
    Some(match mode {
        10 => count / 4 * 4,
        11 => 4 * count.saturating_sub(3),
        12 => count / 6 * 6,
        _ => 6 * (count.saturating_sub(4) / 2),
    })
}

/// The vertex at a place of such a list, by its number among the draw's. A strip's triangles with
/// adjacency are as the table of GL_ARB_geometry_shader4 has them.
pub fn order(mode: u32, count: u32, at: u32) -> u32 {
    match mode {
        11 => at / 4 + at % 4,
        13 => {
            let (i, k) = (at / 6, at as usize % 6);
            let (whole, odd) = ((count - 4) / 2, i & 1 != 0);
            let corner = if odd { [2 * i + 2, 2 * i, 2 * i + 4] } else { [2 * i, 2 * i + 2, 2 * i + 4] };
            let ahead = if i + 1 == whole { 2 * i + 5 } else { 2 * i + 6 };
            let behind = if i == 0 { 1 } else { 2 * i - 2 };
            let beside = if odd { [behind, 2 * i + 3, ahead] } else { [behind, ahead, 2 * i + 3] };
            if k % 2 == 0 { corner[k / 2] } else { beside[k / 2] }
        }
        _ => at,
    }
}

/// The text of a pass that is no program's: the sums, or the lists by what `listed` packed.
pub fn write_fixed(s: &State) -> String {
    let params = "@group(0) @binding(0) var<uniform> params: vec4u;";
    let text = if s[PIPE + 7] & raster::SUMS != 0 {
        passes::sums(1, params).replacen("fn scanGeometry", "fn computeMain", 1)
    } else {
        let word = s[PROGRAM_F];
        let of = Listed { streams: 1, most: word & 0xffff, made: word >> 16 & 15, last: word >> 20 != 0 };
        passes::lists(&of, 1, params).replacen("fn listGeometry", "fn computeMain", 1)
    };
    text
}

fn listed(of: &Listed) -> u32 {
    of.most | of.made << 16 | (of.last as u32) << 20
}

/// Runs one of the passes: its numbers, and the buffers it has in the order of their bindings.
unsafe fn run(
    s: &mut State, kind: u32, program: u32, numbers: &[u32; 4], given: &[[u32; 3]], groups: u32,
) -> Option<()> {
    // A draw's own are left as they were.
    let (pipe, before) = (s[PIPE + 7], s[PROGRAM_F]);
    s[PIPE + 7] = raster::COMPUTES | kind;
    s[PROGRAM_F] = program;
    let given: Vec<[u32; 4]> = words(kind).iter().zip(given)
        .map(|(&word, &[name, at, bytes])| [word, name, at, bytes]).collect();
    let made = computes(s, [groups, 1, 1], false, Some(Own { numbers, given: &given }));
    s[PIPE + 7] = pipe;
    s[PROGRAM_F] = before;
    made
}

/// The primitive a draw of the geometry shader's is of, its passes made: None where they failed,
/// which is said, or there is nothing to draw.
pub unsafe fn made(s: &mut State, first: u32, count: u32, indexed: bool) -> Option<u32> {
    let exe = ready(s).map(|exe| &mut *(exe as *mut Executable))?;
    let of = exe.linked.geometry?;
    let goes = exe.linked.stage(Stage::Geometry)
        .is_some_and(|one| one.uses("gl_Layer") || one.uses("gl_ViewportIndex"));
    if goes || !exe.has(Stage::Fragment) {
        lose("a draw through a geometry shader that chooses a layer or a viewport, or with no fragment shader");
        return None;
    }
    let fields = passed(&exe.linked, s[FLAGS] & FLAT != 0, two_sided(s)).len() as u64;
    let (takes, makes, most) = (of.input_vertices, of.output_vertices, of.max_vertices.max(1));
    let primitives = count / takes;
    let invocations = (s[instances::COUNT] as u64 + 1) * primitives as u64
        * of.invocations.max(1) as u64;
    if invocations == 0 {
        return None;
    }
    let room = invocations * (most as u64 + 1).saturating_sub(makes as u64).max(1);
    let sizes = [(Vertices, invocations * most as u64 * (1 + fields) * 16),
        (Starts, invocations * most as u64 * 4), (Made, invocations * 32),
        (Firsts, invocations * 16), (Counts, 4 * 4 * passes::COUNTS as u64),
        (Lists, room * makes as u64 * 4)];
    if sizes.iter().any(|one| one.1 > MOST_BYTES) || invocations > (GROUP * MOST_GROUPS) as u64 {
        lose("a draw through a geometry shader: what it could make is more than a device has at once");
        return None;
    }
    let (at, bytes) = vertices(s, first, primitives * takes, indexed, true)?;
    if bytes == 0 {
        return None;
    }
    for (k, bytes) in sizes {
        buffer::hold_scratch(s, k as usize, bytes as u32);
    }
    let whole = |k: Between| {
        let bytes = sizes[k as usize - 1].1 as u32;
        [SCRATCH + k as u32, 0, bytes]
    };
    exe.made = sizes[0].1 as u32;
    let (invocations, room) = (invocations as u32, room as u32);
    let groups = invocations.div_ceil(GROUP);
    let lists = Listed { streams: 1, most, made: makes, last: raster::last(s) };
    let done = run(s, raster::GEOMETRY, 0x8000_0000 | exe.serial, &[invocations, primitives, 0, 0],
            &[[SCRATCH, at, bytes], whole(Vertices), whole(Starts), whole(Made)], groups)
        .and_then(|_| run(s, raster::SUMS, 0, &[invocations, room, makes, 0],
            &[whole(Made), whole(Firsts), whole(Counts)], 1))
        .and_then(|_| run(s, raster::LISTS, listed(&lists), &[invocations, room, 0, 0],
            &[whole(Starts), whole(Made), whole(Firsts), whole(Lists)], groups));
    if done.is_none() {
        lose("a draw through a geometry shader: no room for the pipelines of its passes");
        return None;
    }
    Some(match makes { 1 => 0, 2 => 1, _ => 4 })
}

/// The vertices of such a draw, as the adapter binds them (`Kept::bound`).
pub fn drawn(exe: &Executable) -> [u32; 4] {
    [words(raster::THROUGH)[0], SCRATCH + Vertices as u32, 0, exe.made]
}
