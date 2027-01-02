//! run_slice - the rounds of a slice: the region at the guest's address entered, or the code there
//! interpreted until it comes to one, over and over, for as long as nothing asks for the host. What
//! does is left to it as it is found, before the round or after its region, and it makes that one
//! round by itself (`roundHere` of core's `cork-host.js`, the reference of these).

use crate::entries::Entries;
use crate::flag_record;
use crate::run_machine::*;
use crate::run_step::{self, ENTERED_AT};
use crate::run_turn;
use crate::section;
use core::ptr::{null, null_mut, read_volatile};
use core::sync::atomic::{AtomicU32, Ordering};

/// Why the rounds stopped (`Round` of `interp-wasm.js`). The budget is spent.
const SPENT: u32 = 0;
/// A region left, `entry`'s, for what the host answers: `answer`, and the turn's own words.
const LEFT: u32 = 1;
/// The interpreter stopped for what the host answers: `answer`, and its own words.
const STOPPED: u32 = 2;
/// The host is to make the next round: what it looks at stands otherwise than for most.
const HOST: u32 = 3;
/// So much was interpreted that it is to look at the clock, or to form what waits.
const LOOK: u32 = 4;
/// A region left as its budget was spent.
const ENDED: u32 = 5;

/// How a region left (`Exit` of `emit/module.js`), below the vector and the region's mark: bare
/// where nothing is translated at its target.
const BARE: u32 = 0;
const OUT_OF_BUDGET: u32 = 1;
const INTERPRETED: u32 = 6;
const MARK_SHIFT: u32 = 16;
/// No guest stack begins below it.
const ANY_PLACE: u32 = u32::MAX;

/// What the two tell each other (`Rounds` of `interp-wasm.js`, in this order), all read as the
/// rounds begin and written as they end: a region's trap may begin others meanwhile.
#[repr(C)]
pub struct Words {
    /// The entry map, 0 before it has an entry.
    map: u32,
    /// Of the slice's budget, what is left, and of this call, what ran, what of it was
    /// interpreted, and the work charged past it.
    left: i32,
    ran: u32,
    interpreted: u32,
    units: u32,
    /// The guest's address is a jump's target.
    jumped: u32,
    /// The host looked already whether another x87 top has an entry there.
    looked: u32,
    /// Whether esp is to lie on its thread's stack.
    stacks: u32,
    /// The host is told of the next region's leaving, however it leaves.
    told: u32,
    /// How much may be interpreted before it looks.
    until: u32,
    /// The host ran: set by it, whatever it did.
    hosted: u32,
    entry: i32,
    answer: u32,
    /// Regions that went on in the interpreter and came to another.
    went_on: u32,
    /// The work word as it was last read.
    work: u32,
    /// The mark of the region last left.
    mark: u32,
    /// Where the last region was entered or the last stretch interpreted from, and what that ran.
    at: u32,
    last: u32,
    /// Interpreted stretches it is to look after, and how many were left of them.
    stretches: u32,
    /// Something waits to be translated, and how much is to be interpreted before the host forms
    /// it: none or less where it is due.
    noted: u32,
    due: i32,
    /// The rows of the exits by target and of what was met (`exitTargets` and `met` of
    /// `queue.js`), two pages each, 0 where they do not lie here; and the count of misses at
    /// which the host is asked.
    targets: [u32; 2],
    met: [u32; 2],
    misses: u32,
    /// The ways regions left that were answered here, all told, wrapping.
    bare: u32,
    spent: u32,
    /// Another executor's ask was put off by the host: not asked again before the next region.
    put_off: u32,
    /// Regions that went on in the interpreter, all told, wrapping.
    went: u32,
}

struct Places {
    words: *mut Words,
    record: *mut u32,
    /// Where a store into code said how far it reached, 0 for none since it was answered.
    stale: *const u32,
    stale_high: *const u32,
    /// Another executor's word for this one, null where none has one.
    interrupt: *const AtomicU32,
    stack_low: *const u32,
    stack_high: *const u32,
    runs_from: u32,
    slices: *mut Slices,
    ends: *mut End,
    clock: *const f64,
    block: usize,
    block_bytes: u32,
}

static mut PLACES: Places = Places { words: null_mut(), record: null_mut(), stale: null_mut(),
    stale_high: null_mut(), interrupt: null_mut(), stack_low: null_mut(), stack_high: null_mut(),
    runs_from: 0, slices: null_mut(), ends: null_mut(), clock: null(), block: 0,
    block_bytes: 0 };

/// Where they lie; 0 for what there is none of.
#[no_mangle]
pub unsafe extern "C" fn configureRounds(words: usize, record: usize, stale: usize,
    stale_high: usize, interrupt: usize, stack_low: usize, stack_high: usize, runs_from: u32) {
    PLACES = Places { words: words as _, record: record as _, stale: stale as _,
        stale_high: stale_high as _, interrupt: interrupt as _, stack_low: stack_low as _,
        stack_high: stack_high as _, runs_from, slices: null_mut(), ends: null_mut(),
        clock: null(), block: 0, block_bytes: 0 };
}

/// Whether the guest's stack pointer lies on the stack its thread is known to have.
unsafe fn on_stack(m: &Machine, places: &Places) -> bool {
    let high = if places.stack_high.is_null() { 0 } else { *places.stack_high };
    let low = if places.stack_low.is_null() { ANY_PLACE } else { *places.stack_low };
    let at = m.reg(4);
    high != 0 && at >= low as W && at <= high as W
}

/// A row of `met-rows.js`: the address, its top and one, its count, and of an exit's target the
/// tops it was met at.
const EIP: u32 = 0;
const TOP: u32 = 1;
const COUNT: u32 = 2;
const TOPS: u32 = 4;
const ROW_WORDS: u32 = 8;
const GROUP: u32 = 8;
/// 32 less the bits of a group's number, of 4,096 rows.
const GROUP_SHIFT: u32 = 23;
const PAGE_SHIFT: u32 = 14;
/// Of so many exits the first has the host look at the clock.
const CLOCKED: u32 = 1024;

/// A key's row among the eight of its group, null where it has none.
unsafe fn row_of(pages: &[u32; 2], eip: u32, top: u32) -> *mut u32 {
    let group = (eip ^ top << 28).wrapping_mul(0x9e37_79b1) >> GROUP_SHIFT;
    let first = group * GROUP * ROW_WORDS;
    let page = pages[(first >> PAGE_SHIFT) as usize];
    if page == 0 {
        return null_mut();
    }
    let rows = (page as usize as *mut u32).add((first & (1 << PAGE_SHIFT) - 1) as usize);
    for k in 0..GROUP {
        let row = rows.add((k * ROW_WORDS) as usize);
        if *row.add(EIP as usize) == eip && *row.add(TOP as usize) == top + 1 {
            return row;
        }
    }
    null_mut()
}

/// Counts a region's leaving for an address nothing is translated at (`missAt` of `runtime.js`):
/// false, and nothing counted, where it is new or so frequent that the host has more to do.
unsafe fn missed(words: &Words, eip: u32, top: u32) -> bool {
    let target = row_of(&words.targets, eip, 0);
    let met = row_of(&words.met, eip, top);
    if target.is_null() || met.is_null() {
        return false;
    }
    let (count, seen) = (target.add(COUNT as usize), met.add(COUNT as usize));
    if (*count + 1) & (CLOCKED - 1) == 1 || *seen + 1 >= words.misses {
        return false;
    }
    *count += 1;
    *seen += 1;
    *target.add(TOPS as usize) |= 1 << top;
    true
}

#[no_mangle]
pub unsafe extern "C" fn rounds() -> u32 {
    let m = machine();
    let places = &*core::ptr::addr_of!(PLACES);
    let words = &mut *places.words;
    let map = words.map as *mut Entries;
    let (stacks, told, until) = (words.stacks != 0, words.told != 0, words.until);
    let (noted, due) = (words.noted != 0, words.due);
    let tier = m.starts.add(ENTERED_AT);
    let tier_before = *tier;
    let mut left = words.left;
    let mut jumped = words.jumped != 0;
    let mut looked = words.looked != 0;
    let mut put_off = words.put_off != 0;
    let mut work = words.work;
    let (mut ran, mut interpreted, mut units, mut went_on) = (0u32, 0u32, 0u32, 0u32);
    let (mut entry, mut answer, mut mark, mut stretches) = (-1, 0, words.mark, words.stretches);
    let (mut from, mut last) = (0, 0);
    words.hosted = 0;
    let why = loop {
        // What ran as part of an instruction, a long copy, is of the budget too.
        let more = (*m.work).wrapping_sub(work);
        work = work.wrapping_add(more);
        units = units.wrapping_add(more);
        left = left.wrapping_sub(more as i32);
        if left <= 0 {
            break SPENT;
        }
        let at = *m.eip;
        // Each of these and below, by its place in `HOST_ROUNDS` of `interp-wasm.js`.
        answer = if !put_off && !places.interrupt.is_null()
            && (*places.interrupt).load(Ordering::SeqCst) != 0 { 1 }
            else if *m.eflags & TF != 0 { 2 }
            else if stacks && !on_stack(m, places) { 3 }
            else if WIDE && (at as u64).wrapping_sub(m.code_base) >> 32 != 0 { 4 }
            else { 0 };
        if answer != 0 {
            break HOST;
        }
        put_off = false;
        let at = at as u32;
        let top = *m.float.top as u32 & 7;
        entry = if map.is_null() { -1 } else { (*map).entry_of(at, top) };
        if entry >= 0 {
            if (*map).table_of(entry) == u32::MAX {
                answer = 5;
                break HOST;
            }
            jumped = false;
            from = at;
            let (label, index) = (*map).enter(entry);
            let code = run_turn::turn(label, left as u32, index);
            last = run_turn::retired();
            left = left.wrapping_sub(last as i32);
            ran = ran.wrapping_add(last);
            mark = code >> MARK_SHIFT;
            answer = code & (1 << MARK_SHIFT) - 1;
            let words = &mut *read_volatile(&places.words);
            let on = answer == INTERPRETED | BUDGET << 8 || answer == INTERPRETED | TRANSLATED << 8
                || answer == INTERPRETED | HOT << 8 && m.exit_value == 0;
            // A store into code has an exit of its own, but for a repeated string's that ran out of
            // its budget on a later page.
            if told || read_volatile(&words.hosted) != 0
                || *places.stale | *places.stale_high != 0 {
                break LEFT;
            }
            if answer == OUT_OF_BUDGET {
                words.spent = words.spent.wrapping_add(1);
                if left > 0 && !places.interrupt.is_null()
                    && (*places.interrupt).load(Ordering::SeqCst) != 0 {
                    // Left at a back edge for the word, not the budget.
                    continue;
                }
                break ENDED;
            }
            if answer == BARE {
                let to = *m.eip as u32;
                let top = *m.float.top as u32 & 7;
                // A call the spent budget kept from being made leaves at its target: the slice's
                // end, and no target with nothing translated.
                if left <= 0 && last > 0 && (*map).entry_of(to, top) >= 0 {
                    words.spent = words.spent.wrapping_add(1);
                    break ENDED;
                }
                // One that ran nothing is the host's to tell.
                if last == 0 && to == at || left <= 0 || !missed(words, to, top) {
                    break LEFT;
                }
                words.bare = words.bare.wrapping_add(1);
                jumped = true;
                continue;
            }
            if !on {
                break LEFT;
            }
            went_on += 1;
            if noted && read_volatile(tier).wrapping_sub(tier_before).wrapping_add(interpreted)
                as i32 >= due {
                break LOOK;
            }
            continue;
        }
        if !looked && !map.is_null() && (*map).elsewhere(at) || at < places.runs_from {
            answer = if at < places.runs_from { 7 } else { 6 };
            break HOST;
        }
        looked = false;
        from = at;
        last = 0;
        let mut most = (left as u32).min(until - if noted { 0 } else { interpreted });
        let was_jump = jumped;
        if jumped {
            jumped = false;
            if run_step::hot(m, at) && m.exit_value != 0 {
                answer = HOT;
                break STOPPED;
            }
        }
        let so_far = |interpreted: u32|
            (*tier).wrapping_sub(tier_before).wrapping_add(interpreted) as i32;
        if was_jump && noted && so_far(interpreted) >= due {
            // The jump's own instruction, and the host forms what waits.
            most = 1;
        }
        flag_record::fold(places.record, m.eflags);
        let why = run_step::run(most);
        last = m.retired;
        *m.counter = (*m.counter).wrapping_add(last);
        left = left.wrapping_sub(last as i32);
        ran = ran.wrapping_add(last);
        interpreted += last;
        stretches -= 1;
        if why != BUDGET && why != TRANSLATED && !(why == HOT && m.exit_value == 0) {
            answer = why;
            break STOPPED;
        }
        if last == 0 && *m.eip as u32 == at {
            answer = 8;
            break HOST;
        }
        if stretches == 0 || if noted { so_far(interpreted) >= due } else { interpreted >= until } {
            break LOOK;
        }
    };
    let words = &mut *places.words;
    words.left = left;
    words.ran = ran;
    words.interpreted = interpreted;
    words.units = units;
    words.jumped = jumped as u32;
    words.put_off = put_off as u32;
    words.entry = entry;
    words.answer = answer;
    words.went_on = went_on;
    words.went = words.went.wrapping_add(went_on);
    words.work = work;
    words.mark = mark;
    words.at = from;
    words.last = last;
    words.stretches = stretches;
    let so_far = (*tier).wrapping_sub(tier_before).wrapping_add(interpreted);
    words.due = due.wrapping_sub(so_far as i32);
    why
}

/// What a caller of Rust's own and the host tell each other of slices (`Slices` of
/// `interp-wasm.js`, in this order).
#[repr(C)]
pub struct Slices {
    /// Why the next slice is the host's from its begin (`Hosts`), a bit each: the host's word.
    hosts: u32,
    /// Slices begun here, wrapping: the host begins one for itself at the first it does in it.
    begun: u32,
    /// What stopped the rounds of a slice the host is to go on with, and one; 0 for none.
    pending: u32,
    /// The memory's pages as the host last saw them.
    pages: u32,
    /// Instructions, interpreted ones unless `by_ran`, till the counts of hot starts are to be halved.
    cool: i32,
    /// What ran and what was interpreted in whole slices here since the host read it.
    ran: u32,
    interpreted: u32,
    /// Stretches interpreted in one slice before the clock is looked at.
    stretches: u32,
    /// Words that others write, and what the host last read in each: one that changed is the
    /// host's to follow before code runs.
    watched: [Watched; 5],
    /// The host ran in a slice, whatever it did: what it keeps itself is looked at before another.
    called: u32,
    /// Each slice is timed; how many ended, the host's own among them, and how many of those the
    /// host has taken, both wrapping.
    timed: u32,
    ends: u32,
    taken: u32,
    /// Of the slices made by one call: how many, what ran and the work past it, the stretches
    /// interpreted, and in how many SSE was asked to take the smallest numbers for zero.
    made: u32,
    ran_all: u32,
    worked: u32,
    stretched: u32,
    tiny: u32,
    /// Where others read how this executor does, 0 each where none do: the count of its runs of
    /// guest code, odd while one is on; what it retired; and whether it may go on with its thread.
    epoch: u32,
    retired: u32,
    go: u32,
    /// `cool` is of all that ran, and not of what was interpreted.
    by_ran: u32,
}

#[repr(C)]
struct Watched {
    at: u32,
    seen: u32,
}

/// Why a slice is the host's (`out` of `run_slice`), past the rounds' own reasons.
const BEFORE: u32 = 16;
const DONE: i32 = 0;
const HOST_FIRST: i32 = 2;

/// Whether anything is the host's to do before code runs.
unsafe fn host_first(slices: &Slices) -> bool {
    slices.hosts != 0 || slices.pending != 0 || slices.cool <= 0
        || core::arch::wasm32::memory_size(0) as u32 != slices.pages
        || slices.watched.iter().any(|one| one.at != 0
            && (*(one.at as usize as *const AtomicU32)).load(Ordering::SeqCst) != one.seen)
}

/// A slice of `asked` instructions of the thread whose registers lie in the state block, as the
/// kernel's own loop calls it (roadmap/wasm-to-wasm.md): 0, it ran; 2, the host goes on with it
/// (`goOnSlice`) and answers for the whole of it. `out`: what ran, the work past it, where the
/// thread stands, two words, and why it ended or the host is asked.
#[no_mangle]
pub unsafe extern "C" fn run_slice(_head: u32, _thread: u32, asked: i32, out: *mut u32) -> i32 {
    let m = machine();
    let places = &*core::ptr::addr_of!(PLACES);
    let slices = &mut *places.slices;
    if host_first(slices) {
        *out.add(4) = BEFORE;
        return HOST_FIRST;
    }
    slices.begun = slices.begun.wrapping_add(1);
    crate::hot_starts::hotSlice();
    let words = &mut *places.words;
    let worked = *m.work;
    let tier = m.starts.add(ENTERED_AT);
    let entered = read_volatile(tier);
    words.left = asked;
    words.jumped = 0;
    words.looked = 0;
    words.put_off = 0;
    words.work = worked;
    words.stretches = slices.stretches;
    let why = rounds();
    let words = &mut *read_volatile(&places.words);
    let slices = &mut *read_volatile(&places.slices);
    if why != SPENT && why != ENDED {
        slices.pending = why + 1;
        *out.add(4) = why;
        return HOST_FIRST;
    }
    slices.ran = slices.ran.wrapping_add(words.ran);
    slices.interpreted = slices.interpreted.wrapping_add(words.interpreted);
    slices.cool = slices.cool.saturating_sub_unsigned(if slices.by_ran != 0 { words.ran } else {
        words.interpreted.wrapping_add(read_volatile(tier).wrapping_sub(entered))
    });
    let at = *m.eip as u64;
    *out = words.ran;
    *out.add(1) = (*m.work).wrapping_sub(worked);
    *out.add(2) = at as u32;
    *out.add(3) = (at >> 32) as u32;
    *out.add(4) = why;
    DONE
}

#[link(wasm_import_module = "env")]
extern "C" {
    /// Puts the machine's clock, in milliseconds, in the cell told of: an answer was a number on
    /// the host's heap, twice a slice.
    #[link_name = "clock"]
    fn put_clock();
}

unsafe fn clock() -> f64 {
    put_clock();
    read_volatile((*core::ptr::addr_of!(PLACES)).clock)
}

/// How the last of the slices asked for went: the host is to run it, nothing was done; it ran; it
/// stands where the host is to go on with it, the thread inside the section.
const NOT_BEGUN: i32 = 0;
const WHOLE: i32 = 1;
const HOSTS_ON: i32 = 2;
/// It ran, or nothing was done, and the section is the host's to leave.
const INSIDE: i32 = 3;
/// MXCSR's bits that ask for it: of answers, and of operands.
const TINY: u32 = 1 << 15 | 1 << 6;
/// The thread goes on past a slice (`Bell.GO_ON`).
const GOES_ON: u32 = 1;

/// How a slice ended, for who tells what the program spends its time in and how it got where it is:
/// the entry of the region its budget was spent in, `u32::MAX` for none; what ran, and of it was
/// interpreted; what it took in milliseconds, 0 where it was not timed and less where the host ran
/// it and has counted it; where it began and ended; and its calls of the host, the top bit where
/// it halted.
#[repr(C)]
struct End {
    entry: u32,
    ran: u32,
    interpreted: u32,
    took: f32,
    began: [u32; 2],
    at: [u32; 2],
    traps: u32,
}
/// As many are kept, and wait at the most: the host takes them then, before the next slice.
const ENDS: u32 = 64;

/// The region the thread stands at, by its entry.
unsafe fn entry_here(m: &Machine, words: &Words) -> u32 {
    let map = words.map as *mut Entries;
    if map.is_null() {
        return u32::MAX;
    }
    (*map).entry_of(*m.eip as u32, *m.float.top as u32 & 7) as u32
}

unsafe fn eip_words(m: &Machine) -> [u32; 2] {
    let at = *m.eip as u64;
    [at as u32, (at >> 32) as u32]
}

unsafe fn shared<'a>(at: u32) -> &'a AtomicU32 {
    &*(at as usize as *const AtomicU32)
}

/// A slice of `asked` instructions from its begin to its end, where nothing is the host's to do
/// before: the thread in the section of the frames meanwhile. `since`: when it begins, 0 untimed;
/// `now`: the clock as it ends, where it was read before.
unsafe fn whole_slice(asked: i32, since: f64, now: &mut f64) -> i32 {
    let m = machine();
    let slices = (*core::ptr::addr_of!(PLACES)).slices;
    if host_first(&*slices) || (*slices).ends.wrapping_sub((*slices).taken) >= ENDS
        || !section::enter() {
        return NOT_BEGUN;
    }
    // Again: a run left is left once no section entered before that look is open, so what was
    // asked outside it is no answer.
    if host_first(&*slices) {
        return if section::leave() { NOT_BEGUN } else { INSIDE };
    }
    let epoch = (*slices).epoch;
    if epoch != 0 {
        shared(epoch).fetch_add(1, Ordering::SeqCst);
    }
    let end = (*core::ptr::addr_of!(PLACES)).ends.add(((*slices).ends % ENDS) as usize);
    (*end).began = eip_words(m);
    let tier = m.starts.add(ENTERED_AT);
    let tier_before = *tier;
    let mut out = [0u32; 5];
    if run_slice(0, 0, asked, out.as_mut_ptr()) != DONE {
        return HOSTS_ON;
    }
    let places = &*core::ptr::addr_of!(PLACES);
    let slices = &mut *read_volatile(&places.slices);
    let words = &*read_volatile(&places.words);
    if *now > 0.0 {
        *now = clock();
    }
    *end = End {
        entry: if out[4] == ENDED { entry_here(m, words) } else { u32::MAX },
        ran: out[0],
        interpreted: words.interpreted.wrapping_add((*tier).wrapping_sub(tier_before)),
        took: if since > 0.0 { (*now - since) as f32 } else { 0.0 },
        began: (*end).began,
        at: [out[2], out[3]],
        traps: 0,
    };
    slices.ends = slices.ends.wrapping_add(1);
    slices.made += 1;
    slices.ran_all = slices.ran_all.wrapping_add(out[0]);
    slices.worked = slices.worked.wrapping_add(out[1]);
    slices.stretched += slices.stretches.wrapping_sub(words.stretches);
    slices.tiny += (*m.float.mxcsr & TINY != 0) as u32;
    let left = section::leave();
    if epoch != 0 {
        shared(epoch).fetch_add(1, Ordering::SeqCst);
        shared(slices.retired).fetch_add(out[0], Ordering::SeqCst);
    }
    if left { WHOLE } else { INSIDE }
}

/// Slices of `asked` instructions of the thread that runs, one after another for as long as it may
/// go on, nothing is the host's and the clock is before what its second cell says, or one. What they
/// made together is in `Slices`: also where the last is the host's, which is none of them.
#[no_mangle]
pub unsafe extern "C" fn whole_slices(asked: i32, many: u32) -> i32 {
    let until = if many == 0 { 0.0 } else { read_volatile((*core::ptr::addr_of!(PLACES)).clock.add(1)) };
    let slices = (*core::ptr::addr_of!(PLACES)).slices;
    (*slices).called = 0;
    (*slices).made = 0;
    (*slices).ran_all = 0;
    (*slices).worked = 0;
    (*slices).stretched = 0;
    (*slices).tiny = 0;
    let times = (*slices).timed != 0 || until > 0.0;
    let mut now = if times { clock() } else { 0.0 };
    loop {
        let how = whole_slice(asked, if (*slices).timed != 0 { now } else { 0.0 }, &mut now);
        let words = &*read_volatile(&(*core::ptr::addr_of!(PLACES)).words);
        if how != WHOLE {
            return if how == NOT_BEGUN && (*slices).made > 0 { WHOLE } else { how };
        }
        if until <= 0.0 || read_volatile(&(*slices).called) != 0 || (*slices).go == 0
            || shared((*slices).go).load(Ordering::SeqCst) != GOES_ON
            || words.noted != 0 && words.due <= 0 {
            return WHOLE;
        }
        crate::call_pairs::read_by(now);
        if now >= until {
            return WHOLE;
        }
    }
}

/// The running thread's registers put into `from` and those of `to` in their place, each a whole
/// state block; 0 leaves that side. The count of what retired is the machine's and stays.
#[no_mangle]
pub unsafe extern "C" fn switch_to(from: *mut u8, to: *const u8) {
    let m = machine();
    let places = &*core::ptr::addr_of!(PLACES);
    let block = places.block as *mut u8;
    if !from.is_null() {
        flag_record::fold(places.record, m.eflags);
        core::ptr::copy_nonoverlapping(block, from, places.block_bytes as usize);
    }
    if !to.is_null() {
        let counted = *m.counter;
        core::ptr::copy_nonoverlapping(to, block, places.block_bytes as usize);
        *m.counter = counted;
    }
}

/// Two state blocks changed for one another, `words` of them, but for the word at `counted`: what an
/// executor retired is its own, whoever's thread it has.
#[no_mangle]
pub unsafe extern "C" fn swapBlocks(ours: *mut u32, theirs: *mut u32, words: u32, counted: u32) {
    for k in (0..words).filter(|k| *k != counted) {
        core::ptr::swap(ours.add(k as usize), theirs.add(k as usize));
    }
}

/// Where what both tell each other of slices lies, the slices' ends, the clock's cell and
/// the state block.
#[no_mangle]
pub unsafe extern "C" fn configureSlices(slices: usize, ends: usize, clock: usize, block: usize,
    block_bytes: u32) {
    let places = &mut *core::ptr::addr_of_mut!(PLACES);
    places.slices = slices as _;
    places.ends = ends as _;
    places.clock = clock as _;
    places.block = block;
    places.block_bytes = block_bytes;
}
