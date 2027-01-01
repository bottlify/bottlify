//! run_slice - the rounds of a slice: the region at the guest's address entered, or the code there
//! interpreted until it comes to one, over and over, for as long as nothing asks for the host. What
//! does is left to it as it is found, before the round or after its region, and it makes that one
//! round by itself (`roundHere` of core's `cork-host.js`, the reference of these).

use crate::entries::Entries;
use crate::flag_record;
use crate::run_machine::*;
use crate::run_step;
use crate::run_turn;
use core::ptr::{null_mut, read_volatile};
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

/// How a region left (`Exit` of `emit/module.js`), below the vector and the region's mark.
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
}

static mut PLACES: Places = Places { words: null_mut(), record: null_mut(), stale: null_mut(),
    stale_high: null_mut(), interrupt: null_mut(), stack_low: null_mut(), stack_high: null_mut(), runs_from: 0 };

/// Where they lie; 0 for what there is none of.
#[no_mangle]
pub unsafe extern "C" fn configureRounds(words: usize, record: usize, stale: usize,
    stale_high: usize, interrupt: usize, stack_low: usize, stack_high: usize, runs_from: u32) {
    PLACES = Places { words: words as _, record: record as _, stale: stale as _,
        stale_high: stale_high as _, interrupt: interrupt as _, stack_low: stack_low as _, stack_high: stack_high as _,
        runs_from };
}

/// Whether the guest's stack pointer lies on the stack its thread is known to have.
unsafe fn on_stack(m: &Machine, places: &Places) -> bool {
    let high = if places.stack_high.is_null() { 0 } else { *places.stack_high };
    let low = if places.stack_low.is_null() { ANY_PLACE } else { *places.stack_low };
    let at = m.reg(4);
    high != 0 && at >= low as W && at <= high as W
}

#[no_mangle]
pub unsafe extern "C" fn rounds() -> u32 {
    let m = machine();
    let places = &*core::ptr::addr_of!(PLACES);
    let words = &mut *places.words;
    let map = words.map as *mut Entries;
    let (stacks, told, until) = (words.stacks != 0, words.told != 0, words.until);
    let mut left = words.left;
    let mut jumped = words.jumped != 0;
    let mut looked = words.looked != 0;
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
        answer = if !places.interrupt.is_null()
            && (*places.interrupt).load(Ordering::SeqCst) != 0 { 1 }
            else if *m.eflags & TF != 0 { 2 }
            else if stacks && !on_stack(m, places) { 3 }
            else if WIDE && (at as u64).wrapping_sub(m.code_base) >> 32 != 0 { 4 }
            else { 0 };
        if answer != 0 {
            break HOST;
        }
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
            let words = &*read_volatile(&places.words);
            let on = answer == INTERPRETED | BUDGET << 8 || answer == INTERPRETED | TRANSLATED << 8
                || answer == INTERPRETED | HOT << 8 && m.exit_value == 0;
            if !on || told || read_volatile(&words.hosted) != 0 || *places.stale | *places.stale_high != 0 {
                break LEFT;
            }
            went_on += 1;
            continue;
        }
        if !looked && !map.is_null() && (*map).elsewhere(at) || at < places.runs_from {
            answer = if at < places.runs_from { 7 } else { 6 };
            break HOST;
        }
        looked = false;
        from = at;
        last = 0;
        if jumped {
            jumped = false;
            if run_step::hot(m, at) && m.exit_value != 0 {
                answer = HOT;
                break STOPPED;
            }
        }
        flag_record::fold(places.record, m.eflags);
        let why = run_step::run((left as u32).min(until - interpreted));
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
        if interpreted >= until || stretches == 0 {
            break LOOK;
        }
    };
    let words = &mut *places.words;
    words.left = left;
    words.ran = ran;
    words.interpreted = interpreted;
    words.units = units;
    words.jumped = jumped as u32;
    words.entry = entry;
    words.answer = answer;
    words.went_on = went_on;
    words.work = work;
    words.mark = mark;
    words.at = from;
    words.last = last;
    words.stretches = stretches;
    why
}
