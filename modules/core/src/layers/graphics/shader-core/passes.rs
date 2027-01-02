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
