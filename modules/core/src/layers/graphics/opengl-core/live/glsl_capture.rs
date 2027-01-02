/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Transform feedback (3.0 section 2.15), which WebGPU has none of: before a draw its vertex
//! shader runs as a compute pass, once for each vertex of its primitives, and what it gives is
//! kept. The pass has one buffer, the scratch: the indices and the rows of the arrays are copied
//! into it and what was captured out of it, so no array or target is bound, wherever it lies.
use super::compute::{computes, Own};
use super::*;
use shader_language::link::{fixed_location, slots};
use shader_language::types::{Base, Type, FLOAT, VEC3, VEC4};
use shader_language::wgsl::lanes;
use shader_language::feedback::Feedback;
use shader_language::wgsl::StageText;
use shader_language::wgsl_passes::{leaves, vertex_registers, width};

/// The scratch's name among the page's buffers, past any of the program's.
pub const SCRATCH: u32 = named::OWN as u32;
/// What a device binds at the least.
pub const MOST_BYTES: u64 = 1 << 27;
/// Vertices a workgroup runs.
const GROUP: u32 = 64;

/// The pass's own numbers, vec4s after the shader's uniforms: how many vertices an instance has,
/// whether it has indices, where they or its vertices start; how many vertices are kept, and the
/// first instance's number; the scene's matrix; then the arrays', two each; then the targets'.
const MATRIX: usize = 2;
const ARRAYS_AT: usize = MATRIX + 4;
const TARGETS_AT: usize = ARRAYS_AT + 2 * 16;
pub const NUMBERS: usize = TARGETS_AT + 4;

/// The pass's text past the shader's own: what it declares, and its entry point.
pub struct Written {
    pub declared: String,
    pub entry: String,
}

/// The arrays a program's vertex shader reads, by location, and whether each is its own attribute.
fn arrays(program: &Program) -> Vec<(usize, bool)> {
    let own = program.attributes.iter().flat_map(|one| {
        (one.location..one.location + slots(&one.ty)).map(|at| (at as usize, true))
    });
    own.chain(program.builtin_attributes.iter().map(|name| (fixed_location(name) as usize, false)))
        .collect()
}

/// Whether a target has words that are skipped, which keep what they had.
fn gaps(feedback: &Feedback, k: usize) -> bool {
    let taken: u32 = feedback.captured.iter().filter(|one| one.buffer as usize == k)
        .filter_map(|one| one.ty.as_ref())
        .map(|ty| match ty {
            Type::Array(made) => made.0.components() as u32 * made.1,
            ty => ty.components() as u32,
        }).sum();
    feedback.strides.get(k).is_some_and(|&words| words != taken)
}

pub fn write(exe: &Executable, text: &StageText, through: bool) -> Option<Written> {
    let program = &exe.linked;
    let declared = format!("@group(1) @binding(0) var<storage,read_write> words:array<u32>;\n\
        var<private> vertexRow:u32;var<private> instanceRow:u32;\n\
        fn number(k:u32)->vec4u{{return bitcast<vec4u>(u.a[k]);}}\n\
        fn pull(k:u32)->vec4f{{\n\
        let a=number({ARRAYS_AT}u+2u*k);\n\
        if(a.z==0u){{return u.a[{}u+2u*k];}}\n\
        let at=a.x+select(vertexRow,instanceRow,a.w!=0u)*a.y;\n\
        if(a.z==5u){{return unpack4x8unorm(words[at]);}}\n\
        var v=vec4f(0.,0.,0.,1.);\n\
        for(var i=0u;i<a.z;i++){{v[i]=bitcast<f32>(words[at+i]);}}\n\
        return v;}}\n", ARRAYS_AT + 1);
    let mut entry = format!("@compute @workgroup_size({GROUP})\n\
        fn computeMain(@builtin(global_invocation_id) id:vec3u){{\n\
        let drawn=number(0u);let kept=number(1u);\n\
        if(id.x>=kept.x){{return;}}\n\
        instanceRow=id.x/drawn.x;\n\
        vertexRow=drawn.z+id.x%drawn.x;\n\
        if(drawn.y!=0u){{vertexRow=words[vertexRow];}}\n");
    for one in &program.attributes {
        given(&mut entry, &format!("vg_{}", one.name), &one.ty, one.location as usize)?;
    }
    for name in &program.builtin_attributes {
        let ty = match &**name { "gl_Normal" => VEC3, "gl_FogCoord" => FLOAT, _ => VEC4 };
        given(&mut entry, &format!("v{name}"), &ty, fixed_location(name) as usize)?;
    }
    for (name, value) in [
        ("gl_VertexID", "i32(vertexRow)+u.v.id_bias.x"),
        ("gl_BaseVertex", "u.v.id_bias.y"),
        ("gl_BaseInstance", "u.v.id_bias.z"),
        ("gl_DrawID", "u.v.id_bias.w"),
        ("gl_InstanceID", "i32(instanceRow+kept.y)"),
    ] {
        if exe.reads(Stage::Vertex, name) { entry += &format!("v{name}={value};\n"); }
    }
    if text.code.contains("uniforms.modelViewProjection") {
        entry += &format!("uniforms.modelViewProjection=mat4x4f({});\n", (0..4)
            .map(|k| format!("u.a[{}]", MATRIX + k)).collect::<Vec<_>>().join(","));
    }
    entry += &text.initial.join("\n");
    entry += "\nvmain();\n";
    if through {
        for (k, register) in vertex_registers(program).iter().enumerate() {
            entry += &format!("{{let r={register};let at=number({TARGETS_AT}u).x\
                +id.x*number({TARGETS_AT}u).y+{}u;\n\
                words[at]=r.x;words[at+1u]=r.y;words[at+2u]=r.z;words[at+3u]=r.w;}}\n", 4 * k);
        }
        entry += "}\n";
        return Some(Written { declared, entry });
    }
    for one in &program.feedback.as_ref()?.captured {
        let Some(ty) = &one.ty else { continue };
        let mut word = one.word;
        for (code, ty) in leaves(&format!("v{}", one.path), ty) {
            let n = width(&ty);
            for lane in lanes(n).chars() {
                let part = if n == 1 { code.clone() } else { format!("({code}).{lane}") };
                entry += &format!("words[number({0}u).x+id.x*number({0}u).y+{word}u]=bitcast<u32>({part});\n",
                    TARGETS_AT + one.buffer as usize);
                word += 1;
            }
        }
    }
    entry += "}\n";
    Some(Written { declared, entry })
}

/// An attribute from the vec4s of its locations, a column each.
fn given(body: &mut String, to: &str, ty: &Type, at: usize) -> Option<()> {
    if let Type::Array(made) = ty {
        let step = slots(&made.0) as usize;
        return (0..made.1 as usize)
            .try_for_each(|k| given(body, &format!("{to}[{k}]"), &made.0, at + k * step));
    }
    let (base, cols, rows) = match *ty {
        Type::Scalar(base) => (base, 1, 1),
        Type::Vector(base, rows) => (base, 1, rows as usize),
        Type::Matrix { base, cols, rows } => (base, cols as usize, rows as usize),
        _ => return None,
    };
    for c in 0..cols {
        let column = if cols > 1 { format!("[{c}]") } else { String::new() };
        let value = format!("pull({}u).{}", at + c * ty.column_slots(), lanes(rows));
        *body += &match (base, rows) {
            (Base::Int, 1) => format!("{to}=i32({value});\n"),
            (Base::Uint, 1) => format!("{to}=u32({value});\n"),
            (Base::Int, _) => format!("{to}=vec{rows}i({value});\n"),
            (Base::Uint, _) => format!("{to}=vec{rows}u({value});\n"),
            _ => format!("{to}{column}={value};\n"),
        };
    }
    Some(())
}

/// The value an attribute has with no array of its own.
unsafe fn current_value(s: &State, k: usize, own: bool) -> [u32; 4] {
    let at = match k {
        _ if own => return core::array::from_fn(|i| vao::word(s, 4 * k + i)),
        2 => CURRENT_NORMAL,
        3 => COLOR,
        4 => SECONDARY,
        5 => return [s[fog::PARAM + 3], 0, 0, 1f32.to_bits()],
        8..=15 => CURRENT_UV + 4 * (k - 8),
        _ => return [0, 0, 0, 1f32.to_bits()],
    };
    [s[at], s[at + 1], s[at + 2], s[at + 3]]
}

/// A copy between two of the page's buffers, or from here where it is from none.
unsafe fn copy(to: u32, at: u32, bytes: u32, from: u32, place: u32) {
    if bytes != 0 { emit(95, [to, at, bytes, from, place].as_ptr(), 5, 0); }
}

/// Keeps what the program gives for a draw's vertices, its primitives already apart: by the
/// indices from `first` in the draws' own, or in a row from it where `indexed` is not so.
pub unsafe fn capture(s: &mut State, first: u32, count: u32, indexed: bool) -> Option<()> {
    vertices(s, first, count, indexed, false).map(|_| ())
}

/// The same, or `through` a geometry shader all that it reads of each vertex: where those lie in the
/// scratch, and their bytes, none where nothing was run.
pub unsafe fn vertices(
    s: &mut State, first: u32, count: u32, indexed: bool, through: bool,
) -> Option<(u32, u32)> {
    const NOTHING: Option<(u32, u32)> = Some((0, 0));
    let clients = prepare(s);
    s[DRAWS] -= 1;
    let (mut first, source) = (first, if indexed { 0 } else { NON_INDEXED });
    immediate::rewind(s);
    if s[instances::MASK] != 0 { client::instance_inputs(s)?; }
    if clients { client::stage(s, &mut first, count, source)?; }
    let times = s[instances::COUNT] + 1;
    let all = count as u64 * times as u64;
    let taken = if through {
        u32::try_from(all).ok().map(|n| (0, n))
    } else {
        buffer::take_feedback(s, all)
    };
    let Some((before, n)) = taken.filter(|one| one.1 != 0) else { return NOTHING };
    if !through { queries::written(s, buffer::feedback_primitives(s, n)); }
    let exe = ready(s).map(|exe| &mut *(exe as *mut Executable))?;
    let strides = if through { [0; 4] } else { feedback_strides(s)? };

    let (mut lo, mut hi) = (first, first + count - 1);
    if indexed {
        let list = core::slice::from_raw_parts((s[INDICES] as *const u32).add(first as usize), count as usize);
        lo = *list.iter().min()?;
        hi = *list.iter().max()?;
    }
    let mut numbers = [0u32; 4 * NUMBERS];
    numbers[..6].copy_from_slice(&[count, indexed as u32, if indexed { 0 } else { first }, 0, n,
        s[instances::ORDINAL]]);
    for k in 0..16 { numbers[4 * MATRIX + k] = s[MVP + k]; }
    // Where each thing lies in the scratch, in bytes: indices, rows, what is captured.
    let mut room = if indexed { 4 * count as u64 } else { 0 };
    let mut rows = Vec::new();
    for (k, own) in arrays(&exe.linked) {
        let at = ATTR + 8 * k;
        let entry = 4 * (ARRAYS_AT + 2 * k);
        let [name, offset, stride, size, ty] = core::array::from_fn(|i| s[at + i]);
        if size == 0 {
            numbers[entry + 4..entry + 8].copy_from_slice(&current_value(s, k, own));
            continue;
        }
        let each = s[instances::MASK] & (1 << k) != 0;
        let (from, to) = if each { (0, times - 1) } else { (lo, hi) };
        let bytes = (to - from) as u64 * stride as u64 + if ty == 0x1401 { 4 } else { 4 * size as u64 };
        let place = offset as u64 + from as u64 * stride as u64;
        // What lies past the buffer is not read: a row there is noughts, or what lay here before.
        let held = buffer::store_length(s, name as usize).map_or(u64::MAX, |all| (all as u64).saturating_sub(place));
        numbers[entry..entry + 4].copy_from_slice(&[
            ((room / 4) as u32).wrapping_sub(from.wrapping_mul(stride / 4)), stride / 4,
            if ty == 0x1401 { 5 } else { size }, each as u32]);
        // What glBegin gave, or a program's own memory, is not a buffer's yet.
        let (from, place) = if name == immediate::NAME {
            (0, s[immediate::ADDRESS] + place as u32)
        } else {
            (name, place as u32)
        };
        rows.push((room as u32, bytes.min(held) as u32, from, place));
        room += bytes;
        if room > MOST_BYTES { break; }
    }
    let mut targets = Vec::new();
    let mut left = (0, 0);
    if through {
        // Another pass binds them alone.
        room = room.next_multiple_of(256);
        let words = 4 * vertex_registers(&exe.linked).len() as u32;
        numbers[4 * TARGETS_AT..][..2].copy_from_slice(&[(room / 4) as u32, words]);
        let bytes = n as u64 * 4 * words as u64;
        left = (room as u32, bytes as u32);
        room += bytes;
    }
    for (k, &stride) in strides.iter().enumerate().filter(|one| *one.1 != 0) {
        let [id, offset, _] = buffer::indexed_range(s, 0x8c8e, k);
        numbers[4 * (TARGETS_AT + k)..][..2].copy_from_slice(&[(room / 4) as u32, stride / 4]);
        targets.push((room as u32, n * stride, id, offset + before * stride, exe.linked.feedback.as_ref().is_some_and(|one| gaps(one, k))));
        room += n as u64 * stride as u64;
    }
    if room > MOST_BYTES || n > GROUP * 65535 {
        lose("the vertices of a draw that are captured, or taken by a geometry shader: they are more than a device has at once");
        return NOTHING;
    }
    // What was drawn before is sent, and what was staged with it: a copy goes at once.
    drain(s);
    emit(45, core::ptr::null(), 0, 0);
    buffer::hold_scratch(s, 0, room as u32);
    if indexed { copy(SCRATCH, 0, 4 * count, 0, s[INDICES] + 4 * first); }
    for &(to, bytes, name, place) in &rows { copy(SCRATCH, to, bytes, name, place); }
    for &(at, bytes, id, place, gaps) in &targets {
        if gaps { copy(SCRATCH, at, bytes, id, place); }
    }
    // A draw's own are left as they were.
    let (pipe, program) = (s[PIPE + 7], s[PROGRAM_F]);
    s[PIPE + 7] = raster::COMPUTES | raster::CAPTURES | if through { raster::THROUGH } else { 0 };
    s[PROGRAM_F] = s[PROGRAM_V];
    let own = Own { numbers: &numbers, given: &[[words(s[PIPE + 7])[0], SCRATCH, 0, (room as u32).next_multiple_of(4)]] };
    if computes(s, [n.div_ceil(GROUP), 1, 1], false, Some(own)).is_none() {
        lose("the vertices of a draw that are captured: no room for the pipeline");
    }
    s[PIPE + 7] = pipe;
    s[PROGRAM_F] = program;
    for &(at, bytes, id, place, _) in &targets {
        buffer::device_write(s, id as usize);
        copy(id, place, bytes, SCRATCH, at);
    }
    Some(left)
}
