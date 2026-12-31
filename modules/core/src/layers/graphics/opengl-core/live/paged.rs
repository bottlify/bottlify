/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Discontinuous pinned command rings. Direct packets use play as usual.
//! When a batch spans a gap, gather just the individual records that
//! cross a physical discontinuity into the context's existing scratch.
use super::*;

const START: usize = 5464; // follows eight f64 environment colours
const COUNT: usize = 17; // at most 1 MiB starting partway through a frame
const COPIED: usize = START + COUNT;
const PAGE: usize = 65536;

fn physical(s: &State, offset: usize) -> Option<usize> {
    let page = offset / PAGE;
    if page >= COUNT || s[START + page] == u32::MAX {
        return None;
    }
    let address = (s[START + page] as usize).checked_add(offset % PAGE)?;
    if address == 0 || address & 3 != 0 {
        return None;
    }
    Some(address)
}

unsafe fn chunks(s: &State, at: usize, bytes: usize, out: *mut u8) -> Option<*const u32> {
    let start = physical(s, at)?;
    let limit = at.checked_add(bytes)?;
    let mut boundary = (at / PAGE + 1) * PAGE;
    while boundary < limit && start.checked_add(boundary - at)? == physical(s, boundary)? {
        boundary += PAGE;
    }
    if boundary >= limit {
        return Some(start as *const u32);
    }
    let mut pos = at;
    while pos < limit {
        let n = (limit - pos).min(PAGE - pos % PAGE);
        core::ptr::copy_nonoverlapping(physical(s, pos)? as *const u8, out.add(pos - at), n);
        pos += n;
    }
    Some(out as *const u32)
}

// Page addresses and scratch are owned by the adapter. The caller has
// pinned all pages in [offset,offset+bytes) until this synchronous call ends.
#[no_mangle]
pub unsafe extern "C" fn play_pages(
    s: &mut State,
    scratch: *mut u8,
    bytes: usize,
    offset: usize,
) -> i32 {
    if offset & 3 != 0
        || bytes & 3 != 0
        || bytes > 1048576
        || offset > COUNT * PAGE - bytes
        || scratch.is_null()
        || (scratch as usize) & 3 != 0
    {
        return -1;
    }
    let mut at = offset;
    let end = at + bytes;
    let mut calls = 0;
    s[COPIED] = 0;
    while at < end {
        if end - at < 8 {
            return -1;
        }
        let Some(header) = physical(s, at + 4) else {
            return -1;
        };
        let n = (header as *const u32).read() as usize;
        if n < 8 || n & 3 != 0 || n > end - at {
            return -1;
        }
        let Some(ptr) = chunks(s, at, n, scratch) else {
            return -1;
        };
        if ptr == scratch.cast() {
            s[COPIED] += n as u32;
        }
        let input = core::slice::from_raw_parts(ptr, n / 4);
        let op = input[0];
        if !apply(s, op, &input[2..], 0) {
            return -(op as i32) - 2;
        }
        at += n;
        calls += 1;
    }
    if s[DEFER] == 0 {
        drain(s);
    }
    calls
}
