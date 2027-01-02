//! An executor that puts its own thread to sleep: the thread joins an object's queue from there and
//! goes on where it stands, handed what it waited for or its time over. The process's thread hands
//! it out as to any other, and rings; nobody places the thread anew. Events and semaphores with a
//! word: what a mutex has of its owner lies with the process's thread.

use super::owned::take_held;
use super::posts::{
    shared, COUNT, EVENTS, EVENT_TAG, FIRST_SPAN, FROM, HANDLED, HANDLES, LOCKED_BY, PLACES, SEMAPHORES,
    SEMAPHORE_TAG, TABLES,
};
use super::waits::{
    can_take, leave, ASLEEP, ENDED, HANDED, LINKS, OBJECT, PLACED, RUNG, SLEEPS, WOKEN,
};
use super::{get, lock, set, unlink};
use core::sync::atomic::Ordering::SeqCst;

/// The object's place and its kind's row and word, by its handle: nothing where it has no word, or
/// nobody waited for it yet and it has no place.
unsafe fn named(tables: u32, handle: u32) -> Option<(u32, u32, u32)> {
    if handle & 3 != 0 || handle / 4 >= get(tables + HANDLED) {
        return None;
    }
    let said = get(get(tables + HANDLES) + handle / 4);
    let index = (said & !3).wrapping_sub(get(tables + FIRST_SPAN + FROM)) / 4;
    let row = match said & 3 {
        EVENT_TAG => EVENTS,
        SEMAPHORE_TAG => SEMAPHORES,
        _ => return None,
    };
    if index >= get(tables + FIRST_SPAN + COUNT) {
        return None;
    }
    let object = get(get(tables + FIRST_SPAN + PLACES) + index);
    if object == 0 {
        return None;
    }
    Some((object, get(tables + row), index))
}

/// Its thread, by its row `sleeper`, into the queue of `handle`'s object, and it is to sleep
/// till `sleep_ends`. Not where the process is to answer: it can be taken, or is none of these.
pub unsafe fn falls(tables: u32, sleeper: u32, handle: u32) -> bool {
    let woken = get(tables + LOCKED_BY);
    lock::take(woken);
    let mut sleeps = false;
    let known = if get(sleeper + SLEEPS) == ENDED { None } else { named(tables, handle) };
    if let Some((object, row, index)) = known {
        // Its word the host's from here on, so that whoever sets it comes to the queue.
        if !can_take(object, sleeper) {
            take_held(row, index);
            if !can_take(object, sleeper) {
                set(get(sleeper + LINKS) + OBJECT, object);
                super::waits::join(sleeper, 1, 0);
                set(sleeper + SLEEPS, ASLEEP);
                sleeps = true;
            }
        }
    }
    lock::give(woken);
    sleeps
}

/// Whether nobody has handed it anything yet.
#[no_mangle]
pub unsafe extern "C" fn sleeps_on(sleeper: u32) -> u32 {
    (shared(sleeper + SLEEPS).load(SeqCst) == ASLEEP) as u32
}

/// It sleeps no more, and is `then`: whether it was handed what it waited for, or left the queue
/// first.
unsafe fn over(woken: u32, sleeper: u32, then: u32) -> bool {
    lock::take(woken);
    let state = get(sleeper + SLEEPS);
    match state {
        ASLEEP => leave(sleeper),
        // Awake before the process's thread came to ring it.
        HANDED => unlink(woken, WOKEN, sleeper),
        _ => {}
    }
    if state != ENDED {
        set(sleeper + SLEEPS, then);
    }
    lock::give(woken);
    state == HANDED || state == RUNG
}
#[no_mangle]
pub unsafe extern "C" fn sleep_over(woken: u32, sleeper: u32) -> u32 {
    over(woken, sleeper, PLACED) as u32
}

/// Its thread is ended by another: out of the queue now, as the next signal is for somebody alive,
/// and into none again. Its executor finds out when it looks.
#[no_mangle]
pub unsafe extern "C" fn sleeper_ended(woken: u32, sleeper: u32) {
    over(woken, sleeper, ENDED);
}

/// The same for its executor, which knows the ring.
#[no_mangle]
pub unsafe extern "C" fn sleep_ends(ring: u32, sleeper: u32) -> u32 {
    sleep_over(get(get(ring + TABLES) + LOCKED_BY), sleeper)
}
