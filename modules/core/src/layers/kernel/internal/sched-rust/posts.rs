//! What other executors left to be done for a thread of theirs that did not wait
//! (`cpu/internal/posts.js`, which writes the ring and is its reference): an event set, a
//! semaphore released, of an object somebody waited for. Done here, in their order.
//!
//! An object is found by its handle's word and, where somebody waits for it, by the place the
//! table beside the objects' words names.

use super::waits::release_all;
use super::{get, lock};
use core::sync::atomic::{AtomicU32, Ordering::SeqCst};

/// The ring, by word, as `posts.js` has it.
const TAIL: u32 = 0;
const HEAD: u32 = 1;
const OUT: u32 = 2;
const ENTRY: u32 = 21;
const ENTRIES: u32 = 256;
const WIDTH: u32 = 4;
const KIND: u32 = 1;
const HANDLE: u32 = 2;
const AMOUNT: u32 = 3;
const EVENT: u32 = 2;
const SEMAPHORE: u32 = 1;

/// Where things lie, by word: the handles' words, the objects' words and which address of the
/// program's the first of those is at, the place of each that is waited for, and how many they are.
const HANDLES: u32 = 0;
const WORDS: u32 = 1;
const FROM: u32 = 2;
const PLACES: u32 = 3;
const COUNT: u32 = 4;
/// What a handle's word says its object is, in its two lowest bits.
const EVENT_TAG: u32 = 1;
const SEMAPHORE_TAG: u32 = 3;

/// Past an object's queue in its place: how often it was set or released here, for who watches it.
const MOVED: u32 = 5;
const SIGNALLED: u32 = 1;
/// One of a semaphore's count.
const ONE: u32 = 2;

/// Looks at an entry claimed and not written yet: its executor is a few instructions from it, or
/// gone, which the caller finds out with a clock.
const LOOKS: u32 = 1 << 16;
/// That many were done, and the next is not written.
const STUCK: u32 = 1 << 31;

pub unsafe fn shared<'a>(at: u32) -> &'a AtomicU32 {
    AtomicU32::from_ptr(super::word(at))
}

/// Does what is in `ring` by `tables`, those handed something on the list `woken`: how many, and
/// STUCK beside where it stopped at an entry that is not written.
#[no_mangle]
pub unsafe extern "C" fn posts_take(ring: u32, tables: u32, woken: u32) -> u32 {
    let mut did = 0;
    loop {
        let head = shared(ring + HEAD).load(SeqCst);
        if head == ((shared(ring + TAIL).load(SeqCst) as i32) >> 1) as u32 {
            return did;
        }
        let entry = ring + ENTRY + head % ENTRIES * WIDTH;
        let mut looks = 0;
        while shared(entry).load(SeqCst) != (head & 0x3fffffff) + 1 {
            looks += 1;
            if looks == LOOKS {
                return did | STUCK;
            }
        }
        let kind = get(entry + KIND);
        let handle = get(entry + HANDLE);
        let amount = get(entry + AMOUNT);
        // A turn has 31 bits of a word.
        shared(ring + HEAD).store(((head.wrapping_add(1) << 1) as i32 >> 1) as u32, SeqCst);
        if kind != EVENT && kind != SEMAPHORE {
            continue;
        }
        let said = get(get(tables + HANDLES) + handle / 4);
        let index = (said & !3).wrapping_sub(get(tables + FROM)) / 4;
        let tag = if kind == EVENT { EVENT_TAG } else { SEMAPHORE_TAG };
        // A handle closed as its call was being posted names nothing now, or another object.
        if said & 3 == tag && index < get(tables + COUNT) {
            let at = get(tables + WORDS) + index;
            if kind == EVENT {
                shared(at).fetch_or(SIGNALLED, SeqCst);
            } else if shared(at).load(SeqCst) / ONE + amount <= get(at + 1) {
                shared(at).fetch_add(amount * ONE, SeqCst);
            }
            let place = get(get(tables + PLACES) + index);
            if place != 0 {
                lock::take(woken);
                super::count(place + MOVED);
                release_all(woken, place);
                lock::give(woken);
            }
        }
        // Into the count before it is off what is posted: who reads one and then the other misses
        // it in neither.
        if kind == SEMAPHORE {
            shared(ring + OUT).fetch_sub(amount, SeqCst);
        }
        did += 1;
    }
}
