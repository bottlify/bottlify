/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! ARB object names and parameter files belong to the GL context. Descriptors
//! use the existing register area. A local file is allocated in Cellar on the
//! first write only. Uninitialised registers always read as zero.
use super::*;
use alloc::string::String;
use assembly_text::{From, To};

const CAPACITY: usize = 512;
const BOUND_PROGRAM: usize = 5836; // two slot numbers, zero and one are defaults
const LOW: usize = 5838;
const SERIAL_NO: usize = 5839;
pub(super) const SOURCES: usize = 5840; // of each bound program, its text and length
const LENGTH: usize = ENV + 96 * 4;
const VERSION: usize = ENV + 1024 + 96 * 4;
const RESERVED: u32 = 1;
const TOMB: u32 = 2;
const VERTEX: u32 = 0x8620;
const FRAGMENT: u32 = 0x8804;
const SOURCE_COUNT: usize = 5844;
/// The byte the last text was wrong at, and 1; 0 for one that was right.
pub(super) const WRONG_AT: usize = ROUTE + 3;
// Record usage once on upload. Keep ordinary immediate draws at their
// existing stride, including those with an unrelated ARB program.
pub(super) const EXTRA: usize = SECONDARY - CAPACITY / 32;
pub(super) const FOG_INPUT: usize = EXTRA - CAPACITY / 32;

pub fn fog_input(s: &State) -> bool {
    let i = bound(s, 0);
    s[FLAGS] & VERT != 0 && s[FOG_INPUT + i / 32] & (1 << (i % 32)) != 0
}

pub fn secondary(s: &State) -> bool {
    for (st, flag) in [(0, VERT), (1, FRAG)] {
        if s[FLAGS] & flag != 0 {
            let id = bound(s, st);
            if s[EXTRA + id / 32] & (1 << (id % 32)) != 0 {
                return true;
            }
        }
    }
    false
}

fn stage(target: u32) -> Option<usize> {
    match target {
        VERTEX => Some(0),
        FRAGMENT => Some(1),
        _ => None,
    }
}

pub fn init(s: &mut State) {
    s[LOW] = 1;
    s[BOUND_PROGRAM + 1] = 1;
    s[LOCAL + 1] = VERTEX;
    s[LOCAL + 5] = FRAGMENT;
}

// name, target (or reservation), local register address, source address.
fn entry(index: usize) -> usize {
    LOCAL + index * 4
}
fn find(s: &State, name: u32) -> Option<usize> {
    let mut free = None;
    for step in 0..CAPACITY - 2 {
        let i = 2 + (name as usize % (CAPACITY - 2) + step) % (CAPACITY - 2);
        let at = entry(i);
        match s[at + 1] {
            0 => return free.or(Some(i)),
            TOMB => {
                if free.is_none() {
                    free = Some(i);
                }
            }
            _ if s[at] == name => return Some(i),
            _ => (),
        }
    }
    free
}
fn named(s: &State, name: u32) -> Option<usize> {
    if name == 0 {
        return None;
    }
    find(s, name).filter(|&i| !matches!(s[entry(i) + 1], 0 | TOMB))
}

#[no_mangle]
pub unsafe extern "C" fn reserve_programs(s: &mut State, count: i32, out: *mut u32) -> u32 {
    if s[immediate::ACTIVE] != 0 {
        fail(s, 0x502);
        return 0;
    }
    if count < 0 {
        fail(s, 0x501);
        return 0;
    }
    let n = count as usize;
    if n > CAPACITY - 2
        || (2..CAPACITY)
            .filter(|&i| matches!(s[entry(i) + 1], 0 | TOMB))
            .take(n)
            .count()
            < n
    {
        fail(s, 0x505);
        return 0;
    }
    for j in 0..n {
        let mut name = s[LOW];
        while named(s, name).is_some() {
            name += 1;
        }
        let i = find(s, name).unwrap();
        s[entry(i)] = name;
        s[entry(i) + 1] = RESERVED;
        s[LOW] = name + 1;
        out.add(j).write(name);
    }
    1
}
#[no_mangle]
pub extern "C" fn is_program(s: &mut State, name: u32) -> u32 {
    if s[immediate::ACTIVE] != 0 {
        fail(s, 0x502);
        return 0;
    }
    named(s, name).is_some_and(|i| s[entry(i) + 1] != RESERVED) as u32
}
// WGL copies the public binding. A different namespace may have no
// program of that name. Do not define a program just to answer the query.
pub(super) fn copy_binding(s: &mut State, st: usize, target: u32, name: u32) {
    let index = named(s, name).filter(|&i| s[entry(i) + 1] == target).unwrap_or(st);
    s[BOUND_PROGRAM + st] = index as u32;
    s[VP + st] = name;
}
pub fn bind(s: &mut State, target: u32, name: u32) -> bool {
    let Some(st) = stage(target) else {
        return fail(s, 0x500);
    };
    let index = if name == 0 {
        st
    } else {
        let Some(i) = find(s, name) else {
            return fail(s, 0x505);
        };
        let at = entry(i);
        if matches!(s[at + 1], VERTEX | FRAGMENT) && s[at + 1] != target {
            return fail(s, 0x502);
        }
        s[at] = name;
        s[at + 1] = target;
        i
    };
    s[BOUND_PROGRAM + st] = index as u32;
    s[VP + st] = name;
    true
}

unsafe fn discard(s: &mut State, i: usize) {
    let at = entry(i);
    for slot in [at + 2, at + 3] {
        if s[slot] != 0 {
            emit(39, core::ptr::null(), s[slot], 0);
            s[slot] = 0;
            if slot == at + 3 {
                s[SOURCE_COUNT] -= 1;
            }
        }
    }
    toggle(s, EXTRA + i / 32, 1 << (i % 32), false);
    toggle(s, FOG_INPUT + i / 32, 1 << (i % 32), false);
    s[VERSION + i] = 0;
    s[LENGTH + i] = 0;
}

#[no_mangle]
pub unsafe extern "C" fn delete_program(s: &mut State, name: u32) {
    if s[immediate::ACTIVE] != 0 {
        fail(s, 0x502);
        return;
    }
    if name == 0 {
        return;
    }
    s[5803] = s[5803].wrapping_add(1);
    let Some(i) = named(s, name) else { return };
    for k in 0..2 {
        if s[BOUND_PROGRAM + k] as usize == i {
            s[BOUND_PROGRAM + k] = k as u32;
            s[VP + k] = 0;
        }
    }
    // Pending draws already own their compiled pipeline and uniform interval.
    discard(s, i);
    s[entry(i) + 1] = TOMB;
    s[LOW] = s[LOW].min(name);
}

#[no_mangle]
pub unsafe extern "C" fn release_programs(s: &mut State) {
    for i in 0..CAPACITY {
        discard(s, i);
    }
}

fn bound(s: &State, st: usize) -> usize {
    s[BOUND_PROGRAM + st] as usize
}
fn address(s: &State, st: usize) -> u32 {
    s[entry(bound(s, st)) + 2]
}

pub unsafe fn parameter(s: &mut State, op: u32, p: &[u32]) -> bool {
    let Some(st) = stage(p[0]) else {
        return fail(s, 0x500);
    };
    let index = p[1] as usize;
    let local = matches!(
        op,
        glProgramLocalParameter4fARB | glProgramLocalParameter4fvARB
    );
    if index >= if local { 256 } else { 96 } {
        return fail(s, 0x501);
    }
    let offset = if matches!(
        op,
        glProgramEnvParameter4fvARB | glProgramLocalParameter4fvARB
    ) {
        3
    } else {
        2
    };
    let values = &p[offset..offset + 4];
    if local {
        let slot = entry(bound(s, st)) + 2;
        if s[slot] == 0 {
            let at = emit(38, core::ptr::null(), 4096, 0);
            if at == 0 {
                return fail(s, 0x505);
            }
            core::ptr::write_bytes(at as *mut u32, 0, 1024);
            s[slot] = at;
        }
        core::ptr::copy_nonoverlapping(values.as_ptr(), (s[slot] as *mut u32).add(4 * index), 4);
    } else {
        let at = ENV + 1024 * st + 4 * index;
        s[at..at + 4].copy_from_slice(values);
    }
    s[5803] = s[5803].wrapping_add(1);
    true
}

#[inline]
pub unsafe fn local_word(s: &State, index: usize) -> u32 {
    let p = address(s, index / 1024);
    if p == 0 {
        0
    } else {
        *(p as *const u32).add(index % 1024)
    }
}

#[no_mangle]
pub unsafe extern "C" fn get_parameter(
    s: &mut State,
    target: u32,
    index: usize,
    local: bool,
) -> usize {
    if s[immediate::ACTIVE] != 0 {
        fail(s, 0x502);
        return 0;
    }
    let Some(st) = stage(target) else {
        fail(s, 0x500);
        return 0;
    };
    if index >= if local { 256 } else { 96 } {
        fail(s, 0x501);
        return 0;
    }
    for k in 0..4 {
        let at = st * 1024 + index * 4 + k;
        s[6104 + k] = if local {
            local_word(s, at)
        } else {
            s[ENV + at]
        };
    }
    4
}

pub unsafe fn upload(s: &mut State, p: &[u32]) -> bool {
    let Some(st) = stage(p[0]) else {
        return fail(s, 0x500);
    };
    if p[1] != 0x8875 {
        return fail(s, 0x500);
    }
    let len = p[2];
    if (len as i32) < 0 {
        return fail(s, 0x501);
    }
    if len > 65536 {
        return false;
    }
    if len == 0 {
        return fail(s, 0x502);
    }
    let source = emit(38, p.as_ptr(), len, 1);
    if source == 0 {
        return fail(s, 0x505);
    }
    let text = core::slice::from_raw_parts(source as *const u8, len as usize);
    // Its text as the program gave it: what follows a zero was no part of it.
    let read = core::str::from_utf8(text).map_err(|one| (one.valid_up_to(), String::new()))
        .and_then(|text| assembly_text::read(text, st == 0));
    let program = match read {
        Ok(program) => program,
        Err((at, _)) => {
            emit(39, core::ptr::null(), source, 0);
            s[WRONG_AT] = at as u32 + 1;
            return fail(s, 0x502);
        }
    };
    s[WRONG_AT] = 0;
    let i = bound(s, st);
    let slot = entry(i) + 3;
    if s[slot] != 0 {
        emit(39, core::ptr::null(), s[slot], 0);
    } else {
        s[SOURCE_COUNT] += 1;
    }
    let extra = program.reads(|from| matches!(from, From::Vertex { k: 4, .. } | From::Colour { second: true }))
        || program.writes(|to| matches!(to, To::Colour { second: true, .. }));
    toggle(s, EXTRA + i / 32, 1 << (i % 32), extra);
    let fog = program.reads(|from| matches!(from, From::Vertex { k: 5, .. }));
    toggle(s, FOG_INPUT + i / 32, 1 << (i % 32), fog);
    s[slot] = source;
    s[LENGTH + i] = len;
    s[SERIAL_NO] = s[SERIAL_NO].wrapping_add(1);
    s[VERSION + i] = s[SERIAL_NO];
    true
}

// CPU clipping needs the same position transform as the vertex shader.
pub unsafe fn invariant(s: &State) -> bool {
    if s[PROGRAM_V] == 0 {
        return true;
    }
    let bytes = core::slice::from_raw_parts(s[SOURCES] as *const u8, s[SOURCES + 1] as usize);
    let Ok(text) = core::str::from_utf8(bytes) else {
        return false;
    };
    assembly_text::invariant(text)
}

pub fn select(s: &mut State, st: usize, on: bool) -> bool {
    let i = bound(s, st);
    let version = if on { s[VERSION + i] } else { 0 };
    if on && version == 0 && s[VP + st] != 0 {
        return false;
    }
    s[PROGRAM_V + st] = version;
    s[SOURCES + st * 2] = s[entry(i) + 3];
    s[SOURCES + st * 2 + 1] = if on { s[LENGTH + i] } else { 0 };
    true
}

#[no_mangle]
pub extern "C" fn program_info(s: &mut State, target: u32, key: u32, string: bool) -> u32 {
    if s[immediate::ACTIVE] != 0 {
        fail(s, 0x502);
        return 0;
    }
    if string != (key == 0x8628) {
        fail(s, 0x500);
        return 0;
    }
    let Some(st) = stage(target) else {
        fail(s, 0x500);
        return 0;
    };
    let i = bound(s, st);
    let value = match key {
        0x8627 => s[LENGTH + i],
        0x8628 => s[entry(i) + 3],
        0x8876 => {
            if s[VERSION + i] != 0 {
                0x8875
            } else {
                0
            }
        }
        0x8677 => s[VP + st],
        0x88b4 => 256,
        0x88b5 => 96,
        _ => {
            fail(s, 0x500);
            return 0;
        }
    };
    s[6104] = value;
    1
}
