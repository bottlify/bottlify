//! An executor that puts its own thread to sleep: the thread joins an object's queue from there and
//! goes on where it stands, handed what it waited for or its time over. The process's thread hands
//! it out as to any other, and rings; nobody places the thread anew. Events and semaphores with a
//! word: what a mutex has of its owner lies with the process's thread.

use super::owned::take_held;
use super::posts::{
    self,
    shared, COUNT, EVENTS, EVENT_TAG, FIRST_SPAN, FROM, HANDLED, HANDLES, LOCKED_BY, MUTEX_TAG, PLACES,
    SEMAPHORES,
    SEMAPHORE_TAG, TABLES,
};
use super::waits::{
    join, leave, ready_at, ALL, ASLEEP, ENDED, HANDED, LINK, LINKS, LINKS_INSIDE, OBJECT, PLACED, RUNG,
    SLEEPS, STATE, TAKEN, WOKEN,
};
use super::{get, lock, set, unlink};
use core::sync::atomic::Ordering::SeqCst;

/// Why a wait is the process's to answer, for a report: its thread is not to sleep here, or was
/// ended; it asks and does not wait; it is for a mutex, for something without
/// a word, for what nobody waited for yet, for more than there is room for or one of them twice;
/// what it waits for is there; what is posted changes it. `posts.js` has them by these numbers.
pub const NOT_HERE: u32 = 1;
pub const NO_TIME: u32 = 2;
pub const A_MUTEX: u32 = 3;
pub const NO_WORD: u32 = 4;
pub const NO_PLACE: u32 = 5;
pub const TOO_MANY: u32 = 6;
pub const THERE: u32 = 7;
pub const POSTED: u32 = 8;

/// The object's place and its kind's row and word, by its handle, or why there is none.
unsafe fn named(tables: u32, handle: u32) -> Result<(u32, u32, u32), u32> {
    if handle & 3 != 0 || handle / 4 >= get(tables + HANDLED) {
        return Err(NO_WORD);
    }
    let said = get(get(tables + HANDLES) + handle / 4);
    let index = (said & !3).wrapping_sub(get(tables + FIRST_SPAN + FROM)) / 4;
    let row = match said & 3 {
        EVENT_TAG => EVENTS,
        SEMAPHORE_TAG => SEMAPHORES,
        MUTEX_TAG => return Err(A_MUTEX),
        _ => return Err(NO_WORD),
    };
    if index >= get(tables + FIRST_SPAN + COUNT) {
        return Err(NO_WORD);
    }
    let object = get(get(tables + FIRST_SPAN + PLACES) + index);
    if object == 0 {
        return Err(NO_PLACE);
    }
    Ok((object, get(tables + row), index))
}

/// Its thread, by its row `sleeper`, into the queues of the `count` objects whose handles lie at
/// `handles`, for one of them or for `all`, or for none but its time: 0, and it is to sleep till
/// `sleep_ends`. Else why the process is to answer.
pub unsafe fn falls(
    ring: u32,
    tables: u32,
    sleeper: u32,
    handles: u32,
    count: u32,
    all: bool,
) -> u32 {
    if count > LINKS_INSIDE {
        return TOO_MANY;
    }
    let woken = get(tables + LOCKED_BY);
    lock::take(woken);
    let why = may_fall(ring, tables, sleeper, handles, count, all);
    if why == 0 {
        join(sleeper, count, all as u32);
        set(sleeper + SLEEPS, ASLEEP);
    }
    lock::give(woken);
    why
}

unsafe fn may_fall(
    ring: u32,
    tables: u32,
    sleeper: u32,
    handles: u32,
    count: u32,
    all: bool,
) -> u32 {
    if get(sleeper + SLEEPS) == ENDED {
        return NOT_HERE;
    }
    // Of none there is none to be had.
    if count == 0 {
        return 0;
    }
    let why = names(tables, sleeper, handles, count, all);
    if why != 0 {
        return why;
    }
    // Done with this thread in the queue already, a change of what it waits for that was made
    // before would be given to it, or to another, as it would not have been.
    for index in 0..count {
        let at = get(get(get(sleeper + LINKS) + index * LINK + OBJECT) + STATE);
        if posts::changes(ring, tables, at) {
            return POSTED;
        }
    }
    set(sleeper + ALL, all as u32);
    if ready_at(sleeper, count) != count {
        return THERE;
    }
    // Their words the host's from here on, so that whoever sets one comes to the queue.
    for index in 0..count {
        if let Ok((_, row, at)) = named(tables, get(handles + index)) {
            take_held(row, at);
        }
    }
    if ready_at(sleeper, count) != count { THERE } else { 0 }
}

/// The place of each into the row's links: 0, or why not. One named twice is no set to wait for all
/// of: what Windows answers is the process's to say.
unsafe fn names(tables: u32, sleeper: u32, handles: u32, count: u32, all: bool) -> u32 {
    let links = get(sleeper + LINKS);
    for index in 0..count {
        let object = match named(tables, get(handles + index)) {
            Ok((object, _, _)) => object,
            Err(why) => return why,
        };
        for before in 0..index {
            if all && get(links + before * LINK + OBJECT) == object {
                return TOO_MANY;
            }
        }
        set(links + index * LINK + OBJECT, object);
    }
    0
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
