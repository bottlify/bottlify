/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! section - this thread inside the frames' section of its space and out again, as Cellar's `quiet`
//! has it: while a thread is inside, no page it may hold the address of is given to another. The
//! words are Cellar's (`quiet.js`, `identity.js`); what is not as it should be is its to answer, in
//! JavaScript, with nothing changed here.

use core::ptr::{addr_of, addr_of_mut, null};
use core::sync::atomic::{AtomicU32, Ordering::SeqCst};

struct Section {
    /// The era; this thread's own word, the era it entered at times two and one while it is
    /// inside; and the word that reads `mine` until the thread is said gone. None with no section.
    era: *const AtomicU32,
    own: *const AtomicU32,
    fence: *const AtomicU32,
    mine: u32,
}

static mut SECTION: Section = Section { era: null(), own: null(), fence: null(), mine: 0 };

/// The words of a `quiet` before its threads' own, and of a space told of (`Frames.tell`, the
/// crate's `space.rs`): where the fence of its identity lies, by the word, and what it reads.
const THREADS: usize = 2;
const FENCE: usize = 9;
const MINE: usize = 10;

/// Where the space's `quiet` lies, this thread's slot of it, and where the space is told of; 0 for
/// a memory that is no space of frames.
#[no_mangle]
pub unsafe extern "C" fn configureSection(quiet: usize, slot: u32, told: usize) {
    let word = |at: usize, k: usize| (at as *const u32).add(k);
    *addr_of_mut!(SECTION) = if quiet == 0 {
        Section { era: null(), own: null(), fence: null(), mine: 0 }
    } else {
        Section { era: quiet as _, own: word(quiet, THREADS + slot as usize) as _,
            fence: word(0, *word(told, FENCE) as usize) as _, mine: *word(told, MINE) }
    };
}

/// Enters it: false, and nothing changed, where that is the host's to do or to refuse.
pub unsafe fn enter() -> bool {
    let of = &*addr_of!(SECTION);
    if of.own.is_null() {
        return true;
    }
    let now = (*of.own).load(SeqCst);
    (*of.fence).load(SeqCst) == of.mine && now != 0 && now & 1 == 0
        && (*of.own).compare_exchange(now, (*of.era).load(SeqCst) << 1 | 1, SeqCst, SeqCst).is_ok()
}

/// Leaves it: false where it is the host's to leave, this thread said gone meanwhile.
pub unsafe fn leave() -> bool {
    let of = &*addr_of!(SECTION);
    if of.own.is_null() {
        return true;
    }
    let now = (*of.own).load(SeqCst);
    now & 1 != 0 && (*of.own).compare_exchange(now, now & !1, SeqCst, SeqCst).is_ok()
}
