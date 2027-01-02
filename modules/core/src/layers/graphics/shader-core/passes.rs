/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The passes after a geometry shader, which a GPU has no stage for, whatever language it was written
//! in: the sums of what each invocation made, and the lists of the primitives by them. An
//! invocation's counts are two vec4s, the primitives it made and the vertices it emitted in each
//! stream; its vertices lie at its own places, as many as it may emit, and a word beside each says
//! whether a strip starts there.
use alloc::format;
use alloc::string::String;

/// The words of a stream's counts: a draw's five by indices, and how many primitives it made.
pub const COUNTS: u32 = 8;

/// The sums: where each invocation's primitives start in the lists (`offsets`), and the draw of each
/// stream (`args`). Of `params`: the invocations, the primitives a stream has room for, the vertices
/// of one. `group` is the one of the buffers, in the order they are named; `params` is declared by
/// the caller.
pub fn sums(group: u32, params: &str) -> String {
    format!("@group({group}) @binding(0) var<storage, read> counts: array<vec4u>;
@group({group}) @binding(1) var<storage, read_write> offsets: array<vec4u>;
@group({group}) @binding(2) var<storage, read_write> args: array<u32>;
{params}
{SUMS}")
}

const SUMS: &str = "
var<workgroup> sums: array<vec4u, 256>;

@compute @workgroup_size(256)
fn scanGeometry(@builtin(local_invocation_index) t: u32) {
    let n = params.x;
    let per = (n + 255u) / 256u;
    let first = min(t * per, n);
    let last = min(first + per, n);
    var sum = vec4u(0u);
    for (var i = first; i < last; i++) {
        sum += counts[i * 2u];
    }
    sums[t] = sum;
    workgroupBarrier();
    for (var d = 1u; d < 256u; d <<= 1u) {
        var add = vec4u(0u);
        if (t >= d) {
            add = sums[t - d];
        }
        workgroupBarrier();
        sums[t] += add;
        workgroupBarrier();
    }
    var run = vec4u(0u);
    if (t > 0u) {
        run = sums[t - 1u];
    }
    for (var i = first; i < last; i++) {
        offsets[i] = run;
        run += counts[i * 2u];
    }
    if (t == 0u) {
        let total = sums[255u];
        for (var s = 0u; s < 4u; s++) {
            let kept = min(total[s], params.y);
            args[s * 8u] = kept * params.z;
            args[s * 8u + 1u] = 1u;
            args[s * 8u + 2u] = s * params.y * params.z;
            args[s * 8u + 3u] = 0u;
            args[s * 8u + 4u] = 0u;
            args[s * 8u + 5u] = total[s];
        }
    }
}
";

/// What a geometry shader makes.
#[derive(Clone, Copy)]
pub struct Listed {
    pub streams: u32,
    /// The vertices an invocation may emit, and those of a primitive.
    pub most: u32,
    pub made: u32,
    /// A primitive starts at its last vertex, whose flat values it has: OpenGL's order. A GPU takes
    /// them from the first.
    pub last: bool,
}

/// The index lists of what each invocation made: each primitive at the place the sums gave it, a
/// strip's as a list, an odd triangle's first two swapped. Of `params`: the invocations, the
/// primitives a stream has room for.
pub fn lists(of: &Listed, group: u32, params: &str) -> String {
    let Listed { streams, most, made, last } = *of;
    let mut all = match made {
        2 => ["at - 1u", "at", ""],
        3 => ["select(at - 2u, at - 1u, odd)", "select(at - 1u, at - 2u, odd)", "at"],
        _ => ["at", "", ""],
    };
    let all = &mut all[..made.clamp(1, 3) as usize];
    if last {
        all.rotate_right(1);
    }
    let written: String = all.iter().enumerate()
        .map(|(at, index)| format!("                indices[base + {at}u] = {index};\n")).collect();
    format!("@group({group}) @binding(0) var<storage, read> starts: array<u32>;
@group({group}) @binding(1) var<storage, read> counts: array<vec4u>;
@group({group}) @binding(2) var<storage, read> offsets: array<vec4u>;
@group({group}) @binding(3) var<storage, read_write> indices: array<u32>;
{params}

@compute @workgroup_size(64)
fn listGeometry(@builtin(global_invocation_id) id: vec3u) {{
    let inv = id.x;
    if (inv >= params.x) {{ return; }}
    let emitted = counts[inv * 2u + 1u];
    let first = offsets[inv];
    for (var s = 0u; s < {streams}u; s++) {{
        var p = first[s];
        var strip = 0u;
        for (var v = 0u; v < min(emitted[s], {most}u); v++) {{
            let at = (inv * {streams}u + s) * {most}u + v;
            if (starts[at] == 1u) {{ strip = 0u; }}
            strip += 1u;
            if (strip < {made}u) {{ continue; }}
            if (p < params.y) {{
                let odd = ((strip - {made}u) & 1u) == 1u;
                let base = (s * params.y + p) * {made}u;
{written}            }}
            p += 1u;
        }}
    }}
}}
")
}

/// What a stage's vertices are kept with in one buffer, where WebGPU has no transform feedback or
/// stream output: a word of the buffer's vertex, and the register and the lane it is of.
pub struct Kept<'a> {
    pub registers: usize,
    /// The vertices of a primitive.
    pub width: u32,
    /// Whether the vertices are by a list, else one after another.
    pub listed: bool,
    pub words: &'a [(u32, u32, u32)],
}

/// How many of a draw's vertices there is room for: `args` has how many it made, `filled` how many
/// each capture has. `params` is the caller's, an array of two vec4u: the capture, whether this is
/// its first draw, the vertices there is room for, a vertex's words in the buffer; the buffer's first
/// word, the vertices of a primitive, and how far a primitive of the list is turned.
const FIT: &str = "
fn before() -> u32 { return select(filled[params[0].x], 0u, params[0].y != 0u); }
fn fit() -> u32 {
    let width = params[1].y;
    let room = params[0].z - min(before(), params[0].z);
    return min(args[0], room) / width * width;
}
";

/// The pass that writes them, an invocation a vertex.
pub fn keep(of: &Kept, group: u32, params: &str) -> String {
    let Kept { registers, width, listed, words } = of;
    let list = if *listed {
        format!("@group({group}) @binding(4) var<storage, read> lists: array<u32>;\n")
    } else {
        String::new()
    };
    let vertex = if *listed { "lists[own]" } else { "own" };
    let body: String = words.iter().map(|(word, register, lane)| {
        format!("    target0[to + {word}u] = kept[vertex + {register}u][{lane}];\n")
    }).collect();
    format!("@group({group}) @binding(0) var<storage, read> kept: array<vec4u>;
@group({group}) @binding(1) var<storage, read> args: array<u32>;
@group({group}) @binding(2) var<storage, read> filled: array<u32>;
@group({group}) @binding(3) var<storage, read_write> target0: array<u32>;
{list}{params}
{FIT}
@compute @workgroup_size(64)
fn keepVertices(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) all: vec3u) {{
    let q = id.x + id.y * all.x * 64u;
    if (q >= fit()) {{ return; }}
    let own = q - q % {width}u + (q + params[1].z) % {width}u;
    let vertex = {vertex} * {registers}u;
    let to = params[1].x + (before() + q) * params[0].w;
{body}}}
")
}

/// Once all are written: what the capture has is moved on, and `told` has the primitives kept and
/// made from its fifth word.
pub fn kept(group: u32, params: &str) -> String {
    format!("@group({group}) @binding(0) var<storage, read> args: array<u32>;
@group({group}) @binding(1) var<storage, read_write> filled: array<u32>;
@group({group}) @binding(2) var<storage, read_write> told: array<u32>;
{params}
{FIT}
@compute @workgroup_size(1)
fn tellKept() {{
    let all = fit();
    filled[params[0].x] = before() + all;
    told[4] = all / params[1].y;
    told[5] = args[0] / params[1].y;
}}
")
}

/// The arguments of a draw of what a capture has, as its mode counts them: (n - y) / z * w. First a
/// draw's, which is a limit too, then an indexed one's, then of points as a square each. `params`:
/// the capture, y, z, w; the instances, and the first vertex or index.
pub fn recalled(group: u32, params: &str) -> String {
    format!("@group({group}) @binding(0) var<storage, read> filled: array<u32>;
@group({group}) @binding(1) var<storage, read_write> args: array<u32>;
{params}
@compute @workgroup_size(1)
fn recallKept() {{
    let shape = params[0];
    let has = filled[shape.x];
    let n = (has - min(has, shape.y)) / shape.z * shape.w;
    let all = array<u32, 13>(n, params[1].x, params[1].y, 0u, n, params[1].x, params[1].y, 0u, 0u,
        6u, n, 0u, 0u);
    for (var k = 0; k < 13; k++) {{ args[k] = all[k]; }}
}}
")
}
