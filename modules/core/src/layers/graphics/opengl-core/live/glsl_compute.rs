/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! A dispatch of a compute program (4.3 section 19): a pipeline and its groups as a draw's are, in
//! a pass of its own.
use super::*;

pub(super) const STORAGE_TARGET: u32 = 0x90d2;
pub(super) const COUNTER_TARGET: u32 = 0x92c0;

/// A buffer a stage has, as the adapter binds it: its word (`Kept::word`), the buffer, from where and how
/// much. One too small for what the shader has there, or none, is a buffer nothing keeps.
pub(super) unsafe fn stored(
    s: &mut State, word: u32, target: u32, index: u32, least: u32,
) -> [u32; 4] {
    let [id, offset, range] = buffer::indexed_range(s, target, index as usize);
    let held = buffer::store_length(s, id as usize).unwrap_or(0).saturating_sub(offset);
    let size = if range == 0 { held } else { held.min(range) } & !3;
    let least = least.max(4);
    if id == 0 || size < least {
        return [word, 0, 0, least];
    }
    if offset % 256 != 0 {
        uniforms::lose("a shader has a buffer bound from an offset WebGPU binds none at");
        return [word, 0, 0, least];
    }
    if kept::writes(word) {
        buffer::device_write(s, id as usize);
    }
    [word, id, offset, size]
}

#[no_mangle]
pub unsafe extern "C" fn dispatch(s: &mut State, x: u32, y: u32, z: u32) {
    dispatch_compute(s, false, x, y, z);
}

#[no_mangle]
pub unsafe extern "C" fn dispatch_indirect(s: &mut State, offset: u32) {
    dispatch_compute(s, true, offset, 0, 0);
}

// 94 names a synchronous packet: the adapter copies what is in it, or submits what refers to it,
// before the memory can be used again.
unsafe fn dispatch_compute(s: &mut State, indirect: bool, x: u32, y: u32, z: u32) {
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
    if !exe.valid_samplers() {
        fail(s, OP);
        return;
    }
    if super::encoder::modelled(s) || !exe.prepare(s) {
        return;
    }
    // A draw's own are left as they were.
    let (pipe, program) = (s[PIPE + 7], s[PROGRAM_F]);
    s[PIPE + 7] = raster::COMPUTES;
    s[PROGRAM_F] = 0x8000_0000 | exe.serial;
    if computes(s, grid, indirect, None).is_none() {
        uniforms::lose("a compute dispatch: no room for its pipeline");
    }
    s[PIPE + 7] = pipe;
    s[PROGRAM_F] = program;
}

/// What a pass of ours has past a program's uniforms, and its buffers.
pub(super) struct Own<'a> {
    pub numbers: &'a [u32],
    pub given: &'a [[u32; 4]],
}

/// A pass of the pipeline that is set: a compute program's, or a draw's vertices captured.
pub(super) unsafe fn computes(
    s: &mut State, grid: [u32; 3], indirect: bool, own: Option<Own>,
) -> Option<()> {
    alone(s);
    buffer::mapped::refresh_all(s);
    if own.is_none() { ready_kept(s); }
    s[KEY] = s[PIPE + 7];
    s[KEY + 1] = s[PROGRAM_F];
    let fixed = s[PIPE + 7] & raster::FIXED != 0;
    let end = if fixed { KEY + 2 } else { choice_key(s, KEY + 2) };
    let pipe = find_pipeline(s, end)?;
    if lost(s, pipe) { return Some(()); }
    reserve(s, 0)?;
    let slots = s[PIPELINES + pipe * 256 + 255] as *const u32;
    let lead = *slots.add(shader::LEAD_AT);
    let bytes = 16 * (lead + *slots.add(shader::COUNT_AT));
    let (block, end) = uniform_room(s, bytes);
    let group = bindings(s, pipe, slots.add(shader::TEXTURES_AT))?;
    let written = (s[PARAMS] + block) as *mut u32;
    core::slice::from_raw_parts_mut(written, bytes as usize / 4).fill(0);
    if !fixed { fill(s, written); }
    if let Some(own) = &own {
        core::ptr::copy_nonoverlapping(own.numbers.as_ptr(), written.add(4 * lead as usize), own.numbers.len());
    }
    s[BATCH] = end;
    emit(28, core::ptr::null(), block, bytes);
    match &own {
        Some(own) => { emit(97, own.given.as_ptr().cast(), own.given.len() as u32, pipe as u32); }
        None => bind_kept(s, pipe),
    }
    let packet = [grid[0], grid[1], grid[2], block, indirect as u32];
    emit(94, packet.as_ptr(), pipe as u32, group as u32);
    Some(())
}
