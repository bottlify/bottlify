/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! call_pairs - the indirect calls translated code notes, read between two slices: each region asks
//! one word whether to note, and keeps the last sixteen calls while it is to. Asked for one stretch
//! in two, they are put in a row here for the host, which learns from them what to form where
//! (`sampleCalls` of `relink.js`, which does the same where no slice is made in wasm).

use crate::places::call_profile::{ASKED, SITE};
use core::ptr::{addr_of_mut, null_mut};

/// The pairs noted, each a call's address and its callee's.
const NOTED: usize = 16;
/// Pairs the row holds, of four stretches; more are passed over till it is taken.
const ROW: u32 = 64;
/// How long a stretch is, in milliseconds.
const STRETCH_MS: f64 = 1.0;

struct Pairs {
    /// The profile's words, none where the regions note nothing.
    profile: *mut u32,
    /// How many wait, how often they were read, wrapping; then the row.
    told: *mut u32,
    next: f64,
}

static mut PAIRS: Pairs = Pairs { profile: null_mut(), told: null_mut(), next: 0.0 };

#[no_mangle]
pub unsafe extern "C" fn configureCalls(profile: usize, told: usize) {
    *addr_of_mut!(PAIRS) = Pairs { profile: profile as _, told: told as _, next: 0.0 };
}

/// A stretch ends: what was noted is read, or is begun to be.
#[no_mangle]
pub unsafe extern "C" fn readCalls() {
    let of = &*addr_of_mut!(PAIRS);
    if of.profile.is_null() {
        return;
    }
    let asked = of.profile.add(ASKED as usize / 4);
    let pairs = of.profile.add(SITE as usize / 4);
    if *asked == 0 {
        // The pairs a reading takes are the ones written since.
        for i in 0..NOTED {
            *pairs.add(2 * i) = 0;
        }
        *asked = 1;
        return;
    }
    *asked = 0;
    *of.told.add(1) = (*of.told.add(1)).wrapping_add(1);
    for i in 0..NOTED {
        let waiting = *of.told;
        if *pairs.add(2 * i) != 0 && waiting < ROW {
            let to = of.told.add(2 + 2 * waiting as usize);
            *to = *pairs.add(2 * i);
            *to.add(1) = *pairs.add(2 * i + 1);
            *of.told = waiting + 1;
        }
    }
}

/// The same where the stretch is over by `now`.
pub unsafe fn read_by(now: f64) {
    let of = &mut *addr_of_mut!(PAIRS);
    if now >= of.next {
        of.next = now + STRETCH_MS;
        readCalls();
    }
}
