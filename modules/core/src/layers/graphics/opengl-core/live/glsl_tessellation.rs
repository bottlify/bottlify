/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! A draw of patches (4.0 section 2.12), ahead of it: the vertex shader over each control point, the
//! control shader over each patch, or the default levels where there is none, then the tessellator
//! (`shader-core/tessellator.rs`). The evaluation shader is the draw's vertex stage, a vertex an
//! index the tessellator wrote; a geometry shader after it has it run as one more pass.
//!
//! How much the tessellator makes only the GPU knows. Its room is what the draws before asked for,
//! told after they were made; a patch past it is not drawn, which is a loss and said.
#[path = "shader-core/tessellator.rs"]
mod tessellator;
use super::capture::{vertices, MOST_BYTES};
use super::geometry::{run, Between, GROUP, MOST_GROUPS};
use super::*;
use Between::{Counted, Domain, Drawn, Evaluated, Indices, Offsets, Patch, Points, Records};
use shader_language::link_stages::Tessellation;
use shader_language::wgsl_passes::{
    evaluation_registers, patch_registers, tessellator_kind, vertex_registers, PATCH_RECORD,
};

/// The points and indices there is room for at first, and at the most.
const FIRST: [u32; 2] = [1 << 18, 1 << 20];
const MOST: [u32; 2] = [1 << 23, 1 << 24];
/// What a count read back is told from a query by (`queries.rs`).
pub const ASKED: u32 = u32::MAX - 1;

/// The levels of each patch where no shader sets them, and its record.
const LEVELS: &str = "struct Given { patches: vec4u, kind: vec4u, outer: vec4f, inner: vec4f, }
@group(1) @binding(0) var<storage, read_write> constants: array<vec4u>;
@group(1) @binding(1) var<storage, read_write> records: array<TessRecord>;
@group(0) @binding(0) var<uniform> given: Given;
@compute @workgroup_size(64)
fn defaultPatches(@builtin(global_invocation_id) id: vec3u) {
    if (id.x >= given.patches.x) { return; }
    constants[id.x * 2u] = bitcast<vec4u>(given.outer);
    constants[id.x * 2u + 1u] = bitcast<vec4u>(given.inner);
    records[id.x] = tessRecord(given.kind, given.outer, given.inner);
}
";

/// The text of a pass of ours and what its entry point is called.
pub fn write_fixed(kind: u32, params: &str) -> (String, &'static str) {
    match kind {
        raster::LEVELS => (format!("{PATCH_RECORD}{LEVELS}"), "defaultPatches"),
        raster::DIVIDED => (tessellator::sums(1, params), "scanPatches"),
        _ => (tessellator::divide(1, &params.replace("vec4u", "Params")), "tessellatePatches"),
    }
}

/// What a tessellator's output is drawn as.
pub fn primitive(of: &Tessellation) -> u32 {
    match tessellator_kind(of)[2] { 0 => 0, 1 => 1, _ => 4 }
}

/// The passes up to the tessellator's. Answers the most indices it may have written; None where
/// there is no patch, or no room, which is said.
pub unsafe fn divided(
    s: &mut State, exe: &mut Executable, of: &Tessellation, first: u32, count: u32, indexed: bool,
) -> Option<u32> {
    let takes = s[PATCH_VERTICES];
    let each = count / takes;
    let patches = each as u64 * (s[instances::COUNT] as u64 + 1);
    if patches == 0 {
        return None;
    }
    let (point, patch) = patch_registers(&exe.linked);
    let controls = of.vertices != 0;
    let makes = if controls { of.vertices } else { takes };
    let taken = patches * takes as u64 * vertex_registers(&exe.linked).len() as u64 * 16;
    let sizes = [taken, patches * makes as u64 * point as u64 * 16, patches * patch as u64 * 16,
        patches * tessellator::PATCH_BYTES as u64];
    if sizes.iter().any(|&one| one > MOST_BYTES) || patches > (GROUP * MOST_GROUPS) as u64 {
        lose("a draw of patches: its control points are more than a device has at once");
        return None;
    }
    let (at, bytes) = vertices(s, first, each * takes, indexed, true)?;
    if bytes == 0 {
        return None;
    }
    let n = patches as u32;
    let kind = tessellator_kind(of);
    let most = tessellator::most(kind[0], kind[1], kind[2]);
    let room = *buffer::tessellated(s);
    let room = [(patches * most.0 as u64).min(room[0] as u64) as u32,
        (patches * most.1 as u64).min(room[1] as u64) as u32];
    let taken = [SCRATCH, at, bytes];
    let points = if controls { Points.hold(s, sizes[1]) } else { taken };
    let constants = Patch.hold(s, sizes[2]);
    let records = Records.hold(s, sizes[3]);
    let counted = Counted.hold(s, patches * tessellator::COUNTS_BYTES as u64);
    let offsets = Offsets.hold(s, patches * tessellator::COUNTS_BYTES as u64);
    let domain = Domain.hold(s, room[0] as u64 * 8);
    let indices = Indices.hold(s, room[1] as u64 * 4);
    let drawn = Drawn.hold(s, tessellator::DRAWN as u64 * 4);

    if controls {
        run(s, raster::CONTROL, 0x8000_0000 | exe.serial, &[n, each, takes, 0],
            &[taken, points, constants, records], n)?;
    } else {
        let mut numbers = [0; 16];
        numbers[0] = n;
        numbers[4..7].copy_from_slice(&kind);
        numbers[8..12].copy_from_slice(&s[PATCH_OUTER..PATCH_OUTER + 4]);
        numbers[12..14].copy_from_slice(&s[PATCH_INNER..PATCH_INNER + 2]);
        run(s, raster::LEVELS, 0, &numbers, &[constants, records], n.div_ceil(GROUP))?;
    }
    let all = [records, counted, offsets, domain, indices];
    run(s, raster::DIVIDE, 0, &[n, 0, 0, 0], &all, n.div_ceil(GROUP))?;
    run(s, raster::DIVIDED, 0, &[n, 0, room[0], room[1]], &[counted, offsets, records, drawn], 1)?;
    emit(100, core::ptr::null(), drawn[0], ASKED);
    run(s, raster::DIVIDE, 0, &[n, 1, 0, 0], &all, n.div_ceil(GROUP))?;
    exe.made = [points, constants, domain, indices, offsets].into();
    s[TESSELLATION..TESSELLATION + 8].copy_from_slice(&[n, each, 0, 0, makes, 0, 0, 0]);
    Some(room[1])
}

/// The evaluation shader over every index there may be: where the vertices it made lie.
pub unsafe fn evaluated(s: &mut State, exe: &Executable, indices: u32) -> Option<[u32; 3]> {
    let bytes = indices as u64 * evaluation_registers(&exe.linked).len() as u64 * 16;
    if bytes > MOST_BYTES || indices > GROUP * MOST_GROUPS {
        lose("a draw of patches through a geometry shader: more vertices than a device has at once");
        return None;
    }
    let made = Evaluated.hold(s, bytes);
    let mut given = exe.made.clone();
    given.extend([made, Drawn.hold(s, 0)]);
    let numbers: [u32; 8] = core::array::from_fn(|k| s[TESSELLATION + k]);
    run(s, raster::EVALUATION, 0x8000_0000 | exe.serial, &numbers, &given,
        indices.div_ceil(GROUP))?;
    Some(made)
}

/// What a draw's patches asked for, in points and in indices: there is room for it from now on.
pub unsafe fn asked(s: &State, points: u32, indices: u32) {
    let room = buffer::tessellated(s);
    if points > room[0] || indices > room[1] {
        lose("patches past the room the tessellator had: it is made larger for the draws to come");
    }
    for (k, one) in [points, indices].into_iter().enumerate() {
        room[k] = room[k].max(one.min(MOST[k]).next_power_of_two());
    }
}

pub const fn first_room() -> [u32; 2] {
    FIRST
}
