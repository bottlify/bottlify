/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Instanced, base-vertex and indirect draws. Draw parameters live only for
//! the duration of a call. A queued packet owns its uniform and native arguments.
use super::*;
use listed::Instances;

pub const IDS: usize = 5494; // vertex bias, signed base vertex, base instance, draw number
pub const ORDINAL: usize = IDS + 4;
pub const MASK: usize = ORDINAL + 1; // instance rate inputs in this pipeline
pub const COUNT: usize = MASK + 1; // instances minus one, zero is the ordinary path
pub const NATIVE: usize = COUNT + 1; // signed base for native drawIndexed
const _: () = assert!(NATIVE < MIRROR);
pub const EXTENDED: u32 = 1 << 31;
/// Of a draw whose count is where `glsl_keep.rs` left it: the encoder tells it by arguments of 1.
pub(super) const RECALLED: u32 = 1 << 30;

pub unsafe fn packet(s: &mut State, at: usize) -> Option<()> {
    let ptr = s[buffer::PLAN] as *mut encoder::Encoder;
    if ptr.is_null() {
        return None;
    }
    (*ptr).extra[s[N] as usize] = [s[COUNT] + 1, s[NATIVE]];
    s[at + 1] |= EXTENDED;
    Some(())
}

#[no_mangle]
pub extern "C" fn draw_number(s: &mut State, id: u32) {
    s[IDS + 3] = id;
}

pub(super) fn index_size(ty: u32) -> u32 {
    match ty {
        0x1401 => 1,
        0x1403 => 2,
        0x1405 => 4,
        _ => 0,
    }
}

#[no_mangle]
pub unsafe extern "C" fn instance_draw(
    s: &mut State,
    indexed: bool,
    primitive: u32,
    count: i32,
    ty: u32,
    first: u32,
    instances: i32,
    base: i32,
    start: u32,
    low: u32,
    high: u32,
) -> bool {
    let list = [primitive, count as u32, ty, first];
    if s[lists::INDEX] != 0 && !lists::playing(s) {
        if high < low || instances < 0 { return fail(s, 0x501); }
        if s[immediate::ACTIVE] != 0 { return fail(s, 0x502); }
        let how = Instances { count: instances as u32, base, start };
        return lists::save_instances(s, indexed, &list, how);
    }
    now(s, indexed, &list, instances, base, start, low, high)
}

/// The draw made at once, whether or not a list is: one whose words a buffer holds is never kept.
pub(super) unsafe fn now(s: &mut State, indexed: bool, list: &[u32; 4], instances: i32, base: i32,
    start: u32, low: u32, high: u32) -> bool {
    if high < low || instances < 0 { return fail(s, 0x501); }
    let how = Instances { count: instances as u32, base, start };
    let mut reached = false;
    let done = draw_instances(s, indexed, list, 4, how, &mut reached);
    if indexed && !reached {
        leave_elements(s, list, 4);
    }
    done
}

/// A kept draw: its indices follow the list's words, where `mode` is `HERE`.
pub(super) unsafe fn made(s: &mut State, indexed: bool, list: &[u32], mode: u32, how: Instances)
    -> bool {
    draw_instances(s, indexed, list, mode, how, &mut false)
}

unsafe fn draw_instances(
    s: &mut State, indexed: bool, list: &[u32], mode: u32, how: Instances, reached: &mut bool,
) -> bool {
    let Instances { count: instances, base, start } = how;
    let [primitive, count, ty, first] = [list[0], list[1], list[2], list[3]];
    let count = count as i32;
    buffer::mapped::refresh_all(s);
    if count < 0 || (!indexed && (first as i32) < 0) {
        return fail(s, 0x501);
    }
    if primitive > PATCHES || (indexed && index_size(ty) == 0) {
        return fail(s, 0x500);
    }
    if s[immediate::ACTIVE] != 0 || !takes(s, primitive) {
        return fail(s, 0x502);
    }
    if !framebuffer::ready(s)
        || count == 0
        || instances == 0
        || (s[VERTEX_MASK] & 1 == 0 && !glsl::running(s))
    {
        return true;
    }
    if !indexed && first.checked_add(count as u32 - 1).is_none() {
        return fail(s, 0x501);
    }
    if indexed
        && s[ELEMENT] == 0
        && (count as u32)
            .checked_mul(index_size(ty))
            .and_then(|len| first.checked_add(len - 1))
            .is_none()
    {
        return fail(s, 0x501);
    }
    // The point sprite path consumes WebGPU's instance index itself. Face
    // splitting and polygon clipping must preserve instance-major ordering.
    let serial = (primitive == 0 && raster::large(s))
        || polygon::needed(s, primitive)
        || (primitive >= 4 && s[FLAGS] & STENCIL != 0 && framebuffer::has(s, 4));
    let repeats = if serial { instances } else { 1 };
    s[IDS + 1] = base as u32;
    s[IDS + 2] = start;
    s[COUNT] = if serial { 0 } else { instances - 1 };
    let mut ok = true;
    for ordinal in 0..repeats {
        s[ORDINAL] = ordinal;
        s[NATIVE] = 0;
        ok = if indexed {
            *reached = true;
            elements(s, primitive, list, mode)
        } else {
            arrays(s, primitive, first, count as u32)
        };
        if !ok {
            break;
        }
    }
    s[COUNT] = 0;
    s[NATIVE] = 0;
    s[ORDINAL] = 0;
    s[IDS..IDS + 3].fill(0);
    if s[DEFER] == 0 {
        drain(s);
    }
    ok
}

// Read a validated buffer range once. A persistent mapping must be made
// visible before interpreting the command words, including the count word.
unsafe fn command_range(s: &mut State, id: usize, at: u32, bytes: u32) -> Option<u32> {
    if !buffer::command_range(s, id, at, bytes) {
        return None;
    }
    if bytes == 0 {
        return Some(0);
    }
    let ptr = buffer::read_current(s, id, at, bytes);
    (ptr != 0).then_some(ptr)
}

#[no_mangle]
pub unsafe extern "C" fn indirect_draw(
    s: &mut State,
    indexed: bool,
    primitive: u32,
    ty: u32,
    address: u32,
    mut count: i32,
    stride: i32,
    counted: bool,
    offset: u32,
) -> bool {
    if s[immediate::ACTIVE] != 0 {
        return fail(s, 0x502);
    }
    let width = index_size(ty);
    if indexed {
        if width == 0 {
            return fail(s, 0x500);
        }
        if s[ELEMENT] == 0 {
            return fail(s, 0x502);
        }
    }
    if count < 0 {
        return fail(s, 0x501);
    }
    if counted {
        if offset & 3 != 0 {
            return fail(s, 0x501);
        }
        buffer::mapped::refresh_all(s);
        let Some(p) = command_range(s, s[buffer::PLAN + 9] as usize, offset, 4) else {
            return true;
        };
        count = (*(p as *const u32)).min(count as u32) as i32;
    }
    if address & 3 != 0 || stride < 0 || stride & 3 != 0 {
        return fail(s, 0x501);
    }
    buffer::mapped::refresh_all(s);
    let size = if indexed { 20 } else { 16 };
    let step = if stride == 0 { size } else { stride as u32 };
    let bytes = if count == 0 {
        0
    } else {
        let Some(n) = (count as u32 - 1)
            .checked_mul(step)
            .and_then(|p| p.checked_add(size))
        else {
            return fail(s, 0x502);
        };
        n
    };
    let id = s[buffer::PLAN + 5] as usize;
    let base = if id == 0 {
        if bytes != 0 && address.checked_add(bytes - 1).is_none() {
            return fail(s, 0x501);
        }
        0
    } else {
        let Some(p) = command_range(s, id, address, bytes) else {
            return true;
        };
        p
    };
    let old = s[IDS + 3];
    let mut local = [0u32; 5];
    let mut ok = true;
    for k in 0..count as u32 {
        let delta = step * k;
        let words = if id == 0 {
            // The guest may span unrelated physical pages. Read one command,
            // not the potentially sparse interval between the first and last.
            let from = address + delta;
            read_guest(s[FAR], from, size, local.as_mut_ptr() as u32);
            &local[..]
        } else {
            core::slice::from_raw_parts((base + delta) as *const u32, (size / 4) as usize)
        };
        s[IDS + 3] = k;
        let (first, bias, start) = if indexed {
            let Some(first) = words[2].checked_mul(width) else {
                fail(s, 0x501);
                continue;
            };
            (first, words[3] as i32, words[4])
        } else {
            (words[2], 0, words[3])
        };
        if !now(
            s,
            indexed,
            &[primitive, words[0], ty, first],
            words[1] as i32,
            bias,
            start,
            0,
            0,
        ) {
            ok = false;
            break;
        }
    }
    s[IDS + 3] = old;
    ok
}

pub const RESTART: usize = 5894;
pub const MARKER: usize = 5895;
const RUNS: usize = 5896;
const CAPACITY: usize = 5897;

#[no_mangle]
pub unsafe extern "C" fn restart_index(s: &mut State, value: u32) {
    if listed::keep_words(s, Listed::RestartIndex, &[value]) { return; }
    if s[immediate::ACTIVE] != 0 {
        fail(s, 0x502);
    } else {
        s[MARKER] = value;
    }
}
#[no_mangle]
pub unsafe extern "C" fn release_runs(s: &mut State) {
    if s[RUNS] != 0 {
        emit(39, core::ptr::null(), s[RUNS], 0);
        s[RUNS] = 0;
        s[CAPACITY] = 0;
    }
}

// Restart precedes base-vertex addition and topology conversion. One run
// can wrap either draw arena, so keep unread indices outside both arenas.
pub unsafe fn restart(
    s: &mut State,
    mode: u32,
    width: u32,
    first: u32,
    count: u32,
) -> Option<bool> {
    let marker = if s[RESTART] & 2 != 0 {
        u32::MAX >> (32 - width * 8)
    } else {
        s[MARKER]
    };
    let src = (s[INDICES] as *const u32).add(first as usize);
    if !core::slice::from_raw_parts(src, count as usize).contains(&marker) {
        return None;
    }
    if s[CAPACITY] < count {
        let cap = count.next_power_of_two();
        let p = emit(38, core::ptr::null(), cap * 4, 0);
        if p == 0 {
            return Some(fail(s, 0x505));
        }
        release_runs(s);
        s[RUNS] = p;
        s[CAPACITY] = cap;
    }
    let storage = s[RUNS] as *mut u32;
    core::ptr::copy_nonoverlapping(src, storage, count as usize);
    let list = core::slice::from_raw_parts(storage, count as usize);
    let base = s[IDS + 1] as i32;
    for run in list.split(|&v| v == marker) {
        let n = run.len() as u32;
        let rings = polygon::needed(s, mode);
        let expand = !rings && !native_order(s, mode);
        let extra = if expand {
            let Some(v) = glsl::spread(s, mode, n) else {
                return Some(false);
            };
            v
        } else {
            0
        };
        if n == 0 || (expand && extra == 0) {
            continue;
        }
        if reserve(s, n + extra).is_none() {
            return Some(false);
        }
        let start = s[FIRST];
        let dest = (s[INDICES] as *mut u32).add(start as usize);
        for (i, &v) in run.iter().enumerate() {
            let Some(id) = v.checked_add_signed(base) else {
                return Some(fail(s, 0x501));
            };
            dest.add(i).write(id);
        }
        s[FIRST] += n;
        let ok = if expand {
            immediate::sequence(s, mode, start, n, true)
        } else {
            draw(s, mode, start, n, 0).is_some()
        };
        if !ok {
            return Some(false);
        }
    }
    Some(true)
}
