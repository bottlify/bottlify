/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! section - this thread inside the frames' section of its space and out again, as Cellar's crate has
//! it (`space.rs`): while a thread is inside, no page it may hold the address of is given to another.
//! What is not as it should be is Cellar's to answer, in JavaScript, with nothing changed here.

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

/// The words a space told of has (`Frames.tell`): where its fence lies, and the thread's own word and
/// the era, each by its number in the memory, and what the fence reads.
const FENCE: usize = 9; // Cellar: rust/src/space.rs FENCE
const MINE: usize = 10; // Cellar: rust/src/space.rs MINE
const ERA: usize = 17; // Cellar: rust/src/space.rs ERA
const SLOT: usize = 18; // Cellar: rust/src/space.rs SLOT

/// Where the space is told of; 0 for a memory that is no space of frames.
#[no_mangle]
pub unsafe extern "C" fn configureSection(told: usize) {
    let said = |word: usize| *(told as *const u32).add(word);
    let at = |word: usize| (said(word) as usize * 4) as *const AtomicU32;
    *addr_of_mut!(SECTION) = if told == 0 {
        Section { era: null(), own: null(), fence: null(), mine: 0 }
    } else {
        Section { era: at(ERA), own: at(SLOT), fence: at(FENCE), mine: said(MINE) }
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
    (*of.fence).load(SeqCst) == of.mine && now & 1 != 0
        && (*of.own).compare_exchange(now, now & !1, SeqCst, SeqCst).is_ok()
}
