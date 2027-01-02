/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Sampler objects override texture filters and wraps per logical image unit.
//! No object table is allocated until the first generation call.
use super::*;

const BOUND: usize = texture::VOLUME_END;
pub(super) const TABLE: usize = BOUND + 16;
const CAPACITY: usize = TABLE + 1;
const COUNT: usize = TABLE + 2;
const KEYS: usize = TABLE + 3;
/// Four words of each texture of the group being made, past the names of the textures.
const OUTPUT: usize = texture::NAMES + texture::CUBE;
const _: () = assert!(OUTPUT + shader::TEXTURES * 4 <= REVISIONS);
pub(super) const END: usize = KEYS + 64 * 5;
const LIMIT: usize = 1 << 20; // as many as are named at once
const KEYS_GL: [u32; 10] = [
    0x2802, 0x2803, 0x8072, 0x2801, 0x2800, 0x813a, 0x813b, 0x884c, 0x884d, 0x84fe,
];
#[derive(Clone, Copy)]
struct Object {
    active: bool,
    deleted: bool,
    flags: u32,
    values: [f64; 10],
    border: [f64; 4],
}
const INITIAL: Object = Object {
    active: false,
    deleted: false,
    flags: texture::DEFAULT,
    values: [
        10497., 10497., 10497., 9986., 9729., -1000., 1000., 0., 515., 1.,
    ],
    border: [0.; 4],
};
unsafe fn object(s: &State, name: usize) -> Option<*mut Object> {
    if name == 0 || name > s[CAPACITY] as usize {
        return None;
    }
    let p = (s[TABLE] as *mut Object).add(name - 1);
    (*p).active.then_some(p)
}
unsafe fn live(s: &State, name: usize) -> Option<*mut Object> {
    object(s, name).filter(|&p| !(*p).deleted)
}
unsafe fn named(s: &mut State, name: usize) -> Option<*mut Object> {
    let found = live(s, name);
    if found.is_none() {
        fail(s, 0x502);
    }
    found
}
pub unsafe fn release(s: &mut State) {
    if s[TABLE] != 0 {
        emit(39, core::ptr::null(), s[TABLE], 0);
        s[TABLE] = 0;
        s[CAPACITY] = 0;
        s[COUNT] = 0;
        s[BOUND..TABLE].fill(0);
    }
}
pub(super) fn let_all_go(s: &mut State) { s[BOUND..TABLE].fill(0); }
/// The deleted that no unit of any context has go: looked for where room is wanted.
unsafe fn sweep(s: &mut State) {
    let units: [usize; 16] = core::array::from_fn(|k| BOUND + k);
    for name in 1..=s[CAPACITY] as usize {
        let p = (s[TABLE] as *mut Object).add(name - 1);
        if (*p).deleted && !shared::held(s, &units, name) {
            p.write(INITIAL);
            s[COUNT] -= 1;
        }
    }
}
#[no_mangle]
pub unsafe extern "C" fn gen_samplers(s: &mut State, n: i32, out: *mut u32) -> bool {
    if !texture::checked(s) {
        return false;
    }
    sweep(s);
    if n < 0 || n as usize > LIMIT - s[COUNT] as usize {
        fail(s, if n < 0 { 0x501 } else { 0x505 });
        return false;
    }
    if n == 0 {
        return false;
    }
    texture::mark_group_used(s);
    let cap = s[CAPACITY] as usize;
    let total = s[COUNT] as usize + n as usize;
    if total > cap {
        let new_cap = total.max(16).next_power_of_two();
        let size = (new_cap * core::mem::size_of::<Object>()) as u32;
        let addr = emit(38, core::ptr::null(), size, 0);
        if addr == 0 {
            fail(s, 0x505);
            return false;
        }
        let base = addr as *mut Object;
        if cap != 0 {
            core::ptr::copy_nonoverlapping(s[TABLE] as *const Object, base, cap);
            emit(39, core::ptr::null(), s[TABLE], 0);
        }
        for i in cap..new_cap {
            base.add(i).write(INITIAL);
        }
        s[TABLE] = addr;
        s[CAPACITY] = new_cap as u32;
    }
    let mut next = 0;
    for i in 0..s[CAPACITY] as usize {
        let p = (s[TABLE] as *mut Object).add(i);
        if !(*p).active {
            p.write(Object {
                active: true,
                ..INITIAL
            });
            *out.add(next) = i as u32 + 1;
            next += 1;
            if next == n as usize {
                break;
            }
        }
    }
    s[COUNT] = total as u32;
    shared::tell(s);
    true
}
#[no_mangle]
pub unsafe extern "C" fn delete_samplers(s: &mut State, names: *const u32, n: usize) {
    if !texture::checked(s) {
        return;
    }
    for i in 0..n {
        let name = *names.add(i);
        if let Some(p) = live(s, name as usize) {
            for id in &mut s[BOUND..TABLE] {
                if *id == name {
                    *id = 0;
                }
            }
            (*p).deleted = true;
        }
    }
}
#[no_mangle]
pub unsafe extern "C" fn is_sampler(s: &mut State, name: usize) -> bool {
    texture::checked(s) && live(s, name).is_some()
}
pub fn bound(s: &State, unit: usize) -> u32 {
    s[BOUND + unit]
}
#[no_mangle]
pub unsafe extern "C" fn bind_sampler(s: &mut State, unit: usize, name: u32) {
    if !texture::checked(s) {
        return;
    }
    if unit >= 16 {
        fail(s, 0x501);
        return;
    }
    if name == 0 || named(s, name as usize).is_some() {
        s[BOUND + unit] = name;
    }
}
#[no_mangle]
pub unsafe extern "C" fn bind_samplers(s: &mut State, first: usize, count: i32, names: *const u32) {
    if !texture::checked(s) {
        return;
    }
    if first as i64 + count as i64 > 16 {
        fail(s, 0x502);
        return;
    }
    for n in 0..count {
        let name = if names.is_null() {
            0
        } else {
            *names.add(n as usize)
        };
        bind_sampler(s, first + n as usize, name);
    }
}
#[no_mangle]
pub unsafe extern "C" fn sampler_parameter(
    s: &mut State,
    name: usize,
    key: u32,
    n: usize,
    x: f64,
    y: f64,
    z: f64,
    w: f64,
) {
    if !texture::checked(s) {
        return;
    }
    let Some(p) = named(s, name) else {
        return;
    };
    if key == 0x1004 && n >= 4 {
        (*p).border = [x, y, z, w];
        return;
    }
    let Some(index) = KEYS_GL.iter().position(|&k| k == key) else {
        fail(s, 0x500);
        return;
    };
    let flags = (*p).flags;
    (*p).flags = match key {
        0x813a | 0x813b => flags,
        0x884c if x == 0. || x == 0x884e as f64 => flags,
        0x884d if (0x200..=0x207).contains(&(x as u32)) && x == x as u32 as f64 => flags,
        0x84fe if x >= 1. => (flags & !(15 << 13)) | (((x as u32).min(16) - 1) << 13),
        0x84fe => {
            fail(s, 0x501);
            return;
        }
        _ => match texture::sampling(flags, key, x) {
            Some(f) => f,
            None => {
                fail(s, 0x500);
                return;
            }
        },
    };
    (*p).values[index] = x;
}
#[no_mangle]
pub unsafe extern "C" fn get_sampler_parameter(s: &mut State, name: usize, key: u32) -> usize {
    if !texture::checked(s) {
        return 0;
    }
    let Some(p) = named(s, name) else {
        return 0;
    };
    let out = s.as_mut_ptr().add(read_state::RESULT) as *mut f64;
    if key == 0x1004 {
        core::ptr::copy_nonoverlapping((*p).border.as_ptr(), out, 4);
        return 4;
    }
    let Some(index) = KEYS_GL.iter().position(|&k| k == key) else {
        fail(s, 0x500);
        return 0;
    };
    *out = (*p).values[index];
    1
}

// WebGPU reads these four words only when creating a bind group.
#[no_mangle]
pub extern "C" fn sampled_state() -> usize {
    OUTPUT
}

// The image revision includes its base level and range. Intern the override
// alongside it. A collision evicts an entry but never aliases bindings.
// `texture::comparison`, of the sampler object where the unit has one.
pub(super) fn comparison(s: &State, unit: usize, id: usize, always: bool) -> u32 {
    let name = bound(s, unit);
    if name == 0 { return texture::comparison(s, id, always); }
    let p = unsafe { &*object(s, name as usize).unwrap() };
    if p.values[7] == 0. && !always { 0 } else { p.values[8] as u32 - 0x1ff }
}
/// How a unit's texture is sampled: its sampler object's filters and wraps, or the texture's.
pub unsafe fn flags(s: &State, unit: usize, id: usize) -> u32 {
    match bound(s, unit) {
        0 => texture::sampler_flags(s, id),
        name => (*object(s, name as usize).unwrap()).flags,
    }
}
/// Whether its filter reads smaller levels.
pub unsafe fn mips(s: &State, unit: usize, id: usize) -> bool {
    flags(s, unit, id) & 4 != 0
}
// `shadow`: read by a shadow sampler of GLSL (`shader::shadow`).
pub unsafe fn revision(
    s: &mut State, physical: usize, logical: usize, id: usize, shadow: bool,
) -> u32 {
    let revision = texture::word(s, texture::revision(id));
    let name = bound(s, logical);
    let [mut min, mut max, base, last] = texture::levels(s, id);
    let mut flags = texture::sampler_flags(s, id) & 0x1ffff;
    let mut limit = last - base;
    if name != 0 {
        let p = object(s, name as usize).unwrap();
        flags = (*p).flags;
        min = (*p).values[5] as f32;
        max = (*p).values[6] as f32;
        limit = 32.;
    }
    let least = if flags & 4 != 0 { min.max(0.) } else { 0. };
    let most = if flags & 4 != 0 {
        max.min(32.).min(limit).max(least)
    } else {
        0.
    };
    let at = OUTPUT + 4 * physical;
    s[at] = flags;
    let compared = comparison(s, logical, id, shadow);
    s[at + 1] = base as u32 | compared << 8;
    s[at + 2] = least.to_bits();
    s[at + 3] = most.to_bits();
    if name == 0 && compared == 0 {
        return revision;
    }
    let key = [revision, flags | compared << 17, least.to_bits(), most.to_bits()];
    let pos = KEYS + (hash(&key) & 63) * 5;
    if s[pos + 4] == 0 || s[pos..pos + 4] != key {
        s[pos..pos + 4].copy_from_slice(&key);
        s[pos + 4] = texture::serial(s);
    }
    s[pos + 4]
}
