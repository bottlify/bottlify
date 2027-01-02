//! Whose an object's word is. The guest's own code answers by the word of an event, a mutex or a
//! semaphore while nobody waits for it; the host, to change one, makes it its own by the word's
//! HOST bit, and gives back those nobody waits for once it is done. Which it has is the bit's to
//! say, and here is the list of them, one of each kind.

use super::posts::shared;
use super::waits::QUEUE;
use super::{count, get, lock, set};
use core::sync::atomic::Ordering::SeqCst;

/// A kind's row: where its words lie and the place of each that is waited for, its HOST bit,
/// whether it is the mutexes', where the list is and how long, how often a word was taken and
/// given back, and whose lock the list is under (`lock.rs`).
const WORDS: u32 = 0;
const PLACES: u32 = 1;
const HOST: u32 = 2;
const MUTEX: u32 = 3;
const KEPT: u32 = 4;
const KEEPS: u32 = 5;
const TAKEN: u32 = 6;
const GIVEN: u32 = 7;
const LOCKED: u32 = 8;

/// A mutex's word: its owner's id from here up, how often it took it below.
const OWNER_SHIFT: u32 = 8;
const RECURSION: u32 = 0x7f;
/// The owner of one whose real one the word has no room for.
const LOCAL: u32 = 0xff_ffff;

/// The word at `index` is the host's from here on. What it said.
#[no_mangle]
pub unsafe extern "C" fn word_take(row: u32, index: u32) -> u32 {
    let host = get(row + HOST);
    let was = shared(get(row + WORDS) + index).fetch_or(host, SeqCst);
    if was & host == 0 {
        lock::take(get(row + LOCKED));
        list(row, index);
        lock::give(get(row + LOCKED));
    }
    was
}

/// The same of one that holds the lock.
pub unsafe fn take_held(row: u32, index: u32) {
    let host = get(row + HOST);
    if shared(get(row + WORDS) + index).fetch_or(host, SeqCst) & host == 0 {
        list(row, index);
    }
}

unsafe fn list(row: u32, index: u32) {
    let keeps = get(row + KEEPS);
    set(get(row + KEPT) + keeps, index);
    set(row + KEEPS, keeps + 1);
    count(row + TAKEN);
}

/// Off the list, its last in its place.
unsafe fn drop_at(row: u32, at: u32) {
    let last = get(row + KEEPS) - 1;
    let kept = get(row + KEPT);
    set(kept + at, get(kept + last));
    set(row + KEEPS, last);
}

/// Whether the guest can answer by it: not by a mutex abandoned, which has no owner and was taken,
/// nor by one whose owner the word does not name.
unsafe fn can_go(row: u32, word: u32) -> bool {
    get(row + MUTEX) == 0
        || match word >> OWNER_SHIFT {
            0 => word & RECURSION == 0,
            owner => owner != LOCAL,
        }
}

/// Every word nobody waits for to the guest; nothing may be posted meanwhile.
#[no_mangle]
pub unsafe extern "C" fn words_back(row: u32) {
    if get(row + KEEPS) == 0 {
        return;
    }
    lock::take(get(row + LOCKED));
    let mut at = get(row + KEEPS);
    while at > 0 {
        at -= 1;
        let index = get(get(row + KEPT) + at);
        let word = shared(get(row + WORDS) + index);
        let place = get(get(row + PLACES) + index);
        if (place == 0 || get(place + QUEUE) == 0) && can_go(row, word.load(SeqCst)) {
            word.fetch_and(!get(row + HOST), SeqCst);
            drop_at(row, at);
            count(row + GIVEN);
        }
    }
    lock::give(get(row + LOCKED));
}

/// The word is no object's any more: the host's, and on no list.
#[no_mangle]
pub unsafe extern "C" fn word_forget(row: u32, index: u32) {
    word_take(row, index);
    lock::take(get(row + LOCKED));
    let mut at = get(row + KEEPS);
    while at > 0 {
        at -= 1;
        if get(get(row + KEPT) + at) == index {
            drop_at(row, at);
            break;
        }
    }
    lock::give(get(row + LOCKED));
}
