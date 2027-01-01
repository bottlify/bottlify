//! Whose an object's word is. The guest's own code answers by the word of an event or a semaphore
//! while nobody waits for it; the host, to change one, makes it its own by the word's HOST bit, and
//! gives back those nobody waits for once it is done. Which it has is the bit's to say, and here is
//! the list of them. `sync-words.js` keeps the mutexes', whose owners are its threads.

use super::posts::{shared, COUNT, PLACES, WORDS};
use super::{count, get, set};
use core::sync::atomic::Ordering::SeqCst;

/// Past where the tables lie (`posts.rs`): the index the semaphores' words begin at, where the
/// list is and how long, and how often a word was taken and given back.
const SEMAPHORES: u32 = 5;
const KEPT: u32 = 6;
const KEEPS: u32 = 7;
const TAKEN: u32 = 8;
const GIVEN: u32 = 9;
const EVENT_HOST: u32 = 0x80;
const SEMAPHORE_HOST: u32 = 1;

unsafe fn host_bit(tables: u32, index: u32) -> u32 {
    if index < get(tables + SEMAPHORES) {
        EVENT_HOST
    } else {
        SEMAPHORE_HOST
    }
}

/// The word at `index` is the host's from here on. What it said.
#[no_mangle]
pub unsafe extern "C" fn word_take(tables: u32, index: u32) -> u32 {
    let host = host_bit(tables, index);
    let was = shared(get(tables + WORDS) + index).fetch_or(host, SeqCst);
    if was & host == 0 && index < get(tables + COUNT) {
        let keeps = get(tables + KEEPS);
        set(get(tables + KEPT) + keeps, index);
        set(tables + KEEPS, keeps + 1);
        count(tables + TAKEN);
    }
    was
}

/// Off the list, its last in its place.
unsafe fn drop_at(tables: u32, at: u32) {
    let last = get(tables + KEEPS) - 1;
    let kept = get(tables + KEPT);
    set(kept + at, get(kept + last));
    set(tables + KEEPS, last);
}

/// Every word nobody waits for to the guest; nothing may be posted meanwhile.
#[no_mangle]
pub unsafe extern "C" fn words_back(tables: u32) {
    let mut at = get(tables + KEEPS);
    while at > 0 {
        at -= 1;
        let index = get(get(tables + KEPT) + at);
        if get(get(tables + PLACES) + index) == 0 {
            shared(get(tables + WORDS) + index).fetch_and(!host_bit(tables, index), SeqCst);
            drop_at(tables, at);
            count(tables + GIVEN);
        }
    }
}

/// The word is no object's any more: the host's, and on no list.
#[no_mangle]
pub unsafe extern "C" fn word_forget(tables: u32, index: u32) {
    word_take(tables, index);
    let mut at = get(tables + KEEPS);
    while at > 0 {
        at -= 1;
        if get(get(tables + KEPT) + at) == index {
            drop_at(tables, at);
            return;
        }
    }
}
