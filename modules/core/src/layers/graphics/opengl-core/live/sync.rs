/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Match JS GL fences, which wait for replay of the preceding commands.
//! The WebGPU adapter reports the most recent replayed name. A submission
//! does not imply hardware completion, even for a nonzero client timeout.
use super::*;

/// A name and who made it, a context's state or 0 for one gone, each.
pub(super) const TABLE: usize = sampler::END;
const CAP: usize = TABLE + 1;
const COUNT: usize = TABLE + 2;
const LAST: usize = TABLE + 3;
/// The last of a context's own fences that its device is past, which the device writes.
const REPLAYED: usize = TABLE + 4;
pub(super) const END: usize = REPLAYED + 1;
const WAIT_FAILED: u32 = 0x911d;

fn enter(s: &mut State) -> bool {
    if s[immediate::ACTIVE] == 0 {
        return true;
    }
    fail(s, 0x502);
    false
}

unsafe fn fences(s: &State) -> &mut [[u32; 2]] {
    if s[TABLE] == 0 { return &mut []; }
    core::slice::from_raw_parts_mut(s[TABLE] as *mut [u32; 2], s[COUNT] as usize)
}
unsafe fn find(s: &State, id: u32) -> Option<usize> {
    if id == 0 || s[COUNT] == 0 {
        return None;
    }
    fences(s).binary_search_by_key(&id, |one| one[0]).ok()
}

#[no_mangle]
pub unsafe extern "C" fn fence_sync(s: &mut State, condition: u32, flags: u32) -> u32 {
    if !enter(s) {
        return 0;
    }
    if condition != 0x9117 || flags != 0 {
        fail(s, if condition != 0x9117 { 0x500 } else { 0x501 });
        return 0;
    }
    if s[LAST] == u32::MAX {
        fail(s, 0x505);
        return 0;
    }
    if s[COUNT] == s[CAP] {
        let cap = s[CAP].saturating_mul(2).max(16);
        if cap > 1 << 20 {
            fail(s, 0x505);
            return 0;
        }
        let base = emit(38, core::ptr::null(), cap * 8, 0);
        if base == 0 {
            fail(s, 0x505);
            return 0;
        }
        if s[TABLE] != 0 {
            core::ptr::copy_nonoverlapping(
                s[TABLE] as *const [u32; 2],
                base as *mut [u32; 2],
                s[COUNT] as usize,
            );
            emit(39, core::ptr::null(), s[TABLE], 0);
        }
        s[TABLE] = base;
        s[CAP] = cap;
    }
    // Move any deferred draw list to the adapter's open frame. A poll
    // without SYNC_FLUSH_COMMANDS_BIT must leave that frame open.
    drain(s);
    s[LAST] += 1;
    *(s[TABLE] as *mut [u32; 2]).add(s[COUNT] as usize) = [s[LAST], s.as_ptr() as u32];
    s[COUNT] += 1;
    texture::mark_group_used(s);
    shared::tell(s);
    s[LAST]
}
#[no_mangle]
pub unsafe extern "C" fn is_sync(s: &mut State, id: u32) -> bool {
    enter(s) && find(s, id).is_some()
}
#[no_mangle]
pub unsafe extern "C" fn delete_sync(s: &mut State, id: u32) {
    if !enter(s) || id == 0 {
        return;
    }
    let Some(i) = find(s, id) else {
        fail(s, 0x501);
        return;
    };
    let p = (s[TABLE] as *mut [u32; 2]).add(i);
    s[COUNT] -= 1;
    core::ptr::copy(p.add(1), p, s[COUNT] as usize - i);
    shared::tell(s);
}
#[no_mangle]
pub extern "C" fn replayed_word() -> usize { REPLAYED }
/// Whether what stands before a fence is done with: all of it, of a context that is gone.
unsafe fn passed(s: &State, at: usize) -> bool {
    let [id, by] = fences(s)[at];
    by == 0 || id <= (by as *const u32).add(REPLAYED).read_volatile()
}
pub(super) unsafe fn made_by_none(s: &State) {
    let gone = s.as_ptr() as u32;
    for one in fences(s) {
        if one[1] == gone { one[1] = 0; }
    }
}
#[no_mangle]
pub unsafe extern "C" fn get_sync(s: &mut State, id: u32, key: u32) -> bool {
    if !enter(s) {
        return false;
    }
    let Some(at) = find(s, id) else {
        fail(s, 0x501);
        return false;
    };
    s[read_state::RESULT] = match key {
        0x9112 => 0x9116,
        0x9113 => 0x9117,
        0x9114 => 0x9118 + passed(s, at) as u32,
        0x9115 => 0,
        _ => {
            fail(s, 0x500);
            return false;
        }
    };
    true
}
#[no_mangle]
pub unsafe extern "C" fn wait_sync(s: &mut State, id: u32, flags: u32, ignored: bool) {
    if !enter(s) {
        return;
    }
    if find(s, id).is_none() || flags != 0 || !ignored {
        fail(s, 0x501);
    }
}
#[no_mangle]
pub unsafe extern "C" fn client_wait_sync(
    s: &mut State,
    id: u32,
    flags: u32,
    wait: bool,
) -> u32 {
    if !enter(s) {
        return WAIT_FAILED;
    }
    let Some(at) = find(s, id).filter(|_| flags <= 1) else {
        fail(s, 0x501);
        return WAIT_FAILED;
    };
    if passed(s, at) {
        return 0x911a;
    }
    if flags == 1 || wait {
        drain(s);
        emit(45, core::ptr::null(), 0, 0);
        if fences(s)[at][1] != s.as_ptr() as u32 { emit(45, core::ptr::null(), 0, 2); }
    }
    if wait {
        0x911c
    } else {
        0x911b
    }
}
#[no_mangle]
pub unsafe extern "C" fn release_syncs(s: &mut State) {
    if s[TABLE] != 0 {
        emit(39, core::ptr::null(), s[TABLE], 0);
        s[TABLE..=LAST].fill(0);
    }
}
