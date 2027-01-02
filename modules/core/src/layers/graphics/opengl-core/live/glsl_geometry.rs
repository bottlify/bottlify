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
pub mod passes;
use super::capture::{vertices, MOST_BYTES, SCRATCH};
use super::compute::{computes, Own};
use super::{keep, tessellation};
use super::*;
use passes::Listed;
use shader_language::wgsl::Passed;
use shader_language::wgsl_passes::captured_registers;
use shader_language::link_stages::Geometry;

/// What lies between the passes, by its place after the vertices taken; the adapter draws by
/// `Counts` and `Lists`, or by `Drawn` (`device.mjs`).
#[derive(Clone, Copy)]
pub enum Between {
    Vertices = 1,
    Starts,
    Made,
    Firsts,
    Counts,
    Lists,
    // Round the tessellator: control points, what a patch has, its record, its counts and firsts,
    // the domain's points, the indices, the draw; and the vertices a geometry shader takes of it.
    Points,
    Patch,
    Records,
    Counted,
    Offsets,
    Domain,
    Indices,
    Drawn,
    Evaluated,
    // Of a capture (`glsl_keep.rs`): the vertices each has, what one draw kept and made, and the
    // arguments of a draw of them.
    Filled,
    Told,
    Recalled,
}
use Between::{Counts, Drawn, Firsts, Lists, Made, Starts, Vertices};

impl Between {
    /// So many bytes of it, held.
    pub unsafe fn hold(self, s: &State, bytes: u64) -> [u32; 3] {
        let bytes = (bytes as u32).max(16).next_multiple_of(4);
        buffer::hold_scratch(s, self as usize, bytes);
        [SCRATCH + self as u32, 0, bytes]
    }
}

/// Invocations a workgroup runs, and the most workgroups of a pass.
pub const GROUP: u32 = 64;
pub const MOST_GROUPS: u32 = 65535;

fn geometry(s: &State) -> Option<&Geometry> {
    active(s)?.linked.geometry.as_ref()
}

/// Whether the draws of the program in use go through a tessellator.
pub fn tessellates(s: &State) -> bool {
    s[RUNNING] | s[TABLE] != 0 && active(s).is_some_and(|exe| exe.has(Stage::TessEvaluation))
}

/// Whether what is drawn is as the tessellator left it.
pub fn made_by_tessellator(s: &State) -> bool {
    tessellates(s) && geometry(s).is_none()
}

/// Whether the geometry shader chooses each primitive's viewport, and its layer.
pub fn routes(s: &State) -> (bool, bool) {
    let stage = active(s).and_then(|exe| exe.linked.stage(Stage::Geometry));
    let has = |name| stage.is_some_and(|one| one.uses(name));
    (has("gl_ViewportIndex"), has("gl_Layer"))
}

/// Whether they go through that or a geometry shader.
pub fn through(s: &State) -> bool {
    s[RUNNING] | s[TABLE] != 0 && (geometry(s).is_some() || tessellates(s))
}

/// Whether a mode's primitives are those its geometry shader takes, where it has one.
pub fn accepts(s: &State, mode: u32) -> bool {
    // Patches are for a tessellator, and it has nothing else.
    if mode == PATCHES || tessellates(s) {
        return mode == PATCHES && tessellates(s);
    }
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
    if mode == PATCHES {
        return Some(count);
    }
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

/// What each vertex of the last stage before the fragments is passed on with. Where the fragments are
/// the renderer's own, `to` is as the vertex stage names it.
pub fn fields(s: &State, exe: &Executable) -> Vec<Passed> {
    let mut all = passed(&exe.linked, s[FLAGS] & FLAT != 0, two_sided(s));
    let last = [(Stage::Geometry, 'y'), (Stage::TessEvaluation, 'e')].into_iter()
        .find(|one| exe.has(one.0)).filter(|_| !exe.has(Stage::Fragment));
    let Some((stage, p)) = last else { return all };
    let mut given = |name: String, ty: &str| all.push(Passed {
        ty: ty.into(), from: format!("{p}{name}"), to: format!("v{name}"), interpolate: "",
    });
    for name in ["gl_FrontColor", "gl_FrontSecondaryColor"] {
        if exe.reads(stage, name) { given(name.into(), "vec4f"); }
    }
    if exe.reads(stage, "gl_TexCoord") {
        (0..8).for_each(|k| given(format!("gl_TexCoord[{k}]"), "vec4f"));
    }
    if exe.reads(stage, "gl_FogFragCoord") { given("gl_FogFragCoord".into(), "f32"); }
    all
}

/// The text of a pass that is no program's, the lists' by what `listed` packed; and the vec4s of its
/// numbers.
pub fn write_fixed(s: &State) -> (String, usize) {
    let params = "@group(0) @binding(0) var<uniform> params: vec4u;";
    let (text, entry) = match s[PIPE + 7] & raster::FIXED {
        raster::SUMS => (passes::sums(1, params), "scanGeometry"),
        raster::LISTS => {
            let word = s[PROGRAM_F];
            let of = Listed {
                streams: 1,
                most: word & 0xffff,
                made: word >> 16 & 15,
                last: word >> 20 != 0,
            };
            (passes::lists(&of, 1, params), "listGeometry")
        }
        raster::KEEPS | raster::TOLD | raster::RECALLS => keep::write_fixed(s),
        kind => tessellation::write_fixed(kind, params),
    };
    let numbers = match s[PIPE + 7] & raster::FIXED {
        raster::LEVELS => 4,
        raster::KEEPS | raster::TOLD | raster::RECALLS => 2,
        _ => 1,
    };
    (text.replacen(&format!("fn {entry}"), "fn computeMain", 1), numbers)
}

fn listed(of: &Listed) -> u32 {
    of.most | of.made << 16 | (of.last as u32) << 20
}

/// Runs one of the passes, or says that it could not: its numbers, and the buffers it has in the order of their bindings.
pub unsafe fn run(
    s: &mut State, kind: u32, program: u32, numbers: &[u32], given: &[[u32; 3]], groups: u32,
) -> Option<()> {
    // A draw's own are left as they were.
    let (pipe, before) = (s[PIPE + 7], s[PROGRAM_F]);
    s[PIPE + 7] = raster::COMPUTES | kind;
    s[PROGRAM_F] = program;
    let given: Vec<[u32; 4]> = words(kind).iter().zip(given)
        .map(|(&word, &[name, at, bytes])| [word, name, at, bytes]).collect();
    let grid = [groups.min(MOST_GROUPS), groups.div_ceil(MOST_GROUPS), 1];
    let made = computes(s, grid, false, Some(Own { numbers, given: &given }));
    s[PIPE + 7] = pipe;
    s[PROGRAM_F] = before;
    if made.is_none() {
        lose("a draw through a geometry or a tessellation shader: no room for its passes");
    }
    made
}

/// The primitive such a draw is of, its passes made: None where they failed, which is said, or
/// there is nothing to draw.
pub unsafe fn made(s: &mut State, first: u32, count: u32, indexed: bool) -> Option<u32> {
    let exe = ready(s).map(|exe| &mut *(exe as *mut Executable))?;
    match (exe.linked.geometry, exe.linked.tessellated.layout) {
        (Some(of), None) => {
            let primitives = count / of.input_vertices;
            let times = s[instances::COUNT] as u64 + 1;
            sized(s, exe, &of, times * primitives as u64)?;
            let (at, bytes) = vertices(s, first, primitives * of.input_vertices, indexed, true)?;
            if bytes == 0 {
                return None;
            }
            // A draw of what was captured: only the device knows how many of them there are.
            let limit = match buffer::recalled(s) {
                Some(_) => { keep::recall(s, 0)?; Some(Between::Recalled.hold(s, 0)) }
                None => None,
            };
            shaded(s, exe, &of, [SCRATCH, at, bytes], primitives, times * primitives as u64, limit)
        }
        (of, Some(layout)) => {
            if buffer::recalled(s).is_some() {
                lose("patches of what transform feedback captured after a geometry or a tessellation \
                    shader: only the device knows how many there are");
                return None;
            }
            let indices = tessellation::divided(s, exe, &layout, first, count, indexed)?;
            match of {
                None => {
                    let kind = tessellation::primitive(&layout);
                    if keep::wanted(s) {
                        let args = Drawn.hold(s, 0);
                        let from = if buffer::feedback_running(s) {
                            tessellation::evaluated(s, exe, indices)?
                        } else { args };
                        keep::keep(s, exe, [from, args], None, indices)?;
                    }
                    Some(kind)
                }
                Some(of) => {
                    let primitives = indices / of.input_vertices;
                    sized(s, exe, &of, primitives as u64)?;
                    let taken = tessellation::evaluated(s, exe, indices)?;
                    let limit = Drawn.hold(s, 0);
                    shaded(s, exe, &of, taken, primitives, primitives as u64, Some(limit))
                }
            }
        }
        _ => None,
    }
}

/// The registers of a vertex a geometry shader emits, past its position.
pub fn vertex_fields(s: &State, exe: &Executable) -> usize {
    fields(s, exe).len() + captured_registers(&exe.linked)
}

/// What the passes of a geometry shader take of each buffer, by `Between`.
struct Sizes {
    each: [(Between, u64); 6],
    invocations: u32,
    room: u32,
}

/// For so many primitives; None for none, or for more than a device has room for, which is said.
unsafe fn sized(s: &State, exe: &Executable, of: &Geometry, primitives: u64) -> Option<Sizes> {
    let fields = vertex_fields(s, exe) as u64;
    let (makes, most) = (of.output_vertices as u64, of.max_vertices.max(1) as u64);
    let invocations = primitives * of.invocations.max(1) as u64;
    if invocations == 0 {
        return None;
    }
    let room = invocations * (most + 1).saturating_sub(makes).max(1);
    let each = [(Vertices, invocations * most * (1 + fields) * 16),
        (Starts, invocations * most * 4), (Made, invocations * 32), (Firsts, invocations * 16),
        (Counts, 4 * 4 * passes::COUNTS as u64), (Lists, room * makes * 4)];
    if each.iter().any(|one| one.1 > MOST_BYTES) || invocations > (GROUP * MOST_GROUPS) as u64 {
        lose("a draw through a geometry shader: what it could make is more than a device has at once");
        return None;
    }
    Some(Sizes { each, invocations: invocations as u32, room: room as u32 })
}

/// The list whose primitives have so many vertices.
fn list_of(width: u32) -> u32 {
    match width { 1 => 0, 2 => 1, _ => 4 }
}

/// The geometry shader over what it takes, and the passes after it. `limit`, where the primitives
/// are a tessellator's, holds how many vertices it made.
unsafe fn shaded(
    s: &mut State, exe: &mut Executable, of: &Geometry, taken: [u32; 3], each: u32,
    primitives: u64, limit: Option<[u32; 3]>,
) -> Option<u32> {
    let Sizes { each: sizes, invocations, room } = sized(s, exe, of, primitives)?;
    let [made, starts, counts, firsts, args, lists] = sizes.map(|(k, bytes)| k.hold(s, bytes));
    exe.made = [made].into();
    let makes = of.output_vertices;
    let groups = invocations.div_ceil(GROUP);
    let all = Listed { streams: 1, most: of.max_vertices.max(1), made: makes, last: raster::last(s) };
    let kind = raster::GEOMETRY | if limit.is_some() { raster::TESSELLATED } else { 0 };
    let given = [taken, made, starts, counts, limit.unwrap_or_default()];
    run(s, kind, 0x8000_0000 | exe.serial, &[invocations, each, 0, 0], &given, groups)?;
    run(s, raster::SUMS, 0, &[invocations, room, makes, 0], &[counts, firsts, args], 1)?;
    run(s, raster::LISTS, listed(&all), &[invocations, room, 0, 0],
        &[starts, counts, firsts, lists], groups)?;
    if keep::wanted(s) {
        keep::keep(s, exe, [made, args], Some(lists), room * makes)?;
    }
    Some(list_of(makes))
}
