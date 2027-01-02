/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! ARB programs are a group's (`shared.rs`), but the two default ones. Descriptors
//! use the existing register area of a context by itself. A local file is allocated in Cellar on the
//! first write only. Uninitialised registers always read as zero.
use super::*;
use alloc::{format, string::String, vec::Vec};
use assembly_text::{From, To};

const BOUND_PROGRAM: usize = 5836; // two slot numbers, zero and one are defaults
pub(super) const LOW: usize = 5838;
const SERIAL_NO: usize = 5839;
pub(super) const SOURCES: usize = 5840; // of each bound program, its text and length
// Where the programs are once the state's words for them are too few, how many places there are,
// and how many are taken; then the serial of every text given (`serial_of`).
pub(super) const TABLE: usize = ENV + 96 * 4;
const PLACES: usize = TABLE + 1;
const TAKEN: usize = TABLE + 2;
const TEXTS: usize = TABLE + 3;
const INLINE: usize = (RECT - LOCAL) / 8;
const RESERVED: u32 = 1;
const TOMB: u32 = 2;
const VERTEX: u32 = 0x8620;
const FRAGMENT: u32 = 0x8804;
pub(super) const SOURCE_COUNT: usize = 5844;
/// The byte the last text was wrong at, and 1; 0 for one that was right.
pub(super) const WRONG_AT: usize = ROUTE + 3;
/// The state's spare words end here.
pub(super) const WORDS_END: usize = SECONDARY - 32;
// What a program uses, known once as it is given.
const SECOND_COLOUR: u32 = 1;
const FOG: u32 = 2;

#[repr(C)]
#[derive(Clone, Copy)]
struct Program {
    name: u32,
    target: u32, // or that it is reserved, or was deleted
    local: u32,
    source: u32,
    length: u32,
    version: u32,
    uses: u32,
    deleted: u32, // and another context's yet
}
const _: () = assert!(core::mem::size_of::<Program>() == 32);

fn places(s: &State) -> usize {
    if s[TABLE] == 0 { INLINE } else { s[PLACES] as usize }
}
fn program(s: &State, index: usize) -> &Program {
    // The default ones are the context's own.
    let base = if s[TABLE] == 0 || index < 2 { &s[LOCAL] as *const u32 as *const Program } else { s[TABLE] as *const Program };
    unsafe { &*base.add(index) }
}
fn program_mut(s: &mut State, index: usize) -> &mut Program {
    let base = if s[TABLE] == 0 || index < 2 { &mut s[LOCAL] as *mut u32 as *mut Program } else { s[TABLE] as *mut Program };
    unsafe { &mut *base.add(index) }
}

// Room for so many names more: a quarter of the places stays empty.
unsafe fn room_for(s: &mut State, more: usize) -> bool {
    let old = places(s);
    if s[TAKEN] as usize + more + 2 <= old / 4 * 3 { return true; }
    grow(s, more)
}

/// Their places are a table, which a group can have: false where there is no memory for it.
pub(super) unsafe fn apart(s: &mut State) -> bool { s[TABLE] != 0 || grow(s, 0) }

unsafe fn grow(s: &mut State, more: usize) -> bool {
    let old = places(s);
    let live = (2..old).filter(|&i| !matches!(program(s, i).target, 0 | TOMB)).count();
    let new = (2 * (live + more + 2)).next_power_of_two().max(old);
    let at = emit(38, core::ptr::null(), (new * 32) as u32, 0);
    if at == 0 { return false; }
    core::ptr::write_bytes(at as *mut Program, 0, new);
    let from = if s[TABLE] == 0 { s.as_ptr().add(LOCAL) as u32 } else { s[TABLE] } as *const Program;
    let was = core::mem::replace(&mut s[TABLE], at);
    s[PLACES] = new as u32;
    s[TAKEN] = live as u32;
    let mut moved = alloc::vec![0, 1];
    for i in 2..old {
        let one = *from.add(i);
        moved.push(0);
        if matches!(one.target, 0 | TOMB) { continue; }
        let spots = new - 2;
        // A name may be there twice, the deleted one's and a new one's.
        let to = (0..spots).map(|step| 2 + (one.name as usize % spots + step) % spots)
            .find(|&to| program(s, to).target == 0).unwrap();
        *program_mut(s, to) = one;
        moved[i] = to as u32;
    }
    let moves = |one: &mut State| for k in 0..2 {
        one[BOUND_PROGRAM + k] = moved[one[BOUND_PROGRAM + k] as usize];
    };
    moves(s);
    texture::for_each_member(s, moves);
    if was != 0 { emit(39, core::ptr::null(), was, 0); }
    // Given to the default ones alone from now on.
    else { s[LOCAL + 16..LOCAL + 8 * INLINE].fill(0); }
    shared::tell(s);
    true
}

pub fn fog_input(s: &State) -> bool {
    s[FLAGS] & VERT != 0 && program(s, bound(s, 0)).uses & FOG != 0
}

pub fn secondary(s: &State) -> bool {
    [(0, VERT), (1, FRAG)].into_iter().any(|(st, flag)|
        s[FLAGS] & flag != 0 && program(s, bound(s, st)).uses & SECOND_COLOUR != 0)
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
    program_mut(s, 0).target = VERTEX;
    program_mut(s, 1).target = FRAGMENT;
}

fn find(s: &State, name: u32) -> Option<usize> {
    let places = places(s) - 2;
    let mut free = None;
    for step in 0..places {
        let i = 2 + (name as usize % places + step) % places;
        let one = program(s, i);
        match one.target {
            0 => return free.or(Some(i)),
            TOMB => {
                if free.is_none() {
                    free = Some(i);
                }
            }
            _ if one.name == name && one.deleted == 0 => return Some(i),
            _ => (),
        }
    }
    free
}
fn named(s: &State, name: u32) -> Option<usize> {
    if name == 0 {
        return None;
    }
    find(s, name).filter(|&i| !matches!(program(s, i).target, 0 | TOMB))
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
    // The words for them (`bridge.mjs` MOST_NAMES).
    if n > 1 << 20 || !room_for(s, n) {
        fail(s, 0x505);
        return 0;
    }
    for j in 0..n {
        let mut name = s[LOW];
        while named(s, name).is_some() {
            name += 1;
        }
        let i = find(s, name).unwrap();
        take(s, i, name, RESERVED);
        s[LOW] = name + 1;
        out.add(j).write(name);
    }
    shared::tell(s);
    1
}
#[no_mangle]
pub extern "C" fn is_program(s: &mut State, name: u32) -> u32 {
    if s[immediate::ACTIVE] != 0 {
        fail(s, 0x502);
        return 0;
    }
    named(s, name).is_some_and(|i| program(s, i).target != RESERVED) as u32
}
// WGL copies the public binding. A different namespace may have no
// program of that name. Do not define a program just to answer the query.
pub(super) fn copy_binding(s: &mut State, st: usize, target: u32, name: u32) {
    let index = named(s, name).filter(|&i| program(s, i).target == target).unwrap_or(st);
    place(s, st, index, name);
}
fn place(s: &mut State, st: usize, index: usize, name: u32) {
    let old = core::mem::replace(&mut s[BOUND_PROGRAM + st], index as u32);
    s[VP + st] = name;
    unsafe { let_go(s, old as usize); }
}
fn take(s: &mut State, i: usize, name: u32, target: u32) {
    texture::mark_group_used(s);
    s[TAKEN] += (program(s, i).target == 0) as u32;
    let one = program_mut(s, i);
    one.name = name;
    one.target = target;
}
pub fn bind(s: &mut State, target: u32, name: u32) -> bool {
    let Some(st) = stage(target) else {
        return fail(s, 0x500);
    };
    let index = if name == 0 {
        st
    } else {
        if named(s, name).is_none() && !unsafe { room_for(s, 1) } {
            return fail(s, 0x505);
        }
        let i = find(s, name).unwrap();
        let was = program(s, i).target;
        if matches!(was, VERTEX | FRAGMENT) && was != target {
            return fail(s, 0x502);
        }
        if was != target {
            take(s, i, name, target);
            unsafe { shared::tell(s); }
        }
        i
    };
    place(s, st, index, name);
    true
}

unsafe fn discard(s: &mut State, i: usize) {
    let one = *program(s, i);
    for block in [one.local, one.source] {
        if block != 0 { emit(39, core::ptr::null(), block, 0); }
    }
    s[SOURCE_COUNT] = s[SOURCE_COUNT].saturating_sub((one.source != 0) as u32);
    *program_mut(s, i) = Program { name: one.name, target: one.target, local: 0, source: 0, length: 0,
        version: 0, uses: 0, deleted: 0 };
}
/// One deleted goes once no context has it bound. Draws that wait own their pipeline and numbers.
unsafe fn let_go(s: &mut State, i: usize) {
    if i < 2 || program(s, i).deleted == 0 || shared::held(s, &[BOUND_PROGRAM, BOUND_PROGRAM + 1], i) {
        return;
    }
    discard(s, i);
    program_mut(s, i).target = TOMB;
    shared::tell(s);
}
pub(super) unsafe fn let_all_go(s: &mut State) {
    for st in 0..2 { place(s, st, st, 0); }
}
/// The tables are a group's now: what it has of the names bound.
pub(super) fn found_again(s: &mut State) {
    for (st, target) in [VERTEX, FRAGMENT].into_iter().enumerate() {
        let name = s[VP + st];
        copy_binding(s, st, target, name);
    }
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
    program_mut(s, i).deleted = 1;
    s[LOW] = s[LOW].min(name);
    let_go(s, i);
    shared::tell(s);
}

#[no_mangle]
pub unsafe extern "C" fn release_programs(s: &mut State) {
    for i in 0..2 { discard(s, i); }
    release_table(s);
}
pub(super) unsafe fn release_table(s: &mut State) {
    for i in 2..places(s) { discard(s, i); }
    if s[TABLE] != 0 { emit(39, core::ptr::null(), s[TABLE], 0); }
    if s[TEXTS] != 0 { drop(alloc::boxed::Box::from_raw(texts(s))); }
    s[TABLE..=TEXTS].fill(0);
}

fn bound(s: &State, st: usize) -> usize {
    s[BOUND_PROGRAM + st] as usize
}
fn address(s: &State, st: usize) -> u32 {
    program(s, bound(s, st)).local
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
        let i = bound(s, st);
        if program(s, i).local == 0 {
            let at = emit(38, core::ptr::null(), 4096, 0);
            if at == 0 {
                return fail(s, 0x505);
            }
            core::ptr::write_bytes(at as *mut u32, 0, 1024);
            program_mut(s, i).local = at;
        }
        core::ptr::copy_nonoverlapping(values.as_ptr(), (program(s, i).local as *mut u32).add(4 * index), 4);
        // Whoever else draws with it has its numbers to write anew.
        texture::for_each_member(s, |one| if one[BOUND_PROGRAM + st] as usize == i { one[5803] = one[5803].wrapping_add(1); });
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
    let given = match read {
        Ok(given) => given,
        Err((at, _)) => {
            emit(39, core::ptr::null(), source, 0);
            s[WRONG_AT] = at as u32 + 1;
            return fail(s, 0x502);
        }
    };
    s[WRONG_AT] = 0;
    let i = bound(s, st);
    let was = program(s, i).source;
    if was != 0 {
        emit(39, core::ptr::null(), was, 0);
    } else {
        s[SOURCE_COUNT] += 1;
    }
    let colour = given.reads(|from| matches!(from, From::Vertex { k: 4, .. } | From::Colour { second: true }))
        || given.writes(|to| matches!(to, To::Colour { second: true, .. }));
    let fog = given.reads(|from| matches!(from, From::Vertex { k: 5, .. }));
    let version = serial_of(s, text);
    let one = program_mut(s, i);
    (one.source, one.length, one.version) = (source, len, version);
    one.uses = if colour { SECOND_COLOUR } else { 0 } | if fog { FOG } else { 0 };
    named_text::came(&name_for(st, hashed(text)));
    texture::mark_group_used(s);
    shared::tell(s);
    true
}

fn hashed(text: &[u8]) -> u64 {
    text.iter().fold(0xcbf2_9ce4_8422_2325, |hash: u64, &byte|
        (hash ^ byte as u64).wrapping_mul(0x0100_0000_01b3))
}

fn name_for(stage: usize, hash: u64) -> String { format!("{}{hash:016x}", ['v', 'f'][stage]) }

/// The programs in use by the names every run has for them (`named_text.rs`), none for the fixed
/// stages alone.
pub unsafe fn names_of(s: &State) -> Vec<String> {
    (0..2).filter(|&st| s[PROGRAM_V + st] != 0).map(|st| name_for(st, hashed(
        core::slice::from_raw_parts(s[SOURCES + 2 * st] as *const u8, s[SOURCES + 2 * st + 1] as usize)))).collect()
}

/// Puts the programs of a name in use, None where one is not there.
pub unsafe fn lend(s: &mut State, programs: &[&str]) -> Option<named_text::Lent> {
    let mut set = Vec::from([(glsl::CURRENT, 0), (glsl::RUNNING, 0), (glsl::TABLE, 0),
        (PROGRAM_V, 0), (PROGRAM_F, 0), (SOURCES + 1, 0), (SOURCES + 3, 0)]);
    for name in programs {
        let st = ["v", "f"].iter().position(|one| name.starts_with(one))?;
        let hash = u64::from_str_radix(&name[1..], 16).ok()?;
        let serial = *(*texts(s)).range((hash, 0)..=(hash, u32::MAX)).next()?.1;
        let index = (0..places(s)).find(|&k| {
            let one = program(s, k);
            one.source != 0 && one.version == serial && stage(one.target) == Some(st)
        })?;
        let one = *program(s, index);
        set.extend([(BOUND_PROGRAM + st, index as u32), (PROGRAM_V + st, serial),
            (SOURCES + 2 * st, one.source), (SOURCES + 2 * st + 1, one.length)]);
    }
    Some(named_text::Lent::set(s, &set))
}

type Texts = alloc::collections::BTreeMap<(u64, u32), u32>;

unsafe fn texts(s: &mut State) -> *mut Texts {
    if s[TEXTS] == 0 { s[TEXTS] = alloc::boxed::Box::into_raw(alloc::boxed::Box::new(Texts::new())) as u32; }
    s[TEXTS] as *mut Texts
}

/// What a text is known by in the keys of pipelines: the same one, given again or to another
/// program, by the same, so that nothing is made anew for it.
unsafe fn serial_of(s: &mut State, text: &[u8]) -> u32 {
    let hash = hashed(text);
    let next = s[SERIAL_NO].wrapping_add(1);
    let serial = *(*texts(s)).entry((hash, text.len() as u32)).or_insert(next);
    if serial == next { s[SERIAL_NO] = next; }
    serial
}

// CPU clipping needs the same position transform as the vertex shader.
pub unsafe fn invariant(s: &State) -> bool {
    if s[PROGRAM_V] == 0 {
        return true;
    }
    // As it is now: another context may have given it since this one drew.
    let one = program(s, bound(s, 0));
    let bytes = core::slice::from_raw_parts(one.source as *const u8, one.length as usize);
    let Ok(text) = core::str::from_utf8(bytes) else {
        return false;
    };
    assembly_text::invariant(text)
}

pub fn select(s: &mut State, st: usize, on: bool) -> bool {
    let i = bound(s, st);
    let one = *program(s, i);
    let version = if on { one.version } else { 0 };
    if on && version == 0 && s[VP + st] != 0 {
        return false;
    }
    s[PROGRAM_V + st] = version;
    s[SOURCES + st * 2] = one.source;
    s[SOURCES + st * 2 + 1] = if on { one.length } else { 0 };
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
    let one = *program(s, bound(s, st));
    let value = match key {
        0x8627 => one.length,
        0x8628 => one.source,
        0x8876 => {
            if one.version != 0 {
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
