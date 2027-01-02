//! What other executors left to be done for a thread of theirs that did not wait (`calls.rs`): an
//! event set, a semaphore or a mutex released, of an object somebody waited for. The ring of it,
//! and its taking by the process's thread (`cpu/internal/posts.js`), in order.
//!
//! An object is found by its handle's word, a mutex by its own, and, where somebody waits for it,
//! by the place the table beside the objects' words names.

use super::get;
use super::waits::released;
use core::sync::atomic::{AtomicU32, Ordering::SeqCst};

/// The ring, by word: the next place to take and to read, the lowest bit of the first the ring
/// being shut; what is posted of semaphores' counts; where the tables lie; the table of calls
/// (`calls.rs`); the entries.
const TAIL: u32 = 0;
const HEAD: u32 = 1;
pub const OUT: u32 = 2;
pub const TABLES: u32 = 3;
pub const CALLS: u32 = 4;
const ENTRY: u32 = CALLS + super::calls::ROWS * super::calls::ROW;
const ENTRIES: u32 = 256;
/// Left free, as several executors may find room at once.
const SPARE: u32 = 32;
const SHUT: u32 = 1;
/// An entry: its turn plus one once it is written, and what there is to do. AMOUNT: a mutex's
/// word, by its number among theirs.
const WIDTH: u32 = 4;
const KIND: u32 = 1;
const HANDLE: u32 = 2;
const AMOUNT: u32 = 3;
pub const NOTHING: u32 = 0;
pub const SEMAPHORE: u32 = 1;
pub const EVENT: u32 = 2;
pub const MUTEX: u32 = 3;
/// Of the table alone, never in the ring: the waits its executor sleeps through (`sleeps.rs`).
pub const WAIT: u32 = 4;
pub const WAIT_SET: u32 = 5;
/// Sleep: a wait for nothing but its time.
pub const SLEEP: u32 = 6;

/// Where things lie, by word: the handles' words, then two spans of objects' words, the events'
/// with the semaphores' and the mutexes'.
pub const HANDLES: u32 = 0;
pub const FIRST_SPAN: u32 = 1;
pub const MUTEX_SPAN: u32 = 5;
/// The rows of the events' and the semaphores' words (`owned.rs`), how many handles have a word, and
/// the list of who is woken, which the lock goes by (`lock.rs`).
pub const EVENTS: u32 = 9;
pub const SEMAPHORES: u32 = 10;
pub const HANDLED: u32 = 11;
pub const LOCKED_BY: u32 = 12;
/// A span: its words, which address of the program's the first of those is at, the place of each
/// that is waited for, and how many they are.
pub const WORDS: u32 = 0;
pub const FROM: u32 = 1;
pub const PLACES: u32 = 2;
pub const COUNT: u32 = 3;
/// What a handle's word says its object is, in its two lowest bits.
pub const EVENT_TAG: u32 = 1;
pub const MUTEX_TAG: u32 = 2;
pub const SEMAPHORE_TAG: u32 = 3;
/// A mutex's word has its owner from here up.
const OWNER_SHIFT: u32 = 8;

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

/// A turn as it is kept, 31 bits of a word that has one more.
fn turn_of(turn: i32) -> i32 {
    turn << 1 >> 1
}
/// What an entry's turn says once it is written, never the zero of a new one.
fn written_at(turn: u32) -> u32 {
    (turn & 0x3fffffff) + 1
}

/// A place in the ring, none while it is shut or has little room.
pub unsafe fn claim(ring: u32) -> Option<u32> {
    let end = shared(ring + TAIL);
    loop {
        let tail = end.load(SeqCst);
        let turn = tail as i32 >> 1;
        let used = turn_of(turn.wrapping_sub(shared(ring + HEAD).load(SeqCst) as i32));
        if tail & SHUT != 0 || used >= (ENTRIES - SPARE) as i32 {
            return None;
        }
        if end.compare_exchange(tail, tail.wrapping_add(2), SeqCst, SeqCst).is_ok() {
            return Some(turn as u32);
        }
    }
}
/// The word, by its place, of the event or the semaphore an entry is of; 0 where its handle names
/// none: closed as its call was being posted it names nothing now, or another object.
unsafe fn word_of(tables: u32, kind: u32, handle: u32) -> u32 {
    let said = get(get(tables + HANDLES) + handle / 4);
    let index = (said & !3).wrapping_sub(get(tables + FIRST_SPAN + FROM)) / 4;
    let tag = if kind == EVENT { EVENT_TAG } else { SEMAPHORE_TAG };
    if said & 3 != tag || index >= get(tables + FIRST_SPAN + COUNT) {
        return 0;
    }
    get(tables + FIRST_SPAN + WORDS) + index
}

/// Whether what is posted and not done yet changes the event or the semaphore whose word is at
/// `at`. One posted and not written yet is of a call that has not returned: it may as well come
/// after.
pub unsafe fn changes(ring: u32, tables: u32, at: u32) -> bool {
    let end = ((shared(ring + TAIL).load(SeqCst) as i32) >> 1) as u32;
    let mut turn = shared(ring + HEAD).load(SeqCst);
    while turn != end {
        let entry = ring + ENTRY + turn % ENTRIES * WIDTH;
        if shared(entry).load(SeqCst) == written_at(turn) {
            let kind = get(entry + KIND);
            if (kind == EVENT || kind == SEMAPHORE)
                && word_of(tables, kind, get(entry + HANDLE)) == at
            {
                return true;
            }
        }
        turn = after(turn);
    }
    false
}
/// The turn after one, which has 31 bits of a word.
fn after(turn: u32) -> u32 {
    ((turn.wrapping_add(1) << 1) as i32 >> 1) as u32
}
pub unsafe fn publish(ring: u32, turn: u32, kind: u32, handle: u32, amount: u32) {
    let entry = ring + ENTRY + turn % ENTRIES * WIDTH;
    super::set(entry + KIND, kind);
    super::set(entry + HANDLE, handle);
    super::set(entry + AMOUNT, amount);
    shared(entry).store(written_at(turn), SeqCst);
}

/// The object whose word is `index` of `span` handed on to who waits for it.
unsafe fn moved(tables: u32, span: u32, index: u32, woken: u32) {
    let place = get(get(tables + span + PLACES) + index);
    if place != 0 {
        super::count(place + MOVED);
        released(woken, place);
    }
}
/// A mutex its owner gave up (`calls.rs`), unless somebody took it since. Who owns one is told its
/// place apart, as its word names a thread by its id.
unsafe fn mutex_moved(tables: u32, index: u32, woken: u32) {
    let at = get(tables + MUTEX_SPAN + WORDS) + index;
    let place = get(get(tables + MUTEX_SPAN + PLACES) + index);
    if place != 0 && shared(at).load(SeqCst) >> OWNER_SHIFT == 0 {
        super::set(get(place + super::waits::STATE), 0);
        moved(tables, MUTEX_SPAN, index, woken);
    }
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
        while shared(entry).load(SeqCst) != written_at(head) {
            looks += 1;
            if looks == LOOKS {
                return did | STUCK;
            }
        }
        let kind = get(entry + KIND);
        let handle = get(entry + HANDLE);
        let amount = get(entry + AMOUNT);
        did += done(tables, kind, handle, amount, woken) as u32;
        // Into the count before it is off what is posted: who reads one and then the other misses
        // it in neither.
        if kind == SEMAPHORE {
            shared(ring + OUT).fetch_sub(amount, SeqCst);
        }
        // Done, and posted no more: an executor that finds it in neither would miss it (`changes`).
        shared(ring + HEAD).store(after(head), SeqCst);
    }
}

/// Does one of them; whether it was anything.
unsafe fn done(tables: u32, kind: u32, handle: u32, amount: u32, woken: u32) -> bool {
    if kind == MUTEX {
        mutex_moved(tables, amount, woken);
        return true;
    }
    if kind != EVENT && kind != SEMAPHORE {
        return false;
    }
    let at = word_of(tables, kind, handle);
    if at != 0 {
        if kind == EVENT {
            shared(at).fetch_or(SIGNALLED, SeqCst);
        } else if shared(at).load(SeqCst) / ONE + amount <= get(at + 1) {
            shared(at).fetch_add(amount * ONE, SeqCst);
        }
        moved(tables, FIRST_SPAN, at - get(tables + FIRST_SPAN + WORDS), woken);
    }
    true
}
