/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Transform feedback (3.0 section 2.15), which WebGPU has none of: before a draw its vertex
//! shader runs as a compute pass, once for each vertex of its primitives, and what it gives is
//! kept. The pass has one buffer, the scratch: the indices and the rows of the arrays are copied
//! into it and what was captured out of it, so no array or target is bound, wherever it lies.
use super::*;
use shader_language::link::fixed_location;
use shader_language::types::{Base, Type, FLOAT, VEC3, VEC4};
use shader_language::wgsl::lanes;
use shader_language::wgsl_passes::leaves;

/// The scratch's name among the page's buffers, past any of the program's.
const SCRATCH: u32 = 8192;
/// What a device binds at the least.
const MOST_BYTES: u64 = 1 << 27;
/// Vertices a workgroup runs.
const GROUP: u32 = 64;

/// The pass's own numbers, vec4s after the shader's uniforms: how many vertices an instance has,
/// whether it has indices, where they or its vertices start; how many vertices are kept, and the
/// first instance's number; the scene's matrix; then the arrays', two each; then the targets'.
const MATRIX: usize = 2;
const ARRAYS_AT: usize = MATRIX + 4;
const TARGETS_AT: usize = ARRAYS_AT + 2 * 16;
const NUMBERS: usize = TARGETS_AT + 4;

pub struct Capture {
    text: String,
    /// The arrays it reads, by location, and whether each is the program's own attribute.
    arrays: Vec<(usize, bool)>,
    /// Whether a target has words that are skipped, which keep what they had.
    gaps: [bool; 4],
}

impl Capture {
    fn of(exe: &Executable) -> Result<Capture, String> {
        let layout = exe.layout.as_ref().ok_or("its text was not written")?;
        let program = &exe.linked;
        let feedback = program.feedback.as_ref().ok_or("it captures nothing")?;
        let text = layout.texts[0].as_ref().ok_or("it has no vertex shader")?;
        if !text.samplers.is_empty() {
            return Err("its vertex shader reads a texture".into());
        }
        let mut head = String::new();
        if text.code.contains("uniforms.") {
            head += "struct Scene{misc:vec4f,modelViewProjection:mat4x4f}\n\
                var<private> uniforms:Scene;\n";
        }
        head += "struct Draw{";
        if layout.stages[0].is_some() { head += "v:VertexBlock,"; }
        if let Some(placed) = &layout.stages[1] {
            head += &format!("f:array<vec4u,{}>,", placed.plan.words / 4);
        }
        for (kind, block, vectors) in layout.blocks() {
            head += &format!("{kind}{block}:array<vec4u,{vectors}>,");
        }
        head += &format!("p:array<vec4u,{NUMBERS}>}}\n\
            @group(0) @binding(0) var<storage,read_write> words:array<u32>;\n\
            @group(0) @binding(8) var<uniform> u:Draw;\n\
            var<private> vertexRow:u32;var<private> instanceRow:u32;\n\
            fn pull(k:u32)->vec4f{{\n\
            let a=u.p[{ARRAYS_AT}u+2u*k];\n\
            if(a.z==0u){{return bitcast<vec4f>(u.p[{}u+2u*k]);}}\n\
            let at=a.x+select(vertexRow,instanceRow,a.w!=0u)*a.y;\n\
            if(a.z==5u){{return unpack4x8unorm(words[at]);}}\n\
            var v=vec4f(0.,0.,0.,1.);\n\
            for(var i=0u;i<a.z;i++){{v[i]=bitcast<f32>(words[at+i]);}}\n\
            return v;}}\n", ARRAYS_AT + 1);

        let mut body = String::new();
        let mut arrays = Vec::new();
        for one in &program.attributes {
            given(&mut body, &mut arrays, &format!("vg_{}", one.name), &one.ty, one.location as usize, true)?;
        }
        for name in &program.builtin_attributes {
            let ty = match &**name { "gl_Normal" => VEC3, "gl_FogCoord" => FLOAT, _ => VEC4 };
            given(&mut body, &mut arrays, &format!("v{name}"), &ty, fixed_location(name) as usize, false)?;
        }
        for (name, value) in [
            ("gl_VertexID", "i32(vertexRow)+u.v.id_bias.x"),
            ("gl_BaseVertex", "u.v.id_bias.y"),
            ("gl_BaseInstance", "u.v.id_bias.z"),
            ("gl_DrawID", "u.v.id_bias.w"),
            ("gl_InstanceID", "i32(instanceRow+u.p[1].y)"),
        ] {
            if exe.reads(Stage::Vertex, name) { body += &format!("v{name}={value};\n"); }
        }
        if text.code.contains("uniforms.modelViewProjection") {
            body += &format!("uniforms.modelViewProjection=mat4x4f({});\n", (0..4)
                .map(|k| format!("bitcast<vec4f>(u.p[{}])", MATRIX + k)).collect::<Vec<_>>().join(","));
        }
        body += &text.initial.join("\n");
        body += "\nvmain();\n";

        let mut taken = [0; 4];
        for one in &feedback.captured {
            let Some(ty) = &one.ty else { continue };
            let mut word = one.word;
            for (code, ty) in leaves(&format!("v{}", one.path), ty) {
                let n = shader_language::wgsl_passes::width(&ty);
                for lane in lanes(n).chars() {
                    let part = if n == 1 { code.clone() } else { format!("({code}).{lane}") };
                    body += &format!("words[u.p[{0}].x+id.x*u.p[{0}].y+{word}u]=bitcast<u32>({part});\n",
                        TARGETS_AT + one.buffer as usize);
                    word += 1;
                }
            }
            taken[one.buffer as usize] += word - one.word;
        }
        Ok(Capture {
            text: format!("{}\n{head}@compute @workgroup_size({GROUP})\n\
                fn computeMain(@builtin(global_invocation_id) id:vec3u){{\n\
                if(id.x>=u.p[1].x){{return;}}\n\
                instanceRow=id.x/u.p[0].x;\n\
                vertexRow=u.p[0].z+id.x%u.p[0].x;\n\
                if(u.p[0].y!=0u){{vertexRow=words[vertexRow];}}\n{body}}}\n", text.code),
            arrays,
            gaps: core::array::from_fn(|k| feedback.strides.get(k).is_some_and(|&words| words != taken[k])),
        })
    }
}

/// An attribute from the vec4s of its locations, a column each.
fn given(body: &mut String, arrays: &mut Vec<(usize, bool)>, to: &str, ty: &Type, at: usize,
    own: bool) -> Result<(), String> {
    let (base, cols, rows) = match *ty {
        Type::Scalar(base) => (base, 1, 1),
        Type::Vector(base, rows) => (base, 1, rows as usize),
        Type::Matrix { base, cols, rows } => (base, cols as usize, rows as usize),
        _ => return Err(format!("'{to}' is of no type an array has")),
    };
    for c in 0..cols {
        let location = at + c * ty.column_slots();
        arrays.push((location, own));
        let column = if cols > 1 { format!("[{c}]") } else { String::new() };
        let value = format!("pull({location}u).{}", lanes(rows));
        *body += &match (base, rows) {
            (Base::Int, 1) => format!("{to}=i32({value});\n"),
            (Base::Uint, 1) => format!("{to}=u32({value});\n"),
            (Base::Int, _) => format!("{to}=vec{rows}i({value});\n"),
            (Base::Uint, _) => format!("{to}=vec{rows}u({value});\n"),
            _ => format!("{to}{column}={value};\n"),
        };
    }
    Ok(())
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
    let clients = prepare(s);
    s[DRAWS] -= 1;
    let (mut first, source) = (first, if indexed { 0 } else { NON_INDEXED });
    immediate::rewind(s);
    if s[instances::MASK] != 0 { client::instance_inputs(s)?; }
    if clients { client::stage(s, &mut first, count, source)?; }
    let times = s[instances::COUNT] + 1;
    let Some((before, n)) = buffer::take_feedback(s, count as u64 * times as u64) else { return Some(()) };
    if n == 0 { return Some(()); }
    queries::written(s, buffer::feedback_primitives(s, n));
    let exe = ready(s).map(|exe| &mut *(exe as *mut Executable))?;
    if exe.capture.is_none() {
        match deeply(|| Capture::of(exe)) {
            Ok(made) => exe.capture = Some(made),
            Err(why) => {
                lose(&format!("what transform feedback captures of a draw: {why}"));
                return Some(());
            }
        }
    }
    let made = exe.capture.as_ref()?;
    let strides = feedback_strides(s)?;

    let (mut lo, mut hi) = (first, first + count - 1);
    if indexed {
        let list = core::slice::from_raw_parts((s[INDICES] as *const u32).add(first as usize), count as usize);
        lo = *list.iter().min()?;
        hi = *list.iter().max()?;
    }
    let lead = exe.layout.as_ref()?.words as usize;
    let mut block = vec![0u32; lead + 4 * NUMBERS];
    fill(s, block.as_mut_ptr());
    let numbers = &mut block[lead..];
    numbers[..6].copy_from_slice(&[count, indexed as u32, if indexed { 0 } else { first }, 0, n,
        s[instances::ORDINAL]]);
    for k in 0..16 { numbers[4 * MATRIX + k] = s[MVP + k]; }
    // Where each thing lies in the scratch, in bytes: indices, rows, what is captured.
    let mut room = if indexed { 4 * count as u64 } else { 0 };
    let mut rows = Vec::new();
    for &(k, own) in &made.arrays {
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
        rows.push((room as u32, bytes.min(held) as u32, name, place as u32));
        room += bytes;
        if room > MOST_BYTES { break; }
    }
    let mut targets = Vec::new();
    for (k, &stride) in strides.iter().enumerate().filter(|one| *one.1 != 0) {
        let [id, offset, _] = buffer::indexed_range(s, 0x8c8e, k);
        numbers[4 * (TARGETS_AT + k)..][..2].copy_from_slice(&[(room / 4) as u32, stride / 4]);
        targets.push((room as u32, n * stride, id, offset + before * stride, made.gaps[k]));
        room += n as u64 * stride as u64;
    }
    if room > MOST_BYTES || n > GROUP * 65535 {
        lose("what transform feedback captures of a draw: it is more than a device has at once");
        return Some(());
    }
    // What was drawn before is sent, and what was staged with it: a copy goes at once.
    drain(s);
    emit(45, core::ptr::null(), 0, 0);
    if buffer::grow_scratch(s, room as u32) {
        emit(30, [SCRATCH, (room as u32).next_power_of_two()].as_ptr(), 2, 0);
    }
    if indexed { copy(SCRATCH, 0, 4 * count, 0, s[INDICES] + 4 * first); }
    for &(to, bytes, name, place) in &rows { copy(SCRATCH, to, bytes, name, place); }
    for &(at, bytes, id, place, gaps) in &targets {
        if gaps { copy(SCRATCH, at, bytes, id, place); }
    }
    let packet = [n.div_ceil(GROUP), 1, 1, made.text.as_ptr() as u32, made.text.len() as u32,
        exe.serial | 0x4000_0000, block.as_ptr() as u32, 4 * block.len() as u32, 1,
        0, SCRATCH, 0, (room as u32).next_multiple_of(4)];
    emit(94, packet.as_ptr(), packet.len() as u32, 0);
    for &(at, bytes, id, place, _) in &targets {
        buffer::device_write(s, id as usize);
        copy(id, place, bytes, SCRATCH, at);
    }
    Some(())
}
