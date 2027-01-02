//! The run's memory by 32-bit words, and lists whose links are words of what is in them.

use core::ptr::{read, write};

pub fn word(at: u32) -> *mut u32 {
    (at as usize * 4) as *mut u32
}

pub unsafe fn get(at: u32) -> u32 {
    read(word(at))
}

pub unsafe fn set(at: u32, value: u32) {
    write(word(at), value)
}

pub unsafe fn count(at: u32) {
    set(at, get(at).wrapping_add(1))
}

/// Takes what has its links at `links` out of a list with its ends at `ends`.
pub unsafe fn unlink(ends: u32, links: u32, place: u32) {
    let before = get(place + links);
    let after = get(place + links + 1);
    set(if before == 0 { ends } else { before + links + 1 }, after);
    set(if after == 0 { ends + 1 } else { after + links }, before);
}

/// Puts it there before `next`, at the back for 0.
pub unsafe fn link(ends: u32, links: u32, place: u32, next: u32) {
    let last = get(if next == 0 { ends + 1 } else { next + links });
    set(place + links, last);
    set(place + links + 1, next);
    set(if last == 0 { ends } else { last + links + 1 }, place);
    set(if next == 0 { ends + 1 } else { next + links }, place);
}
