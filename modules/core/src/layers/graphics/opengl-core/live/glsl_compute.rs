/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! A dispatch of a compute program (4.3 section 19): its text, written at the first, its uniforms
//! and its storage blocks as the adapter takes them.
use super::*;
use shader_language::wgsl::{self, Memory, Options, Plan};

/// A compute program's text and what its uniform structure holds.
pub struct Kernel {
    text: String,
    plan: Option<Plan>,
    uniforms: Vec<u32>,
}

/// Where the adapter binds the uniforms: past the storage blocks, which are bound from 0.
const UNIFORMS: usize = 8;

/// An input of the language and WGSL's built-in value of it.
const INPUTS: [(&str, &str, &str); 5] = [
    ("gl_GlobalInvocationID", "global_invocation_id", "vec3u"),
    ("gl_LocalInvocationID", "local_invocation_id", "vec3u"),
    ("gl_WorkGroupID", "workgroup_id", "vec3u"),
    ("gl_NumWorkGroups", "num_workgroups", "vec3u"),
    ("gl_LocalInvocationIndex", "local_invocation_index", "u32"),
];

impl Kernel {
    fn of(exe: &Executable) -> Result<Kernel, String> {
        let text = wgsl::write(&exe.linked, Stage::Compute, &Options {
            uniforms: "cu",
            blocks: "glb",
            storage: Memory::Bound(0),
            group: 0,
            swizzle: &|_| None,
            geometry: None,
            subroutine: &|name| exe.implementation(Stage::Compute, name),
        })?;
        if !text.samplers.is_empty() || !text.images.is_empty() {
            return Err("it reads a texture or an image".into());
        }
        if !text.counters.is_empty() || !text.blocks.is_empty() {
            return Err("it reads a counter or a uniform block".into());
        }
        let [x, y, z] = exe.linked.local_size.unwrap_or([1; 3]);
        let used = INPUTS.iter().filter(|one| exe.reads(Stage::Compute, one.0));
        let given: Vec<String> = used.clone()
            .map(|(name, builtin, ty)| format!("@builtin({builtin}) {name}: {ty}"))
            .collect();
        let taken: String = used.map(|(name, ..)| format!("    c{name} = {name};\n")).collect();
        let uniforms = match &text.plan {
            Some(_) => format!(
                "@group(0) @binding({UNIFORMS}) var<uniform> cu: ComputeBlock;\n"
            ),
            None => String::new(),
        };
        let initial = text.initial.join("\n");
        Ok(Kernel {
            text: format!(
                "{}\n{uniforms}\n@compute @workgroup_size({x}, {y}, {z})\n\
                 fn computeMain({}) {{\n{taken}{initial}\n    cmain();\n}}\n",
                text.code,
                given.join(", ")
            ),
            uniforms: vec![0; text.plan.as_ref().map_or(0, |plan| plan.words) as usize],
            plan: text.plan,
        })
    }

    fn fill(&mut self, values: &[u32]) {
        for one in self.plan.iter().flat_map(|plan| &plan.copies) {
            let words = one.words as usize;
            self.uniforms[one.to as usize..][..words]
                .copy_from_slice(&values[one.from as usize..][..words]);
        }
    }
}

pub(super) const STORAGE_TARGET: u32 = 0x90d2;
pub(super) const COUNTER_TARGET: u32 = 0x92c0;

/// A buffer a stage writes, as the adapter binds it: the binding, the buffer, from where and how
/// much. One too small for what the shader has there, or none, is a buffer nothing keeps.
pub(super) unsafe fn stored(
    s: &mut State, binding: usize, target: u32, index: u32, least: u32,
) -> [u32; 4] {
    let [id, offset, range] = buffer::indexed_range(s, target, index as usize);
    let held = buffer::store_length(s, id as usize).unwrap_or(0).saturating_sub(offset);
    let size = if range == 0 { held } else { held.min(range) } & !3;
    let least = least.max(4);
    if id == 0 || size < least {
        return [binding as u32, 0, 0, least];
    }
    if offset % 256 != 0 {
        uniforms::lose("a shader writes a buffer bound from an offset WebGPU binds none at");
        return [binding as u32, 0, 0, least];
    }
    buffer::device_write(s, id as usize);
    [binding as u32, id, offset, size]
}

// 94 names a synchronous packet: the adapter copies what is in it, or submits what refers to it,
// before the memory can be used again.
#[no_mangle]
pub unsafe extern "C" fn dispatch_compute(s: &mut State, indirect: bool, x: u32, y: u32, z: u32) {
    if !enter(s) {
        return;
    }
    if indirect && ((x as i32) < 0 || x % 4 != 0) {
        fail(s, VALUE);
        return;
    }
    let running = current(s).and_then(Running::exe).map(|exe| &mut *(exe as *mut Executable));
    let Some(exe) = running.filter(|exe| exe.has(Stage::Compute)) else {
        fail(s, OP);
        return;
    };
    let grid = if indirect {
        let id = s[buffer::PLAN + 6];
        if !buffer::command_range(s, id as usize, x, 12) {
            return;
        }
        [id, x, 0]
    } else {
        if [x, y, z].iter().any(|&one| one > 65535) {
            fail(s, VALUE);
            return;
        }
        if x == 0 || y == 0 || z == 0 {
            return;
        }
        [x, y, z]
    };
    if exe.kernel.is_none() {
        match deeply(|| Kernel::of(exe)) {
            Ok(kernel) => exe.kernel = Some(kernel),
            Err(why) => {
                uniforms::lose(&format!("a compute dispatch: {why}"));
                return;
            }
        }
    }
    let Some(kernel) = &mut exe.kernel else { return };
    kernel.fill(&exe.values);
    drain(s);
    buffer::mapped::refresh_all(s);
    let mut packet = [0u32; 9 + 8 * 4];
    packet[..3].copy_from_slice(&grid);
    packet[3] = kernel.text.as_ptr() as u32;
    packet[4] = kernel.text.len() as u32;
    packet[5] = exe.serial;
    packet[6] = kernel.uniforms.as_ptr() as u32;
    packet[7] = 4 * kernel.uniforms.len() as u32;
    packet[8] = exe.storage.len() as u32;
    for (k, (block, &point)) in exe.linked.storage_blocks.iter().zip(&exe.storage).enumerate() {
        let entry = stored(s, k, STORAGE_TARGET, point, block.size);
        packet[9 + 4 * k..13 + 4 * k].copy_from_slice(&entry);
    }
    emit(94, packet.as_ptr(), packet.len() as u32, indirect as u32);
}
