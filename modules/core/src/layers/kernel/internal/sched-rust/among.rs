//! Which thread goes to which executor in a turn: the ready threads in the order `pick` has them,
//! each to its own executor while that one is free; who stays for this one; whether the others'
//! threads are called back, and who of them is let go on. Nothing of it is done here: `threads.js`
//! reads what is to be done and does it. `among.reference.fixture.js` is the reference.

use super::{
    cell, end_raise_of_ended, get, halved, is, number, offer_none, pick, put, set, set_number, AFTER, BETWEEN_WAITS,
    FIRST, LEVEL, LISTS, MASK, MASKED, OFFERED, READY, RUNNING, SINCE_WAIT, STATE,
    SUSPENDED, TAKING, TERMINATED,
};

/// What a turn is told, by word of its block: the executors open beside this one, those of them
/// with no slice out, those that open when asked; how many processors there are; the executor to
/// trade with and 1; the thread that lives on another executor, and on which; and how threads are
/// placed.
const OPEN: u32 = 0;
const FREE: u32 = 1;
const CAN_OPEN: u32 = 2;
const PROCESSORS: u32 = 3;
const TRADE: u32 = 4;
const DWELLER: u32 = 5;
const DWELLS_ON: u32 = 6;
const HOW: u32 = 7;
/// What it answers: how many it sends, whether the others' are called back, who is let go on,
/// the thread that stays for a visitor to go, whether one waits for an executor to open, and the
/// executors to ask for, those a mask alone names apart.
const COUNT: u32 = 8;
const RECALL: u32 = 9;
const GO_ON: u32 = 10;
pub const STAYING: u32 = 11;
const AWAITING: u32 = 12;
const ASKS: u32 = 13;
const ASKS_PINNED: u32 = 14;
/// Of 64 bits: the host's time, and since when this executor has nothing of its own while another
/// has a thread it could run, below 0 for not.
const WALL: u32 = 16;
const IDLE_SINCE: u32 = 18;
/// By executor: the processor it plays, and the place of the thread out on it, 0 for none.
const PLAYED: u32 = 20;
const OUT: u32 = 52;
/// Each sent: to which executor, and its place.
const SENT: u32 = 84;
/// Its own, as the module has no stack: who asks were made for, and the free executors in the
/// order they are looked at, how many first.
const ASKED: u32 = 15;
const FREES: u32 = 148;
const FREE_LIST: u32 = FREES + 1;
/// Those whose thread sleeps there by itself: it has nothing to come here for.
const ASLEEP: u32 = 181;

/// How threads are placed: all here (`concentrate`); all beside, for the suites; executors by need,
/// and one more is wanted.
const CONCENTRATED: u32 = 1;
const BESIDE: u32 = 2;
const BY_NEED: u32 = 4;
const WANTS: u32 = 8;

const NO_ONE: u32 = 0;
const A_TURN: u32 = 1;
const ALL: u32 = 2;

/// Of a place: whether its last slice was here, whether its rate of calls is known, the executor
/// its slice is out on, and the next of those that wait for an executor in this turn.
const RAN_HERE: u32 = 32768;
const CROSS_SEEN: u32 = 65536;
const ON: u32 = 40;
const WAITING: u32 = 41;

/// Of a row (`threadFields`).
const CROSSED: u32 = super::CROSSED;
const WOKE_HERE: u32 = 18;
const BESIDE_AT: u32 = 19;
const HOME: u32 = 24;
const PATIENCE: u32 = 25;
const COUPLED: u32 = 26;
const COUPLED_AT: u32 = 27;

/// As `threads.js` has and explains them.
const HOST_BOUND: f64 = 1.0 / 30_000.0;
const VISIT_MS: f64 = 2.0;
/// The share of a thread's last runs on another executor that ended with this one calling it back,
/// nothing of its own to run, past which it runs here: the two take turns rather than run at once.
/// A game's sound thread, placed there whenever it was ready beside the renderer, was called back
/// 1 312 times of 1 319 and ran 3% of the instructions there. The share halves every
/// `COUPLED_HALF_MS` it is not renewed, so such a thread tries the other executor now and then.
const COUPLED_MOST: f64 = 0.5;
const COUPLED_HALF_MS: f64 = 1000.0;
/// How long, in host ms, this executor goes with nothing of its own to run before one that hands
/// off to its threads is called back: at once. Waited for 2 ms, a game's renderer waited on its
/// sound thread elsewhere 3.9 s of 80 (12.2 frames a second at once against 11.1 to 11.8).
const RECALL_MS: f64 = 0.0;
/// And before any other is: one woken here by a timer or a host call's answer. Called back at once,
/// a .NET game's loader came back at every pause of the thread drawing its loading screen, 2 861
/// times in a load, and the two took turns here while the other executor idled; on a stand of that
/// shape (`tools/translator/executor-sweep.mjs --main-work 20000 --main-wait 1`) two executors took
/// 1.00 s against one's 0.80, and 0.61 s waiting 20 ms.
const IDLE_RECALL_MS: f64 = 20.0;
/// How recently one elsewhere must have woken one of this executor's to count as handing off. Not
/// one whose last run called back was work beside this executor's (`COUPLED_WORK`): a game's main
/// thread wakes helpers all the time, and was called back at every idle moment here.
const HANDOFF_MS: f64 = 1000.0;

const EXECUTORS: u32 = 32;
const NOWHERE: u32 = u32::MAX;

unsafe fn free_at(block: u32, which: u32) -> u32 {
    get(block + FREE_LIST + which)
}

unsafe fn free_push(block: u32, index: u32) {
    let count = get(block + FREES);
    set(block + FREE_LIST + count, index);
    set(block + FREES, count + 1);
}

unsafe fn free_take(block: u32, which: u32) -> u32 {
    let index = free_at(block, which);
    let count = get(block + FREES) - 1;
    for at in which..count {
        set(block + FREE_LIST + at, free_at(block, at + 1));
    }
    set(block + FREES, count);
    index
}

unsafe fn open(block: u32, index: u32) -> bool {
    get(block + OPEN) >> index & 1 == 1
}

unsafe fn how(block: u32, what: u32) -> bool {
    get(block + HOW) & what != 0
}

unsafe fn allowed(block: u32, thread: u32, index: u32) -> bool {
    let masked = is(thread, MASKED);
    if how(block, BESIDE) && !masked && index == 0 {
        return !open(block, 1);
    }
    !masked || get(thread + MASK) >> get(block + PLAYED + index) & 1 == 1
}

/// Whether it runs here and nowhere else, where it may run here: it calls into the host more often
/// than `HOST_BOUND` - elsewhere every such call is a round trip back here, and a game's renderer, a
/// call every hundred instructions, put there as its sound thread took this one's turn, drew a fifth
/// fewer frames - or it takes turns with this executor (`COUPLED_MOST`). Not the one that lives
/// elsewhere, for its calls: its translations are there, and a game's main thread, brought here as it
/// entered a room, was interpreted for four turns in one frame.
unsafe fn kept(block: u32, thread: u32) -> bool {
    if !allowed(block, thread, 0) {
        return false;
    }
    if how(block, CONCENTRATED) {
        return true;
    }
    let share = number(cell(thread, COUPLED));
    if share != 0.0 {
        let past = (number(block + WALL) - number(cell(thread, COUPLED_AT))) / COUPLED_HALF_MS;
        if share * halved(past) > COUPLED_MOST {
            return true;
        }
    }
    thread != get(block + DWELLER)
        && is(thread, CROSS_SEEN)
        && number(cell(thread, CROSSED)) > HOST_BOUND
}

/// The first free it may run on, by its place among them; NOWHERE for none.
unsafe fn free_for(block: u32, thread: u32) -> u32 {
    for which in 0..get(block + FREES) {
        if allowed(block, thread, free_at(block, which)) {
            return which;
        }
    }
    NOWHERE
}

/// Asks for the lowest executor not open that it may run on and nobody asked for.
unsafe fn ask(block: u32, thread: u32, pinned: bool) -> bool {
    let need = how(block, BY_NEED) && !pinned;
    if need && !how(block, WANTS) {
        return false;
    }
    let asked = get(block + ASKED);
    for index in 1..get(block + PROCESSORS) {
        if asked >> index & 1 == 0
            && !open(block, index)
            && get(block + CAN_OPEN) >> index & 1 == 1
            && allowed(block, thread, index)
        {
            set(block + ASKED, asked | 1 << index);
            let to = block + if pinned { ASKS_PINNED } else { ASKS };
            set(to, get(to) | 1 << index);
            if need {
                set(block + HOW, get(block + HOW) & !WANTS);
            }
            return true;
        }
    }
    false
}

/// Whether its mask names no executor that is open, and one that is opening. A mask naming only
/// executors that cannot open leaves the thread where every thread may run.
unsafe fn waits_to_open(block: u32, thread: u32) -> bool {
    if !is(thread, MASKED) || allowed(block, thread, 0) {
        return false;
    }
    for index in 1..EXECUTORS {
        if open(block, index) && allowed(block, thread, index) {
            return false;
        }
    }
    // Two pinned to one processor wait for the same executor.
    set(block + ASKED, 0);
    ask(block, thread, true)
}

/// The executor a thread runs on, where its translations are: made there the first time it ran.
/// The process's first thread is this executor's; a thread whose mask no longer allows its own is
/// given another - a program that pins a thread to each processor in turn reads each one's APIC id
/// there. NOWHERE where it waits for one to open.
unsafe fn home_of(head: u32, block: u32, thread: u32) -> u32 {
    if how(block, BESIDE) && open(block, 1) && allowed(block, thread, 1) {
        return 1;
    }
    let home = number(cell(thread, HOME));
    let dwells = get(block + DWELLS_ON);
    let dweller = get(block + DWELLER);
    if dweller != 0 && open(block, dwells) {
        // Its executor is its own: another whose home that is lives here, where it may.
        if thread == dweller {
            return dwells;
        }
        if home == dwells as f64 && allowed(block, thread, 0) {
            return 0;
        }
    }
    if home >= 0.0 {
        let index = home as u32;
        if allowed(block, thread, index) && (index == 0 || open(block, index)) {
            return index;
        }
    }
    if waits_to_open(block, thread) {
        set(block + AWAITING, 1);
        return NOWHERE;
    }
    let found = least_homed(head, block, thread);
    set_number(cell(thread, HOME), found as f64);
    found
}

/// The executor fewest live threads call theirs, one of the others before this one, which answers
/// their calls too: counted as if it held one more.
unsafe fn least_homed(head: u32, block: u32, thread: u32) -> u32 {
    let mut first = NOWHERE;
    let mut best = 0;
    let mut least = u32::MAX;
    let mut any = false;
    for index in 0..EXECUTORS {
        if index > 0 && !open(block, index) || !allowed(block, thread, index) {
            continue;
        }
        let mut homed = (index == 0) as u32;
        let mut other = get(head + FIRST);
        while other != 0 {
            if other != thread
                && get(other + STATE) != TERMINATED
                && number(cell(other, HOME)) == index as f64
            {
                homed += 1;
                any = true;
            }
            other = get(other + AFTER);
        }
        if first == NOWHERE {
            first = index;
        }
        if homed < least {
            least = homed;
            best = index;
        }
    }
    // A mask that names none of these leaves it where every thread may run.
    if first == NOWHERE {
        0
    } else if any {
        best
    } else {
        first
    }
}

/// Whether it, at home here or run here last, waits for the one taken here rather than go to another
/// executor, be it its home: that one mostly waits again within `VISIT_MS`, has not run as long this
/// time, and visits have cost this one little (`VISIT_SHARE`). One thread at most: a second would
/// find the first here after the visitor.
unsafe fn waits_here(block: u32, thread: u32, visitor: u32) -> bool {
    let between = number(cell(visitor, BETWEEN_WAITS));
    if get(block + STAYING) != 0
        || thread == get(block + DWELLER)
        || number(cell(thread, HOME)) != 0.0 && !is(thread, RAN_HERE)
        || !allowed(block, thread, 0)
        || number(cell(thread, PATIENCE)) <= 0.0
        || between < 0.0
        || between >= VISIT_MS
        || number(cell(visitor, SINCE_WAIT)) >= VISIT_MS
    {
        return false;
    }
    set(block + STAYING, thread);
    true
}

/// Runs less between its waits than `other`, or has by now; one that never waited runs longest.
unsafe fn runs_shorter(thread: u32, other: u32) -> bool {
    let mine = number(cell(thread, BETWEEN_WAITS));
    let its = number(cell(other, BETWEEN_WAITS));
    if (mine < 0.0) != (its < 0.0) {
        return its < 0.0;
    }
    longer(mine, number(cell(thread, SINCE_WAIT))) < longer(its, number(cell(other, SINCE_WAIT)))
}

fn longer(one: f64, other: f64) -> f64 {
    if one > other {
        one
    } else {
        other
    }
}

unsafe fn sent_at(block: u32, which: u32) -> u32 {
    get(block + SENT + which * 2 + 1)
}

unsafe fn send(block: u32, index: u32, thread: u32) {
    let count = get(block + COUNT);
    set(block + SENT + count * 2, index);
    set(block + SENT + count * 2 + 1, thread);
    set(block + COUNT, count + 1);
}

/// Sends it to the first free executor it may run on; false where there is none.
unsafe fn goes(block: u32, thread: u32) -> bool {
    let which = free_for(block, thread);
    if which == NOWHERE {
        return false;
    }
    send(block, free_take(block, which), thread);
    true
}

unsafe fn is_sent(block: u32, thread: u32) -> bool {
    for which in 0..get(block + COUNT) {
        if sent_at(block, which) == thread {
            return true;
        }
    }
    false
}

/// Of the threads out on other executors, then those sent there now, the `which`th: 0 for none at
/// that place.
unsafe fn away_at(block: u32, which: u32) -> u32 {
    if which < EXECUTORS {
        get(block + OUT + which)
    } else {
        sent_at(block, which - EXECUTORS)
    }
}

/// The thread for this executor, 0 for none; the rest is in the turn's block. `at`: the guest's
/// time.
#[no_mangle]
pub unsafe extern "C" fn among(head: u32, block: u32, at: f64) -> u32 {
    for word in COUNT..=ASKED {
        set(block + word, 0);
    }
    set(block + FREES, 0);
    for index in 1..EXECUTORS {
        if get(block + FREE) >> index & 1 == 1 && get(block + TRADE) != index + 1 {
            free_push(block, index);
        }
    }
    end_raise_of_ended(head);
    let mut ready = offers(head);
    let mut here = 0;
    let (mut first, mut last) = (0, 0);
    while ready > 0 && (here == 0 || get(block + FREES) > 0) {
        let next = pick(head, at);
        ready -= 1;
        let home = if kept(block, next) { 0 } else { home_of(head, block, next) };
        // One that ran here last goes on here where nobody was chosen before it.
        let stays = is(next, RAN_HERE) && allowed(block, next, 0);
        if here == 0 && (home == 0 || stays) {
            here = next;
            continue;
        }
        let own = free_of(block, home);
        if own != NOWHERE && !stays {
            send(block, free_take(block, own), next);
            continue;
        }
        set(next + WAITING, 0);
        if last == 0 {
            first = next;
        } else {
            set(last + WAITING, next);
        }
        last = next;
    }
    if here == 0 && first == 0 {
        here = takes_back(block);
    }
    here = settle_waiting(block, first, here);
    let left = ask_for_left(head, block, first, here);
    offer_none(head);
    let recall = calls_back(block, here);
    let wanted = recall || get(block + TRADE) != 0 || is_wanted(block);
    set(block + RECALL, recall as u32);
    set(block + GO_ON, if wanted { NO_ONE } else if left { A_TURN } else { ALL });
    here
}

/// Offers each that is ready and out nowhere; how many. One woken before its slice elsewhere was
/// taken is out there still.
unsafe fn offers(head: u32) -> u32 {
    let mut ready = 0;
    let mut one = get(head + LISTS);
    while one != 0 {
        if get(one + STATE) == READY && get(one + ON) == 0 {
            put(one, OFFERED, true);
            ready += 1;
        }
        one = get(one + TAKING + 1);
    }
    ready
}

/// Where executor `index` is among the free, or NOWHERE.
unsafe fn free_of(block: u32, index: u32) -> u32 {
    for which in 0..get(block + FREES) {
        if free_at(block, which) == index {
            return which;
        }
    }
    NOWHERE
}

/// With nothing of its own this executor runs the first thread bound for another, rather than wait
/// for it: that one, sent nowhere then, and its executor free again. 0 for none.
unsafe fn takes_back(block: u32) -> u32 {
    let count = get(block + COUNT);
    for which in 0..count {
        let thread = sent_at(block, which);
        if thread != get(block + DWELLER) && allowed(block, thread, 0) {
            free_push(block, get(block + SENT + which * 2));
            for at in which * 2..count * 2 - 2 {
                set(block + SENT + at, get(block + SENT + at + 2));
            }
            set(block + COUNT, count - 1);
            return thread;
        }
    }
    0
}

/// Each that found its own executor taken: here, to one left free, or to wait. Who is taken here.
unsafe fn settle_waiting(block: u32, first: u32, mut here: u32) -> u32 {
    let mut next = first;
    while next != 0 {
        let thread = next;
        next = get(thread + WAITING);
        let may_here = allowed(block, thread, 0);
        if here == 0 && may_here {
            here = thread;
            continue;
        }
        let may_go = here != 0 && !kept(block, here);
        if may_go && may_here && get(thread + LEVEL) > get(here + LEVEL) {
            // It outranks the one here, which goes where it may run, or waits its turn.
            if !waits_here(block, here, thread) {
                goes(block, here);
            }
            here = thread;
        } else if kept(block, thread) {
            if may_go && goes(block, here) {
                here = thread;
            }
        } else if here != 0 && waits_here(block, thread, here) {
            continue;
        } else if may_go
            && may_here
            && is(thread, RAN_HERE)
            && runs_shorter(here, thread)
            && goes(block, here)
        {
            here = thread;
        } else if goes(block, thread) {
            continue;
        } else if may_go && may_here && goes(block, here) {
            here = thread;
        } else if here != 0 && get(block + FREES) == 0 {
            break;
        }
    }
    here
}

/// An executor more for each ready one left without; whether any is.
unsafe fn ask_for_left(head: u32, block: u32, first: u32, here: u32) -> bool {
    set(block + ASKED, 0);
    let mut left = false;
    let mut one = get(head + LISTS);
    while one != 0 {
        if is(one, OFFERED) && !kept(block, one) {
            ask(block, one, false);
            left = true;
        }
        one = get(one + TAKING + 1);
    }
    one = first;
    while one != 0 {
        if one != here
            && one != get(block + STAYING)
            && !kept(block, one)
            && !is_sent(block, one)
        {
            ask(block, one, false);
            left = true;
        }
        one = get(one + WAITING);
    }
    left
}

/// Whether this executor, with nothing to run while another has a thread it could, calls it back.
unsafe fn calls_back(block: u32, here: u32) -> bool {
    let wall = number(block + WALL);
    let mut may_come = false;
    let mut hands_off = false;
    for which in 1..EXECUTORS + get(block + COUNT) {
        let thread = away_at(block, which);
        // One that ended comes to nobody, and has given its row back.
        if thread == 0
            || get(thread + STATE) == TERMINATED
            || which < EXECUTORS && get(block + ASLEEP) >> which & 1 == 1
        {
            continue;
        }
        may_come |= thread != get(block + DWELLER) && allowed(block, thread, 0);
        hands_off |= wall - number(cell(thread, WOKE_HERE)) < HANDOFF_MS
            && wall - number(cell(thread, BESIDE_AT)) >= HANDOFF_MS;
    }
    if here != 0 || !may_come {
        set_number(block + IDLE_SINCE, -1.0);
        return false;
    }
    if number(block + IDLE_SINCE) < 0.0 {
        set_number(block + IDLE_SINCE, wall);
    }
    wall - number(block + IDLE_SINCE) >= if hands_off { RECALL_MS } else { IDLE_RECALL_MS }
}

/// Whether a thread out there is wanted back: suspended, ended by another, or bound to the host.
unsafe fn is_wanted(block: u32) -> bool {
    for which in 1..EXECUTORS + get(block + COUNT) {
        let thread = away_at(block, which);
        if thread != 0
            && (which < EXECUTORS && (get(thread + STATE) != RUNNING || is(thread, SUSPENDED))
                || kept(block, thread))
        {
            return true;
        }
    }
    false
}

#[no_mangle]
pub unsafe extern "C" fn may_run(block: u32, thread: u32, index: u32) -> u32 {
    allowed(block, thread, index) as u32
}

#[no_mangle]
pub unsafe extern "C" fn stays_here(block: u32, thread: u32) -> u32 {
    kept(block, thread) as u32
}

#[no_mangle]
pub unsafe extern "C" fn waits_for(block: u32, thread: u32, visitor: u32) -> u32 {
    waits_here(block, thread, visitor) as u32
}

/// The idle executor one just woken starts on, its home first; 0 for none.
#[no_mangle]
pub unsafe extern "C" fn starts_on(head: u32, block: u32, thread: u32) -> u32 {
    let home = home_of(head, block, thread);
    let mut found = 0;
    for index in 1..EXECUTORS {
        if home != NOWHERE
            && get(block + FREE) >> index & 1 == 1
            && get(block + TRADE) != index + 1
            && allowed(block, thread, index)
            && (found == 0 || index == home)
        {
            found = index;
        }
    }
    found
}

/// The thread to run while this executor is the only one open, 0 for none: one whose mask names
/// another waits for it to open, and one is asked for by each ready thread but the one that runs.
#[no_mangle]
pub unsafe extern "C" fn alone(head: u32, block: u32, at: f64) -> u32 {
    end_raise_of_ended(head);
    let mut ready = 0;
    let mut one = get(head + LISTS);
    while one != 0 {
        if get(one + STATE) == READY {
            if waits_to_open(block, one) {
                set(block + AWAITING, 1);
            } else {
                put(one, OFFERED, true);
                ready += 1;
            }
        }
        one = get(one + TAKING + 1);
    }
    if ready == 0 {
        return 0;
    }
    set(block + ASKED, 0);
    // The one who runs here meanwhile is one that gets no other: bound to the host, or its mask
    // names none.
    let mut left = ready - 1;
    let mut stays = false;
    one = get(head + LISTS);
    while one != 0 && ready > 1 && left > 0 {
        if is(one, OFFERED) {
            left -= 1;
            if (kept(block, one) || !ask(block, one, false)) && !stays {
                stays = true;
                left += 1;
            }
        }
        one = get(one + TAKING + 1);
    }
    let next = pick(head, at);
    offer_none(head);
    next
}

/// A run of it elsewhere has ended: whether this executor and it `turns` took, at `wall`, into its
/// share of such (`COUPLED_MOST`).
#[no_mangle]
pub unsafe extern "C" fn took_turns(thread: u32, turns: u32, wall: f64) {
    let share = number(cell(thread, COUPLED));
    let past = (wall - number(cell(thread, COUPLED_AT))) / COUPLED_HALF_MS;
    let now = if share == 0.0 { 0.0 } else { share * halved(past) };
    set_number(cell(thread, COUPLED), now * 0.75 + if turns == 1 { 0.25 } else { 0.0 });
    set_number(cell(thread, COUPLED_AT), wall);
}
