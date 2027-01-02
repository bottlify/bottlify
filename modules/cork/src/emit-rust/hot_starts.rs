//! hot_starts - whether a start the interpreter counted hot is to be translated: hot once more in a
//! slice after the one it became hot in, or so often in that one that it is a loop at work. A
//! loader's short loops are over by the time a translator could answer, and what was made of them
//! was never entered. And the less room the engine has left for machine code, the hotter: what it
//! has none for it interprets for good, slower than this interpreter runs the program's own code.

use crate::run_machine::{machine, Place};

/// A start hot so many times in one slice does not wait for the next.
const AT_WORK: u8 = 64;
/// How often one was hot that waited and is a candidate: told of again as it runs, it passes.
const PASSED: u8 = 255;
/// A threshold below it asks for code at once: no start waits.
const LEAST: u32 = 64;
/// Begun again, a count still says that its start ran: a region is formed of code that did.
const MET: u8 = 1;
/// Starts that wait, each in one of the places its address has. All a frame comes to once are hot
/// in one frame and wait for the next time together, tens of thousands in a large game: those that
/// find no place are hot for the first time again, and have one once the others passed.
const PLACES: usize = 1 << 14;
/// The places a start looks at, one after another.
const LOOKS: usize = 4;
/// The first of a slice's hot starts so many begin the next one ahead, each by so many jumps of the
/// one after it: of a loop's starts the first hot is where a region holds all of it, and a slice
/// begins in the middle of a turn.
const AHEAD: u32 = 16;
const LEAD: u32 = 2;
/// The hundredths of the room that are to be free for code to be made as if there were no bound.
/// Half of it was, and a program was played for minutes on what it ran too seldom, a fifth unused.
const ENOUGH: u64 = 16;
/// The most `wanted` is, which `times` still counts.
const WANTED_MOST: u32 = 240;

/// In the host's area (`HOT_STARTS_BYTES` of interp-wasm.js), zero at first.
#[repr(C)]
struct Waiting {
    /// By place, the start that waits, the slice it became hot in, and how often it was hot: 0
    /// where none waits.
    starts: [u32; PLACES],
    slices: [u32; PLACES],
    /// The places taken in the slice under way, the first hot first.
    fresh: [u16; PLACES],
    times: [u8; PLACES],
}

struct Hot {
    waiting: *mut Waiting,
    taken: u32,
    slice: u32,
    /// What became hot in an earlier slice than this waits no more.
    since: u32,
    /// How often a start is to be hot before it is a candidate.
    wanted: u32,
    /// A start loses its place to none (`warmCode`). Else each has the one place of the first 4,096,
    /// and one that takes another's sends it back to be hot for the first time.
    warm: bool,
}

static mut HOT: Hot =
    Hot { waiting: core::ptr::null_mut(), taken: 0, slice: 1, since: 0, wanted: 1,
        warm: false };

/// Where a start waits, or is to: its own of the places it looks at, else the first where none
/// waits any more; none where each has one that does, which passes first. Two of a frame took a
/// place from each other at every turn, and neither was ever translated.
unsafe fn place_of(at: u32, of: &Waiting, hot: &Hot) -> Option<usize> {
    let hash = at.wrapping_mul(0x9e37_79b1);
    if !hot.warm {
        return Some((hash >> 20) as usize);
    }
    let first = (hash >> 18) as usize;
    let mut free = None;
    for near in 0..LOOKS {
        let k = (first + near) & (PLACES - 1);
        if of.times[k] > 0 && of.starts[k] == at {
            return Some(k);
        }
        if free.is_none() && (of.times[k] == 0 || of.times[k] == PASSED || of.slices[k] < hot.since) {
            free = Some(k);
        }
    }
    free
}

unsafe fn count_of(at: u32) -> *mut u8 {
    let m = machine();
    m.hot_counts.add((at >> 2 & m.hot_mask) as usize)
}

/// Whether a start told hot is a candidate now; else it is counted again from the first.
#[inline(never)]
pub unsafe fn still(at: u32) -> bool {
    if machine().hot_threshold < LEAST {
        return true;
    }
    let hot = &mut *core::ptr::addr_of_mut!(HOT);
    let of = &mut *hot.waiting;
    let Some(k) = place_of(at, of, hot) else {
        *count_of(at) = MET;
        return false;
    };
    let waits = of.times[k] > 0 && of.starts[k] == at && of.slices[k] >= hot.since;
    if waits && of.times[k] as u32 >= hot.wanted
        && (of.slices[k] < hot.slice || of.times[k] >= AT_WORK - 1) {
        of.times[k] = PASSED;
        return true;
    }
    if !waits {
        if (hot.taken as usize) < PLACES {
            of.fresh[hot.taken as usize] = k as u16;
            hot.taken += 1;
        }
        of.starts[k] = at;
        of.slices[k] = hot.slice;
        of.times[k] = 0;
    }
    of.times[k] += 1;
    *count_of(at) = MET;
    false
}

/// How often the counts were halved.
pub static mut HALVED: u32 = 0;

/// Of a start the interpreter runs from: 0, cold; 1, hot once, it waits for another slice; 2, it
/// was asked for; 3, hot, and the engine's room for code wants it hotter; 4, hot once before the
/// counts were halved, which forgot it.
pub unsafe fn class_of(at: u32) -> u32 {
    let m = machine();
    if m.hot_threshold < LEAST {
        return if *count_of(at) as u32 >= m.hot_threshold { 2 } else { 0 };
    }
    let hot = &*core::ptr::addr_of!(HOT);
    let of = &*hot.waiting;
    let Some(k) = place_of(at, of, hot) else {
        return 0;
    };
    if of.times[k] == 0 || of.starts[k] != at {
        0
    } else if of.times[k] == PASSED {
        2
    } else if of.slices[k] < hot.since {
        4
    } else if (of.times[k] as u32) < hot.wanted {
        3
    } else {
        1
    }
}

#[no_mangle]
pub unsafe extern "C" fn configureHot(at: Place, warm: u32) {
    HOT = Hot { waiting: at as *mut Waiting, taken: 0, slice: 1, since: 0, wanted: 1,
        warm: warm != 0 };
}

/// `still`, for a start the host counted.
#[no_mangle]
pub unsafe extern "C" fn stillHot(at: u32) -> u32 {
    still(at) as u32
}

/// A start told hot that has an entry at this x87 top: counted on to the most a byte holds, it
/// would not be told of at the top a program comes to it with next.
#[no_mangle]
pub unsafe extern "C" fn hotEntered(at: u32) {
    *count_of(at) = MET;
}

/// Another slice begins, the starts of the last counted in it from the first.
#[no_mangle]
pub unsafe extern "C" fn hotSlice() {
    let hot = &mut *core::ptr::addr_of_mut!(HOT);
    let of = &*hot.waiting;
    for i in 0..hot.taken {
        let k = of.fresh[i as usize] as usize;
        if of.times[k] != PASSED {
            *count_of(of.starts[k]) = MET + (LEAD * AHEAD.saturating_sub(i)) as u8;
        }
    }
    hot.taken = 0;
    hot.slice += 1;
}

/// The counts were halved: what became hot before is told of as anew.
#[no_mangle]
pub unsafe extern "C" fn hotForget() {
    HALVED += 1;
    let hot = &mut *core::ptr::addr_of_mut!(HOT);
    hot.slice += 1;
    hot.since = hot.slice;
    hot.taken = 0;
}

/// How many times as hot as usual code is to be before it is translated, by how much of the
/// engine's room for it is used, both in KiB of wasm (`codeRoom`; 0: no bound): 1 while `ENOUGH` of
/// it is free, 4 at half of that, 29 at three hundredths.
#[no_mangle]
pub unsafe extern "C" fn hotRoom(used: u32, room: u32) -> u32 {
    let hot = &mut *core::ptr::addr_of_mut!(HOT);
    hot.wanted = wanted(used, room);
    hot.wanted
}

fn wanted(used: u32, room: u32) -> u32 {
    let (used, room) = (used as u64, room as u64);
    let enough = room * ENOUGH;
    let free = 100 * room.saturating_sub(used);
    if room == 0 || free >= enough {
        return 1;
    }
    if free == 0 {
        return WANTED_MOST;
    }
    (enough * enough).div_ceil(free * free).min(WANTED_MOST as u64) as u32
}

/// How many starts would be candidates now were they not to be hotter for want of room.
#[no_mangle]
pub unsafe extern "C" fn hotHeldBack() -> u32 {
    let hot = &*core::ptr::addr_of!(HOT);
    let of = &*hot.waiting;
    (0..PLACES).filter(|&k| of.times[k] > 1 && of.times[k] != PASSED
        && of.slices[k] >= hot.since && of.slices[k] < hot.slice).count() as u32
}
