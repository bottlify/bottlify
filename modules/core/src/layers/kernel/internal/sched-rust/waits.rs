//! Who waits for what, and who is handed it: each object somebody waits for has a place, whose
//! queue is in the order its waiters came, and each thread that waits another, with a link for
//! each object it waits on. `sync.js`, which says what an object is and puts down what was taken,
//! makes the places as a wait begins (`wait-rows.js`); what `sync.reference.fixture.js` does with
//! lists is the reference.
//!
//! Whoever is handed what it waited for leaves every queue in the same step and is put on the list
//! of the woken, its place in the order they are to run on in.

use super::{get, link, lock, set, unlink};

/// An object's place, by word: what it is, which word is its state (an event's SIGNALLED and
/// MANUAL, a semaphore's count, twice, a mutex's owner, 0 for none), and its queue's ends. The
/// state is the word the guest's code answers by, whose other bits stay as they are, or one of the
/// place's own.
const KIND: u32 = 0;
pub const STATE: u32 = 1;
pub const QUEUE: u32 = 2;
const EVENT: u32 = 1;
const MUTEX: u32 = 2;

/// A thread's: the word whose IS_SUSPENDED says so, whether it waits for all, how many links of
/// its are in queues (0: it waits for nothing), where they begin, which of them was handed it, and
/// its links in the list of the woken.
const FLAGS: u32 = 0;
pub const ALL: u32 = 1;
const WAITS: u32 = 2;
pub const LINKS: u32 = 3;
pub const TAKEN: u32 = 4;
pub const WOKEN: u32 = 5;
const IS_SUSPENDED: u32 = 2;
/// And of a row by which an executor puts its thread to sleep itself (`sleeps.rs`): how that
/// stands. 0 in any other.
pub const SLEEPS: u32 = 9;
pub const PLACED: u32 = 1;
pub const ASLEEP: u32 = 2;
/// On the list of the woken, and off it: whoever took it off rings.
pub const HANDED: u32 = 3;
pub const RUNG: u32 = 4;
/// Its thread was ended: it sleeps no more, wherever its executor is with it.
pub const ENDED: u32 = 5;

/// A link: its object, its thread, its neighbours in the queue.
pub const OBJECT: u32 = 0;
const THREAD: u32 = 1;
const NEAR: u32 = 2;
pub const LINK: u32 = 4;
/// As many as a row has room for.
pub const LINKS_INSIDE: u32 = 5;

const SIGNALLED: u32 = 1;
const MANUAL: u32 = 2;
/// One of a semaphore's count.
const ONE: u32 = 2;

unsafe fn object_of(thread: u32, index: u32) -> u32 {
    get(get(thread + LINKS) + index * LINK + OBJECT)
}

pub unsafe fn can_take(object: u32, thread: u32) -> bool {
    let state = get(get(object + STATE));
    match get(object + KIND) {
        EVENT => state & SIGNALLED != 0,
        MUTEX => state == 0 || state == thread,
        _ => state >= ONE,
    }
}

/// Takes what can be taken.
unsafe fn take(object: u32, thread: u32) {
    let at = get(object + STATE);
    let state = get(at);
    set(
        at,
        match get(object + KIND) {
            EVENT if state & MANUAL == 0 => state & !SIGNALLED,
            EVENT => state,
            MUTEX => thread,
            _ => state - ONE,
        },
    );
}

/// The first it can take, or `count`.
unsafe fn first_ready(thread: u32, count: u32) -> u32 {
    let mut index = 0;
    while index < count && !can_take(object_of(thread, index), thread) {
        index += 1;
    }
    index
}

unsafe fn all_ready(thread: u32, count: u32) -> bool {
    for index in 0..count {
        if !can_take(object_of(thread, index), thread) {
            return false;
        }
    }
    true
}

/// Queued on the `count` objects its links name, for one of them or for `all`.
#[no_mangle]
pub unsafe extern "C" fn wait_begin(woken: u32, thread: u32, count: u32, all: u32) {
    lock::take(woken);
    join(thread, count, all);
    lock::give(woken);
}

/// The same with the lock held.
pub unsafe fn join(thread: u32, count: u32, all: u32) {
    set(thread + ALL, all);
    set(thread + WAITS, count);
    for index in 0..count {
        let at = get(thread + LINKS) + index * LINK;
        set(at + THREAD, thread);
        link(get(at + OBJECT) + QUEUE, NEAR, at, 0);
    }
}

/// Out of every queue it is in.
#[no_mangle]
pub unsafe extern "C" fn wait_over(woken: u32, thread: u32) {
    lock::take(woken);
    leave(thread);
    lock::give(woken);
}

pub unsafe fn leave(thread: u32) {
    for index in 0..get(thread + WAITS) {
        let at = get(thread + LINKS) + index * LINK;
        unlink(get(at + OBJECT) + QUEUE, NEAR, at);
    }
    set(thread + WAITS, 0);
}

unsafe fn hand(woken: u32, thread: u32, index: u32) {
    let count = get(thread + WAITS);
    leave(thread);
    if get(thread + ALL) != 0 {
        for at in 0..count {
            take(object_of(thread, at), thread);
        }
    } else {
        take(object_of(thread, index), thread);
    }
    set(thread + TAKEN, index);
    if get(thread + SLEEPS) == ASLEEP {
        set(thread + SLEEPS, HANDED);
    }
    link(woken, WOKEN, thread, 0);
}

/// The object to the first who can take it: one waiting for all of a set only with the rest of
/// it, and one suspended not at all. Whether there was one.
unsafe fn release_to(woken: u32, object: u32) -> bool {
    let mut at = get(object + QUEUE);
    while at != 0 {
        let thread = get(at + THREAD);
        if get(get(thread + FLAGS)) & IS_SUSPENDED == 0
            && can_take(object, thread)
            && (get(thread + ALL) == 0 || all_ready(thread, get(thread + WAITS)))
        {
            hand(woken, thread, (at - get(thread + LINKS)) / LINK);
            return true;
        }
        at = get(at + NEAR + 1);
    }
    false
}

/// What can be taken of an object whose state moved, to those who wait for it: how many.
#[no_mangle]
pub unsafe extern "C" fn released(woken: u32, object: u32) -> u32 {
    lock::take(woken);
    let count = release_all(woken, object);
    lock::give(woken);
    count
}

/// The same with the lock held.
pub unsafe fn release_all(woken: u32, object: u32) -> u32 {
    let mut count = 0;
    while release_to(woken, object) {
        count += 1;
    }
    count
}

/// One resumed looks again at what came while it could be handed nothing. Whether it was.
#[no_mangle]
pub unsafe extern "C" fn wait_again(woken: u32, thread: u32) -> u32 {
    lock::take(woken);
    let handed = look_again(woken, thread);
    lock::give(woken);
    handed
}

unsafe fn look_again(woken: u32, thread: u32) -> u32 {
    let count = get(thread + WAITS);
    if count == 0 || get(get(thread + FLAGS)) & IS_SUSPENDED != 0 {
        return 0;
    }
    let index = ready_at(thread, count);
    if index == count {
        return 0;
    }
    hand(woken, thread, index);
    1
}

/// Which of the `count` it waits for it could be handed now, the first for all of them; `count`
/// for none.
pub unsafe fn ready_at(thread: u32, count: u32) -> u32 {
    if get(thread + ALL) == 0 {
        first_ready(thread, count)
    } else if all_ready(thread, count) {
        0
    } else {
        count
    }
}

/// Whether what it has just queued for can be taken after all: another executor may have let go
/// of it since the caller looked. Whoever lets go writes first and looks at the queue then, so of
/// the two one sees the other.
#[no_mangle]
pub unsafe extern "C" fn wait_missed(woken: u32, thread: u32) -> u32 {
    lock::take(woken);
    let count = get(thread + WAITS);
    let missed = ready_at(thread, count) != count;
    lock::give(woken);
    missed as u32
}

/// The next of the woken, off the list; 0 for none.
#[no_mangle]
pub unsafe extern "C" fn woken_next(woken: u32) -> u32 {
    if get(woken) == 0 {
        return 0;
    }
    lock::take(woken);
    let thread = get(woken);
    if thread != 0 {
        unlink(woken, WOKEN, thread);
        if get(thread + SLEEPS) == HANDED {
            set(thread + SLEEPS, RUNG);
        }
    }
    lock::give(woken);
    thread
}

/// The place of an object that goes, unless somebody waits for it: `named`, the word that names
/// it, names nothing from here on. Whether it went.
#[no_mangle]
pub unsafe extern "C" fn place_free(woken: u32, object: u32, named: u32) -> u32 {
    lock::take(woken);
    let free = get(object + QUEUE) == 0;
    if free {
        set(named, 0);
    }
    lock::give(woken);
    free as u32
}
