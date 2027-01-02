//! The lock on who waits for what: the queues, the rows of those in them and whose an object's
//! word is. The process's own thread changes them, and an executor that puts its thread to sleep
//! by itself. One word, held for a change of a few dozen instructions, and never over a wait, a
//! bell or a call up.

use super::posts::shared;
use core::sync::atomic::Ordering::SeqCst;

/// The word, past the ends of the list of the woken, and how often it was taken from one that
/// held it past any change: an executor whose worker went, in the midst of one.
const LOCK: u32 = 8;
const BROKEN: u32 = 9;
/// Looks at a lock that is held before it is taken all the same: some seconds.
const LOOKS: u32 = 1 << 30;

/// `of`: the list of the woken, which every caller is told of.
pub unsafe fn take(of: u32) {
    let word = shared(of + LOCK);
    let mut looks = 0;
    while word.compare_exchange(0, 1, SeqCst, SeqCst).is_err() {
        core::hint::spin_loop();
        looks += 1;
        if looks == LOOKS {
            super::count(of + BROKEN);
            return;
        }
    }
}

pub unsafe fn give(of: u32) {
    shared(of + LOCK).store(0, SeqCst);
}
