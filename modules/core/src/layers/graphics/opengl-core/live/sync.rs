/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Match JS GL fences, which wait for replay of the preceding commands.
//! The WebGPU adapter reports the most recent replayed name. A submission
//! does not imply hardware completion, even for a nonzero client timeout.
use super::*;

const TABLE: usize = sampler::END;
const CAP: usize = TABLE + 1;
const COUNT: usize = TABLE + 2;
const LAST: usize = TABLE + 3;
pub(super) const END: usize = LAST + 1;
const WAIT_FAILED: u32 = 0x911d;

fn enter(s: &mut State) -> bool {
    if s[immediate::ACTIVE] == 0 {
        return true;
    }
    fail(s, 0x502);
    false
}

unsafe fn find(s: &State, id: u32) -> Option<usize> {
    if id == 0 || s[COUNT] == 0 {
        return None;
    }
    core::slice::from_raw_parts(s[TABLE] as *const u32, s[COUNT] as usize)
        .binary_search(&id)
        .ok()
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
        let base = emit(38, core::ptr::null(), cap * 4, 0);
        if base == 0 {
            fail(s, 0x505);
            return 0;
        }
        if s[TABLE] != 0 {
            core::ptr::copy_nonoverlapping(
                s[TABLE] as *const u32,
                base as *mut u32,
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
    *(s[TABLE] as *mut u32).add(s[COUNT] as usize) = s[LAST];
    s[COUNT] += 1;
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
    let p = (s[TABLE] as *mut u32).add(i);
    s[COUNT] -= 1;
    core::ptr::copy(p.add(1), p, s[COUNT] as usize - i);
}
#[no_mangle]
pub unsafe extern "C" fn get_sync(s: &mut State, id: u32, key: u32, replayed: u32) -> bool {
    if !enter(s) {
        return false;
    }
    if find(s, id).is_none() {
        fail(s, 0x501);
        return false;
    }
    s[read_state::RESULT] = match key {
        0x9112 => 0x9116,
        0x9113 => 0x9117,
        0x9114 => 0x9118 + (id <= replayed) as u32,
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
    replayed: u32,
) -> u32 {
    if !enter(s) {
        return WAIT_FAILED;
    }
    if flags > 1 || find(s, id).is_none() {
        fail(s, 0x501);
        return WAIT_FAILED;
    }
    if id <= replayed {
        return 0x911a;
    }
    if flags == 1 || wait {
        drain(s);
        emit(45, core::ptr::null(), 0, 0);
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
