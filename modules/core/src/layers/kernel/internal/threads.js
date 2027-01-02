/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Threads and the queue they take turns in.
 *
 * A thread is its saved CPU state, its stack, its TEB, and where it is in the
 * lifecycle. The scheduler here gives each turn to the highest-priority ready
 * thread and round-robins among equals, with the quantum counted in retired
 * guest instructions -- so the point at which one thread yields to another is
 * a function of what the guest did, not of how fast the host happens to be.
 *
 * Priority is composed the way Windows composes it: the process's class gives
 * a base of 8 and the thread's relative priority moves it by up to two, with
 * the two saturating values (idle, time-critical) pinned to 1 and 15. A
 * program that streams sound raises its feeder above the thread that draws,
 * and the order in which the two get the machine is what it is asking for.
 */

import { createExecutorNeed } from './executor-need.js';
import { createHandovers } from './handovers.js';
import { NOBODY, signalledNow } from './sync.js';
import { takeId } from './processes.js';
import { ThreadState, absolutePriority } from './thread-state.js';
import { ASKED, BEGAN, FROM, HELD, TO, createScheduling } from './scheduling.js';
import { BEGINS, ENDS, OUTRANKS, SAYS } from './sched-kernel.js';
import { UPTIME_MS, dueAfter } from '../../../system/guest-time.js';
import { HOST_MS, readHost } from '../../../system/host-clock.js';
import { noteRing } from '../../../system/note-ring.js';
import { STILL_LOOK, restAfter } from '../../../system/still-look.js';
import { SlotRows, slotLayout } from '../../../system/slot-rows.js';

/** What a timer's slot holds once it is gone, so its callback is not kept. */
const NO_FIRE = ()=>{};

export { ThreadState, absolutePriority };

/** How finely the guest's whereabouts are recorded: one entry per 64 KiB. */
const PAGE = 0x10000;

/**
 * What the scheduler publishes as numbers, for a reader on another thread.
 *
 * The counters are one row in this order; the thread table has a row per
 * thread with names as dictionary ids; the slow-slice table the eight slices
 * that held the machine longest. Written where the figure changes or once a
 * frame -- never walked on request.
 */
export const SCHEDULER_COUNTERS = [
    'quantum', 'turns', 'overruns', 'worstSlice', 'worstSliceAt', 'worstSliceFrom',
    'worstSliceNs', 'expiries', 'boosts', 'stackEscapes', 'threads', 'current',
    // Which of the program's threads the machine was spent on since these
    // were last published, and where its heaviest single slice began. Every
    // other figure here is the run's; these three are the interval's, because
    // the question they answer -- which thread and which module made this
    // frame slow -- has no answer averaged over a run.
    'frameThread', 'frameThreadInstructions', 'frameAt',
];
/** Those of them added to at every turn. */
export const SCHEDULER_COUNTING = ['turns'];
export const THREAD_COLUMNS = [
    'id', 'name', 'instructions', 'state', 'priority', 'boosts', 'boosted', 'waitingOn',
    'stackUsed', 'stackSize',
];
export const THREAD_ROWS = 512;
/** Host ms a slice may hold the engine's thread before it is told of (`heldLong`): a third of
 * the shortest frame a game is to have. */
export const HELD_LONG_MS = 5;
export const SLOW_SLICE_COLUMNS = ['heldNs', 'instructions', 'from', 'at', 'thread'];
/** A thread's state as the table stores it. */
export const THREAD_STATES = ['ready', 'running', 'blocked', 'terminated'];

/** Who a field's writes are told, whoever makes them: the run queue its thread is in.
 * @param {string[]} names */
const toldQueue = (...names)=>Object.fromEntries(names.map(name=>[name,
    (/** @type {any} */ thread, /** @type {any} */ value)=>
        thread.queue.changed(thread, name, value)]));

/** Where a stopped thread goes on, on which stack, and what its wait answers; null where it is in
 * none. In the run's memory, for the scheduler's Rust. */
const STOPPED = ['parkedReturn', 'resumeStack', 'waitResult'];

// The guest's thread lives here until every handle is gone at teardown.
// The public metrics table above is sampled separately, once per frame.
const threadFields = slotLayout({
    entry: 'number', tebAddress: 'number', stackTop: 'number',
    stackBase: 'optional', stackLimit: 'optional', priority: 'number', suspendCount: 'number',
    frozen: 'number', exitCode: 'nullable', waitId: 'number', awaitingHost: 'boolean',
    answeredElsewhere: 'boolean', affinityMask: 'optional', lastOn: 'number',
}, ['lastRanAt', 'readySince', 'quantumUsed', 'sinceWait', 'betweenWaits', 'perMs',
    'cpuMs', 'crossRate', 'instructions', 'elsewhere', 'hostTotal', 'blockedAt',
    'wokenAt', 'publishedAt', 'had', 'readyMs', 'windowCpu', 'windowCrossed',
    'wokeHereAt', 'besideAt', ...STOPPED, 'timeoutResult', 'home', 'patience', 'coupled',
    'coupledAt'],
{ ...toldQueue('suspendCount', 'priority', 'affinityMask'),
    awaitingHost(thread, value){
        thread.queue.changed(thread, 'awaitingHost', value);
        // The deadline its call had (`parkUntil`), not that of a block the answer made.
        if (!value && thread.waitId >= 0 && thread.state !== ThreadState.BLOCKED)
        {
            thread.waits.remove(thread.waitId);
        }
    } }, [...STOPPED, 'home']);
const { lastRanAt: LAST_RAN, readySince: READY_SINCE, perMs: RATE, cpuMs: CPU, crossRate: CROSS,
    instructions: RETIRED, hostTotal: HOST_TOTAL, wokenAt: WOKEN_AT,
    publishedAt: PUBLISHED_AT, windowCpu: WINDOW_CPU,
    windowCrossed: WINDOW_CROSSED, wokeHereAt: WOKE_HERE, blockedAt: BLOCKED_AT,
    besideAt: BESIDE_AT } = threadFields.index;

/**
 * What `times` holds: when the last shared turn returned; when the slice running here began, and
 * where; the instructions it was given; and the soonest deadline (`readDue`).
 */
const [SHARED_END, SLICE_BEGAN, SLICE_FROM, GIVEN, DUE, TIMES] = [0, 1, 2, 3, 4, 5];

/** The longest first. @param {{ ms: number }} one @param {{ ms: number }} other */
const byLength = (one, other)=>other.ms - one.ms;
/** @param {number} sum @param {number} one */
const sumOf = (sum, one)=>sum + one;

/** Over how many seconds together the time two threads could run at once is at its most. */
const TOGETHER_SECONDS = 5;
/** How many openings and closings of executors a report names, the last of them. */
const NEEDS_KEPT = 16;
/** The turns between two looks at the need of executors, less one: a power of two. */
const NEED_TURNS = 31;
/** One opened again this soon after it was let go was let go wrongly, and is counted. */
const SOON_AGAIN_MS = 60_000;

/**
 * The part of a window a thread runs from which it fills an executor, and for how many windows
 * running, to live on another than the process's own (`settleDweller`); under half of it for as
 * many, it lives as the rest. Chosen, not measured.
 */
const FILLS = 0.6;
const FILLS_FOR = 2;
/** The part of a window a thread runs without a call into the host to be named a spinner. */
const SPINS_SHARE = 0.9;
/** Of how many seconds from the run's start a report has each one's share. */
const SHARES_KEPT = 900;

/** A short-period thread kept off the processor this long, in host ms, is counted late. */
const LATE_GAP_MS = 40;

/**
 * The host ms a thread's blocking waits lasted until another thread woke it,
 * counted below each bound and past the last (`blockedFor`): whether a wait
 * that looked at its object a little longer in the guest would have found it
 * signalled rather than leaving its executor and waiting for the process's. So
 * many bounds: 0.02, 0.05, 0.1, 0.2, 0.5, 1, 5 and 20 (`stops.rs`).
 */
const BLOCKED_BOUNDS = 8;

/** The bounds, in host microseconds, a woken thread's wait to run is counted by (`wakes`). */
const WAKE_BOUNDS_US = Object.freeze([10, 25, 50, 100, 250, 500, 1000]);

/**
 * Calls into the host an instruction past which a thread runs on the process's
 * own executor (`keptHere`): one every 30 000 instructions, 10 to 100 us of
 * translated code, against 5 us a call from another executor took to be
 * answered at best and half a millisecond on average in a browser, where this
 * executor is also the one waiting on the graphics worker and the event loop.
 * Threads that compute and call the host once in 2 300 instructions ran 0.58 to
 * 0.74 times as fast on two and four executors as on one, once in 9 200 0.91 to
 * 1.18 times, once in 37 000 1.04 to 1.28 times (`tools/translator/executor-sweep.mjs`).
 */
const HOST_BOUND = 1 / 30_000;

/**
 * The share of what this executor retired meanwhile below which a run called
 * back counts towards `coupled`: past it, the thread did as much beside this
 * executor's as that one did, and taking turns with it would give that up. A
 * game's render thread, its main thread waiting on it some 1 400 times a second
 * while both computed between, was called back at each wait and kept here, the
 * two taking turns at full slices while four executors idled; a worker and the
 * main thread each computing as much a round and meeting at an event ran 1.66
 * times as fast on its own executor as kept here.
 */
const COUPLED_WORK = 0.5;

/**
 * A visitor's length, in host ms: a thread that mostly runs less than this between two waits is
 * waited for by the thread at home on the process's own executor, which is not sent to another for
 * it (`waitsHere`). It stands for what the way there costs: the placement, and then every call into
 * the host answered from here, as nothing calls the thread back while the visitor returns within
 * `IDLE_RECALL_MS`. A game's main thread so displaced by its sound thread's few microseconds spent
 * the run there, 45 s of 280 waiting on its calls, and drew a fifth fewer frames than with one
 * executor. Chosen, not measured.
 */
const VISIT_MS = 2;

/**
 * The longest this executor waits, in host ms, for the others with nothing of its
 * own to run before its turn ends: they keep their threads while nothing waits for
 * one, and the turn's caller moves the guest's clock and looks at the event loop.
 */
export const EXECUTORS_WAIT_MS = 4;

/**
 * The longest a turn of cheap calls into the host lasts, host ms, alone on the machine or not:
 * what the page sends, a file's bytes and the browser's timers are taken between turns. A turn
 * is counted in instructions, and a program that asks for messages round and round retires a
 * dozen a call: ten quanta of them lasted 180 ms, and a key was heard as late.
 */
const HOST_LOOK_MS = 4;

/**
 * Crossings into the host inside one slice between two looks at the turn's
 * length (`turnOver`) and two moves of the guest's clock (`refreshClock`).
 * The clock is otherwise moved between slices, and a program that waited for its
 * next frame by reading it between calls saw it stand still for a whole slice.
 * Another executor's crossings answered here count alike: its thread's slice
 * is as long, and while its asks keep coming no turn here ends to move the
 * clock (a .NET game's loop asking for a message between frames, 170 thousand
 * times a second, drew ten frames a second for sixty).
 */
const CROSSINGS_PER_CLOCK = 64;

/**
 * The longest a turn waits, in host ms, for an executor whose thread an answer
 * parked to give its slice back: it ends at its next instruction, a park loop's.
 */
const ENDING_WAIT_MS = 1000;

/** Windows gives a program no memory below this address. */
const NO_MEMORY_BELOW = 0x10000;
/** Turns a ready thread was resumed in and found suspended at their end before its resume ends one. */
const PASSED_SUSPENDED = 2;
/** MAXIMUM_SUSPEND_COUNT: how many suspensions a thread can carry at once. */
const MAXIMUM_SUSPEND_COUNT = 127;

/**
 * How a slice that ended inside an unbroken routine runs on: a step at a time,
 * each ending at the first place translated code looks at its budget -- a back
 * edge, a region's exit -- so it stops at the routine's `ret` rather than run
 * past it into the next call to one, a program's setters coming one after
 * another; as many steps as the longest such routine's loop takes, a bound
 * should one ever wait. The process's other executors step the same way (the
 * cpu's `unbroken.js`).
 */
const ATOMIC_STEP = 1;
const ATOMIC_STEPS = 4096;
/** What a thread waits for that goes round till another writes what it reads. Any other's turn ends
 * it; the ms are for where none comes, and no less, as a deadline near cuts the others' turns. */
const A_WRITE = 'another thread\'s write';
const STILL_MS = 20;

/**
 * What a blocked thread is queued on that it could take now. Nothing, for a
 * thread waiting as it should; anything else is a wake that never reached it,
 * a defect of ours, and the one thing the report of a stalled machine has to
 * show -- the wait's own words were written when it began.
 *
 * @param {any} thread
 * @returns {string | null}
 */
const readyNow = thread=>{
    if (thread.state !== ThreadState.BLOCKED)
    {
        return null;
    }
    const set = thread.waitSet?.objects;
    let ready = '';
    for (let i = 0; i < (set?.length ?? 1); i++)
    {
        const one = set ? set[i] : thread.queuedOn;
        if (one?.waiters.has(thread) && signalledNow(one))
        {
            ready += `${ready ? ', ' : ''}${one.kind} "${one.name}"`;
        }
    }
    return ready ? `yet ${ready} is ready` : null;
};

/**
 * Takes the item at `at` out of `list` in place and answers it: a splice
 * makes an array of what it took, and the scheduler takes threads and
 * executors out of its lists at every turn.
 *
 * @template T @param {T[]} list @param {number} at @returns {T}
 */
function removeAt(list, at){
    const item = list[at];
    for (let i = at + 1; i < list.length; i++)
    {
        list[i - 1] = list[i];
    }
    list.pop();
    return item;
}

/**
 * Empties a list kept for reuse, keeping its room: an array's length set to 0
 * lets its store go, and the next push makes a new one (152 bytes a turn, a
 * list of three, node).
 *
 * @param {any[]} list
 */
function emptied(list){
    while (list.length > 0)
    {
        list.pop();
    }
}

/** The open executor of a number, or null. @param {any[]} remotes @param {number} index */
function remoteAt(remotes, index){
    for (let at = 0; at < remotes.length; at++)
    {
        if (remotes[at].index === index)
        {
            return remotes[at];
        }
    }
    return null;
}
/** @param {any[]} remotes @param {number} index */
const isOpen = (remotes, index)=>remoteAt(remotes, index) !== null;

/**
 * @param {Object} options
 * @param {import('../../../system/slot-rows.js').Run} options.run  Where its threads' numbers and
 *        its queue lie.
 * @param {any} options.cpu        The cpu layer's API.
 * @param {any} options.switcher   The single switch primitive.
 * @param {Float64Array} [options.guestTimes]  Where the guest's time lies (`UPTIME_MS`), read in
 *        place of asking `now`.
 * @param {number} [options.quantum]  Retired instructions per turn.
 * @param {number} [options.turnMs]  Host ms a turn among ready threads lasts, as the
 *        instructions the thread retires a ms make it: no fewer than a quantum, no more
 *        than a solo one. One that calls the host ends once it has lasted that long
 *        (`turnOver`), whatever it retired. Unset, every such turn is a quantum.
 * @param {number} [options.quantumMs]  Host ms of the processor a thread is owed before its
 *        equals (`giveWay`), however many turns that is: a turn's end is the host's look, and
 *        a program is not to see it as a place lost. Unset, every turn is a whole quantum.
 * @param {number} [options.leadMs]  Host ms a thread may have had more than the one that had the
 *        least and still go before its equals when its wait ends (`rejoin`); the quantum unless
 *        given.
 * @param {number} [options.soloQuantum]  Retired instructions per turn of a thread no other
 *        is ready beside, with no other executor and no deadline near (`SOLO_CLEAR_MS`); ten
 *        quanta unless given.
 * @param {number} [options.starvation]
 *        Guest milliseconds a ready thread may be passed over before it is
 *        raised above everything for one turn. Windows uses about four seconds.
 * @param {number} [options.boostMs]  Host ms of the processor such a thread stays raised for,
 *        until it waits; one at a time. Unset, the one turn.
 * @param {() => number} [options.now]  The guest's clock, for timed waits and starvation.
 * @param {(thread: any, remote: any) => { place: number, clock: number } | null}
 *        [options.sleeperOf]  by what a thread placed on `remote` may sleep there by itself
 * @param {(thread: any) => void} [options.sleeperGone]  told as one that ended is off it
 * @param {(thread: any) => void} [options.sleeperLost]  told as it is lost, its thread asleep there
 *        or not
 * @param {(deadline: number) => boolean} [options.skipTo]
 *        Moves the guest's clock to a deadline when every thread is waiting on
 *        one, and answers whether it moved -- which it does not once the
 *        clock has caught up with the host's.
 * @param {(thread: any, reason: string | null, value: number) => void} [options.onResume]
 *        Told what a parked thread is resumed with, and from which wait.
 * @param {() => number} [options.wall]  The host's clock, for how long a slice held the machine.
 * @param {(thread: any, ms: number, instructions: number, from: number) => void} [options.heldLong]
 *        Told, as it ends, of every slice that held this thread `HELD_LONG_MS` or longer: whose
 *        it was, how long, what it retired and where it began.
 * @param {() => void} [options.refreshClock]  Brings the guest's clock up to the host's: called
 *        every `CROSSINGS_PER_CLOCK` crossings of a slice, as between slices.
 * @param {() => boolean} [options.hostAnswering]  Whether a host call is still to answer
 *        through the event loop: then a turn with nothing to run here leaves at once rather
 *        than wait for the other executors, its caller waiting for both.
 * @param {import('@bottlify/cellar').Table} options.pages
 *        Retired instructions by 64 KiB page, one row per page of guest
 *        memory and a last one for anywhere else. Credited in place.
 * @param {import('@bottlify/cellar').Table} options.counters   One row of `SCHEDULER_COUNTERS`.
 * @param {import('@bottlify/cellar').Table} [options.threadTable]
 * @param {import('@bottlify/cellar').Table} [options.slowSliceTable]
 * @param {ReturnType<typeof import('./frame-waits.js').createFrameWaits>} [options.frameWaits]
 * @param {(text: string) => number} [options.intern]  A name as a dictionary id.
 * @param {{ thread: number }} [options.ids]  The run's next thread id, shared with
 *        the schedulers of the processes beside or after this one.
 * @param {boolean} [options.fillerBeside]  False keeps a thread that fills an executor on the
 *     process's own, where it began (`settleDweller`).
 * @param {import('./executor-need.js').NeedRule} [options.needRule]  When one executor more is
 *        opened and one let go.
 * @param {'spread' | 'concentrate' | 'beside' | null} [options.placement]  Where a process with
 *        executors of its own runs its threads: each on its own executor (`spread`, and
 *        none), or all taking turns on this one (`concentrate`), a debugging switch; or each
 *        with no mask of its own on the second (`beside`), the suites'.
 * @param {(thread: any) => void} [options.runsAgain]  Told as a thread that waited for a
 *        mutex begins a slice (`contention.js`).
 * @param {(count: number) => void} [options.readyChanged]  Told how many ready threads a
 *        Sleep(0) could give its turn to, as that changes (`readyCount`).
 * @param {(address: number) => ({ kind: string, access: string } | undefined)} [options.regionAt]
 *        The guest memory's region holding an address: where a stack pointer past its
 *        thread's stack lies (`leftItsStack`). Without it no overflow is told.
 * @param {(how: any) => import('./scheduling.js').Scheduling} [options.scheduling]  Who of its
 *        threads runs and for how long: a gate's own.
 * @param {(address: number) => boolean} [options.backed]  Whether memory lies behind an address
 *        of a region, whose frames come and go within it.
 */
export function createScheduler(options){
    const { cpu, switcher, quantum = 100_000, now = ()=>0, skipTo = ()=>false } = options;
    const soloQuantum = options.soloQuantum ?? quantum * 10;
    const turnMs = options.turnMs ?? 0;
    const heldLong = options.heldLong ?? null;
    const hostAnswering = options.hostAnswering ?? (()=>false);
    // The run's tables, never memory of its own: whoever builds a scheduler places them.
    const { pages, counters } = options;
    if (!pages || !counters)
    {
        throw new TypeError('createScheduler: its page table and counters are the caller\'s'
            + ' to place (options.pages, options.counters)');
    }
    /** The routines a slice does not end inside, as sorted, disjoint [start, end) spans. */
    const atomic = { starts: /** @type {number[]} */ ([]), ends: /** @type {number[]} */ ([]) };
    /** @param {number} eip */
    const insideAtomic = eip=>{
        let low = 0;
        let high = atomic.starts.length;
        while (low < high)
        {
            const middle = (low + high) >>> 1;
            if (atomic.starts[middle] <= eip)
            {
                low = middle + 1;
            }
            else
            {
                high = middle;
            }
        }
        return low > 0 && eip < atomic.ends[low - 1];
    };
    const threadTable = options.threadTable ?? null;
    const slowSliceTable = options.slowSliceTable ?? null;
    const intern = options.intern ?? (()=>-1);
    counters.set(0, 0, quantum);
    /** What a long frame waited for (`frame-waits.js`); null where no report is made. */
    const frameWaits = options.frameWaits ?? null;
    const starvation = options.starvation ?? 4000;
    /** Slices ended early for a thread of higher priority that came due. */
    let preemptions = 0;
    /** How the waits of turns for a host call's answer went (`noteHostAnswer`). */
    const hostTurns = { waits: 0, ticks: 0, unanswered: 0 };
    /** What the last slice retired, for a thread's account of whom it followed. */
    let lastSlice = 0;
    /** Whether a slice is running: a wake outside one has no slice to end. */
    let inSlice = false;
    /**
     * The last wakes of a thread that outranks the one that woke it, newest
     * last, and whether the waker gave way: what a hand-over between threads
     * of different priority is read by. Its text is made when it is read.
     */
    const recentWakes = noteRing(32);
    const RUNS_AFTER = 'runs after';
    const RUNS_ON = 'runs on executor';
    /** A step of `note` as text. @param {string} step @param {string} who @param {number} count */
    const stepText = (step, who, count)=>(step === RUNS_ON ? `${step} ${count}`
        : step === RUNS_AFTER ? `${step} ${who} (${count})` : `${step} ${who}`);
    /**
     * What a thread did last, newest last, kept on the thread: a thread that
     * has stopped for good is read by its own last steps, which a ring shared
     * with a busy pair of threads loses within a millisecond.
     *
     * @param {any} thread @param {string} step @param {string} [who]
     *     the other thread, or what it waits on @param {number} [count]
     */
    const note = (thread, step, who = '', count = 0)=>{
        const recent = thread.recent ??= noteRing(12);
        if (!recent.same(step, who, count))
        {
            recent.note(step, who, count);
        }
    };
    /** The last long gaps a short-period thread went without the processor. @type {string[]} */
    const lateGaps = [];
    /**
     * The host times the scheduler moves at every turn, in one array: a time kept in a
     * variable a closure holds, or answered by a call, is a number boxed each time. So is one
     * `Math.max` or `Math.min` is asked of, until V8's last compiler has the function, minutes
     * into a run: what every turn runs compares (`turn-tier.test.js`).
     */
    const times = new Float64Array(TIMES);
    times[SHARED_END] = -1;
    // Read in every build: two reads a slice, a few thousand slices a second,
    // and without them a report of a production run says nothing of which
    // thread the machine was spent on.
    const wall = options.wall ?? (()=>performance.now());
    /** The same by a cell, for what every turn asks (`host-clock.js`): `readWall`, `wallMs[0]`. */
    const wallMs = options.wall ? new Float64Array(1) : HOST_MS;
    const readWall = options.wall ? ()=>{
        wallMs[0] = wall();
    } : readHost;
    /** And the guest's time: `readNow`, `guestMs[UPTIME_MS]`. */
    const guestMs = options.guestTimes ?? new Float64Array(UPTIME_MS + 1);
    const readNow = options.guestTimes ? ()=>{} : ()=>{
        guestMs[UPTIME_MS] = now();
    };
    /**
     * Told what a parked thread is about to be resumed with: which wait it
     * was in and the value the call answers. The only record of that answer
     * -- the call was logged as parked when it began, and the value is put
     * straight into a register when the thread comes back.
     *
     * @type {((thread: any, reason: string | null, value: number) => void) | null}
     */
    const onResume = options.onResume ?? null;
    /**
     * The slices that held the machine longest, by the host's clock. An
     * instruction count says the engine ran past its bound; a time says a
     * frame and the sound ring waited, whether the count was over or not --
     * a slice of a hundred thousand instructions that each take a microsecond
     * is a freeze the count alone would never show. Kept few and sorted, so
     * a report names the worst offenders with where they ran.
     *
     * @type {{ ms: number, began: number, instructions: number, from: number, at: number,
     *     thread: string | null }[]}  `began` on the clock of `lateGaps`
     */
    const slowSlices = [];
    const SLOW_SLICES_KEPT = 8;
    const SLOW_SLICE_MS = 40;
    /** Every thread made, in that order, for a report and for teardown: no turn walks it.
     * @type {any[]} */
    const threads = [];
    const quantumMs = options.quantumMs ?? 0;
    /** Whether this process opens executors by need (`executor-need.js`), not as threads want. */
    const byNeed = cpu.executorsByNeed();
    /** The threads by what a turn asks of them, who of them runs and where, and its slices. */
    const { queue, choice, slices, waits, timers, among } = (options.scheduling
        ?? createScheduling)({
        run: options.run, numbers: threadFields.numbers,
        columns: threadFields.index, clock: guestMs, starvation, quantum,
        soloQuantum, turnMs, quantumMs, leadMs: options.leadMs ?? quantumMs,
        boostMs: options.boostMs ?? 0,
        executors: { open: ()=>cpu.executors(), processors: ()=>cpu.processors(),
            canOpen: index=>cpu.canOpen(index), wall: ()=>wallMs[0], byNeed,
            placement: options.placement } });
    const { isReady } = queue;
    /** Whether `thread` may run on an executor, by its mask, and on this one alone (`among.js`). */
    const { allowed: allowedOn, kept: keptHere, playedBy } = among;
    const threadRows = new SlotRows(options.run, threadFields.columns, 32, threadFields.fractions);
    /** @type {any} */
    let current = null;
    /** Whose slice runs on this executor, till its end: a thread ended in it is current no more
     * and still on the stack it was given. @type {any} */
    let onSlice = null;
    /** This scheduler, as its threads hold it. @type {any} */
    let self = null;
    // Thread ids are the run's, as a machine's are: a process started beside
    // or after this one numbers its threads on from where this one got to,
    // so no two threads of the run answer GetCurrentThreadId alike.
    const ids = options.ids ?? { thread: 1 };
    /**
     * Where the machine went, by 64 KiB page of guest code.
     *
     * A sampling profile taken at slice boundaries: the address is the one the
     * slice started at and the weight is everything it retired, so a slice that
     * ran through several pages is credited entirely to the first. Across
     * thousands of slices that averages out to where the guest actually is, and
     * it is the only account of that a release build keeps -- the translator's
     * block profile is a diagnostic run's. Coarse deliberately: a page is
     * enough to name the module, and per-address would cost an entry for
     * every basic block the guest ever entered.
     *
     * One add into a flat array, indexed by page: no map, no bound to hit,
     * nothing to sort here. Whoever reads it sorts it on their own thread.
     * An address past the array's span -- the guest jumped somewhere that is
     * not memory -- is credited to the last entry.
     *
     * @param {number} address @param {number} instructions
     */
    const creditPage = (address, instructions)=>{
        const page = Math.floor((address >>> 0) / PAGE);
        pages.add(page < pages.rows - 1 ? page : pages.rows - 1, 0, instructions);
    };
    let expiries = 0;
    /**
     * Threads whose stack pointer has been seen outside the stack they were
     * given, and the worst one.
     *
     * A stack that overflows into whatever is under it corrupts silently: the
     * thread below loses its locals and its return addresses, and what fails is
     * that thread, later, at an address holding no code. Nothing said how much
     * of its stack a thread was using, so a run that ended in a wild stack
     * pointer offered no way to tell an overflow from a corrupted frame. This
     * is that fact, measured once a turn.
     *
     * @type {string[]}
     */
    const escaped = [];
    /** @type {Map<any, number>} */
    const lowWater = new Map();
    /**
     * What a stack pointer off its thread's stack is to be told of. Translated
     * code writes through esp without testing the page (cork's `looseStacks`), so
     * a push that runs out of its stack goes on through whatever lies below, the
     * other stacks and the engine's own tables among it.
     *
     * In no memory esp may be a number the program keeps there, as Windows allows,
     * which looks at esp only where it has something to dispatch: from then on
     * every store through esp is tested, and one that is a push faults at once.
     * Below its stack in another thread's, or in memory the guest may not write, a
     * push may have been before anybody looked: the process stops on the overflow.
     * A stack the program made itself -- a fiber's, in memory it allocated -- is
     * writable memory of another kind (roadmap/decisions.md A285).
     *
     * @param {any} thread @param {number} esp
     */
    const leftItsStack = (thread, esp)=>{
        if (options.regionAt === undefined)
        {
            return;
        }
        const region = options.regionAt(esp);
        if (region === undefined || options.backed?.(esp) === false)
        {
            cpu.testStacks(`${thread.name}'s stack pointer at 0x${esp.toString(16)}, in no memory`);
        }
        else if (esp < thread.stackLimit
            && (region.kind === 'stack' || !region.access.includes('w')))
        {
            tellOverflow(thread, esp);
        }
    };
    /** @type {Set<any>} */
    const overflowed = new Set();
    /** @type {{ told: (thread: any) => void, within: { readonly size: number } | null }[]} */
    const onExpiry = [];

    // A thread parked on a host call that has not answered is not a candidate.
    // It is stopped on `hlt` with nothing of its own to run, and counting it as
    // ready is what kept `soonest()` below out of reach: with one such thread
    // the scheduler always had someone to give a turn to, so it never moved the
    // clock to the next deadline and every timed wait in the guest expired in
    // host time instead of guest time.
    //
    // Nor is a suspended one. Suspension is a count beside the state rather
    // than a state of its own: a thread suspended in the middle of a wait is
    // still in that wait, with its deadline, and has to come back to it.
    /**
     * How many are ready, as last told (`readyChanged`): read by the
     * guest's Sleep, which returns at once while it is zero and crosses into the host
     * otherwise: what one could give its turn to, a thread of any priority (decisions.md A314).
     * Told at each slice's start, as a turn chooses, and as a thread is woken,
     * made, suspended or resumed; what else changes it counts at the next turn, or once a
     * Sleep(0) has crossed for nothing (`readyNow`).
     */
    let readyTold = -1;
    const publishReady = ()=>{
        if (!options.readyChanged)
        {
            return;
        }
        const count = queue.ready();
        if (count !== readyTold)
        {
            readyTold = count;
            options.readyChanged(count);
        }
    };

    /**
     * Where a thread's stack pointer stood at the end of its slice.
     *
     * Read once a turn rather than per instruction: an overflow is not a moment
     * but a direction of travel, and a turn's resolution is enough to see it.
     *
     * @param {any} thread
     */
    const watchStack = thread=>{
        if (thread.stackBase === undefined || thread.stackLimit === undefined)
        {
            return;
        }
        const esp = cpu.stackPointer();
        const low = lowWater.get(thread);
        if (low === undefined || esp < low)
        {
            lowWater.set(thread, esp);
        }
        if (esp < thread.stackLimit || esp > thread.stackBase)
        {
            noteEscape(thread, esp);
            // Under 64 KiB no program has memory: esp is a number there, a counter of the code's.
            if (esp >= NO_MEMORY_BELOW)
            {
                leftItsStack(thread, esp);
            }
        }
    };
    /** A thread's first stack pointer outside its stack. @param {any} thread @param {number} esp */
    const noteEscape = (thread, esp)=>{
        if (!escaped.some(entry=>entry.startsWith(`${thread.name}:`)))
        {
            escaped.push(`${thread.name}: esp 0x${esp.toString(16)} outside`
                + ` 0x${(thread.stackLimit >>> 0).toString(16)}`
                + `..0x${(thread.stackBase >>> 0).toString(16)}`);
        }
    };
    /**
     * Stops the process on a thread's stack overflow, once: its stack pointer past
     * the bottom of its stack, where no stack of its own lies.
     *
     * @param {any} thread @param {number} esp
     */
    const tellOverflow = (thread, esp)=>{
        if (overflowed.has(thread))
        {
            return;
        }
        overflowed.add(thread);
        cpu.raiseFault({ name: 'stack overflow', eip: cpu.eip(),
            detail: `${thread.name}'s stack pointer 0x${esp.toString(16)} is past the`
                + ` bottom of its stack (0x${(thread.stackLimit >>> 0).toString(16)}),`
                + ' where no stack of its own lies' });
    };

    /**
     * The blocked threads' timed waits, by the id each thread holds
     * (`waitId`), and the thread under each: the soonest is read every turn
     * and the ones passed are taken in order, with no walk over the threads.
     * A thread whose call the host holds has its call's there (`parkUntil`).
     */
    /** @type {any[]} */
    const waitingThreads = [];

    /** The ms of each of the last seconds in which two or more could run, by its number's rest. */
    const togetherMs = new Float64Array(TOGETHER_SECONDS);
    /** And the per cent of each second of the run: where an executor more was wanted, how long. */
    const togetherShares = new Uint8Array(SHARES_KEPT);
    /**
     * Of those seconds: the last, their sum, the most it came to and the second that was at; and
     * the second of the run's first slice.
     */
    const together = { last: 0, sum: 0, most: 0, mostAt: 0, first: 0 };
    /** The last second's share as it stands: written as the second ends, and for a report. */
    const shareSecond = ()=>{
        const at = together.last - together.first;
        if (at >= 0 && at < SHARES_KEPT)
        {
            togetherShares[at] = Math.min(100, togetherMs[together.last % TOGETHER_SECONDS] / 10);
        }
    };
    /** A slice in which others could run too. @param {number} began @param {number} ms */
    const noteTogether = (began, ms)=>{
        const second = Math.floor(began / 1000);
        if (second > together.last)
        {
            shareSecond();
            const from = Math.max(together.last, second - TOGETHER_SECONDS) + 1;
            for (let at = from; at <= second; at++)
            {
                togetherMs[at % TOGETHER_SECONDS] = 0;
            }
            together.last = second;
            together.sum = togetherMs.reduce(sumOf, 0);
        }
        togetherMs[second % TOGETHER_SECONDS] += ms;
        together.sum += ms;
        if (together.sum > together.most)
        {
            together.most = together.sum;
            together.mostAt = second;
        }
    };

    /**
     * A due time the clock honours whether or not a thread is waiting for it.
     *
     * A waitable timer is not a property of the wait that happens to arrive
     * after it is armed: the object becomes signalled when its due time comes
     * round, releasing whoever is already parked on it, and a periodic one
     * re-arms on its own clock with no thread present. So the due time is
     * registered here, with the same clock the scheduler already moves for
     * timed waits, and the callback is what signals the object.
     *
     * A callback that re-arms itself for the next period is `period`
     * milliseconds on; zero means fire once. Both are kept under the timer's
     * id, which is its token.
     */
    /** @type {number[]} */
    const timerPeriods = [];
    /** @type {((nextDue: number) => void)[]} */
    const timerFires = [];
    /** The time `expire` runs at, in a cell its visits read. */
    const expiringAt = new Float64Array(1);

    /** The soonest deadline, a wait's or a timer's, or Infinity. */
    const readDue = ()=>{
        const wait = waits.soonest();
        const timer = timers.soonest();
        times[DUE] = wait < timer ? wait : timer;
    };
    /** The same, null for none. */
    const soonest = ()=>{
        readDue();
        const due = times[DUE];
        return due === Infinity ? null : due;
    };

    /**
     * A timer come due. A periodic one moves on to the next period boundary
     * after now - a timer nobody waited on for a while signalled once, not
     * once per period missed; a one-shot is gone before it is told.
     *
     * @param {number} token @param {number} due
     */
    const fireTimer = (token, due)=>{
        const fire = timerFires[token];
        const period = timerPeriods[token];
        if (period > 0)
        {
            // On a whole millisecond, wherever between two it was first set for (`dueAfter`).
            due = dueAfter(due, (Math.floor((expiringAt[0] - due) / period) + 1) * period);
            timers.move(token, due);
        }
        else
        {
            timerFires[token] = NO_FIRE;
            timers.release(token);
        }
        fire(due);
    };

    /**
     * A timed wait run out: the thread runs again and its call answers that
     * the time ran out. Whoever put it on a waiter list is told, so the list
     * does not keep a thread that has stopped waiting.
     *
     * @param {number} id
     */
    const expireWait = id=>{
        const thread = waitingThreads[id];
        if (thread.state !== ThreadState.BLOCKED)
        {
            // The host's to answer (`parkUntil`): it looks at the clock itself.
            return;
        }
        frameWaits?.ended(thread, thread.waitingOn ?? '?', 'its time',
            threadFields.numbers(thread)[BLOCKED_AT], wallMs[0]);
        thread.waitResult = thread.timeoutResult ?? 0;
        thread.state = ThreadState.READY;
        threadFields.numbers(thread)[READY_SINCE] = expiringAt[0];
        thread.waitingOn = null;
        choice.rejoin(thread);
        expiries++;
        for (let at = 0; at < onExpiry.length; at++)
        {
            const { told, within } = onExpiry[at];
            if (within === null || within.size > 0)
            {
                told(thread);
            }
        }
    };

    /**
     * Fires every timer and ends every timed wait whose deadline has passed,
     * each in the order of its due time.
     *
     * A timed wait that expires is not a failure: it is a result a program
     * acts on rather than an error it reports (`expireWait`).
     */
    const expire = ()=>{
        readNow();
        const at = guestMs[UPTIME_MS];
        readDue();
        if (at < times[DUE])
        {
            return;
        }
        expiringAt[0] = at;
        // What was posted was so before the time ran out.
        cpu.takePosts();
        frameWaits === null || readWall();
        // Timers first: one of them may signal an object and wake a waiter,
        // and that wake has to be visible to the selection this turn makes.
        // A timer cancelled from inside another's callback is not fired.
        timers.takeDue(at, fireTimer);
        waits.takeDue(at, expireWait);
    };

    /** What `resumeOf` answers: one record, read by the switch it is handed to at once. */
    const resumed = { eip: 0, esp: /** @type {number | null} */ (null),
        returnValue: /** @type {any} */ (0), inStub: false, registers: /** @type {any} */ (null) };
    /**
     * Where a thread continues when it is not where it stopped: a parked one
     * goes back with what its wait produced, applied by the switch.
     *
     * @param {any} next
     */
    const resumeOf = next=>{
        // A thread that parked was stopped mid-call: put it back where it
        // belongs, carrying whatever its wait produced. Deciding that here
        // and applying it inside the switch means it happens exactly once,
        // after the thread's own state has been saved -- which matters most
        // when the thread coming back is the one already on the CPU.
        if (next.parkedReturn === null || next.parkedReturn === undefined)
        {
            return null;
        }
        // What the call that parked owes once its wait has ended (an
        // out-parameter only the end of the wait can fill, or an answer),
        // done before the thread runs again; it answers the call, given
        // what the wait answered.
        const owed = next.whenResumed;
        let returnValue = next.waitWhole ?? next.waitResult ?? 0;
        if (owed)
        {
            next.whenResumed = null;
            returnValue = owed(returnValue);
        }
        resumed.eip = next.parkedReturn;
        resumed.esp = next.resumeStack ?? null;
        resumed.returnValue = returnValue;
        resumed.inStub = next.parkedInStub === true;
        // Only a thread sent into code that reads more than its stack
        // carries these: an exception handler's block.
        resumed.registers = next.resumeRegisters ?? null;
        onResume?.(next, next.lastWaitingOn ?? null, typeof returnValue === 'bigint'
            ? Number(BigInt.asUintN(32, returnValue)) : returnValue >>> 0);
        next.parkedReturn = null;
        next.parkedInStub = false;
        next.resumeStack = null;
        next.waitResult = null;
        next.waitWhole = null;
        next.resumeRegisters = null;
        return resumed;
    };

    /** The name of a thread there is or was, for a report. @param {number} id */
    const nameOf = id=>{
        for (let at = 0; at < threads.length; at++)
        {
            if (threads[at].id === id)
            {
                return threads[at].name ?? '?';
            }
        }
        return '?';
    };
    /** A gap long enough to be heard: who ran in it. @param {any} next @param {number} gap */
    // cold: a short-period thread kept off for LATE_GAP_MS.
    const tellGap = (next, gap)=>{
        next.lateGaps = (next.lateGaps ?? 0) + 1;
        /** @type {Map<string, number>} */
        const held = new Map();
        let outside = 0;
        // cold: the same.
        slices.endedSince(threadFields.numbers(next)[LAST_RAN], (id, ms, before)=>{
            const name = nameOf(id);
            held.set(name, (held.get(name) ?? 0) + ms);
            outside += before;
        });
        // cold: the same.
        const by = [...held].map(([name, ms])=>`${name}:${Math.round(ms)}`).join(',');
        lateGaps.push(`${next.name}@${Math.round(wallMs[0])}+${Math.round(gap)} ${by} out:${
            Math.round(outside)}`);
        if (lateGaps.length > 32)
        {
            lateGaps.shift();
        }
    };
    /** How long `next` went without the processor, as its slice begins at the clock's last
     * read. @param {any} next */
    const noteGap = next=>{
        // A mixer that waits in short periods can drain its output if a
        // gap lasts longer than the sound it wrote ahead.
        if (!next.shortWait)
        {
            return;
        }
        const lastRan = threadFields.numbers(next)[LAST_RAN];
        if (lastRan === -Infinity)
        {
            return;
        }
        const t = wallMs[0];
        const gap = t - lastRan;
        if (next.worstGap === undefined || gap > next.worstGap)
        {
            next.worstGap = Math.max(0, gap);
        }
        if (gap >= LATE_GAP_MS)
        {
            tellGap(next, gap);
        }
    };

    let needTurns = 0;
    /** `stood` ms threads stood ready beside slices here, `needed` where another executor would
     * have freed one. @param {number} at @param {number} stood @param {boolean} needed */
    const noteStood = (at, stood, needed)=>{
        noteTogether(at, stood);
        needed && need.waited(stood);
    };
    /** That since this was last told. @param {number} at */
    const tellStood = at=>{
        const stood = slices.stoodFor();
        if (stood > 0)
        {
            noteStood(at, stood, slices.needed());
        }
    };
    /** Each thread suspended again in a turn it was resumed in was passed over (`resume`). */
    const passOver = ()=>{
        const passedOver = queue.passedOver();
        for (let i = 0; i < passedOver.count; i++)
        {
            passedOver.items[i].passedSuspended = (passedOver.items[i].passedSuspended ?? 0) + 1;
        }
    };
    /** A slice of some length, told of and kept where it is of the longest.
     * @param {any} thread @param {number} instructions @param {boolean} away */
    const tellLong = (thread, instructions, away)=>{
        const { of } = slices;
        const held = of[HELD];
        // Another executor's slice held its own thread, not this one.
        if (held >= HELD_LONG_MS && !away)
        {
            heldLong?.(thread, held, instructions, of[FROM]);
        }
        if (held < SLOW_SLICE_MS || slowSlices.length === SLOW_SLICES_KEPT
            && held <= slowSlices[slowSlices.length - 1].ms)
        {
            return;
        }
        slowSlices.push({ // cold: a slice of forty milliseconds.
            ms: held, began: of[BEGAN], instructions, from: of[FROM], at: of[TO],
            thread: thread.name ?? null });
        slowSlices.sort(byLength);
        slowSlices.length = Math.min(slowSlices.length, SLOW_SLICES_KEPT);
        if (!slowSliceTable)
        {
            return;
        }
        for (let i = 0; i < slowSlices.length; i++)
        {
            const slice = slowSlices[i];
            slowSliceTable.set(i, 0, slice.ms * 1e6);
            slowSliceTable.set(i, 1, slice.instructions);
            slowSliceTable.set(i, 2, slice.from);
            slowSliceTable.set(i, 3, slice.at);
            slowSliceTable.set(i, 4, intern(slice.thread ?? '?'));
        }
        slowSliceTable.use(slowSlices.length);
    };
    /**
     * What a slice of `next` came to, told of in `slices.of` (`scheduling.js`, which counts it):
     * the thread to the back of the queue if it used its quantum and is still runnable. What a
     * report alone asks for is kept there too, or told in a function of its own: this one is run
     * at every turn, and what an engine keeps of it compiled goes by its variables and ways out.
     *
     * @param {any} next @param {number} instructions
     * @param {number} did  with its work past them
     * @param {Placement | null} on  the executor it ran on, null for this one
     */
    const account = (next, instructions, did, on)=>{
        const away = on !== null;
        const crossed = next.crossings - next.crossingsAt;
        next.crossingsAt = next.crossings;
        readNow();
        const said = slices.closes(next, instructions, did, crossed,
            (away ? ENDS.ELSEWHERE : 0) | (next === dweller ? ENDS.DWELLS : 0)
            | (next.crossings > 0 ? ENDS.CALLS : 0)
            | ((needTurns & NEED_TURNS) === 0 ? ENDS.LOOKS : 0), wallMs[0]);
        // Resumed during the slice and suspended again by its end: passed over at a choice it
        // could have had (`resume`).
        next.passedSuspended = 0;
        passOver();
        if (away && next.home !== on.remote.index)
        {
            need.used(on.remote.index, slices.of[HELD]);
        }
        // Once in some milliseconds, or as others stand there than before.
        if ((said & SAYS.TOLD) !== 0)
        {
            noteStood(slices.of[BEGAN], slices.told(0), (said & SAYS.NEEDED) !== 0);
        }
        if ((said & SAYS.TOLD_WITH_IT) !== 0)
        {
            noteStood(slices.of[BEGAN], slices.told(1), (said & SAYS.NEEDED_WITH_IT) !== 0);
        }
        creditPage(slices.of[FROM], instructions);
        counters.add(0, 1, 1);
        if ((said & SAYS.LONG) !== 0)
        {
            tellLong(next, instructions, away);
        }
    };

    /**
     * The thread each of the process's other executors is running, in the
     * order they were placed: the executor, when and where its slice began,
     * what this executor had retired by then (`hereFrom`), and whether this
     * executor, left nothing to run, has called it back (`recalled`).
     *
     * A list walked by index, of one record per executor kept for the run
     * (`placementOf`): a turn walks it several times, and a Map's iterators,
     * its entries and a record a placement were garbage at every turn.
     *
     * @typedef {{ remote: any, thread: any, began: number, from: number, hereFrom: number,
     *     recalled: boolean, takenAt: number }} Placement
     * @type {Placement[]}
     */
    const placed = [];
    /** Each executor's record, by its index. @type {Placement[]} */
    const placements = [];
    /**
     * The record of executor `remote`, made at its first placement: an executor
     * closed while idle and opened again is another at the same index.
     * @param {any} remote
     */
    const placementOf = remote=>{
        const on = placements[remote.index] ??= { remote, thread: null, began: 0,
            from: 0, hereFrom: 0, recalled: false, takenAt: -1 };
        on.remote = remote;
        return on;
    };
    /** The most threads the other executors ran at once (`ranOnExecutors`). */
    let mostPlaced = 0;
    /** Whether `thread` runs on one of the other executors now. @param {any} thread */
    const placedElsewhere = thread=>queue.on(thread) !== 0;
    /** Slices run on the other executors, and the most threads running at once, this one's included. */
    let executorSlices = 0;
    let mostAtOnce = 0;
    const handovers = createHandovers(wallMs);
    /**
     * Where this thread's time went while the process had other executors, in
     * milliseconds: its own slices (`hereMs`, which hold the answers given at
     * its crossings), answering the others (`answerMs`), waiting for them with
     * nothing to run here (`waitMs`, in `waits` of them), and its caller's between turns
     * (`betweenMs`). And the others' side of it: from each of their slices'
     * start to its end taken here (`heldMs`, against the time the executor
     * itself reports in its slices), and from that to its next start (`gapMs`).
     * And the instructions retired on this one (`hereRetired`) and on the
     * others (`elsewhereRetired`), whichever threads they were, and the calls
     * into the host the others' threads made (`crossings`), each answered here
     * (`answers` counts the passes that answered them), those of them answered
     * inside a slice of this one's (`crossingsInTurn`).
     */
    const sharedTime = { hereMs: 0, answerMs: 0, waitMs: 0, waits: 0, answers: 0, crossings: 0,
        crossingsInTurn: 0, turns: 0,
        betweenMs: 0, heldMs: 0, gapMs: 0, gaps: 0, hereRetired: 0, elsewhereRetired: 0,
        // Counts by bound in ms: the gaps before another executor's next slice,
        // and this executor's own turns.
        gapsUnder: { '0.05': 0, '0.2': 0, '1': 0, '5': 0, '20': 0, more: 0 },
        hereUnder: { '0.05': 0, '0.2': 0, '1': 0, '5': 0, '20': 0, more: 0 } };
    /**
     * How long a thread whose wait was ended stood before it ran: here to its first instruction,
     * elsewhere until its slice was given to the other executor, whose own part is in its account
     * (`takenAfter`). Counts by `WAKE_BOUNDS_US` and past the last.
     */
    const wakes = { here: { count: 0, ms: 0, under: new Array(WAKE_BOUNDS_US.length + 1).fill(0) },
        elsewhere: { count: 0, ms: 0, under: new Array(WAKE_BOUNDS_US.length + 1).fill(0) } };
    /** @param {any} thread @param {typeof wakes.here} into @param {number} at  it runs since */
    const noteWoken = (thread, into, at)=>{
        thread.stoodWoken = false;
        const ms = at - threadFields.numbers(thread)[WOKEN_AT];
        into.count++;
        into.ms += ms;
        let under = 0;
        while (under < WAKE_BOUNDS_US.length && ms * 1000 >= WAKE_BOUNDS_US[under])
        {
            under++;
        }
        into.under[under]++;
    };
    /** @param {Record<string, number>} buckets @param {number} ms */
    const bucket = (buckets, ms)=>{
        const key = ms < 0.05 ? '0.05' : ms < 0.2 ? '0.2' : ms < 1 ? '1' : ms < 5 ? '5'
            : ms < 20 ? '20' : 'more';
        buckets[key]++;
    };
    /**
     * The last threads placed on another executor, each with its calls into the
     * host a hundred thousand instructions when it went (`?`: not yet measured),
     * and the processors traded: a ring written over in turn, said when asked.
     *
     * @type {{ name: string, index: number, rate: number, seen: boolean,
     *     trade: string | null }[]}
     */
    const placementRing = Array.from({ length: 16 },
        ()=>({ name: '', index: 0, rate: 0, seen: false, trade: /** @type {string | null} */ (null) }));
    let placementAt = 0;
    /** @returns {string[]} the ring, oldest first */
    const recentPlacements = ()=>{
        /** @type {string[]} */
        const said = [];
        for (let back = Math.min(placementAt, placementRing.length); back > 0; back--)
        {
            const record = placementRing[(placementAt - back) % placementRing.length];
            said.push(record.trade ?? `${record.name}>${record.index} x${(record.rate * 100_000)
                .toFixed(1)}${record.seen ? '' : '?'}`);
        }
        return said;
    };
    /** Format only when asked. Most runs never ask for the last thousand recalls.
     * @type {{ name: string, instructions: number, beside: number, turns: boolean }[]} */
    const recallRing = [];
    let recallAt = 0;
    const recentRecalls = ()=>{
        const rows = [];
        for (let back = recallRing.length; back > 0; back--)
        {
            const row = recallRing[(recallAt - back) % recallRing.length];
            rows.push(`${row.name} ${row.instructions}/${row.beside} `
                + (row.turns ? 'turns' : 'beside'));
        }
        return rows.join(' | ');
    };
    /** Runs elsewhere called back, and of them counted as taking turns, by thread name. */
    const recalls = new Map();
    /** Set while they are answered: an answer's own trap does not answer again. */
    let answering = false;
    /**
     * While another executor's call is answered here, `current` is its caller:
     * the thread whose registers this executor's processor holds is kept here,
     * and whether its slice was running.
     */
    let onProcessor = /** @type {{ thread: any, inSlice: boolean } | null} */ (null);
    /** Set while this executor's thread runs a long turn with the others free (`runHere`). */
    let soloShared = false;
    /** Set while a turn among ready threads runs past a quantum (`turnMs`). */
    let longTurn = false;
    /** Threads made ready in the call being answered, an executor idle for each. @type {any[]} */
    const woken = [];
    /** Set when another executor's call, answered inside this one's slice, made a thread ready. */
    let readiedInAnswer = false;

    /** @param {any} thread @param {any} other  the thread on the processor, or null */
    const ranksAbove = (thread, other)=>other !== null
        && absolutePriority(thread.priority) > absolutePriority(other.priority);

    /** Whether an executor with nothing to run may have `thread`, this one among them while it
     * answers another's call. @param {any} thread */
    const anyIdleFor = thread=>{
        const remotes = cpu.executors();
        for (let at = 0; at < remotes.length; at++)
        {
            if (!remotes[at].busy() && allowedOn(thread, remotes[at].index))
            {
                return true;
            }
        }
        return !heldProcessor.inSlice && allowedOn(thread, 0);
    };

    /**
     * A thread made ready during a long turn here that one of the other
     * executors is free to run ends the turn, so it starts there now rather
     * than at the turn's end. One made ready during a turn among ready threads
     * that runs past a quantum ends it too, at the running thread's next call
     * into the host, as Windows' boost of a thread its wait let go puts it
     * ahead of the one that let it go: the turn is long for threads that only
     * compute, and a thread woken by another -- a loader's event for the
     * thread that draws -- waited out a quarter of a millisecond, the loading
     * screen of a game a fifth slower in frames. One of a higher priority than
     * the running thread ends any turn, a solo one too.
     *
     * @param {any} thread
     */
    const noteReady = thread=>{
        publishReady();
        if (inSlice && answering)
        {
            // Made ready by another executor's call answered inside this one's
            // slice: weighed once the answers are given (`answerExecutors`). But the one that made
            // the call is out of its slice by then: it is weighed here.
            readiedInAnswer = true;
            if (thread !== current && thread.state === ThreadState.READY
                && !(thread.suspendCount > 0) && ranksAbove(thread, current) && !anyIdleFor(thread))
            {
                cpu.stop();
            }
            return;
        }
        if (!inSlice || thread === current
            || thread.state !== ThreadState.READY || thread.suspendCount > 0)
        {
            return;
        }
        const remotes = cpu.executors();
        let canMove = false;
        for (let at = 0; at < remotes.length; at++)
        {
            const remote = remotes[at];
            if (remote.busy())
            {
                continue;
            }
            if (allowedOn(thread, remote.index))
            {
                // Started there as this call ends (`startWoken`).
                woken.push(thread);
                return;
            }
            canMove ||= current !== null && allowedOn(current, remote.index);
        }
        if (longTurn || ranksAbove(thread, current))
        {
            longTurn = false;
            cpu.stop();
            return;
        }
        // One that may run only here, readied in the slice of one that may run
        // on an executor left free: the slice ends, and the turn's choice puts
        // the two each where it may run (`decide`). A game's main thread,
        // pinned to the first processor, woke a worker and waited for it; the
        // worker, running here, woke it in turn and went on, and the main
        // thread waited out the worker's turn with the other executor idle.
        if (canMove && allowedOn(thread, 0) && !keptHere(current))
        {
            soloShared = false;
            cpu.stop();
        }
    };
    /** The bell's count when they were last answered. */
    let answeredAt = -1;
    /** Their asks inside a slice here put off to the next back edge (`beforeTrap`). */
    let putOff = 0;

    /** The executor with the highest number that ever played another's processor. */
    let mostPlayed = 0;
    /** Trades made, either way. */
    let trades = 0;
    /**
     * Trades the processor this executor plays with the one executor `index`
     * plays; false while that one still runs a thread, which then gives it
     * up at its slice's end and takes nothing new (`tradeWanted`).
     *
     * @param {any[]} remotes @param {number} index
     */
    const trade = (remotes, index)=>{
        if (remotes.some(remote=>remote.index === index && remote.busy()))
        {
            among.trades(index);
            return false;
        }
        const here = playedBy(0);
        among.plays(0, playedBy(index));
        among.plays(index, here);
        mostPlayed = Math.max(mostPlayed, index);
        // What `cpuid` names on each, as GetCurrentProcessorNumber answers
        // (`processorOf`): a thread pinned to a processor reads its number there.
        cpu.playProcessor(playedBy(0) === 0 ? undefined : playedBy(0));
        remotes.find(remote=>remote.index === index)?.playProcessor?.(
            here === index ? undefined : here);
        among.trades(-1);
        trades++;
        const record = placementRing[placementAt++ % placementRing.length];
        record.name = '';
        record.trade = `processor ${playedBy(0)} here, ${here} on e${index}`;
        return true;
    };

    /**
     * This executor keeps itself for the host's answers while a live thread is
     * pinned to its processor (`freeTarget`): it plays another executor's
     * processor and that one plays its own, one pair traded at a time. A
     * program asking which processor it is on is told the one played
     * (`processorOf`), within its mask as before; `cpuid`'s APIC id stays the
     * executor's own.
     *
     * @param {any[]} remotes
     */
    const playPinned = (/** @type {any[]} */ remotes)=>{
        const want = freeTarget(remotes);
        const here = playedBy(0);
        if (here === want)
        {
            among.trades(-1);
            return;
        }
        // One pair traded at a time: back to its own first, then to the one wanted.
        trade(remotes, here !== 0 ? here : want);
    };

    /**
     * The processor this executor plays to keep itself for the host's answers,
     * while a live thread is pinned to its own -- a game's main
     * thread, pinned to the first processor, whose guest code took four tenths
     * of this executor while the render thread on another waited for its
     * answers half of its time: the one of an open executor that the fewest
     * live threads' masks name, kept while no thread is pinned to it. 0 where
     * no thread is pinned to the first processor, or none is open.
     *
     * @param {any[]} remotes
     */
    const freeTarget = remotes=>{
        const here = playedBy(0);
        if (queue.pinnedTo(0) === 0)
        {
            return 0;
        }
        if (here !== 0 && isOpen(remotes, here) && queue.pinnedTo(here) === 0)
        {
            return here;
        }
        let best = 0;
        let named = Infinity;
        for (const remote of remotes)
        {
            const count = queue.naming(remote.index);
            if (count < named)
            {
                best = remote.index;
                named = count;
            }
        }
        return best;
    };

    const need = createExecutorNeed(options.needRule);
    /** The executor asked for by need and not open yet, 0 for none. */
    let needOpening = 0;
    /** What the report says of it: the last openings and closings, and the threads that spin. */
    const needs = {
        changes: /** @type {{ at: number, index: number, opened: boolean, share: number }[]} */ ([]),
        soonAgain: 0,
        spun: /** @type {Map<string, number>} */ (new Map()),
    };
    /** Whether executor `index` was closed a moment before `at`. @param {number} index @param {number} at */
    const closedJustBefore = (index, at)=>needs.changes.some(one=>one.index === index
        && !one.opened && at - one.at < SOON_AGAIN_MS);
    /** @param {number} index @param {boolean} opened */
    const noteNeed = (index, opened)=>{
        readWall();
        const at = wallMs[0];
        if (opened && closedJustBefore(index, at))
        {
            needs.soonAgain++;
        }
        needs.changes.push({ at, index, opened, share: need.share() });
        if (needs.changes.length > NEEDS_KEPT)
        {
            needs.changes.shift();
        }
        need.changed();
    };
    /**
     * At a window's end, what each thread ran in it: its home is in use. Counts too each that ran
     * nearly all of it with no call into the host: one that spins stands ready as one that
     * computes does, and may have had an executor opened for nothing. The report names them; the
     * rule cannot tell them.
     *
     * @param {number} took
     */
    const noteWindow = took=>{
        for (let at = 0; at < threads.length; at++)
        {
            const thread = threads[at];
            const row = threadFields.numbers(thread);
            if (thread.home > 0)
            {
                need.used(thread.home, row[CPU] - row[WINDOW_CPU]);
            }
            if (row[CPU] - row[WINDOW_CPU] >= took * SPINS_SHARE
                && thread.crossings === row[WINDOW_CROSSED])
            {
                const name = thread.name ?? '?';
                needs.spun.set(name, (needs.spun.get(name) ?? 0) + 1);
            }
            row[WINDOW_CPU] = row[CPU];
            row[WINDOW_CROSSED] = thread.crossings;
        }
    };
    /** Whether a thread waiting for nothing may run on `index`, not here. @param {number} index */
    const heldByMask = index=>threads.some(thread=>thread.state !== ThreadState.TERMINATED
        && thread.state !== ThreadState.BLOCKED && thread.affinityMask !== undefined
        && !allowedOn(thread, 0) && allowedOn(thread, index));
    /**
     * The thread that fills an executor, and the one it lives on, not the process's own: that one
     * plays the graphics' rings, answers the host's calls and has the short threads' visits, all
     * of which a game's main thread waited for there. Found by its last windows (`FILLS`), alone
     * at it: two such have an executor each as it is.
     * @type {any}
     */
    let dweller = null;
    let dwellsOn = 0;
    /** The windows running through which it called the host more often than `HOST_BOUND`. */
    let windowsBound = 0;
    let dwellerMoves = 0;
    /** The one that may be it, and for how many windows; the windows it no longer filled.
     * @type {any} */
    let filling = null;
    let windowsFilled = 0;
    let windowsRested = 0;
    /**
     * Host ms `thread` ran in the window of `took` that ends at `at`, a slice still out with it.
     * @param {any} thread @param {number} at @param {number} took
     */
    const ranInWindow = (thread, at, took)=>{
        const row = threadFields.numbers(thread);
        let ran = row[CPU] - row[WINDOW_CPU];
        for (let which = 0; which < placed.length; which++)
        {
            const { thread: its, began, remote } = placed[which];
            ran += its === thread ? at - began - (remote.sleptMs?.() ?? 0) : 0;
        }
        return Math.min(ran, took);
    };
    /**
     * Whether `thread` called the host more often than `HOST_BOUND` through the window: not at its
     * last moment, a burst's. By the time it ran, as a slice still out has told no instructions.
     * @param {any} thread @param {number} at @param {number} took
     */
    const boundInWindow = (thread, at, took)=>{
        const row = threadFields.numbers(thread);
        return thread.crossings - row[WINDOW_CROSSED]
            > ranInWindow(thread, at, took) * row[RATE] * HOST_BOUND;
    };
    /** @param {any[]} remotes @param {number} at @param {number} took  the window's host ms */
    const settleDweller = (remotes, at, took)=>{
        let fills = null;
        let filled = 0;
        for (let which = 0; which < threads.length; which++)
        {
            if (threads[which].state !== ThreadState.TERMINATED
                && ranInWindow(threads[which], at, took) >= took * FILLS)
            {
                fills = threads[which];
                filled++;
            }
        }
        if (dweller !== null)
        {
            windowsRested = ranInWindow(dweller, at, took) >= took * FILLS / 2 ? 0
                : windowsRested + 1;
            windowsBound = boundInWindow(dweller, at, took) ? windowsBound + 1 : 0;
            if (windowsRested < FILLS_FOR && windowsBound < FILLS_FOR
                && dweller.state !== ThreadState.TERMINATED && isOpen(remotes, dwellsOn)
                && allowedOn(dweller, dwellsOn))
            {
                return;
            }
            dweller = null;
            among.lives(null, 0);
        }
        windowsFilled = filled === 1 && fills === filling ? windowsFilled + 1 : filled;
        filling = filled === 1 && !boundInWindow(fills, at, took) ? fills : null;
        if (filling === null || windowsFilled < FILLS_FOR)
        {
            return;
        }
        for (let which = 0; which < remotes.length; which++)
        {
            if (allowedOn(filling, remotes[which].index))
            {
                // It runs well here meanwhile: it goes once its code is there.
                if (!cpu.codeOn(remotes[which].index))
                {
                    return;
                }
                dweller = filling;
                dwellsOn = remotes[which].index;
                among.lives(dweller, dwellsOn);
                dweller.ranHere = false;
                dwellerMoves++;
                windowsRested = 0;
                windowsBound = 0;
                return;
            }
        }
    };
    let needLooked = -1;
    /** Ends a window of the need once it is over, and lets an executor go that is spare. */
    const lookAtNeed = ()=>{
        readWall();
        const at = wallMs[0];
        tellStood(at);
        const remotes = cpu.executors();
        if (needOpening !== 0 && (isOpen(remotes, needOpening) || !cpu.wantExecutor(needOpening)))
        {
            needOpening = 0;
        }
        need.glance(at, needOpening !== 0);
        if (!need.over(at))
        {
            return;
        }
        if (needLooked >= 0)
        {
            if (options.fillerBeside !== false)
            {
                settleDweller(remotes, at, at - needLooked);
            }
            noteWindow(at - needLooked);
        }
        needLooked = at;
        need.look(at, remotes, needOpening !== 0);
        for (let last = remotes.length - 1; last >= 0; last--)
        {
            const { index } = remotes[last];
            // One with a thread out on it is asked about again at the next window.
            if (need.spare(index) && !heldByMask(index)
                && !placed.some(on=>on.remote.index === index) && cpu.releaseExecutor(index))
            {
                noteNeed(index, false);
                return;
            }
        }
    };

    /** Whether by need one executor more is wanted, and none is opening. */
    const wantsMore = ()=>byNeed && needOpening === 0 && need.wantsMore();
    /** Asks for the executors a choice found wanting: at once where a thread's mask leaves it none
     * that is open, else once one more is needed. */
    const openAsked = ()=>{
        for (let asked = among.asks(true), index = 1; asked >>> index !== 0; index++)
        {
            (asked >>> index & 1) === 1 && cpu.wantExecutor(index);
        }
        for (let asked = among.asks(false), index = 1; asked >>> index !== 0; index++)
        {
            if ((asked >>> index & 1) === 1 && cpu.wantExecutor(index) && byNeed)
            {
                needOpening = index;
                noteNeed(index, true);
            }
        }
    };

    /**
     * The ready threads no executor is running. A thread that waits on another
     * executor is made ready by its wake before that executor's slice has
     * ended -- it spins in the park loop until the slice is taken -- and must
     * not start a second time elsewhere meanwhile.
     */
    const runnable = (/** @type {any[]} */ into = [])=>{
        // Asked at every turn: into a list the caller keeps.
        emptied(into);
        const taking = queue.taking();
        for (let at = 0; at < taking.count; at++)
        {
            if (isReady(taking.items[at]) && !placedElsewhere(taking.items[at]))
            {
                into.push(taking.items[at]);
            }
        }
        return into;
    };
    /** Whether `runnable` has any thread: one question of the run loop's, with no list. */
    const threadReady = ()=>{
        const taking = queue.taking();
        for (let at = 0; at < taking.count; at++)
        {
            if (isReady(taking.items[at]) && !placedElsewhere(taking.items[at]))
            {
                return true;
            }
        }
        return false;
    };

    /**
     * What runs once, before the first slice any of the process's threads
     * gets (`beforeFirstSlice` in the scheduler's api).
     *
     * @type {(() => void) | null}
     */
    let beforeFirstSlice = null;
    /** Whether any thread of the process has had a slice. */
    let sliced = false;

    /**
     * A thread started on a second executor while one runs it diverges in ways
     * found much later -- a lock taken twice, a count lost -- so the start
     * itself fails.
     *
     * @param {any} next
     */
    const runsOnce = next=>{
        // The process's first slice of any thread: what its loader leaves in
        // the process is put there now, on the thread that runs first, as
        // Windows' loader initialises a process in whichever thread starts.
        if (!sliced)
        {
            sliced = true;
            together.first = Math.floor(wall() / 1000);
            const first = beforeFirstSlice;
            beforeFirstSlice = null;
            first?.();
        }
        for (let at = 0; at < placed.length; at++)
        {
            if (placed[at].thread === next)
            {
                throw new Error(`${next.name} started while executor ${placed[at].remote.index}`
                    + ' runs it');
            }
        }
    };

    /**
     * Puts `next` on executor `remote` and starts its slice. A thread whose
     * state is on the process's own executor is taken off it first.
     *
     * @param {any} remote @param {any} next
     */
    const place = (remote, next)=>{
        runsOnce(next);
        if (next === current)
        {
            current.context = cpu.captureContext(current.context);
            current = null;
        }
        const on = placementOf(remote);
        on.thread = next;
        placing.on = on;
        placing.resume = resumeOf(next);
        noteGap(next);
        cpu.onExecutor(remote.index, switchPlaced);
        placing.on = null;
        placing.resume = null;
        note(next, RUNS_ON, '', remote.index);
        readWall();
        const began = wallMs[0];
        if (on.takenAt >= 0)
        {
            const gap = began - on.takenAt;
            sharedTime.gapMs += gap;
            sharedTime.gaps++;
            bucket(sharedTime.gapsUnder, gap);
        }
        handovers.begins(next, remote.index, placed.length - (placed.includes(on) ? 1 : 0)
            + (inSlice ? 1 : 0), queue.ready());
        startsRunning(next);
        on.began = began;
        on.hereFrom = sharedTime.hereRetired;
        on.recalled = false;
        queue.puts(next, remote.index);
        among.isOut(remote.index, next);
        // Where it is placed already, it keeps its place in the order.
        if (!placed.includes(on))
        {
            placed.push(on);
            if (placed.length > mostPlaced)
            {
                mostPlaced = placed.length;
                cpu.ranOnExecutors(mostPlaced);
            }
        }
        // Kept as it was and said only when a report asks: a placement is made
        // thousands of times a second, and a string a time was garbage to collect.
        const record = placementRing[placementAt++ % placementRing.length];
        record.name = next.name;
        record.index = remote.index;
        record.rate = threadFields.numbers(next)[CROSS];
        record.seen = next.crossSeen === true;
        record.trade = null;
        if (next.stoodWoken)
        {
            noteWoken(next, wakes.elsewhere, began);
        }
        remote.start(quantum, next.seat?.place ?? 0, options.sleeperOf?.(next, remote) ?? null);
        executorSlices++;
        mostAtOnce = Math.max(mostAtOnce, placed.length + (inSlice ? 1 : 0));
    };
    /**
     * What `switchPlaced` puts on the executor: one function for every
     * placement, not a closure made for each.
     * @type {{ on: Placement | null, resume: any }}
     */
    const placing = { on: null, resume: null };
    const switchPlaced = ()=>{
        const on = /** @type {Placement} */ (placing.on);
        switcher.switchTo(null, on.thread, placing.resume);
        watchStack(on.thread);
        on.from = cpu.eip();
    };
    /** The placement whose slice `takeContext` takes off its executor. @type {Placement | null} */
    let takingOff = null;
    /** Where that slice ended. */
    let takenEip = 0;
    const takeContext = ()=>{
        const on = /** @type {Placement} */ (takingOff);
        on.thread.context = cpu.captureContext(on.thread.context);
        takenEip = cpu.eip();
    };

    /**
     * Whether the slice running here has had its turn's time and a ready thread would be
     * chosen before its own, or a deadline has come, as a timer's interrupt ends one, or the
     * host is due its look; the one turn a boost lasts without `boostMs` is left whole.
     * Windows counts a quantum in time: counted in instructions, a thread polling a mutex
     * held the processor a hundred times longer than the mutex's owner.
     */
    const turnOver = ()=>{
        if (turnMs === 0 || !inSlice || current === null
            || current.boosted && !choice.isRaised(current))
        {
            return false;
        }
        readNow();
        const at = guestMs[UPTIME_MS];
        readDue();
        if (at >= times[DUE])
        {
            return true;
        }
        readWall();
        const held = wallMs[0] - times[SLICE_BEGAN];
        if (held < turnMs)
        {
            return false;
        }
        if (held >= HOST_LOOK_MS)
        {
            return true;
        }
        return choice.outranked(current);
    };

    let crossingsUnclocked = 0;
    /**
     * A crossing into the host, this executor's thread's or another's: the clock's move and
     * the look at the turn's length are due every so many, so code that computes pays nothing.
     */
    const clockCrossing = ()=>{
        if (++crossingsUnclocked >= CROSSINGS_PER_CLOCK)
        {
            crossingsUnclocked = 0;
            options.refreshClock?.();
            if (turnOver())
            {
                cpu.stop();
            }
        }
    };

    /** The ready threads a shared turn counts, a list kept. @type {any[]} */
    const sharedReady = [];
    /** Those it could give no executor to, as it began to answer. @type {any[]} */
    const passedOver = [];
    /** Whether `these` has a thread `before` has not. @param {any[]} these @param {any[]} before */
    const anyNew = (these, before)=>{
        for (let at = 0; at < these.length; at++)
        {
            if (!before.includes(these[at]))
            {
                return true;
            }
        }
        return false;
    };
    /** The ready threads an answer inside a turn weighs, a list kept. @type {any[]} */
    const answeredReady = [];
    /**
     * What a turn came to. One record a scheduler, written over by its next turn: read it
     * before that, and call nothing that makes a turn while one is held (`answerExecutors`,
     * which a turn calls, answers a record of its own).
     *
     * @typedef {object} Turn
     * @property {any | null} ran
     * @property {number} instructions
     * @property {boolean} switched
     * @property {boolean} elsewhere  nothing ran here, the others still run
     * @property {number} worked  what the thread here did past its instructions: a turn inside
     *     one long copy retires none and is no idle one
     * @property {number | undefined} rung  the others' bell as the turn last looked, when it
     *     left without waiting for them
     */
    /** @type {Turn} */
    const theTurn = { ran: null, instructions: 0, switched: false, elsewhere: false,
        worked: 0, rung: undefined };
    /** The work of the turn under way (`Turn.worked`). */
    let turnWork = 0;
    /**
     * @param {any | null} ran @param {number} instructions @param {boolean} switched
     * @param {boolean} [elsewhere] @param {number} [rung]
     */
    const turned = (ran, instructions, switched, elsewhere = false, rung = undefined)=>{
        theTurn.ran = ran;
        theTurn.instructions = instructions;
        theTurn.switched = switched;
        theTurn.elsewhere = elsewhere;
        theTurn.worked = turnWork;
        theTurn.rung = rung;
        return theTurn;
    };
    /** What `answerExecutors` answers: one record, read by its caller at once. */
    const answeredTurn = { ran: /** @type {any} */ (null), instructions: 0 };
    /** What runs the answer to another executor's thread as that thread's (`answerCrossingsBy`).
     * @type {(thread: any, reply: () => void) => void} */
    let crossingAs = (_thread, reply)=>reply();
    /** The placement whose crossing `answerCrossing` answers. @type {any} */
    let answeringOn = null;
    /** The thread and slice the processor had while another's crossing is answered. */
    const heldProcessor = { thread: /** @type {any} */ (null), inSlice: false,
        on: /** @type {Placement | null} */ (null) };
    /** Takes that thread's registers, from where they are kept (`settle`). */
    const takeHeld = ()=>{
        const { thread } = heldProcessor;
        thread.context = cpu.captureContext(thread.context);
    };
    /** Till when the wait lasts that the call being answered is for, where its thread slept through
     * a part of it on its own executor; 0 for what the call says. */
    let lastsUntil = 0;
    /**
     * A crossing of the thread on another executor (`answeringOn`), answered
     * with it as the current thread. One function for every crossing, not a
     * closure made for each executor at each answer.
     *
     * @param {() => void} reply
     */
    const answerCrossing = reply=>{
        const on = answeringOn;
        sharedTime.crossings++;
        on.thread.crossings++;
        clockCrossing();
        const was = current;
        const wasInSlice = inSlice;
        if (wasInSlice)
        {
            sharedTime.crossingsInTurn++;
        }
        // A memory request can be answered inside a crossing on another
        // executor. The processor's own thread stays where the outer call
        // left it, even while the inner thread is current.
        const outer = onProcessor;
        const before = lastsUntil;
        lastsUntil = on.remote.until?.() ?? 0;
        if (!outer)
        {
            heldProcessor.thread = was;
            heldProcessor.inSlice = wasInSlice;
            heldProcessor.on = on;
            onProcessor = heldProcessor;
        }
        current = on.thread;
        inSlice = true;
        try
        {
            // Made before this call, by whichever thread.
            cpu.takePosts();
            crossingAs(on.thread, reply);
        }
        finally
        {
            lastsUntil = before;
            if (!outer)
            {
                onProcessor = null;
                heldProcessor.thread = null;
                heldProcessor.on = null;
            }
            inSlice = wasInSlice;
            // Another executor can end this thread during the crossing.
            current = was?.state === ThreadState.TERMINATED ? null : was;
        }
    };

    let servingMemory = false;
    /**
     * A host waiting on a lock a guest routine holds may be the only thread
     * that can answer its page wait. The ordinary pump could run another
     * trap or retire a slice in the middle of this call. Neither is safe.
     */
    const pumpMemory = ()=>{
        if (servingMemory || placed.length === 0)
        {
            return 0;
        }
        const outer = answering;
        const previous = answeringOn;
        let served = 0;
        servingMemory = true;
        answering = true;
        try
        {
            for (let index = 0; index < placed.length; index++)
            {
                const on = placed[index];
                if ((outer && on === previous) || on.thread.state === ThreadState.TERMINATED)
                {
                    continue;
                }
                answeringOn = on;
                served += on.remote.pumpMemory(answerCrossing);
            }
        }
        finally
        {
            answeringOn = previous;
            answering = outer;
            servingMemory = false;
        }
        return served;
    };

    /**
     * Answers what the other executors raised -- with the raising thread as
     * the current one, so a wait blocks it, a wake that outranks it ends its
     * slice and an exit ends it -- and takes the slices that ended. Called between turns and on
     * every crossing of the process's own thread, so a trap elsewhere waits at most for the next.
     *
     * @returns {{ ran: any | null, instructions: number }} the last thread whose slice ended
     * @param {boolean} [ofTurn]  asked by a turn as it has just read the clock
     */
    const answerExecutors = (ofTurn = false)=>{
        if (answering || placed.length === 0)
        {
            answering || cpu.takePosts();
            answeredTurn.ran = null;
            answeredTurn.instructions = 0;
            return answeredTurn;
        }
        answering = true;
        // What is said from here on is owed an answer (`awaitedBy`).
        answeredAt = cpu.executorBell().rung();
        const inTurn = inSlice;
        readiedInAnswer = false;
        let heldInAnswer = false;
        let ran = null;
        let instructions = 0;
        // A turn's own asks follow a look at the clock at once: its beginning, or its slice's end.
        if (inTurn || !ofTurn)
        {
            readWall();
        }
        const from = wallMs[0];
        const { crossings } = sharedTime;
        try
        {
            cpu.takePosts();
            for (let next = 0; next < placed.length;)
            {
                const on = placed[next];
                const remote = on.remote;
                answeringOn = on;
                const ended = remote.step(answerCrossing);
                if (ended === null)
                {
                    next++;
                    continue;
                }
                removeAt(placed, next);
                queue.puts(on.thread, 0);
                among.isOut(remote.index, null);
                readWall();
                on.takenAt = wallMs[0];
                handovers.ends();
                sharedTime.heldMs += wall() - on.began;
                takingOff = on;
                cpu.onExecutor(remote.index, takeContext);
                takingOff = null;
                if (on.thread.state === ThreadState.TERMINATED)
                {
                    cpu.releaseContext(on.thread.context);
                    options.sleeperGone?.(on.thread);
                }
                else if (remote.lost?.())
                {
                    options.sleeperLost?.(on.thread);
                }
                const at = takenEip;
                if (ended.fault !== null)
                {
                    cpu.remoteFault(ended.fault);
                }
                readWall();
                const { of } = slices;
                // Asleep there by itself it ran nothing.
                of[HELD] = Math.max(0, wallMs[0] - on.began - (remote.sleptMs?.() ?? 0));
                of[BEGAN] = on.began;
                of[FROM] = on.from;
                of[TO] = at;
                of[ASKED] = quantum;
                account(on.thread, ended.instructions, ended.instructions, on);
                wroteMaybe(on.thread);
                if (ended.still && isReady(on.thread))
                {
                    waitsForWrite(on.thread);
                }
                // Called back after little beside what this executor did
                // meanwhile, or nothing: the two take turns. Called back after
                // as much, the two ran at once and are to go on doing so.
                const beside = sharedTime.hereRetired - on.hereFrom;
                const tookTurns = on.recalled === true
                    && (beside === 0 || ended.instructions < COUPLED_WORK * beside);
                if (on.recalled === true)
                {
                    threadFields.numbers(on.thread)[BESIDE_AT] = tookTurns ? -Infinity : wall();
                    const counted = recalls.get(on.thread.name) ?? { recalled: 0, turns: 0 };
                    counted.recalled++;
                    counted.turns += tookTurns ? 1 : 0;
                    recalls.set(on.thread.name, counted);
                    const row = recallRing[recallAt++ % 1024] ??= {
                        name: '', instructions: 0, beside: 0, turns: false };
                    row.name = on.thread.name;
                    row.instructions = ended.instructions;
                    row.beside = beside;
                    row.turns = tookTurns;
                }
                among.tookTurns(on.thread, tookTurns);
                sharedTime.elsewhereRetired += ended.instructions;
                ran = on.thread;
                instructions += ended.instructions;
                // Stopped by an answer and ready, no wait of its own ended: its call ended the
                // program, or the turn, and the run loop is to look.
                if (on.thread.awaitingHost === true || ended.stopped === true
                    && isReady(on.thread) && !on.thread.stoodWoken)
                {
                    heldInAnswer = true;
                }
            }
        }
        finally
        {
            answering = false;
            if (ran !== null || sharedTime.crossings !== crossings)
            {
                readWall();
            }
            sharedTime.answerMs += wallMs[0] - from;
            sharedTime.answers++;
        }
        // Inside this executor's turn (a crossing of its thread, or the others'
        // word at a back edge): a thread an answer made ready, or one whose
        // slice there was taken, is weighed as a wake during the turn -- a
        // long one ends, so the next choice places it (`noteReady`).
        // A thread whose call the host answers later goes on only once the
        // answer's promise settles, and that waits for this executor's event
        // loop: run to the turn's end, a solo turn of a thread spinning on the
        // other's exit code held it a million instructions per call (a thread
        // that loads a library and leaves: 590 ms a round, 2 ms between turns).
        if (inTurn && heldInAnswer)
        {
            cpu.stop();
        }
        else if (inTurn && (readiedInAnswer || ran !== null))
        {
            const readied = runnable(answeredReady);
            for (let at = 0; at < readied.length; at++)
            {
                if (readied[at] !== current)
                {
                    noteReady(readied[at]);
                }
            }
        }
        answeredTurn.ran = ran;
        answeredTurn.instructions = instructions;
        return answeredTurn;
    };

    /** @type {any[]} */
    const NONE_OPEN = [];
    /** The thread to run while this executor is the only one open, or null (`hereNow`). Chosen with
     * no list made where no mask and no executor to ask for has a say. */
    const nextHere = ()=>{
        among.begins();
        readNow();
        const next = choice.next(playedBy(0), !byNeed || wantsMore());
        if (next !== undefined)
        {
            return next;
        }
        among.tell(NONE_OPEN, wantsMore());
        const here = among.alone();
        openAsked();
        return here;
    };
    /**
     * The same where none can run now and something waits for a time rather than for another
     * thread: idling in wall clock would be a real pause for no reason, as the guest's clock is
     * ours to move, and moving it to the soonest deadline is what a machine with nothing to do
     * does. How far it goes the clock decides, never past real time: null where it does not.
     */
    const afterIdling = ()=>{
        if (among.isAwaiting())
        {
            return null;
        }
        readDue();
        if (times[DUE] === Infinity || !skipTo(times[DUE]))
        {
            return null;
        }
        expire();
        return nextHere();
    };

    /** The switch to `next`, what it is to go on with and how far (`times[GIVEN]`).
     * @param {any} next @param {boolean} shared  whether the process has other executors
     * @returns {boolean} whether another was on the processor */
    const switchTo = (next, shared)=>{
        const resume = resumeOf(next);
        if (next !== current)
        {
            note(next, RUNS_AFTER, current?.name ?? '-', lastSlice);
        }
        const switched = switcher.switchTo(current, next, resume);
        const before = current;
        current = next;
        readNow();
        const others = placed.length === 0 || cpu.interruptible() === true;
        times[GIVEN] = slices.opens(next, before, (others ? BEGINS.OTHERS : 0)
            | (shared ? BEGINS.SHARED : 0));
        if (next.meeting !== null)
        {
            options.runsAgain?.(next);
        }
        // Before the slice, not after: the value on the processor when a slice ends in a fault
        // belongs to the fault stub, and would report every faulting thread as having left its
        // stack.
        watchStack(next);
        return switched;
    };
    /** It runs, on another executor. @param {any} thread */
    const startsRunning = thread=>{
        if (thread.away)
        {
            choice.settle();
        }
        thread.state = ThreadState.RUNNING;
        if (thread.meeting !== null)
        {
            options.runsAgain?.(thread);
        }
    };
    /** When the slice begins. @param {any} next
     * @param {boolean} isRead  the clock was just now */
    const beginsHere = (next, isRead)=>{
        if (!isRead)
        {
            readWall();
        }
        times[SLICE_BEGAN] = wallMs[0];
        noteGap(next);
        if (next.stoodWoken)
        {
            noteWoken(next, wakes.here, times[SLICE_BEGAN]);
        }
    };
    /**
     * A slice that ran out inside a routine the host placed to run unbroken - one writing a record
     * another thread's entry into the host reads - runs on to the routine's end: none of them
     * waits, so the end is a few instructions away. The instructions it took.
     * @param {any} next
     */
    const toRoutineEnd = next=>{
        let instructions = 0;
        for (let more = 0; more < ATOMIC_STEPS && next.state === ThreadState.RUNNING
            && insideAtomic(cpu.eip()); more++)
        {
            instructions += cpu.runSlice(ATOMIC_STEP);
        }
        return instructions;
    };
    /** The threads that wait for another's write, proved so at the end of a turn
     * (`roadmap/decisions.md` A392), and how often one was. @type {any[]} */
    const still = [];
    let stoodStill = 0;
    /** @param {any} thread */
    const waitsForWrite = thread=>{
        thread.stillMissed = thread.stillRest = 0;
        thread.looksFirst = true;
        stoodStill++;
        still.push(thread);
        readNow();
        api.block(thread, A_WRITE, { deadline: guestMs[UPTIME_MS] + STILL_MS });
    };
    /** `who` had a turn, null for one just placed elsewhere, and may have written: each other looks
     * again. @param {any} who */
    const wroteMaybe = who=>{
        let kept = 0;
        for (let at = 0; at < still.length; at++)
        {
            const thread = still[at];
            if (thread === who)
            {
                still[kept++] = thread;
            }
            else if (thread.waitingOn === A_WRITE)
            {
                // Else its time ran out since, and it may wait for something of another kind.
                api.wake(thread);
            }
        }
        still.length = kept;
    };
    /** Looks at `thread`, its turn run out beside one that is ready: the instructions of it run.
     * @param {any} thread */
    const lookStill = thread=>{
        if (cpu.standsStill(STILL_LOOK))
        {
            waitsForWrite(thread);
        }
        else
        {
            thread.stillMissed = thread.stillRest = restAfter(thread.stillMissed);
        }
        return cpu.stillRan();
    };
    /** What `next`'s slice came to, told and counted. @param {any} next
     * @param {number} instructions @param {number} did  with its work past them
     * @param {number} asked */
    const endsHere = (next, instructions, did, asked)=>{
        readWall();
        const { of } = slices;
        // Those of its own: a slice elsewhere may have been counted within it.
        of[BEGAN] = times[SLICE_BEGAN];
        of[FROM] = times[SLICE_FROM];
        of[HELD] = wallMs[0] - of[BEGAN];
        of[TO] = cpu.eip();
        of[ASKED] = asked;
        account(next, instructions, did, null);
    };

    /**
     * Gives the CPU of the process's own executor to `next` for a quantum,
     * answering the other executors at each of its crossings. In parts, as it is run at every
     * turn and what an engine keeps of it compiled goes by its variables and ways out.
     *
     * @param {any} next
     * @param {boolean} [shared]  whether the process has other executors
     * @returns {Turn}
     */
    const runHere = (next, shared = false)=>{
        runsOnce(next);
        const switched = switchTo(next, shared);
        times[SLICE_FROM] = cpu.eip();
        beginsHere(next, shared);
        inSlice = true;
        mostAtOnce = Math.max(mostAtOnce, placed.length + 1);
        const asked = times[GIVEN];
        const solo = slices.isSolo();
        soloShared = shared && solo;
        longTurn = !solo && asked > quantum;
        publishReady();
        onSlice = next;
        // One that stood still at its last turn is looked at before it has another: most do again.
        const looks = next.looksFirst && queue.ready() > 0;
        next.looksFirst = false;
        let instructions = looks ? 0 : cpu.runSlice(asked);
        // A long copy is one instruction and is charged by what it moved: the turn's budget,
        // and the rate the next one is reckoned by, are of both.
        turnWork = looks ? 0 : cpu.sliceWork();
        const did = instructions + turnWork;
        soloShared = false;
        longTurn = false;
        inSlice = false;
        lastSlice = instructions;
        if (atomic.starts.length !== 0)
        {
            instructions += toRoutineEnd(next);
        }
        if ((looks || did >= asked && --next.stillRest <= 0) && queue.ready() > 0
            && next.state === ThreadState.RUNNING && !insideAtomic(cpu.eip()))
        {
            instructions += lookStill(next);
        }
        // A look alone is no measure of how fast it runs.
        endsHere(next, instructions, did, looks ? Infinity : asked);
        onSlice = null;
        // A look that found it waiting still was no turn.
        looks && next.looksFirst || wroteMaybe(next);
        if (next.state === ThreadState.TERMINATED)
        {
            cpu.releaseContext(next.context);
        }
        // A slice that ended on a host call still answering: the answer is the
        // thread's own call, and once it comes the thread goes on (`among`).
        next.hostContinues = queue.isHeld(next) && !next.answeredElsewhere;
        next.answeredElsewhere = false;
        // A slice that ended on a frame whose bytes this thread's event loop brings: the
        // thread waits for their commit, not a slice per look.
        const frame = cpu.frameComing();
        if (frame !== null)
        {
            parkOnFrame(next, frame);
        }
        return turned(next, instructions, switched);
    };

    /** Threads parked on a frame's commit (`parkOnFrame`). */
    let framesAwaited = 0;
    /**
     * Settled when a parked frame's commit comes, for the loop driving this executor
     * to wait on where nothing else can run (`framesComing`).
     *
     * @type {{ promise: Promise<void>, settle: () => void } | null}
     */
    let frameArrived = null;
    /**
     * Blocks `thread` until `commit` settles, then wakes it to make its access again: an
     * answer of false (the wait's time ran out) or a refusal is looked at by that access.
     *
     * @param {any} thread @param {Promise<boolean>} commit
     */
    const parkOnFrame = (thread, commit)=>{
        api.block(thread, 'a frame of its memory brought back');
        framesAwaited++;
        const come = ()=>{
            framesAwaited--;
            api.wake(thread);
            const arrived = frameArrived;
            frameArrived = null;
            arrived?.settle();
        };
        commit.then(come, come);
    };

    /** Who is let go on past its slice, nobody else: each until it had a turn, each. */
    const [A_TURN, ALL] = [1, 2];
    /** Who runs where in this turn (`among.js`), none of it done yet: the thread for this one.
     * @param {any[]} remotes @returns {any | null} */
    const decide = remotes=>{
        readNow();
        among.tell(remotes, wantsMore());
        const here = among.decide();
        openAsked();
        return here;
    };

    /** A thread asleep by itself on another executor looks whether it is wanted back. */
    const rouse = ()=>{
        for (let at = 0; at < placed.length; at++)
        {
            placed[at].remote.asleep?.() === true && placed[at].remote.rouse();
        }
    };

    /** Does what `decide` said. @param {any[]} remotes @param {any} bell */
    const carryOut = (remotes, bell)=>{
        for (let at = 0; at < among.sent(); at++)
        {
            place(remoteAt(remotes, among.sentTo(at)), among.sentWho(at));
        }
        // Another runs where one of them stood: it stands ready again, or that one would be let go
        // on alone, waiting in its turn for what the first is to write.
        const ready = among.sent() > 0 && still.length > 0;
        ready && wroteMaybe(null);
        for (let at = 0; among.recalls() && at < placed.length; at++)
        {
            placed[at].recalled = true;
        }
        // One whose bell cannot hold lets nobody go on.
        if ((among.goOn() === A_TURN || ready && among.goOn() === ALL) && bell.hold !== undefined)
        {
            bell.hold();
        }
        else
        {
            bell.goOn(among.goOn() === ALL);
        }
        among.goOn() === ALL || rouse();
    };

    /**
     * A turn of a process with executors in workers of their own
     * (`cpu.executors`): the ready threads, chosen as ever, each on its own
     * executor (`among.rs`) while that one is free. The others' traps are
     * answered on this executor's crossings and between its turns; with
     * nothing to run here, the turn waits for them.
     *
     * @param {any[]} remotes
     * @returns {Turn}
     */
    const runShared = remotes=>{
        readWall();
        const turnFrom = wallMs[0];
        if (times[SHARED_END] >= 0)
        {
            sharedTime.betweenMs += turnFrom - times[SHARED_END];
        }
        sharedTime.turns++;
        playPinned(remotes);
        try
        {
            return takeEnding(runSharedTurn(remotes));
        }
        finally
        {
            // As read when its slice was taken or its wait was over.
            times[SHARED_END] = wallMs[0];
        }
    };

    /**
     * Whether another executor's slice is ending, or its thread waits for a
     * host call's later answer (`takeEnding`).
     */
    const anyEnding = ()=>{
        for (let at = 0; at < placed.length; at++)
        {
            if (placed[at].remote.ending?.() || placed[at].thread.awaitingHost === true)
            {
                return true;
            }
        }
        return false;
    };
    /**
     * The turn's result once every other executor whose thread waits for a
     * host call's later answer (`awaitingHost`), or which an answer halted or
     * stopped, has given it back: it is parked, so its slice ends at once. The
     * answer goes on after the turn -- a promise or two on, it sends the
     * thread into a callback or back to its caller -- and until the slice is
     * taken the thread's state is the executor's, so what the answer set
     * was lost when it was: a library loaded by a thread on another executor
     * had its entry point's frame dropped and the thread returned to 0.
     *
     * @param {Turn} turn
     */
    const takeEnding = turn=>{
        if (!anyEnding())
        {
            return turn;
        }
        const bell = cpu.executorBell();
        readWall();
        const from = wallMs[0];
        while (anyEnding() && wall() - from < ENDING_WAIT_MS)
        {
            const seen = bell.rung();
            const taken = answerExecutors();
            if (taken.ran !== null)
            {
                turned(turn.ran ?? taken.ran, turn.instructions + taken.instructions,
                    turn.switched || turn.ran === null);
                continue;
            }
            bell.wait(seen, EXECUTORS_WAIT_MS);
        }
        return turn;
    };

    /**
     * @param {any[]} remotes
     * @returns {Turn}
     */
    const runSharedTurn = remotes=>{
        expire();
        let { ran, instructions } = answerExecutors(true);
        const bell = cpu.executorBell();
        for (;;)
        {
            const here = decide(remotes);
            carryOut(remotes, bell);
            publishReady();
            if (here !== null)
            {
                // As read when the turn began, or its asks were answered.
                const hereFrom = wallMs[0];
                handovers.begins(here, 0, placed.length, queue.ready());
                const turn = runHere(here, true);
                // The clock is as the slice's end read it.
                handovers.ends();
                const elapsed = wallMs[0] - hereFrom;
                sharedTime.hereMs += elapsed;
                sharedTime.hereRetired += turn.instructions;
                bucket(sharedTime.hereUnder, elapsed);
                const after = answerExecutors(true);
                turn.instructions += instructions + after.instructions;
                return turn;
            }
            if (placed.length === 0 && among.isAwaiting())
            {
                return turned(ran, instructions, false, true);
            }
            if (placed.length === 0)
            {
                // Nothing runs anywhere: the clock to the soonest deadline, as with
                // one executor, and a thread that woke there runs in this turn --
                // a turn that ran nothing reads to the caller as an idle machine.
                readDue();
                if (times[DUE] !== Infinity && skipTo(times[DUE]))
                {
                    expire();
                    if (runnable(sharedReady).length > 0)
                    {
                        continue;
                    }
                }
                return turned(ran, instructions, false);
            }
            // Nothing to run here: the others' words are waited for -- a slice's
            // end, or a trap whose answer makes a thread ready that can run now.
            const seen = bell.rung();
            runnable(passedOver);
            const taken = answerExecutors();
            instructions += taken.instructions;
            ran = taken.ran ?? ran;
            if (ran !== null)
            {
                return turned(ran, instructions, true);
            }
            // A thread made ready runs here next round: this executor is free. One it was not
            // given to before, bound to an executor that is busy, waits as this one does.
            if (!anyNew(runnable(sharedReady), passedOver))
            {
                // A host call still to answer through the event loop, which a
                // wait here holds back: its caller waits for the answer and the
                // others' bell together (`rung`). A caller parked on the guest's
                // own message queue is not one -- its look is the next turn's.
                if (hostAnswering())
                {
                    return turned(null, instructions, false, true, seen);
                }
                // Until the soonest deadline at most: an executor keeps its thread
                // while nothing waits for one, so no word may come before a timed
                // wait here runs out. A wait that saw none ends the turn as one
                // the others ran (`elsewhere`), not an idle machine's: no thread
                // of this executor's is the turn's, theirs still being run.
                // Counted from the clock as it is, not as the round began: slept past by what
                // the answers since had taken, a game's 16 ms timer came 1 ms late or more one
                // time in six, and its ticks none at one wake and two at the next.
                options.refreshClock?.();
                readNow();
                readDue();
                const clear = times[DUE] - guestMs[UPTIME_MS];
                readWall();
                const waitFrom = wallMs[0];
                bell.wait(seen, clear <= 0 ? 0
                    : clear < EXECUTORS_WAIT_MS ? clear : EXECUTORS_WAIT_MS);
                readWall();
                const waited = wallMs[0] - waitFrom;
                sharedTime.waitMs += waited;
                sharedTime.waits++;
                // Round again where it was the deadline that ended it: whoever it wakes runs
                // here at once, not after the run loop's own work.
                if (bell.rung() === seen && waited < clear)
                {
                    return turned(null, instructions, false, true);
                }
            }
            // Round again, as a turn of its own would begin: the clock moved
            // on and the deadlines it passed woken. While another executor's
            // thread kept ringing, this loop did not end, and a thread asleep
            // here woke only with it: a game's Sleep(1) between frames lasted
            // 2 ms at the median and 10 at the 99th percentile, waking with the
            // sound thread's timer, and drew a frame late each time.
            options.refreshClock?.();
            expire();
        }
    };

    /**
     * As a call into the host ends, not amid it, whose answer may be unwritten: the threads it
     * made ready start on executors that idle, those the turn would send there, while the thread
     * that made it runs on. One left here ends a turn longer than a quantum. Left to the turn's
     * end, a worker handed a job of 0.1 ms stood 250 us before each beside an idle executor.
     */
    const startWoken = ()=>{
        if (woken.length === 0 || answering)
        {
            return;
        }
        let left = false;
        if (inSlice && current !== null && current.state === ThreadState.RUNNING)
        {
            const remotes = cpu.executors();
            among.nobodyStays();
            for (let at = 0; at < woken.length; at++)
            {
                const thread = woken[at];
                const remote = isReady(thread) && !placedElsewhere(thread)
                    && !keptHere(thread) && !among.waitsHere(thread, current) && noneBefore(thread)
                    ? idleFor(thread, remotes) : null;
                if (remote === null)
                {
                    left = true;
                }
                else
                {
                    place(remote, thread);
                }
            }
        }
        emptied(woken);
        // What the guest's polls read: left at one who has gone, each of them called the host.
        publishReady();
        if (left && (longTurn || soloShared))
        {
            longTurn = false;
            soloShared = false;
            cpu.stop();
        }
    };
    /** Whether no thread but those just woken stands ready to go before it. @param {any} thread */
    const noneBefore = thread=>{
        const taking = queue.taking();
        for (let at = 0; at < taking.count; at++)
        {
            const other = taking.items[at];
            if (other !== thread && isReady(other) && !placedElsewhere(other)
                && !woken.includes(other) && !keptHere(other))
            {
                return false;
            }
        }
        return true;
    };
    /** The idle executor `thread` starts on. @param {any} thread @param {any[]} remotes */
    const idleFor = (thread, remotes)=>{
        among.tell(remotes, wantsMore());
        const index = among.startsOn(thread);
        openAsked();
        return index === 0 ? null : remoteAt(remotes, index);
    };

    // Something the other executors said since they were last answered: the
    // translator forming regions here stops at the next one to let it be.
    cpu.awaitedBy(()=>placed.length > 0 && cpu.executorBell().rung() !== answeredAt);

    /**
     * The other executors' traps, answered at a crossing of this executor's
     * thread or at their ask inside its slice (`crossing` false). A trap of
     * theirs answered here comes through too, counted where it is answered.
     * An ask inside an unbroken routine is put off (false) to the guest's next
     * back edge: the routine may hold a lock the answer takes -- a Direct3D
     * device's, which the host waits 200 ms for and then breaks, every time a
     * renderer here met another thread's call there.
     */
    cpu.beforeTrap((/** @type {boolean | undefined} */ crossing)=>{
        // Ended or suspended by another while it runs on, a thread's slice stops at its next
        // call, which one that ended does not make. Each call of theirs a trip here, such a
        // slice held its executor 40 ms from the thread that was to have it, 2 s under load.
        if (crossing === true && current !== null
            && (current.suspendCount > 0 || current.state === ThreadState.TERMINATED))
        {
            cpu.stop();
            if (current.state === ThreadState.TERMINATED)
            {
                return null;
            }
        }
        if (current !== null && crossing !== false && !answering)
        {
            current.crossings++;
            clockCrossing();
        }
        if (placed.length === 0)
        {
            return true;
        }
        if (crossing === false && atomic.starts.length !== 0 && insideAtomic(cpu.eip()))
        {
            putOff++;
            return false;
        }
        const rung = cpu.executorBell().rung();
        if (rung !== answeredAt)
        {
            answeredAt = rung;
            answerExecutors();
            // Another executor's call was the end of the thread whose call this is.
            if (inSlice && current === null && !answering)
            {
                cpu.stop();
                return null;
            }
        }
        return true;
    }, startWoken);

    let disposed = false;
    const api = {
        // Check before taking a stack, so a failed placement reserves nothing else.
        roomForThread(){
            threadRows.room();
            cpu.prepareContext();
        },

        dispose(){
            disposed = true;
            cpu.cancelContext();
            for (const thread of threads)
            {
                if (!placedElsewhere(thread))
                {
                    cpu.releaseContext(thread.context);
                }
                threadFields.release(thread);
            }
            current = null;
            threads.length = 0;
            queue.dispose();
            waitingThreads.length = 0;
            threadRows.dispose();
        },

        /**
         * Creates a thread. It does not run yet, and creating it does not move
         * the CPU: the creator has not necessarily finished setting up whatever
         * the new thread is about to read (§12.4).
         *
         * @param {Object} options
         * @param {number} options.entry
         * @param {number} options.stackTop  Where the thread's stack pointer starts.
         * @param {number} [options.stackBase]  Where its stack ends, `stackTop` by default: what
         *     asks whether an address is on the stack asks this one.
         * @param {number} [options.stackLimit]  The low end of the same stack, when known.
         * @param {number} options.tebAddress
         * @param {string} [options.name]
         * @param {number} [options.id]  the id it was already given: the one a
         *     parent was told its child's first thread has
         * @returns {any} the thread
         */
        create({ entry, stackTop, stackBase = stackTop, stackLimit, tebAddress, name, id }){
            const made = id ?? takeId(ids, 'thread', 1);
            const thread = {
                id: made,
                name: name ?? `thread-${made}`,
                // What wakes it: a named object another process of the run
                // shares is signalled by that process, whose scheduler is not
                // this one (`sync.js`).
                scheduler: self,
                /** Told of the writes that move it in the queue, and its place there. */
                queue,
                /** Where its deadline is, under `waitId`. */
                waits,
                place: null,
                /** The processors it may run on; undefined, every one. */
                affinityMask: undefined,
                state: ThreadState.READY,
                tebAddress,
                stackTop,
                // Both ends, so anything writing on this thread's behalf can
                // check that what it wrote landed on this thread's stack.
                stackBase,
                stackLimit,
                entry,
                context: cpu.newContext({ entry, stackTop }),
                // The process's first thread is this executor's from the start
                // (`among.rs`): with the others opened as threads want them, the
                // first thread asked about once one opened could be a later
                // one, and the first went to the other executor, each of its
                // host calls crossing back -- an effect's renderer took 5223
                // turns for 31 while the thread spinning beside it waiting for
                // it ran 520 M instructions for 1.9 M.
                home: threads.length === 0 ? 0 : null,
                /**
                 * Its calls into the host, wherever it ran, and how many an
                 * instruction it made over its last million or so instructions
                 * (`crossRate`, `account`): what running it on another executor
                 * costs in crossings, for the report.
                 */
                /** The executor its last slice began on (`handovers.js`). */
                lastOn: -1,
                crossings: 0,
                crossingsAt: 0,
                crossRate: 0,
                /** The mutex it waited for, for the report (`contention.js`). */
                meeting: null,
                /** What it retired on other executors. */
                elsewhere: 0,
                /** Host ms its calls took this executor (`noteHostTime`), a number from the start. */
                hostTotal: 0,
                /**
                 * Instructions it retires a host ms here, its calls included, averaged over
                 * its turns that ran their whole budget or time; 0 before the first.
                 */
                perMs: 0,
                crossSeen: false,
                /**
                 * How often its runs on another executor ended with this one
                 * left nothing to run and calling it back (`coupled`).
                 */
                coupled: 0,
                coupledAt: 0,
                instructions: 0,
                /** Instruction count at the last publication. */
                publishedAt: 0,
                exitCode: null,
                /**
                 * The relative priority a program set, in Windows's own
                 * values; the absolute one is composed at each turn.
                 */
                priority: 0,
                suspendCount: 0,
                frozen: 0,
                /** Its processor time, and when its last slice ended; host ms. */
                cpuMs: 0,
                lastRanAt: -Infinity,
                wokeHereAt: -Infinity,
                besideAt: -Infinity,
                /** When it last became ready without running: what starvation is measured from. */
                readySince: now(),
                blockedAt: 0,
                /** When another thread or the host ended its wait, host ms, and whether it has
                 * not run since. */
                wokenAt: 0,
                stoodWoken: false,
                /** Its next turn begins with a look whether it only waits for another's write; the
                 * turns until the next such look, and how many the last asked. */
                looksFirst: false,
                stillRest: 1,
                stillMissed: 0,
                /** Host ms it ran of the quantum it is owed before its equals (`quantumMs`). */
                quantumUsed: 0,
                /** Host ms it has had of the processors, and no less than its equals when it began
                 * or came back; and whether it is to come back yet (`settleReturned`). */
                had: 0,
                /** Host ms it stood ready while others' slices ran here. */
                readyMs: 0,
                away: false,
                /** Host ms it ran since its last wait, and mostly runs between two; below 0
                 * before the first (`waitsHere`). */
                sinceWait: 0,
                betweenWaits: -1,
                parkedReturn: null,
                resumeStack: null,
                /** Of the call that stopped it: its stub's own return, and where the return
                 * address lay (`stoppedRegisters`, `kernel32/sync.js`). */
                callLeaves: 0,
                callStack: 0,
                waitResult: null,
                /** What its wait answers where that is a quadword whole. */
                waitWhole: null,
                /** What its wait answers where its time runs out. */
                timeoutResult: 0,
                /** Whether its last slice was on the process's own executor. */
                ranHere: false,
                /** Host ms it may still stand for visitors here (`waitsHere`). */
                patience: VISIT_MS,
                /** Back from a wait and not run since (`rejoin`). */
                rejoined: false,
                /** In a wait that gave its turn away: its place is behind its equals. */
                gaveTurn: false,
                /** Turns it was given for having been passed over too long. */
                boosts: 0,
                boosted: false,
                /** Owed one turn at once, not a boost (`resume`). */
                takesTurn: false,
                /** What it is waiting for, when blocked; for diagnostics. */
                waitingOn: null,
                /** Its timed wait's id in `waits`, held until it ends. */
                waitId: waits.claim(),
                /**
                 * Set while a host call this thread made has not answered. Such
                 * a thread is ready in every other sense and has nothing to run.
                 */
                awaitingHost: false,
                /**
                 * Set while the host call it waits on is answered by another
                 * process: a wait on that process, not part of one call, so
                 * the answer does not let it go on ahead of the others.
                 */
                answeredElsewhere: false,
                // A thread is a waitable object in its own right: a program
                // joins one by waiting on its handle, and it becomes signalled
                // when it ends and stays that way. Carried here rather than in
                // a parallel table so that the thing a handle resolves to is
                // the thing a wait examines.
                kind: 'thread',
                waiters: NOBODY,
            };
            try
            {
                threadFields.bind(threadRows, thread);
            }
            catch (e){
                waits.release(thread.waitId);
                cpu.releaseContext(thread.context);
                throw e;
            }
            waitingThreads[thread.waitId] = thread;
            threads.push(thread);
            queue.join(thread);
            choice.begins(thread);
            noteReady(thread);
            return thread;
        },

        /** @returns {any} the thread on the CPU, or null */
        current: ()=>current,
        /**
         * An exception has no stack left at `esp` to be dispatched on. The process stops
         * on the overflow, once, where that is the running thread's stack; past one the
         * program made itself it ends as one nothing handles the exception of.
         *
         * @param {number} esp
         */
        stackOverflowed: esp=>{
            if (current !== null && !(esp > current.stackBase)
                && options.regionAt?.(esp)?.kind !== 'arena')
            {
                tellOverflow(current, esp);
            }
        },

        /**
         * Runs `fn` between turns with no thread on the CPU: the one there is
         * switched away from as a turn's end would, its registers saved, and
         * whichever runs next is put back from its own. A call another process
         * makes in this one (`cross-process.js`) is no thread's call, and a
         * thread it suspends or whose registers it reads or replaces is one
         * that stopped where its saved state says.
         *
         * @template T
         * @param {() => T} fn
         * @returns {T}
         */
        outside(fn){
            if (current)
            {
                current.context = cpu.captureContext(current.context);
                if (current.state === ThreadState.RUNNING)
                {
                    current.state = ThreadState.READY;
                    readNow();
                    threadFields.numbers(current)[READY_SINCE] = guestMs[UPTIME_MS];
                }
                current = null;
            }
            return fn();
        },

        /**
         * Code a slice is not to end inside: a routine of the host's that
         * other threads must never see half done, and that never waits.
         *
         * @param {number} address @param {number} length
         */
        atomicCode(address, length){
            const start = address >>> 0;
            let at = 0;
            while (at < atomic.starts.length && atomic.starts[at] < start)
            {
                at++;
            }
            atomic.starts.splice(at, 0, start);
            atomic.ends.splice(at, 0, start + (length >>> 0));
            // And the process's other executors, which end their threads' runs
            // where they will, are told too.
            cpu.noteUnbroken(start, length >>> 0);
        },

        /** A guest mutex word identifies its owner by id. @param {number} id */
        liveThread(id){
            return queue.named(id);
        },

        count: ()=>threads.length,

        /** @returns {any[]} */
        all: ()=>[...threads],
        /** A synchronous read that neither schedules nor creates a thread.
         * @returns {readonly any[]} */
        walk: ()=>threads,

        /**
         * The processor time a thread has taken, or the process's threads together, in
         * milliseconds: this executor's running slice so far with it.
         *
         * @param {any} [thread]
         */
        cpuMs: thread=>(thread ? thread.cpuMs : slices.cpuMs())
            + (inSlice && (!thread || thread === current) ? wall() - times[SLICE_BEGAN] : 0),

        /** How many ready threads a Sleep(0) could give its turn to. */
        readyCount: queue.ready,
        threadReady,
        /** The same for a Sleep(0) that crossed, the guest's word made right on the way. */
        readyNow(){
            publishReady();
            return queue.ready();
        },

        pumpMemory,
        /**
         * Where `thread` is now, for a report: the executor it is placed on, this
         * one's processor, or its state; and whose call is being answered.
         *
         * @param {any} thread
         * @returns {string}
         */
        whereNow(thread){
            const on = placed.find(one=>one.thread === thread);
            const where = on ? `placed on executor ${on.remote.index}`
                : thread === current ? 'current here' : String(thread?.state);
            return onProcessor !== null && answeringOn !== null
                ? `${where}; answering executor ${answeringOn.remote.index}'s call for`
                    + ` ${answeringOn.thread?.name}` : where;
        },

        /**
         * The processor `thread` reads as its own: the one played by the
         * executor it runs on now -- another executor while that one holds it,
         * this one otherwise (`playPinned`).
         *
         * @param {any} thread
         * @returns {number}
         */
        processorOf(thread){
            for (let at = 0; at < placed.length; at++)
            {
                if (placed[at].thread === thread)
                {
                    return playedBy(placed[at].remote.index);
                }
            }
            return playedBy(0);
        },

        /**
         * Whether the thread of a TEB is known to stand outside every `atomicCode` routine: it
         * runs nowhere, and stopped at an instruction of its own. One that waits for a frame
         * of the program's memory may stand inside. Asked between this executor's turns, or
         * by another thread's call.
         *
         * @param {number} teb
         */
        standsOutside(teb){
            let thread = null;
            for (let at = 0; at < threads.length && thread === null; at++)
            {
                thread = threads[at].tebAddress === teb
                    && threads[at].state !== ThreadState.TERMINATED ? threads[at] : null;
            }
            // While another executor's call is answered the processor's registers are the
            // asker's, and this executor's own thread's lie there.
            if (!thread || placedElsewhere(thread) || thread === onProcessor?.thread
                || (thread === current && inSlice))
            {
                return false;
            }
            const eip = thread === current ? cpu.eip() : thread.context?.eip;
            return eip !== undefined && !insideAtomic(eip >>> 0);
        },

        /** Who runs the answers to the other executors' threads. @param {typeof crossingAs} run */
        answerCrossingsBy(run){
            crossingAs = run;
        },

        /**
         * The host call `thread` is making is answered by another process of
         * the run: on Windows a wait on that process, during which every other
         * ready thread runs. So its answer puts it among the ready threads
         * rather than straight back on the processor.
         *
         * @param {any} thread
         */
        answeredElsewhere(thread){
            if (thread)
            {
                thread.answeredElsewhere = true;
            }
        },

        /**
         * Host ms this executor spent in calls of the thread that runs, or of another executor's
         * answered here with its thread made current: the bridge's sample, weighed for the calls
         * it stands for. An estimate, for the report alone.
         *
         * @param {number} ms
         */
        noteHostTime(ms){
            if (current !== null)
            {
                threadFields.numbers(current)[HOST_TOTAL] += ms;
            }
        },

        /**
         * How a turn's wait for its thread's host answer went (the run loop's):
         * the microtasks it took, or that none came in the ones allowed.
         *
         * @param {number} ticks @param {boolean} answered
         */
        noteHostAnswer(ticks, answered){
            hostTurns.waits++;
            hostTurns.ticks += ticks;
            if (!answered)
            {
                hostTurns.unanswered++;
            }
        },

        /**
         * Looks at the need of executors, as every turn does: for a process none of whose
         * threads runs, whose spare ones would stay for good.
         */
        lookAtNeed,

        /**
         * Gives the CPU to the next ready thread and lets it run a quantum.
         *
         * Returns what happened, so a caller driving the machine can tell the
         * difference between progress, an idle system and a finished one --
         * three states that look identical if all you get back is a number.
         *
         * @returns {Turn}
         */
        runOnce(){
            turnWork = 0;
            // Its window is a second: asked by turns, each look makes numbers of its times.
            if ((++needTurns & NEED_TURNS) === 0)
            {
                lookAtNeed();
            }
            const remotes = cpu.executors();
            if (remotes.length > 0)
            {
                return runShared(remotes);
            }
            expire();
            const next = nextHere() ?? afterIdling();
            // One a deadline woke may want an executor that is still opening: a machine waiting
            // for it, not one idle.
            return next === null ? turned(null, 0, false, among.isAwaiting()) : runHere(next);
        },

        /**
         * @param {any} thread
         * @param {string} [reason]  What it is waiting for, for diagnostics.
         * @param {Object} [timed]
         * @param {number} [timed.deadline]  Guest time after which it wakes anyway.
         * @param {number} [timed.result]    What the call answers when it does.
         * @param {boolean} [timed.yields]   The program gives the rest of its quantum away
         *     (Sleep(0), SwitchToThread): it goes behind its equals.
         */
        block(thread, reason, timed){
            note(thread, 'waits', reason ?? '?');
            thread.waitingOn = reason ?? null;
            // Kept past the wake, so the resume can still say what was waited
            // for: the wake clears the live reason.
            thread.lastWaitingOn = reason ?? null;
            thread.timeoutResult = timed?.result ?? 0;
            // Whether a queued APC may end this wait early. Set for the one
            // block made inside an alertable call and no other, and gone again
            // at the wake: a later wait that is not alertable must not be
            // interrupted by an APC queued during it.
            thread.alertable = thread.enteringAlertable === true;
            readNow();
            // In a slice by the last look at the clock: its end, which comes now, says it anew
            // (`closes`).
            if (!inSlice)
            {
                readWall();
            }
            choice.blocks(thread, lastsUntil !== 0 && thread === current ? lastsUntil
                : timed?.deadline ?? Infinity, wallMs[0],
            quantumMs > 0 && timed?.yields === true);
        },

        /**
         * When a call of the thread's that the host holds gives up, Infinity for never: a
         * deadline of the machine's like a blocked thread's, so that nothing sleeps past it.
         * Said again at each look, as a call made inside this one says its own; over once the
         * call is answered (`awaitingHost`).
         *
         * @param {any} thread @param {number} deadline
         */
        parkUntil(thread, deadline){
            if (thread.waitId < 0 || thread.state === ThreadState.BLOCKED
                || waits.due(thread.waitId) === deadline)
            {
                return;
            }
            if (deadline === Infinity)
            {
                waits.remove(thread.waitId);
            }
            else
            {
                waits.add(deadline, thread.waitId);
            }
        },

        /**
         * Of a process that ended, nobody: its threads' records are given back, and what they
         * waited for comes all the same - a frame's bytes, a call's answer, an object another
         * process holds.
         *
         * @param {any} thread
         */
        wake(thread){
            if (disposed || thread.state !== ThreadState.BLOCKED)
            {
                return false;
            }
            readNow();
            readWall();
            frameWaits?.ended(thread, thread.waitingOn ?? '?', current?.name ?? 'the host',
                threadFields.numbers(thread)[BLOCKED_AT], wallMs[0]);
            const said = choice.wakes(thread, wallMs[0], current);
            thread.waitingOn = null;
            thread.alertable = false;
            thread.blockedFor ??= new Array(BLOCKED_BOUNDS + 1).fill(0);
            thread.blockedFor[said & OUTRANKS - 1]++;
            // Woken by the running thread -- an event it set, a mutex or a
            // semaphore it released -- a thread of higher priority takes the
            // processor at once on Windows, before the next instruction of the
            // thread that woke it. A program relies on that: one hands a read
            // to its I/O worker, takes it back and hands over another, and the
            // worker it woke has taken the first by then; run on, the waker
            // takes back a job still queued and the worker, finding it there
            // first, sleeps on the rest. So the slice ends at the call.
            const outranks = (said & OUTRANKS) !== 0;
            const preempts = outranks && inSlice && current.state === ThreadState.RUNNING
                && !thread.awaitingHost && !(thread.suspendCount > 0);
            if (preempts)
            {
                preemptions++;
                cpu.stop();
            }
            else
            {
                noteReady(thread);
            }
            note(thread, preempts ? 'woken at once by' : 'woken by', current?.name ?? '-');
            // A thread elsewhere that wakes one of this executor's hands off to it
            // (`HANDOFF_MS`).
            if (current !== null && current !== thread && placedElsewhere(current))
            {
                threadFields.numbers(current)[WOKE_HERE] = wallMs[0];
            }
            if (outranks)
            {
                recentWakes.note(thread.name, current.name, preempts ? 1 : 0,
                    thread.awaitingHost ? 1 : 0, thread.suspendCount,
                    THREAD_STATES.indexOf(current.state));
            }
            return true;
        },

        /**
         * Told when a thread's wait ran out of time, so whoever queued it can
         * take it off whatever it was queued on.
         *
         * @param {(thread: any) => void} told
         * @param {{ readonly size: number } | null} [within]  what the handler looks for the
         *     thread in: while it is empty there is nobody to find, and it is not told
         */
        onTimeout(told, within = null){
            onExpiry.push({ told, within });
        },

        /**
         * Registers a due time the clock must reach, whether or not any thread
         * is waiting: the callback runs on the guest's clock, and a positive
         * period re-arms it for the next boundary. Returns the token
         * `removeTimer` needs to disarm it.
         *
         * @param {number} deadline @param {number} period
         * @param {(nextDue: number) => void} fire
         * @returns {number}
         */
        addTimer(deadline, period, fire){
            const token = timers.claim();
            timerPeriods[token] = Math.max(0, period);
            timerFires[token] = fire;
            timers.add(deadline, token);
            return token;
        },

        /**
         * Disarms a timer. A token is spent once its timer is removed or, a
         * one-shot, has fired: it may name another timer from then.
         *
         * @param {number} token
         */
        removeTimer(token){
            timerFires[token] = NO_FIRE;
            timers.release(token);
        },

        /** Whether any thread is waiting on a time rather than on another thread. */
        nextDeadline: ()=>soonest(),

        /**
         * Settled when a thread parked on a frame's commit (`parkOnFrame`) may run
         * again; null where none is parked. What the driving loop waits on where no
         * thread can run and one waits for its memory.
         *
         * @returns {Promise<void> | null}
         */
        framesComing: ()=>{
            if (framesAwaited === 0)
            {
                return null;
            }
            if (frameArrived === null)
            {
                /** @type {() => void} */
                let settle = ()=>{};
                const promise = new Promise(resolve=>{
                    settle = ()=>resolve(undefined);
                });
                frameArrived = { promise, settle };
            }
            return frameArrived.promise;
        },

        /**
         * What the soonest deadline belongs to: the blocked thread's wait, or
         * a timer. What a profile names an idle turn by when the machine sat
         * waiting for the clock - a sleep is the program's choice, a timed
         * wait on an event is a signal that came late.
         */
        nextDeadlineOn: ()=>{
            if (timers.size() > 0 && timers.soonest() < waits.soonest())
            {
                return 'timer';
            }
            const wait = waits.first();
            return wait < 0 ? null : waitingThreads[wait].waitingOn ?? 'unknown';
        },

        /**
         * Runs `work` once, before the first slice any thread of the process
         * gets. A process whose threads already ran runs it at once.
         *
         * @param {() => void} work
         */
        beforeFirstSlice(work){
            if (sliced)
            {
                work();
                return;
            }
            beforeFirstSlice = work;
        },

        /**
         * Adds one to a thread's suspend count. Past the most a thread can
         * carry the count is left as it was and the call refused.
         *
         * @param {any} thread
         * @returns {number | null} the count before, or null when refused
         */
        suspend(thread){
            const previous = thread.suspendCount;
            if (previous - thread.frozen >= MAXIMUM_SUSPEND_COUNT)
            {
                return null;
            }
            thread.suspendCount = previous + 1;
            thread.away = true;
            publishReady();
            // Running on another executor, the thread stops at that one's next
            // slice end rather than at whatever turn of this one comes next.
            if (placedElsewhere(thread))
            {
                cpu.executorBell()?.goOn(false);
                rouse();
            }
            return previous - thread.frozen;
        },

        /**
         * Stops a thread as a suspension does, in a count of its own that
         * SuspendThread and ResumeThread neither report nor take away: how
         * Windows freezes a debuggee while its debugger holds an event, the
         * threads' suspend counts as they were.
         *
         * @param {any} thread
         */
        freeze(thread){
            thread.frozen++;
            this.suspend(thread);
        },

        /** @param {any} thread  Undoes one `freeze`. */
        thaw(thread){
            if (thread.frozen > 0)
            {
                thread.frozen -= 1;
                thread.suspendCount = Math.max(0, thread.suspendCount - 1);
                if (thread.suspendCount === 0)
                {
                    readNow();
                    threadFields.numbers(thread)[READY_SINCE] = guestMs[UPTIME_MS];
                    noteReady(thread);
                }
            }
        },

        /**
         * The other executors' traps answered between turns, as a turn begins
         * by answering them: for a caller that waits through its event loop
         * between turns, which would otherwise answer them only when the next
         * turn begins.
         */
        answerOthers(){
            if (!inSlice)
            {
                answerExecutors();
            }
        },

        /**
         * Brings a thread running on another executor back, its slice ended
         * there and its registers saved, as a processor stops a thread before
         * its context is read: GetThreadContext of a thread SuspendThread asked
         * to stop answers where it stopped, not where it was last placed.
         * Answered from the process's own executor; inside the answer to
         * another executor's call the others cannot be waited for, and the
         * thread is left where it runs.
         *
         * @param {any} thread
         * @returns {boolean} whether the thread runs nowhere now
         */
        settle(thread){
            // This executor's own thread: its registers are the processor's
            // until it is switched away from, and what it saved last is older
            // - a .NET runtime's collector on another executor read a thread
            // parked here in a wait as where its last slice had ended, in a
            // method it had long returned from, and walked a stack no longer
            // there. Running a slice now, it stops at the slice's end. Asked
            // by another executor's thread, `current` is that caller.
            const here = onProcessor ?? { thread: current, inSlice };
            if (thread === here.thread && thread !== null)
            {
                if (here.inSlice || onProcessor !== null && answeringOn !== heldProcessor.on)
                {
                    return false;
                }
                if (onProcessor === null)
                {
                    thread.context = cpu.captureContext(thread.context);
                }
                else
                {
                    // The processor holds the asker's while its call is answered, and that
                    // executor's block this thread's: taken off there.
                    cpu.onExecutor(answeringOn.remote.index, takeHeld);
                }
                return true;
            }
            const runs = ()=>placedElsewhere(thread);
            if (!runs())
            {
                return true;
            }
            if (answering)
            {
                return false;
            }
            const bell = cpu.executorBell();
            bell.goOn(false);
            rouse();
            readWall();
            const from = wallMs[0];
            while (runs() && wall() - from < ENDING_WAIT_MS)
            {
                const seen = bell.rung();
                answerExecutors();
                if (runs())
                {
                    bell.wait(seen, EXECUTORS_WAIT_MS);
                }
            }
            return !runs();
        },

        /**
         * Takes one from a thread's suspend count; nothing below zero.
         *
         * @param {any} thread
         * @returns {number} the count before
         */
        resume(thread){
            const previous = thread.suspendCount - thread.frozen;
            if (previous > 0)
            {
                thread.suspendCount -= 1;
                // Measured from here: time spent suspended is not time spent
                // passed over, and counting it would boost the thread over
                // every other on its first turn back.
                readNow();
                threadFields.numbers(thread)[READY_SINCE] = guestMs[UPTIME_MS];
                queue.resumed(thread, true);
                // Resumed in a slice and suspended again before its end, turn after
                // turn: a quantum counted in instructions ends at the same place of a
                // loop that suspends and resumes it, where Windows' clock would not,
                // and it never ran. Twice so, it takes the processor at this resume
                // (`roadmap/decisions.md` A298).
                if (thread.suspendCount === 0 && thread.state === ThreadState.READY
                    && (thread.passedSuspended ?? 0) >= PASSED_SUSPENDED && inSlice
                    && current !== null && current !== thread
                    && absolutePriority(thread.priority) >= absolutePriority(current.priority))
                {
                    thread.passedSuspended = 0;
                    threadFields.numbers(thread)[READY_SINCE] = now() - starvation;
                    thread.takesTurn = true;
                    cpu.stop();
                }
                noteReady(thread);
            }
            return previous;
        },

        /**
         * Sets a thread's relative priority. A ready thread this puts above the
         * running one takes the processor at once, as on Windows: a sound library
         * starts its mixer, makes it time-critical and counts on it having run.
         *
         * @param {any} thread @param {number} relative
         */
        setPriority(thread, relative){
            thread.priority = relative;
            if (thread !== current)
            {
                if (ranksAbove(thread, current))
                {
                    noteReady(thread);
                }
                return;
            }
            for (let at = 0; at < threads.length; at++)
            {
                const one = threads[at];
                if (one.state === ThreadState.READY && !(one.suspendCount > 0)
                    && !placedElsewhere(one) && ranksAbove(one, thread))
                {
                    noteReady(one);
                    return;
                }
            }
        },

        /** @param {any} thread @param {number} exitCode */
        terminate(thread, exitCode){
            thread.state = ThreadState.TERMINATED;
            thread.exitCode = exitCode;
            if (thread.waitId >= 0)
            {
                waits.release(thread.waitId);
                waitingThreads[thread.waitId] = null;
                thread.waitId = -1;
            }
            if (current === thread)
            {
                current = null;
            }
            // Ended by another while it runs on another executor, it stops at
            // that one's next slice end, as a suspended one does: until then it
            // still runs, on the stack and the blocks it was given.
            if (placedElsewhere(thread))
            {
                cpu.executorBell()?.goOn(false);
                rouse();
            }
            else if (thread !== onSlice)
            {
                cpu.releaseContext(thread.context);
            }
        },

        /**
         * Whether `thread` is on an executor now: this one's, or another it
         * was placed on. A thread that has ended is done with what it was
         * given only once it is on none.
         *
         * @param {any} thread
         */
        running: thread=>thread === current || thread === onSlice || placedElsewhere(thread),
        /** Whether it is its slice that runs on this executor now. @param {any} thread */
        onSliceHere: thread=>thread === onSlice && !placedElsewhere(thread),

        /**
         * How far down its own stack a thread has been, and whether it left it.
         *
         * @param {any} thread
         */
        stackUse(thread){
            return {
                lowest: lowWater.get(thread) ?? null,
                limit: thread.stackLimit ?? null,
                top: thread.stackBase ?? null,
            };
        },

        /**
         * Where the guest ran, by 64 KiB page, weighted by the instructions
         * that slice retired. Addresses rather than names: what a page belongs
         * to is known where the images are mapped, not here.
         *
         * A walk of every page of guest memory, for a caller on this thread
         * that wants the table as an object. A reader elsewhere has the array
         * itself and never asks.
         *
         * @returns {Record<string, number>} page base in hex, to instructions
         */
        pages(){
            /** @type {Record<string, number>} */
            const report = {};
            for (let page = 0; page < pages.rows; page++)
            {
                const instructions = pages.get(page, 0);
                if (instructions > 0)
                {
                    report[`0x${(page * PAGE).toString(16)}`] = instructions;
                }
            }
            return report;
        },

        /** Each thread's id, name and instructions so far, for one that asks what ran.
         * @returns {[number, string, number][]} */
        // cold: as frames stop.
        worked: ()=>threads.map(thread=>
            // cold: the same.
            [thread.id, thread.name ?? '?', threadFields.numbers(thread)[RETIRED]]),

        /**
         * Copies what changes too often to store as it changes -- a thread's
         * state, its instructions, what it waits on -- into the shared
         * tables. Once a frame, a few stores per thread.
         */
        publish(){
            const { overruns, worst, worstAt, worstFrom } = slices.sums();
            counters.set(0, 2, overruns);
            counters.set(0, 3, worst);
            counters.set(0, 4, worstAt);
            counters.set(0, 5, worstFrom);
            counters.set(0, 6, slowSlices.length > 0 ? slowSlices[0].ms * 1e6 : 0);
            counters.set(0, 7, expiries);
            counters.set(0, 8, choice.boosts());
            counters.set(0, 9, escaped.length);
            counters.set(0, 10, threads.length);
            counters.set(0, 11, current ? current.id : -1);
            counters.set(0, 14, slices.heaviestFrom());
            let busiest = -1;
            let busiestRetired = 0;
            const table = threadTable;
            const rows = table ? Math.min(threads.length, table.rows) : 0;
            for (let row = 0; row < threads.length; row++)
            {
                const thread = threads[row];
                // Count once per slice. The difference at publication gives the
                // interval even for a thread beyond the public table's last row.
                const totals = threadFields.numbers(thread);
                const retired = totals[RETIRED] - totals[PUBLISHED_AT];
                totals[PUBLISHED_AT] = totals[RETIRED];
                if (retired > busiestRetired || busiest < 0)
                {
                    busiest = intern(thread.name);
                    busiestRetired = retired;
                }
                if (!table || row >= rows)
                {
                    continue;
                }
                table.set(row, 0, thread.id);
                table.set(row, 1, intern(thread.name));
                table.set(row, 2, totals[RETIRED]);
                table.set(row, 3, THREAD_STATES.indexOf(thread.state));
                table.set(row, 4, absolutePriority(thread.priority));
                table.set(row, 5, thread.boosts);
                table.set(row, 6, thread.boosted ? 1 : 0);
                table.set(row, 7, thread.waitingOn ? intern(thread.waitingOn) : -1);
                const low = lowWater.get(thread);
                table.set(row, 8, low !== undefined && thread.stackBase !== undefined
                    ? thread.stackBase - low : 0);
                table.set(row, 9,
                    thread.stackBase !== undefined && thread.stackLimit !== undefined
                        ? thread.stackBase - thread.stackLimit : 0);
            }
            counters.set(0, 12, busiest);
            counters.set(0, 13, busiestRetired);
            table?.use(rows);
        },

        diagnostics(){
            /** The busy time by thread over the window, and what it says of more executors. */
            const busyReport = ()=>{
                /** @type {Map<string, number>} */
                const byName = new Map();
                threads.forEach(thread=>{
                    const name = thread.name ?? '?';
                    byName.set(name, (byName.get(name) ?? 0) + slices.busyMs(thread));
                });
                const totals = [...byName].map(([name, ms])=>({ name, ms }))
                    .filter(one=>one.ms > 0)
                    .sort((a, b)=>b.ms - a.ms);
                const inSlices = totals.reduce((sum, one)=>sum + one.ms, 0);
                const outside = slices.betweenMs();
                return {
                    // Each thread's host ms in its own slices -- its code and
                    // the host calls it made -- over the last ten seconds.
                    busyByThread: totals.map(one=>`${one.name} ${Math.round(one.ms)}ms ${
                        inSlices > 0 ? Math.round(one.ms / inSlices * 100) : 0}%`).join(' | '),
                    busyInSlicesMs: Math.round(inSlices),
                    // The loop's own work between slices, and its waits.
                    busyBetweenSlicesMs: Math.round(outside),
                    // The slices' time over the busiest thread's: how many
                    // times shorter they could be with every thread on its
                    // own executor, and nothing to wait for between them.
                    parallelBound: totals.length > 0
                        ? Math.round(inSlices / totals[0].ms * 100) / 100 : 1,
                };
            };
            /** @type {Record<string, number>} */
            const byState = {};
            for (const thread of threads)
            {
                byState[thread.state] = (byState[thread.state] ?? 0) + 1;
            }
            tellStood(times[SLICE_BEGAN]);
            shareSecond();
            const sums = slices.sums();
            return {
                quantum,
                turns: sums.turns,
                // Zero is the answer everyone assumes and nobody had checked.
                overruns: sums.overruns,
                worstSlice: sums.worst,
                worstSliceAt: sums.worstAt,
                worstSliceFrom: sums.worstFrom,
                worstSliceOn: sums.worstOn < 0 ? null : nameOf(sums.worstOn),
                worstSliceMs: slowSlices.length > 0 ? Math.round(slowSlices[0].ms) : 0,
                parallel: { ms: sums.ms.map(Math.round),
                    instructions: [...sums.instructions],
                    most: together.most / (TOGETHER_SECONDS * 1000),
                    mostOver: TOGETHER_SECONDS,
                    mostAt: Math.max(0, together.mostAt - together.first),
                    shares: togetherShares.subarray(0, Math.max(0,
                        together.last - together.first + 1)).join(' ') },
                // When an executor was opened by need or let go, in ms of the run, and the share of
                // the window that made it; those opened again within a minute; and the threads
                // that ran whole windows with no call into the host.
                fills: { thread: dweller?.name ?? null, on: dwellsOn, moves: dwellerMoves },
                executorNeed: { share: need.share(), shortMost: need.shortMost(),
                    soonAgain: needs.soonAgain,
                    changes: needs.changes.map(({ at, index, opened, share })=>
                        ({ atMs: Math.round(at - together.first * 1000), index, opened, share })),
                    spun: Object.fromEntries(needs.spun) },
                slowSlices: slowSlices.map(s=>`${Math.round(s.ms)}ms@${Math.round(s.began)} ${
                    s.instructions} ${s.thread ?? '?'} 0x${s.from.toString(16)}->0x${
                    s.at.toString(16)}`).join('; '),
                // Timed waits that ran out rather than being satisfied.
                expiries,
                // Due times the clock owes an object rather than a thread.
                timers: timers.size(),
                // Turns handed out against priority, to a thread passed over
                // too long. A steady count is a high-priority thread that
                // never yields, which a program does not mean to do.
                boosts: choice.boosts(),
                /** Turns given by threads that waited for another's write (`lookStill`). */
                stoodStill,
                preemptions,
                hostTurns: { ...choice.hostTurns(), ...hostTurns },
                raises: { ...choice.raises() },
                // Slices given to the process's other executors, and the most
                // that ran at once: zero and zero where it has one.
                executorSlices,
                recentPlacements: recentPlacements(),
                mostAtOnce,
                sharedTime: JSON.stringify({ ...sharedTime, ...handovers.diagnostics() }),
                wakes: { boundsUs: WAKE_BOUNDS_US,
                    here: { ...wakes.here, under: [...wakes.here.under] },
                    elsewhere: { ...wakes.elsewhere, under: [...wakes.elsewhere.under] } },
                placement: JSON.stringify({
                    way: options.placement === 'concentrate' ? 'concentrate' : 'spread' }),
                // The processor each executor plays, where a trade moved one
                // (`playPinned`), and how many trades.
                played: trades === 0 ? '' : `${Array.from({ length: mostPlayed + 1 },
                    (_, index)=>playedBy(index)).join(',')} after ${trades}`,
                // The other executors' asks met inside an unbroken routine here.
                asksPutOff: putOff,
                recentWakes: recentWakes.read((roused, by, preempts, held, suspended, state)=>
                    `${roused} by ${by} (${THREAD_STATES[state]})`
                    + `${preempts ? ' preempting' : ''}${held ? ' awaitingHost' : ''}`
                    + `${suspended > 0 ? ' suspended' : ''}`),
                // Each thread's waits another thread ended, by how long they
                // lasted: counts below 0.02, 0.05, ... 20 ms and past it.
                blockedFor: threads.filter(thread=>thread.blockedFor !== undefined)
                    .map(thread=>`${thread.name} ${thread.blockedFor.join('/')}`).join(' | '),
                recentByThread: threads.filter(thread=>thread.state !== ThreadState.TERMINATED)
                    .map(thread=>`${thread.name}: ${
                        thread.recent?.read(stepText).join(' > ') ?? ''}`),
                // The last gaps past LATE_GAP_MS a short-period thread went
                // without the processor, and what held the machine meanwhile.
                lateGaps: lateGaps.join(' | '),
                // The runs elsewhere called back, by thread: how many, how many
                // counted as taking turns (`COUPLED_WORK`), and the last thousand
                // with what each side retired meanwhile.
                recalls: JSON.stringify(Object.fromEntries(recalls)),
                recentRecalls: recentRecalls(),
                // Empty in a healthy run: a thread's stack pointer belongs
                // inside the stack it was given, and anywhere else is memory
                // somebody else owns. Strings rather than a list, because a
                // report keeps the flat metrics and drops the shaped ones.
                stackEscapes: escaped.length,
                stackEscaped: escaped.join('; '),
                deepestStackUse: [...lowWater]
                    .filter(([thread])=>thread.stackBase !== undefined)
                    .map(([thread, low])=>`${thread.name} ${
                        thread.stackBase - low}/${thread.stackBase - thread.stackLimit}`)
                    .join(' '),
                threads: threads.length,
                byState,
                ...busyReport(),
                // Which thread the machine actually spent itself on. A run that
                // is too slow at something -- feeding a sound device, drawing --
                // is either a machine running everything slowly or one thread
                // starved by another, and the totals cannot tell those apart.
                // Instructions retired, because that is what a quantum is
                // measured in here and so it is the only currency the scheduler
                // and the thread agree on. Then the absolute priority it runs
                // at and how often it had to be boosted to run at all, its calls
                // into the host a hundred thousand instructions (`crossRate`),
                // the ms this executor spent answering them (`hostTotal`, an
                // estimate from one call in some 32), and the processors its
                // affinity mask allows, where it has one: a thread pinned
                // elsewhere is never kept on this executor.
                byThread: threads
                    .map(thread=>`${thread.name} ${thread.instructions} ${thread.state} p${
                        absolutePriority(thread.priority)} b${thread.boosts}${
                        thread.boosted ? '+' : ''}${thread.worstGap === undefined ? ''
                        : ` g${Math.round(thread.worstGap)}/${thread.lateGaps ?? 0}`}`
                        + ` x${(thread.crossRate * 100_000).toFixed(1)}`
                        + (thread.hostTotal === 0 ? ''
                            : ` h${Math.round(thread.hostTotal)}`)
                        + (thread.affinityMask === undefined ? ''
                            : ` a${(thread.affinityMask >>> 0).toString(16)}`))
                    .join(' | '),
                // Each thread's running totals, for a reader that subtracts two
                // readings to get a window: [instructions, ms in its slices
                // (here or on another executor, answers waited for included),
                // ms ready while others' slices ran here, null - what it waited for this executor's
                // answers is kept by the executor it ran on (`answerWaitMs`, `awaitedAnswers`) and
                // not by thread - its host calls' ms here,
                // its crossings, its priority now, the times it was raised for having
                // starved, its instructions on other executors].
                threadTimes: JSON.stringify(Object.fromEntries(threads.map(thread=>[thread.name,
                    [thread.instructions, Math.round(thread.cpuMs),
                        Math.round(thread.readyMs), null,
                        Math.round(thread.hostTotal), thread.crossings ?? 0,
                        absolutePriority(thread.priority), thread.boosts,
                        thread.elsewhere]]))),
                current: current ? current.name : null,
                // Where each thread that is not running stopped, as its saved
                // registers say: eip, esp and ebp, the frame a loop that never
                // leaves is reading from. The running one's are the processor's.
                contexts: threads.filter(thread=>thread !== current && thread.context?.reg32)
                    .map(thread=>`${thread.name} eip=${(thread.context.eip >>> 0).toString(16)}`
                        + ` esp=${cpu.stackOf(thread.context).toString(16)}`
                        + ` ebp=${(thread.context.reg32[5] >>> 0).toString(16)}`
                        + ` ebx=${(thread.context.reg32[3] >>> 0).toString(16)}`),
                // A thread that has been waiting on the same thing for a long
                // time is the shape of a deadlock, so name what each is waiting on.
                // A suspended thread is stopped too, whatever its state says.
                waiting: threads
                    .filter(thread=>thread.state === ThreadState.BLOCKED || thread.suspendCount > 0)
                    .map(thread=>`${thread.name}: ${[
                        thread.state === ThreadState.BLOCKED ? thread.waitingOn ?? 'unknown' : null,
                        thread.suspendCount > 0 ? `suspended ${thread.suspendCount}` : null,
                        readyNow(thread),
                    ].filter(Boolean).join(', ')}`),
            };
        },
    };
    self = api;
    return api;
}
