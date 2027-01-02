//! The calls an executor answers by itself (`roadmap/calls-in-rust.md`): the table of them, a row a
//! trap, which the process's thread writes as it binds the export, and what each does. Called by
//! any executor, and touching only words any thread may: an object's own, by its HOST bit and an
//! exchange, and the ring of what is left for the process to do (`posts.rs`).
//!
//! Three wake somebody, whom the process's thread finds and sets going. Their
//! answer is known before that, so the caller goes on.

use super::posts::{self, shared};
use super::{get, set, sleeps, ID};
use core::sync::atomic::Ordering::SeqCst;

/// Of `answers`: the process is to be asked and nothing was touched; the answer is in the call.
const ASKED: i32 = 0;
const ANSWERED: i32 = 1;
/// Its thread is in the queue of what it waits for, and its executor is to sleep (`sleeps.rs`).
const ASLEEP: i32 = 2;
/// The same of a Sleep, in no queue. Asked of a wait instead, the answer says why.
const RESTS: i32 = 3;

/// A row: its trap and one, 0 where there is none; what it does; how often it was answered here.
/// How many arguments it has is the caller's to read.
const KEY: u32 = 0;
const WHAT: u32 = 1;
const DONE: u32 = 3;
pub const ROW: u32 = 4;
pub const ROWS: u32 = 12;

/// A call: the place of the thread that makes it, its trap, the answer, and the arguments, the
/// last two in two words each whatever the program's width.
const THREAD: u32 = 0;
const TRAP: u32 = 1;
const ANSWER: u32 = 2;
const ARGUMENTS: u32 = 4;
/// Past them, the row by which its thread may sleep where it is, 0 for none; and the handles of a
/// set, which lie in the program's memory and are read by the executor.
const SLEEPER: u32 = 14;
const SET: u32 = 15;

/// Handles with a word of their own; the word past them says something is posted.
const HANDLE_WORDS: u32 = 0x4000;
const EVENT_HOST: u32 = 0x80;
const SEMAPHORE_HOST: u32 = 1;
const MUTEX_HOST: u32 = 0x80;
/// A mutex's owner is from here up, and how often it took it in these bits.
const OWNER_SHIFT: u32 = 8;
const RECURSION: u32 = 0x7f;

unsafe fn argument(call: u32, index: u32) -> u32 {
    get(call + ARGUMENTS + index * 2)
}

/// The place of the word of the object a handle names, of the kind `tag` and among the words at
/// `span` of the tables; 0 for none.
unsafe fn object_of(tables: u32, handle: u32, tag: u32, span: u32) -> u32 {
    if handle / 4 >= HANDLE_WORDS {
        return 0;
    }
    let said = get(get(tables + posts::HANDLES) + handle / 4);
    let index = (said & !3).wrapping_sub(get(tables + span + posts::FROM)) / 4;
    if said & 3 != tag || index >= get(tables + span + posts::COUNT) {
        return 0;
    }
    get(tables + span + posts::WORDS) + index
}

/// Says that what any object the host keeps is may be out of date, before the call is over: the
/// next to ask, told of it past the host, asks the host. Any: who waits for a mutex and an event
/// together takes the event once the mutex is given up.
unsafe fn flag(tables: u32) {
    shared(get(tables + posts::HANDLES) + HANDLE_WORDS).store(1, SeqCst);
}

/// SetEvent of one somebody waits for.
unsafe fn event_set(ring: u32, tables: u32, call: u32) -> bool {
    let handle = argument(call, 0);
    let Some(turn) = posts::claim(ring) else { return false };
    let at = object_of(tables, handle, posts::EVENT_TAG, posts::FIRST_SPAN);
    let taken = at != 0 && shared(at).load(SeqCst) & EVENT_HOST != 0;
    if taken {
        flag(tables);
    }
    posts::publish(ring, turn, if taken { posts::EVENT } else { posts::NOTHING }, handle, 0);
    taken
}

/// ReleaseSemaphore of one somebody waits for that has the room, its count before not asked for.
unsafe fn semaphore_released(ring: u32, tables: u32, call: u32) -> bool {
    let (handle, amount) = (argument(call, 0), argument(call, 1));
    let previous = argument(call, 2) | get(call + ARGUMENTS + 5);
    if previous != 0 || amount == 0 || amount >= 0x10000 {
        return false;
    }
    let Some(turn) = posts::claim(ring) else { return false };
    let at = object_of(tables, handle, posts::SEMAPHORE_TAG, posts::FIRST_SPAN);
    let mut taken = false;
    if at != 0 {
        // Added first and the count read after: the process adds to the count before it takes
        // from this, so what is posted is never missed by both.
        let posted = shared(ring + posts::OUT).fetch_add(amount, SeqCst) + amount;
        let state = shared(at).load(SeqCst);
        taken = state & SEMAPHORE_HOST != 0 && state / 2 + posted <= get(at + 1);
        if taken {
            flag(tables);
        } else {
            shared(ring + posts::OUT).fetch_sub(amount, SeqCst);
        }
    }
    let kind = if taken { posts::SEMAPHORE } else { posts::NOTHING };
    posts::publish(ring, turn, kind, handle, amount);
    taken
}

/// ReleaseMutex of the caller's own. Nobody else changes the word of a mutex that has an owner, so
/// it is given up here, and who waits for it is the process's to find. Told by its word and not by
/// its handle: closed meanwhile, the mutex may live on by another.
unsafe fn mutex_released(ring: u32, tables: u32, call: u32) -> bool {
    let at = object_of(tables, argument(call, 0), posts::MUTEX_TAG, posts::MUTEX_SPAN);
    if at == 0 {
        return false;
    }
    let state = shared(at).load(SeqCst);
    let takes = state & RECURSION;
    if state & MUTEX_HOST == 0
        || state >> OWNER_SHIFT != get(get(call + THREAD) + ID)
        || takes == 0
    {
        return false;
    }
    if takes > 1 {
        return shared(at).compare_exchange(state, state - 1, SeqCst, SeqCst).is_ok();
    }
    let Some(turn) = posts::claim(ring) else { return false };
    let taken = shared(at).compare_exchange(state, MUTEX_HOST, SeqCst, SeqCst).is_ok();
    if taken {
        flag(tables);
    }
    let index = at - get(tables + posts::MUTEX_SPAN + posts::WORDS);
    posts::publish(ring, turn, if taken { posts::MUTEX } else { posts::NOTHING }, 0, index);
    taken
}

/// WaitForSingleObject, and WaitForMultipleObjects of a few, of what cannot be had now, and Sleep:
/// 0 where its thread is to sleep here, or why it is not (`sleeps.rs`).
unsafe fn falls_asleep(ring: u32, tables: u32, call: u32, what: u32) -> u32 {
    let sleeper = get(call + SLEEPER);
    let (handles, count, all, ms) = match what {
        posts::WAIT_SET => {
            (call + SET, argument(call, 0), argument(call, 2) != 0, argument(call, 3))
        }
        posts::WAIT => (call + ARGUMENTS, 1, false, argument(call, 1)),
        _ => (call, 0, false, argument(call, 0)),
    };
    if sleeper == 0 {
        sleeps::NOT_HERE
    } else if ms == 0 {
        sleeps::NO_TIME
    } else if what != posts::SLEEP && count == 0 {
        sleeps::TOO_MANY
    } else {
        sleeps::falls(ring, tables, sleeper, handles, count, all)
    }
}

/// The call at `call`, by the table beside `ring`.
#[no_mangle]
pub unsafe extern "C" fn answers(ring: u32, call: u32) -> i32 {
    let (key, tables) = (get(call + TRAP) + 1, get(ring + posts::TABLES));
    for index in 0..ROWS {
        let row = ring + posts::CALLS + index * ROW;
        if shared(row + KEY).load(SeqCst) != key {
            continue;
        }
        let what = get(row + WHAT);
        if what >= posts::WAIT {
            let why = falls_asleep(ring, tables, call, what);
            set(call + ANSWER, why);
            return match (why, what) {
                (0, posts::SLEEP) => RESTS,
                (0, _) => ASLEEP,
                _ => ASKED,
            };
        }
        let answered = match what {
            posts::EVENT => event_set(ring, tables, call),
            posts::SEMAPHORE => semaphore_released(ring, tables, call),
            posts::MUTEX => mutex_released(ring, tables, call),
            _ => false,
        };
        if !answered {
            return ASKED;
        }
        shared(row + DONE).fetch_add(1, SeqCst);
        set(call + ANSWER, 1);
        set(call + ANSWER + 1, 0);
        return ANSWERED;
    }
    ASKED
}
