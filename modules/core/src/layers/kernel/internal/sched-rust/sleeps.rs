//! An executor that puts its own thread to sleep: the thread joins an object's queue from there and
//! goes on where it stands, handed what it waited for or its time over. The process's thread hands
//! it out as to any other, and rings; nobody places the thread anew. Events and semaphores with a
//! word: what a mutex has of its owner lies with the process's thread.

use super::owned::take_held;
use super::posts::shared;
use super::waits::{
    can_take, leave, ASLEEP, HANDED, LINKS, OBJECT, PLACED, RUNG, SLEEPS, WOKEN,
};
use super::{get, lock, set, unlink};
use core::sync::atomic::Ordering::SeqCst;

/// Where things lie (`posts.rs`), and past what it has the rows of the events' and the semaphores'
/// words (`owned.rs`), and how many handles have a word.
const HANDLES: u32 = 0;
const FROM: u32 = 2;
const PLACES: u32 = 3;
const COUNT: u32 = 4;
const EVENTS: u32 = 5;
const SEMAPHORES: u32 = 6;
const HANDLED: u32 = 7;
const EVENT_TAG: u32 = 1;
const SEMAPHORE_TAG: u32 = 3;

/// The object's place and its kind's row and word, by its handle: nothing where it has no word, or
/// nobody waited for it yet and it has no place.
unsafe fn named(tables: u32, handle: u32) -> Option<(u32, u32, u32)> {
    if handle & 3 != 0 || handle / 4 >= get(tables + HANDLED) {
        return None;
    }
    let said = get(get(tables + HANDLES) + handle / 4);
    let index = (said & !3).wrapping_sub(get(tables + FROM)) / 4;
    let row = match said & 3 {
        EVENT_TAG => EVENTS,
        SEMAPHORE_TAG => SEMAPHORES,
        _ => return None,
    };
    if index >= get(tables + COUNT) {
        return None;
    }
    let object = get(get(tables + PLACES) + index);
    if object == 0 {
        return None;
    }
    Some((object, get(tables + row), index))
}

/// Its thread, by its row `sleeper`, into the queue of `handle`'s object: 1, and it is to sleep
/// till `sleep_over`. 0 where the process is to answer: it can be taken, or is none of these.
#[no_mangle]
pub unsafe extern "C" fn sleep_on(woken: u32, tables: u32, sleeper: u32, handle: u32) -> u32 {
    lock::take(woken);
    let mut sleeps = 0;
    if let Some((object, row, index)) = named(tables, handle) {
        // Its word the host's from here on, so that whoever sets it comes to the queue.
        if !can_take(object, sleeper) {
            take_held(row, index);
            if !can_take(object, sleeper) {
                set(get(sleeper + LINKS) + OBJECT, object);
                super::waits::join(sleeper, 1, 0);
                set(sleeper + SLEEPS, ASLEEP);
                sleeps = 1;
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

/// It sleeps no more: 1 where it was handed what it waited for, 0 where it left the queue first.
#[no_mangle]
pub unsafe extern "C" fn sleep_over(woken: u32, sleeper: u32) -> u32 {
    lock::take(woken);
    let state = get(sleeper + SLEEPS);
    match state {
        ASLEEP => leave(sleeper),
        // Awake before the process's thread came to ring it.
        HANDED => unlink(woken, WOKEN, sleeper),
        _ => {}
    }
    set(sleeper + SLEEPS, PLACED);
    lock::give(woken);
    (state == HANDED || state == RUNG) as u32
}
