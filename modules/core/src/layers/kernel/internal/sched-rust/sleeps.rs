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
    join, leave, ready_at, ALL, ASLEEP, ENDED, HANDED, LINK, LINKS, LINKS_INSIDE, OBJECT, PLACED, RUNG,
    SLEEPS, TAKEN, WOKEN,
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

/// Its thread, by its row `sleeper`, into the queues of the `count` objects whose handles lie at
/// `handles`, for one of them or for `all`, and it is to sleep till `sleep_ends`. Not where the
/// process is to answer: there is something to take, or one of them is none of these.
pub unsafe fn falls(tables: u32, sleeper: u32, handles: u32, count: u32, all: bool) -> bool {
    if count == 0 || count > LINKS_INSIDE {
        return false;
    }
    let woken = get(tables + LOCKED_BY);
    lock::take(woken);
    let sleeps = get(sleeper + SLEEPS) != ENDED
        && are_named(tables, sleeper, handles, count, all)
        && {
            set(sleeper + ALL, all as u32);
            ready_at(sleeper, count) == count
        }
        && {
            // Their words the host's from here on, so that whoever sets one comes to the queue.
            for index in 0..count {
                if let Some((_, row, at)) = named(tables, get(handles + index)) {
                    take_held(row, at);
                }
            }
            ready_at(sleeper, count) == count
        };
    if sleeps {
        join(sleeper, count, all as u32);
        set(sleeper + SLEEPS, ASLEEP);
    }
    lock::give(woken);
    sleeps
}

/// The place of each in the row's links. One named twice is no set to wait for all of: what
/// Windows answers is the process's to say.
unsafe fn are_named(tables: u32, sleeper: u32, handles: u32, count: u32, all: bool) -> bool {
    let links = get(sleeper + LINKS);
    for index in 0..count {
        let Some((object, _, _)) = named(tables, get(handles + index)) else { return false };
        for before in 0..index {
            if all && get(links + before * LINK + OBJECT) == object {
                return false;
            }
        }
        set(links + index * LINK + OBJECT, object);
    }
    true
}

/// Whether nobody has handed it anything yet.
#[no_mangle]
pub unsafe extern "C" fn sleeps_on(sleeper: u32) -> u32 {
    (shared(sleeper + SLEEPS).load(SeqCst) == ASLEEP) as u32
}

/// It sleeps no more, and is `then`: one more than which of the set it was handed, the first for all
/// of them, or 0 where it left the queues first.
unsafe fn over(woken: u32, sleeper: u32, then: u32) -> u32 {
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
    let which = if get(sleeper + ALL) == 0 { get(sleeper + TAKEN) } else { 0 };
    lock::give(woken);
    if state == HANDED || state == RUNG { which + 1 } else { 0 }
}
#[no_mangle]
pub unsafe extern "C" fn sleep_over(woken: u32, sleeper: u32) -> u32 {
    over(woken, sleeper, PLACED)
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
