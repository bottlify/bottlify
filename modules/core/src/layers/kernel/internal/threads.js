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
import { NOBODY, signalledNow } from './sync.js';
import { takeId } from './processes.js';
import { ThreadState, absolutePriority } from './thread-state.js';
import { createRunQueue } from './run-queue.js';
import { createDeadlines } from '../../../system/deadlines.js';
import { UPTIME_MS, dueAfter } from '../../../system/guest-time.js';
import { HOST_MS, readHost } from '../../../system/host-clock.js';
import { noteRing } from '../../../system/note-ring.js';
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

// The guest's thread lives here until every handle is gone at teardown.
// The public metrics table above is sampled separately, once per frame.
const threadFields = slotLayout({
    state: THREAD_STATES, entry: 'number', tebAddress: 'number', stackTop: 'number',
    stackBase: 'optional', stackLimit: 'optional', priority: 'number', suspendCount: 'number',
    frozen: 'number', exitCode: 'nullable', waitId: 'number', awaitingHost: 'boolean',
    answeredElsewhere: 'boolean', affinityMask: 'optional',
}, ['lastRanAt', 'readySince', 'quantumUsed', 'sinceWait', 'betweenWaits', 'perMs',
    'cpuMs', 'crossRate', 'instructions', 'elsewhere', 'hostTotal', 'blockedAt',
    'wokenAt', 'publishedAt', 'had', 'readyMs', 'windowCpu', 'windowCrossed',
    'wokeHereAt', 'besideAt', 'crowdedMs', 'windowCrowded'],
{ ...toldQueue('state', 'suspendCount', 'priority', 'affinityMask'),
    awaitingHost(thread, value){
        thread.queue.changed(thread, 'awaitingHost', value);
        // The deadline its call had (`parkUntil`), not that of a block the answer made.
        if (!value && thread.waitId >= 0 && thread.state !== ThreadState.BLOCKED)
        {
            thread.waits.remove(thread.waitId);
        }
    } });
const { lastRanAt: LAST_RAN, readySince: READY_SINCE, quantumUsed: QUANTUM_USED,
    sinceWait: SINCE_WAIT, betweenWaits: BETWEEN_WAITS, perMs: RATE, cpuMs: CPU,
    crossRate: CROSS, instructions: RETIRED, elsewhere: ELSEWHERE, hostTotal: HOST_TOTAL,
    blockedAt: BLOCKED_AT, wokenAt: WOKEN_AT, publishedAt: PUBLISHED_AT, had: HAD,
    readyMs: READY_MS, windowCpu: WINDOW_CPU,
    windowCrossed: WINDOW_CROSSED, wokeHereAt: WOKE_HERE,
    besideAt: BESIDE_AT, crowdedMs: CROWDED, windowCrowded: WINDOW_CROWDED } = threadFields.index;

/**
 * What `times` holds: when the last slice ended; the processor time the threads took;
 * the rate (`perMs`) of the last thread measured here, given to one not measured yet; when
 * the last shared turn returned;
 * since when this executor has had nothing of its own while another ran a thread it could
 * run (`RECALL_MS`), below zero for not; when the slice running here began; the processor
 * time left of the boost a starved thread has (`raised`); and the time others stood ready beside
 * the slices here, till it is told (`tellStood`); the soonest deadline (`readDue`);
 * and what `readLeast` was asked.
 */
const [LAST_END, CPU_MS, PER_MS, SHARED_END, IDLE_SINCE, BEGAN, BOOST_LEFT, STOOD, DUE, LEAST,
    TIMES] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

/** @param {number} sum @param {number} one */
const sumOf = (sum, one)=>sum + one;

/** Over how many seconds together the time two threads could run at once is at its most. */
const TOGETHER_SECONDS = 5;
/** The windows whose loss a report gives: a game's load is a minute or two. */
const NEED_SECONDS = 180;
/** How many openings and closings of executors a report names, the last of them. */
const NEEDS_KEPT = 16;
/** The host ms threads stood ready beside slices that are told at once, not a slice at a time. */
const STOOD_MS = 10;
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

/** How many seconds back the busy time by thread is kept. */
const BUSY_SECONDS = 10;

/** How far off, in guest ms, the soonest deadline must be for a turn to be a solo one. */
const SOLO_CLEAR_MS = 16;

/** A wait this short or shorter, in guest ms, is a thread working in short periods. */
const SHORT_WAIT_MS = 20;

/** A short-period thread kept off the processor this long, in host ms, is counted late. */
const LATE_GAP_MS = 40;

/**
 * The host ms a thread's blocking waits lasted until another thread woke it,
 * counted below each bound and past the last (`blockedFor`): whether a wait
 * that looked at its object a little longer in the guest would have found it
 * signalled rather than leaving its executor and waiting for the process's.
 */
const BLOCKED_BOUNDS = [0.02, 0.05, 0.1, 0.2, 0.5, 1, 5, 20];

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
 * What a call into the host costs a thread on another executor than the process's own, in ms, and
 * the part of a window its calls would cost there from which the one that fills an executor stays
 * here. By time, as a slice still out has told no instructions. A level's load made ten thousand
 * calls a second, one in 40 000 instructions, and stood nine seconds longer for the move; play
 * makes one thousand, and gains a fifth of its time by it.
 */
const CALL_MS = 0.04;
const CALLS_STAY = 0.2;

/**
 * The instructions over which a thread's calls into the host are counted (`crossRate`), as a
 * half-life: calls an instruction over about the last million, however many slices cut them. By
 * the slice, x264's frame threads, a call in a million, rated one in 34 as each woke to wait again,
 * and were kept on this executor, the others idle. Of a thread that ran less it is the rate over
 * what it ran: climbing from none, one that waits a
 * millisecond at a time was sent away for its first dozen turns.
 */
const CROSS_HALF = 1_000_000;

/**
 * The share of a thread's last runs on another executor that ended with this
 * one called it back, nothing of its own to run, past which it runs here
 * (`coupled`): it and this executor's threads take turns rather than run at
 * once -- a game's sound thread, placed there whenever it was ready beside the
 * renderer, was called back 1 312 times of 1 319 and ran 3% of the
 * instructions there. The share halves every `COUPLED_HALF_MS` it is not
 * renewed, so such a thread tries the other executor again now and then.
 */
const COUPLED = 0.5;
const COUPLED_HALF_MS = 1000;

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
 * The share of what a thread runs that it stands for visitors before it goes to another
 * executor after all: one ms for ten. Short visits can fill an executor: beside a thread of 0.5 ms
 * of work and 0.25 of wait the one that stayed had a fifth of it, and the other executor idled. A
 * game's sound thread takes a hundredth. Chosen, not measured.
 */
const VISIT_SHARE = 1 / 10;

/** How many turns of `turnMs` a deadline must be beyond for a turn to take one. */
const TURN_CLEAR = 4;

/** Turns kept to say what held the processor through a late thread's gap. */
const RECENT_TURNS = 256;

/**
 * The longest this executor waits, in host ms, for the others with nothing of its
 * own to run before its turn ends: they keep their threads while nothing waits for
 * one, and the turn's caller moves the guest's clock and looks at the event loop.
 */
export const EXECUTORS_WAIT_MS = 4;

/**
 * The fewest instructions a turn cut short by a deadline still runs: a deadline
 * already past ends the turn at once, never with nothing run.
 */
const DEADLINE_SLICE = 1000;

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

/**
 * How long, in host ms, this executor goes with nothing of its own to run
 * while another keeps a thread it could run before that one lets the thread go
 * to come here: at once. Waited for 2 ms, a game's renderer waited on its
 * sound thread elsewhere 3.9 s of 80 in such waits (12.2 against 11.1 to 11.8
 * frames a second at once); a thread moved over and back so is one that takes
 * turns with this executor's, and stays here (`COUPLED`).
 */
const RECALL_MS = 0;

/**
 * How long this executor goes with nothing to run before it calls back a
 * thread that does not hand off to its threads (`HANDOFF_MS`): one woken here
 * by a timer or a host call's answer, not by the thread elsewhere. Called back
 * at once, a .NET game's loader on another executor came back here at every
 * pause of the thread drawing its loading screen, 2 861 times in a load, and
 * the two took turns on this executor while the other idled; on a stand of
 * that shape (`tools/translator/executor-sweep.mjs --main-work 20000 --main-wait 1`) two
 * executors took 1.00 s against one's 0.80, and 0.61 s waiting 20 ms.
 */
const IDLE_RECALL_MS = 20;

/**
 * How recently a thread elsewhere must have woken one of this executor's for
 * the two to count as handing off, in host ms: then it is called back at once
 * (`RECALL_MS`), as a renderer's sound thread is. Not one whose last run called back was work
 * beside this executor's (`COUPLED_WORK`): a game's main thread wakes helpers all the time, and was
 * called back at every idle moment here, to find the helper before it and go home again.
 */
const HANDOFF_MS = 1000;

/** Windows gives a program no memory below this address. */
const NO_MEMORY_BELOW = 0x10000;
/** Above anything a thread can ask for: what a starved thread is raised to for its next turn. */
const STARVED = 16;
/** And for the rest of its boost (`boostMs`): Windows' own, level with time-critical threads. */
const RAISED = 15;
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

/** Whether executor `index` is among `remotes`, walked. @param {any[]} remotes @param {number} index */
function isOpen(remotes, index){
    for (let at = 0; at < remotes.length; at++)
    {
        if (remotes[at].index === index)
        {
            return true;
        }
    }
    return false;
}

/**
 * @param {Object} options
 * @param {import('@bottlify/cellar').MemoryHandle} [options.run]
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
 * @param {typeof createRunQueue} [options.runQueue]  The queue of its threads: a gate's own.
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
    const starvation = options.starvation ?? 4000;
    /** Turns given to a thread because it had been passed over too long. */
    let boosts = 0;
    /** Slices ended early for a thread of higher priority that came due. */
    let preemptions = 0;
    /** What became of turns a host call's answer could have continued (`pick`). */
    const hostTurns = { continued: 0, outranked: 0, starved: 0, late: 0, waits: 0, ticks: 0,
        unanswered: 0 };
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
     * The last turns: whose, host ms in the slice, when it ended, ms since the one before.
     * A ring of records written over in turn, not pushed and shifted: a turn
     * is a few microseconds when threads take turns on one executor.
     * @type {{ thread: string, ms: number, end: number, outside: number }[]}
     */
    const recentTurns = Array.from({ length: RECENT_TURNS },
        ()=>({ thread: '', ms: 0, end: -Infinity, outside: 0 }));
    let recentAt = 0;
    /**
     * The host times the scheduler moves at every turn, in one array: a time kept in a
     * variable a closure holds, or answered by a call, is a number boxed each time. So is one
     * `Math.max` or `Math.min` is asked of, until V8's last compiler has the function, minutes
     * into a run: what every turn runs compares (`turn-tier.test.js`).
     */
    const times = new Float64Array(TIMES);
    times[SHARED_END] = -1;
    times[IDLE_SINCE] = -1;
    /**
     * Host ms each thread held the machine, and ms between slices, by second
     * of the last BUSY_SECONDS: how much of the machine's time each thread
     * is, over a window short enough to be the scene in front of it rather
     * than the loading before. What would be left of that time with each
     * thread on a processor of its own is the most a second executor buys.
     * @type {Map<string, number[]>}
     */
    const busyByThread = new Map();
    /** @type {number[]} */
    const between = new Array(BUSY_SECONDS).fill(0);
    let busySecond = -1;
    /** @param {number} second  host time in whole seconds */
    const busySlot = second=>{
        if (second !== busySecond)
        {
            // Every second skipped since the last slice is an empty one.
            const passed = busySecond < 0 ? BUSY_SECONDS
                : Math.min(second - busySecond, BUSY_SECONDS);
            for (let step = 1; step <= passed; step++)
            {
                const slot = (busySecond + step) % BUSY_SECONDS;
                between[slot] = 0;
                for (const seconds of busyByThread.values())
                {
                    seconds[slot] = 0;
                }
            }
            busySecond = second;
        }
        return second % BUSY_SECONDS;
    };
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
    /** How the threads are placed: spread, unless the run concentrates them. */
    const concentrated = options.placement === 'concentrate';
    /** Every thread with no mask of its own on the second executor, for the suites. */
    const allBeside = options.placement === 'beside';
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
     * The heaviest single slice since the figures were last published, and
     * where it began.
     */
    let heaviestSlice = 0;
    let heaviestFrom = 0;
    /** Turns where the engine ran past the slice it was given, and the worst. */
    let overruns = 0;
    let worstSlice = 0;
    /**
     * Where the worst one ended and on which thread. A number alone says the
     * slice was overrun; an address says which code did it.
     */
    let worstSliceAt = 0;
    /** And where it began, which is the code that ran for all of it. */
    let worstSliceFrom = 0;
    /** @type {string | null} */
    let worstSliceOn = null;
    /**
     * The slices that held the machine longest, by the host's clock. An
     * instruction count says the engine ran past its bound; a time says a
     * frame and the sound ring waited, whether the count was over or not --
     * a slice of a hundred thousand instructions that each take a microsecond
     * is a freeze the count alone would never show. Kept few and sorted, so
     * a report names the worst offenders with where they ran.
     *
     * @type {{ ms: number, instructions: number, from: number, at: number,
     *     thread: string | null }[]}
     */
    const slowSlices = [];
    const SLOW_SLICES_KEPT = 8;
    const SLOW_SLICE_MS = 40;
    /** Every thread made, in that order, for a report and for teardown: no turn walks it.
     * @type {any[]} */
    const threads = [];
    /** The threads by what a turn asks of them: who can run, in the queue's order. */
    const queue = (options.runQueue ?? createRunQueue)(
        threadFields.numbers, HAD);
    const { isReady, takesPart } = queue;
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
    let turns = 0;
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
    /** @type {{ told: (thread: any) => void, among: { readonly size: number } | null }[]} */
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
    /** The ready threads, into a list the caller keeps. @param {any[]} into */
    const ready = into=>{
        emptied(into);
        const { taking } = queue;
        for (let at = 0; at < taking.count; at++)
        {
            if (isReady(taking.items[at]))
            {
                into.push(taking.items[at]);
            }
        }
        return into;
    };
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
    const waits = createDeadlines();
    /** @type {any[]} */
    const waitingThreads = [];

    /**
     * How many threads were ready when the running slice began, passed over
     * by the choice that started it: a count, as a set of them emptied at
     * every slice made its table again.
     */
    let readyAtSlice = 0;
    /**
     * How parallel the process's threads are: the host milliseconds and the
     * instructions of every slice, by how many threads could have run during
     * it -- the one running and those ready beside it, 1, 2, 3, 4 or more.
     * What a second executor would have had to run is the share past the
     * first column. A thread that gave its turn away is not counted: it asks
     * for nothing. One that spins without a call is, and shows as ready much
     * and useful little (`threadTimes`).
     */
    const parallel = { ms: [0, 0, 0, 0], instructions: [0, 0, 0, 0] };
    /** The threads that could have run beside the slice running here. @type {any[]} */
    const standing = [];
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
    const timers = createDeadlines();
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
        thread.waitResult = thread.timeoutResult ?? 0;
        thread.state = ThreadState.READY;
        threadFields.numbers(thread)[READY_SINCE] = expiringAt[0];
        thread.waitingOn = null;
        rejoin(thread);
        expiries++;
        for (let at = 0; at < onExpiry.length; at++)
        {
            const { told, among } = onExpiry[at];
            if (among === null || among.size > 0)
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
        // Timers first: one of them may signal an object and wake a waiter,
        // and that wake has to be visible to the selection this turn makes.
        // A timer cancelled from inside another's callback is not fired.
        timers.takeDue(at, fireTimer);
        waits.takeDue(at, expireWait);
    };

    const quantumMs = options.quantumMs ?? 0;
    const leadMs = options.leadMs ?? quantumMs;
    /**
     * To the back of the queue, its quantum whole again: what it had is used, or given away.
     * @param {any} thread
     */
    const giveWay = thread=>{
        threadFields.numbers(thread)[QUANTUM_USED] = 0;
        queue.toBack(thread);
    };
    /**
     * A thread has had at least `times[LEAST]` ms of the processors.
     * @param {any} thread
     */
    const hasLeast = thread=>{
        const row = threadFields.numbers(thread);
        if (row[HAD] < times[LEAST])
        {
            row[HAD] = times[LEAST];
        }
        queue.hadMore(thread);
    };
    /** Set where `readLeast` met a thread that is back and not settled (`settleReturned`). */
    let metReturned = false;
    /**
     * The least that a ready or running thread of `thread`'s priority or above, other than it,
     * has had of the processors, less those back and not settled; where there is none, the most
     * that any such thread has had. Into `times[LEAST]`.
     * @param {any} thread
     */
    const readLeast = thread=>{
        const priority = queue.level(thread);
        const { taking } = queue;
        let least = Infinity;
        for (let i = 0; i < taking.count; i++)
        {
            const other = taking.items[i];
            if (other === thread)
            {
                continue;
            }
            if (other.away)
            {
                metReturned = true;
            }
            else if (queue.level(other) >= priority)
            {
                const its = threadFields.numbers(other)[HAD];
                least = its < least ? its : least;
            }
        }
        if (least === Infinity)
        {
            const most = queue.hadMost(thread, priority);
            least = most === null ? 0 : threadFields.numbers(most)[HAD];
        }
        times[LEAST] = least;
    };
    /**
     * A thread that waited, was suspended or stood in a host call has saved nothing up: back, it
     * has had as much as the least of its equals that stayed. It leaves at its own slice's end or
     * by a suspension; the ways back are many and some are not the scheduler's, so those back are
     * settled where a wait ends beside them or one of them runs, not at each slice.
     */
    const settleReturned = ()=>{
        const { taking } = queue;
        for (let i = 0; i < taking.count; i++)
        {
            if (taking.items[i].away)
            {
                readLeast(taking.items[i]);
                hasLeast(taking.items[i]);
            }
        }
        // Those that came back together are none of the ones that stayed.
        for (let i = 0; i < taking.count; i++)
        {
            taking.items[i].away = false;
        }
        metReturned = false;
    };
    /**
     * The place of a thread whose wait has ended: before those that compute, as Windows'
     * boost for a wait satisfied puts it, and behind those woken before it. One that has had
     * `leadMs` more than the ready thread that had the least goes to the back, or a thread that
     * waits often would starve its equals (A311). Time slept through is not saved up.
     * @param {any} thread
     */
    const rejoin = thread=>{
        if (quantumMs === 0)
        {
            return;
        }
        if (thread.gaveTurn)
        {
            // Behind its equals since then; the slice that gave the turn was counted after.
            threadFields.numbers(thread)[QUANTUM_USED] = 0;
            return;
        }
        const row = threadFields.numbers(thread);
        readLeast(thread);
        if (metReturned)
        {
            settleReturned();
            readLeast(thread);
        }
        thread.away = false;
        hasLeast(thread);
        row[QUANTUM_USED] = row[HAD] - times[LEAST];
        if (row[QUANTUM_USED] >= leadMs)
        {
            giveWay(thread);
            return;
        }
        queue.toFront(thread);
        thread.rejoined = true;
    };

    const boostMs = options.boostMs ?? 0;
    /** The starved thread whose boost lasts still, one at a time. @type {any} */
    let raised = null;
    /** The processor's ms the raised had, and their raises by end: used up, ended as it waited, or
     * by another's raise while the host still owed an answer. */
    const raises = { ms: 0, used: 0, waited: 0, replaced: 0 };
    /**
     * What a thread ranks at time `at`: starved, raised since, or its priority.
     * @param {any} thread @param {number} at
     */
    const rankAt = (thread, at)=>{
        if (thread === raised)
        {
            return RAISED;
        }
        return (raised === null || queue.isAway(raised) || thread.takesTurn)
            && at - threadFields.numbers(thread)[READY_SINCE] >= starvation
            ? STARVED : queue.level(thread);
    };
    /**
     * The thread to run of the ready `candidates`: the highest priority, the
     * queue's order among equals, one passed over too long first of all.
     *
     * @param {any[]} candidates
     */
    const pick = candidates=>{
        // The highest priority runs; among equals the queue order decides,
        // and a thread that has just run goes behind the others by being
        // moved to the back. A thread passed over for longer than the
        // starvation bound outranks everyone for this one turn, so a busy
        // high-priority thread can never hold the machine for ever.
        let next = candidates[0];
        // A boost ends with a wait, of whatever kind. A call its host answers later is none:
        // on Windows it is the thread's own time in the kernel.
        if (raised !== null
            && (raised.state !== ThreadState.READY || raised.suspendCount > 0))
        {
            raised = null;
            raises.waited++;
        }
        if (candidates.length > 1)
        {
            readNow();
            const at = guestMs[UPTIME_MS];
            // A thread whose slice ended on a host call that has answered goes
            // on, as a call into the host and back is one call on Windows, not
            // a wait: a host call that runs guest code -- D3DX applying a pass
            // through the device's methods -- otherwise handed the processor
            // to every other ready thread for a whole slice each, per call.
            // Unless someone has starved or outranks it.
            // Walked, not filtered: a choice is made at every turn.
            let resumed = null;
            for (let i = 0; i < candidates.length && resumed === null; i++)
            {
                resumed = candidates[i].hostContinues ? candidates[i] : null;
            }
            if (resumed !== null)
            {
                resumed.hostContinues = false;
                let starved = false;
                let outranked = false;
                for (let i = 0; i < candidates.length; i++)
                {
                    const other = candidates[i];
                    if (other !== resumed)
                    {
                        const rank = rankAt(other, at);
                        starved ||= rank === STARVED;
                        outranked ||= rank > rankAt(resumed, at);
                    }
                }
                if (starved)
                {
                    hostTurns.starved++;
                }
                else if (outranked)
                {
                    hostTurns.outranked++;
                }
                else
                {
                    hostTurns.continued++;
                    return resumed;
                }
            }
            else if (queue.continuesLate())
            {
                hostTurns.late++;
            }
            let best = rankAt(next, at);
            for (let i = 1; i < candidates.length; i++)
            {
                const contender = rankAt(candidates[i], at);
                if (contender > best)
                {
                    best = contender;
                    next = candidates[i];
                }
            }
            if (best === STARVED)
            {
                next.boosted = true;
                next.boosts++;
                boosts++;
                if (boostMs > 0 && !next.takesTurn)
                {
                    raises.replaced += raised === null ? 0 : 1;
                    raised = next;
                    times[BOOST_LEFT] = boostMs;
                }
            }
        }

        return next;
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
        let returnValue = next.waitResult ?? 0;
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
        next.resumeRegisters = null;
        return resumed;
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
            next.lateGaps = (next.lateGaps ?? 0) + 1;
            /** @type {Map<string, number>} */
            const held = new Map();
            let outside = 0;
            for (const turn of recentTurns)
            {
                if (turn.end > lastRan)
                {
                    held.set(turn.thread, (held.get(turn.thread) ?? 0) + turn.ms);
                    outside += turn.outside;
                }
            }
            const by = [...held].map(([name, ms])=>`${name}:${Math.round(ms)}`).join(',');
            lateGaps.push(`${next.name}@${Math.round(t)}+${Math.round(gap)} ${by} out:${
                Math.round(outside)}`);
            if (lateGaps.length > 32)
            {
                lateGaps.shift();
            }
        }
    };

    /** How many stood beside the last slice others could have run beside, and whether another
     * executor would have freed one of them. */
    let stoodBeside = 0;
    let needsOther = false;
    let needTurns = 0;
    /** The time threads stood beside a slice since this was last told. @param {number} at */
    const tellStood = at=>{
        if (times[STOOD] > 0)
        {
            noteTogether(at, times[STOOD]);
            if (needsOther)
            {
                need.waited(times[STOOD]);
            }
            times[STOOD] = 0;
        }
    };
    /**
     * A thread's rate of calls (`crossRate`) once it ran `instructions` more and called `crossed`
     * times in them.
     * @param {Float64Array} row @param {number} instructions @param {number} crossed
     */
    const rateCalls = (row, instructions, crossed)=>{
        const ran = instructions > 0 ? instructions : 1;
        const kept = 0.5 ** (ran / CROSS_HALF);
        // The part of the window it had filled before, and has now.
        const had = 1 - 0.5 ** (row[RETIRED] / CROSS_HALF);
        const known = had * kept + 1 - kept;
        row[CROSS] = (row[CROSS] * had * kept + crossed * (1 - kept) / ran) / known;
    };

    /**
     * What a slice of `next` came to: the thread's account and the machine's,
     * and the thread to the back of the queue if it is still runnable.
     *
     * @param {any} next @param {number} instructions
     * @param {number} from  where the slice began @param {number} at  where it ended
     * @param {number} [asked]  the instructions the slice was given
     * @param {Placement} [remote]  another executor keeps its own slice start
     */
    const account = (next, instructions, from, at, asked = quantum, remote)=>{
        const began = remote ? remote.began : times[BEGAN];
        next.ranHere = remote === undefined && next !== dweller;
        next.wentOn = false;
        const row = threadFields.numbers(next);
        // Resumed during the slice and suspended again by its end: passed over at a
        // choice it could have had (`resume`).
        next.passedSuspended = 0;
        queue.resumed(next, false);
        const { passedOver } = queue;
        for (let i = 0; i < passedOver.count; i++)
        {
            passedOver.items[i].passedSuspended = (passedOver.items[i].passedSuspended ?? 0) + 1;
        }
        // A slice here ended at the clock's last read (`runHere`).
        if (remote !== undefined)
        {
            readWall();
        }
        const held = wallMs[0] - began;
        if (remote !== undefined && next.home !== remote.remote.index)
        {
            need.used(remote.remote.index, held);
        }
        const crossed = next.crossings - next.crossingsAt;
        if (instructions > 0 || crossed > 0)
        {
            // Each call adds its share of the window, the slice's instructions
            // age what was there: a steady rate stays itself, and a short slice
            // ending in a call weighs as little as its few instructions.
            // One that never called has none: its times are not worked out at every turn.
            if (next.crossings > 0)
            {
                rateCalls(row, instructions, crossed);
            }
            next.crossSeen = true;
        }
        next.crossingsAt = next.crossings;
        // Nor did a slice that gave its turn away compute beside them.
        const could = next.gaveTurn ? 0 : Math.min(standing.length, 3);
        if (remote === undefined && standing.length > 0)
        {
            for (let i = 0; i < standing.length; i++)
            {
                threadFields.numbers(standing[i])[READY_MS] += held;
            }
            if (could > 0)
            {
                // Another executor frees neither of two that run on this one alone. Which are
                // so changes over a million instructions: looked at now and then, and the time
                // summed till then.
                if (standing.length !== stoodBeside || (needTurns & NEED_TURNS) === 0)
                {
                    tellStood(began);
                    stoodBeside = standing.length;
                    needsOther = !keptHere(next) || !standing.every(keptHere);
                }
                const stood = times[STOOD] + held;
                times[STOOD] = stood;
                if (stood >= STOOD_MS)
                {
                    tellStood(began);
                }
            }
        }
        parallel.ms[could] += held;
        parallel.instructions[could] += instructions;
        const turn = recentTurns[recentAt];
        recentAt = (recentAt + 1) % RECENT_TURNS;
        turn.thread = next.name ?? '?';
        turn.ms = held;
        turn.end = began + held;
        const lastEnd = times[LAST_END];
        turn.outside = lastEnd === 0 || began < lastEnd ? 0 : began - lastEnd;
        const second = Math.floor(began / 1000);
        const slot = busySlot(second);
        const name = next.name ?? '?';
        let seconds = busyByThread.get(name);
        if (seconds === undefined)
        {
            seconds = new Array(BUSY_SECONDS).fill(0);
            busyByThread.set(name, seconds);
        }
        seconds[slot] += held;
        // Only the part of the gap inside the window.
        const windowStart = (second - BUSY_SECONDS + 1) * 1000;
        // Slices on several executors overlap: none of that is time between them.
        const since = lastEnd > windowStart ? lastEnd : windowStart;
        between[slot] += lastEnd === 0 || began < since ? 0 : began - since;
        const ended = began + held;
        times[LAST_END] = lastEnd > ended ? lastEnd : ended;
        row[LAST_RAN] = times[LAST_END];
        row[RETIRED] += instructions;
        if (remote !== undefined)
        {
            row[ELSEWHERE] += instructions;
        }
        // The processor time Windows reports (GetThreadTimes, GetProcessTimes):
        // a slice's own, so the process's adds up past the wall clock when its
        // threads run on several executors at once.
        row[CPU] += held;
        times[CPU_MS] += held;
        // Where the heaviest slice of the interval began: one page names
        // the module, and a slice weighs what it retired, so this is the
        // code the machine was actually in rather than the code it was in
        // most often.
        if (instructions > heaviestSlice)
        {
            heaviestSlice = instructions;
            heaviestFrom = from;
        }
        // Another executor's slice held its own thread, not this one.
        if (held >= HELD_LONG_MS && !remote)
        {
            heldLong?.(next, held, instructions, from);
        }
        const slowest = slowSlices[slowSlices.length - 1];
        const kept = slowSlices.length < SLOW_SLICES_KEPT || held > slowest.ms;
        if (held >= SLOW_SLICE_MS && kept)
        {
            slowSlices.push({
                ms: held, instructions, from, at, thread: next.name ?? null,
            });
            slowSlices.sort((a, b)=>b.ms - a.ms);
            slowSlices.length = Math.min(slowSlices.length, SLOW_SLICES_KEPT);
            if (slowSliceTable)
            {
                // Rare by definition - forty milliseconds and up - so
                // rewriting the eight rows here costs nothing that matters.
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
            }
        }
        creditPage(from, instructions);
        turns++;
        counters.add(0, 1, 1);
        // Whether the slice we asked for is the slice we got.
        //
        // A quantum is how long a thread may hold the machine before
        // anything else -- another thread, a message, a frame -- gets a
        // look. Nothing checked that the engine honoured it, so an
        // engine that ran four times the instructions asked for would
        // hold the machine four times as long and say nothing, and the only
        // symptom would be a frame rate nobody could account for. Asking is
        // not knowing; this is the knowing.
        if (instructions > asked)
        {
            overruns++;
            if (instructions > worstSlice)
            {
                worstSlice = instructions;
                worstSliceAt = at;
                worstSliceFrom = from;
                worstSliceOn = next.name ?? null;
            }
        }

        next.boosted = false;
        next.takesTurn = false;
        row[QUANTUM_USED] += held;
        row[HAD] += held;
        queue.hadMore(next);
        next.away = !takesPart(next);
        // What visits may still cost it, earned by what it runs, wherever (`waitsHere`).
        next.patience = Math.min(VISIT_MS, next.patience + held * VISIT_SHARE);
        if (staying !== null && staying !== next && remote === undefined)
        {
            staying.patience -= held;
        }
        row[SINCE_WAIT] += held;
        // A turn given away is no wait: a thread spinning on Sleep(0) is no short visitor.
        if (queue.state(next) === ThreadState.BLOCKED && !next.gaveTurn)
        {
            row[BETWEEN_WAITS] = row[BETWEEN_WAITS] < 0 ? row[SINCE_WAIT]
                : row[BETWEEN_WAITS] * 0.75 + row[SINCE_WAIT] * 0.25;
            row[SINCE_WAIT] = 0;
        }
        if (queue.state(next) === ThreadState.RUNNING)
        {
            next.state = ThreadState.READY;
            next.wentOn = true;
            readNow();
            row[READY_SINCE] = guestMs[UPTIME_MS];
            next.rejoined = false;
            if (row[QUANTUM_USED] >= quantumMs)
            {
                giveWay(next);
            }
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
    const placedElsewhere = thread=>{
        for (let at = 0; at < placed.length; at++)
        {
            if (placed[at].thread === thread)
            {
                return true;
            }
        }
        return false;
    };
    /** Slices run on the other executors, and the most threads running at once, this one's included. */
    let executorSlices = 0;
    let mostAtOnce = 0;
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

    /**
     * A thread made ready during a long turn here that one of the other
     * executors is free to run ends the turn, so it starts there now rather
     * than at the turn's end. One made ready during a turn among ready threads
     * that runs past a quantum ends it too, at the running thread's next call
     * into the host, as Windows' boost of a thread its wait let go puts it
     * ahead of the one that let it go: the turn is long for threads that only
     * compute, and a thread woken by another -- a loader's event for the
     * thread that draws -- waited out a quarter of a millisecond, the loading
     * screen of a game a fifth slower in frames.
     *
     * @param {any} thread
     */
    const noteReady = thread=>{
        publishReady();
        if (inSlice && answering)
        {
            // Made ready by another executor's call answered inside this one's
            // slice: weighed once the answers are given (`answerExecutors`).
            readiedInAnswer = true;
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
        if (longTurn)
        {
            longTurn = false;
            cpu.stop();
            return;
        }
        // One that may run only here, readied in the slice of one that may run
        // on an executor left free: the slice ends, and the turn's choice puts
        // the two each where it may run (`choose`). A game's main thread,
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
    /**
     * Whether a ready thread was left this turn for the executor its mask
     * names to open (`waitsForExecutor`): a turn that ran nothing then is the
     * machine waiting for it, not a machine with nothing to do.
     */
    let awaitingExecutor = false;

    /**
     * The processor each executor plays, by its index: its own number, or,
     * while this executor keeps itself for the host's answers (`playPinned`),
     * this executor and the one whose processor it plays have each other's.
     *
     * @type {number[]}
     */
    const played = [];
    /** @param {number} index */
    const playedBy = index=>played[index] ?? index;
    /** Trades made, either way. */
    let trades = 0;
    /**
     * The executor this one is to trade with, running a thread still: it
     * gives the thread up at its slice's end (`choose`), and the trade is made
     * at the next turn, before a thread pinned to either processor runs where
     * its mask does not name.
     */
    let tradeWanted = -1;

    /**
     * Whether `thread` may run on executor `index`: the processor that
     * executor plays is in its affinity mask (SetThreadAffinityMask), or it
     * has none. By need, one bound to processors nobody plays runs here, this
     * executor playing the one it names for its slices (`processorHere`): it
     * waits for no opening, and one it is not worth is not made.
     *
     * @param {any} thread @param {number} index
     */
    const allowedOn = (thread, index)=>{
        const mask = queue.mask(thread);
        if (allBeside && mask === undefined && index === 0)
        {
            // On the first until there is another to be on.
            return !isOpen(cpu.executors(), 1);
        }
        return mask === undefined || (mask >>> playedBy(index) & 1) === 1
            || index === 0 && byNeed && (mask & openProcessors) === 0;
    };
    /** The processors the open executors play, a bit each, as of this turn. */
    let openProcessors = 1;
    /** @param {any[]} remotes */
    const notePlayed = remotes=>{
        openProcessors = 1 << playedBy(0);
        for (let at = 0; at < remotes.length; at++)
        {
            openProcessors |= 1 << playedBy(remotes[at].index);
        }
    };
    /** The processor this executor plays when `thread` runs here. @param {any} thread */
    const processorHere = thread=>{
        const mask = queue.mask(thread);
        return mask === undefined || mask === 0 || (mask >>> playedBy(0) & 1) === 1 || !byNeed
            ? playedBy(0) : 31 - Math.clz32(mask & -mask);
    };
    /** The one it plays now: what `cpuid` names here. */
    let playing = 0;
    /** @param {number} processor */
    const play = processor=>{
        if (processor !== playing)
        {
            playing = processor;
            cpu.playProcessor(processor === 0 ? undefined : processor);
        }
    };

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
            tradeWanted = index;
            return false;
        }
        const here = playedBy(0);
        played[0] = playedBy(index);
        played[index] = here;
        // What `cpuid` names on each, as GetCurrentProcessorNumber answers
        // (`processorOf`): a thread pinned to a processor reads its number there.
        play(played[0]);
        remotes.find(remote=>remote.index === index)?.playProcessor?.(
            played[index] === index ? undefined : played[index]);
        tradeWanted = -1;
        trades++;
        const record = placementRing[placementAt++ % placementRing.length];
        record.name = '';
        record.trade = `processor ${played[0]} here, ${here} on e${index}`;
        return true;
    };

    /** @param {any} thread */
    const startsRunning = thread=>{
        if (thread.away)
        {
            settleReturned();
        }
        thread.state = ThreadState.RUNNING;
        if (thread.meeting !== null)
        {
            options.runsAgain?.(thread);
        }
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
            tradeWanted = -1;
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

    /** Whether this process opens executors by need (`executor-need.js`), not as threads want. */
    const byNeed = cpu.executorsByNeed();
    const need = createExecutorNeed(options.needRule);
    /** The executor asked for by need and not open yet, 0 for none. */
    let needOpening = 0;
    /** What the report says of it: the last openings and closings, and the threads that spin. */
    const needs = {
        changes: /** @type {{ at: number, index: number, opened: boolean,
         *     lostMs: number }[]} */ ([]),
        soonAgain: 0,
        /** What was lost as each window ended, in tenths of a second. @type {number[]} */
        lost: [],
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
        needs.changes.push({ at, index, opened, lostMs: Math.round(need.lost()) });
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
            row[WINDOW_CROWDED] = row[CROWDED];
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
    /** The windows running through which its calls into the host cost it too much there. */
    let windowsBound = 0;
    /** Whether `thread` calls the host too often to run elsewhere. @param {any} thread */
    const hostBound = thread=>thread.crossSeen === true
        && threadFields.numbers(thread)[CROSS] > HOST_BOUND;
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
            ran += placed[which].thread === thread ? at - placed[which].began : 0;
        }
        return Math.min(ran, took);
    };
    /**
     * Whether `thread`'s calls into the host through the window of `took` would cost it too much
     * of it on another executor (`CALLS_STAY`): not a burst's, at its last moment.
     * @param {any} thread @param {number} took
     */
    const boundInWindow = (thread, took)=>CALL_MS
        * (thread.crossings - threadFields.numbers(thread)[WINDOW_CROSSED]) >= took * CALLS_STAY;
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
            windowsBound = boundInWindow(dweller, took) ? windowsBound + 1 : 0;
            if (windowsRested < FILLS_FOR && windowsBound < FILLS_FOR
                && dweller.state !== ThreadState.TERMINATED && isOpen(remotes, dwellsOn)
                && allowedOn(dweller, dwellsOn))
            {
                return;
            }
            dweller = null;
        }
        windowsFilled = filled === 1 && fills === filling ? windowsFilled + 1 : filled;
        filling = filled === 1 && !boundInWindow(fills, took) ? fills : null;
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
            if (filling !== null && dweller === null)
            {
                // Not one that calls the host too often to live elsewhere: it is none (`filling`).
                const row = threadFields.numbers(filling);
                need.crowded(row[CROWDED] - row[WINDOW_CROWDED]);
            }
            noteWindow(at - needLooked);
        }
        needLooked = at;
        need.look(at, remotes, needOpening !== 0);
        if (byNeed && needs.lost.push(Math.round(need.lost() / 100)) > NEED_SECONDS)
        {
            needs.lost.shift();
        }
        if (byNeed && filling !== null && dweller === null && need.wantsMore())
        {
            // It fills the only one it may live on, and nobody stands ready to ask.
            askedFor = 0;
            askFor(filling, remotes);
            return;
        }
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

    /** The executors asked for in this turn, a bit each: one a thread. */
    let askedFor = 0;
    /**
     * Asks for an executor that is not open and that `thread` may run on, the
     * lowest no other thread has asked for in this turn: at once where its mask leaves it no
     * executor that is open (`waitsForExecutor`), else once one more is needed.
     *
     * @param {any} thread @param {any[]} remotes @param {boolean} [pinned]
     * @returns {boolean} whether one is opening for it
     */
    const askFor = (thread, remotes, pinned = false)=>{
        if (byNeed && !pinned && (needOpening !== 0 || !need.wantsMore()))
        {
            return false;
        }
        const count = cpu.processors();
        for (let index = 1; index < count; index++)
        {
            if ((askedFor >>> index & 1) === 0 && allowedOn(thread, index)
                && !isOpen(remotes, index) && cpu.wantExecutor(index))
            {
                askedFor |= 1 << index;
                if (byNeed && !pinned)
                {
                    needOpening = index;
                    noteNeed(index, true);
                }
                return true;
            }
        }
        return false;
    };

    /**
     * Whether `thread` waits for an executor its mask names to open: it names
     * neither this one nor any open (`remotes`), and the first it names that
     * the cpu layer can open is opening (`askFor`). A mask naming only
     * executors that cannot open leaves the thread where every thread may run.
     *
     * @param {any} thread @param {any[]} remotes
     */
    const waitsForExecutor = (thread, remotes)=>{
        if (queue.mask(thread) === undefined || allowedOn(thread, 0)
            || freeFor(remotes, thread) >= 0)
        {
            return false;
        }
        // Two threads pinned to one processor wait for the same executor.
        askedFor = 0;
        return askFor(thread, remotes, true);
    };

    /**
     * The executor a thread runs on: where its translations are, made there
     * the first time it ran. The process's first thread is this executor's;
     * each later one goes to the executor fewest live threads call theirs,
     * one of the others before this one, which also answers their crossings.
     * Only executors its affinity mask allows count, and a thread whose mask
     * no longer allows its own is given another -- a program that pins a
     * thread to each processor in turn reads each one's APIC id there.
     *
     * @param {any} thread @param {any[]} remotes
     * @returns {number} the executor's index, 0 for this one
     */
    const homeOf = (thread, remotes)=>{
        if (allBeside && isOpen(remotes, 1) && allowedOn(thread, 1))
        {
            return 1;
        }
        if (dweller !== null && isOpen(remotes, dwellsOn))
        {
            // Its executor is its own: another whose home that is lives here, where it may.
            if (thread === dweller)
            {
                return dwellsOn;
            }
            if (thread.home === dwellsOn && allowedOn(thread, 0))
            {
                return 0;
            }
        }
        if (thread.home !== undefined && allowedOn(thread, thread.home)
            && (thread.home === 0 || isOpen(remotes, thread.home)))
        {
            return thread.home;
        }
        if (waitsForExecutor(thread, remotes))
        {
            awaitingExecutor = true;
            return -1;
        }
        // This one counts a thread more than it holds: it answers the others' crossings.
        /** @type {Map<number, number>} */
        const homed = new Map();
        if (allowedOn(thread, 0))
        {
            homed.set(0, 1);
        }
        for (const remote of remotes)
        {
            if (allowedOn(thread, remote.index))
            {
                homed.set(remote.index, 0);
            }
        }
        if (homed.size === 0)
        {
            // A mask is checked against the processors when it is set; one
            // naming none of these leaves the thread where every thread may run.
            homed.set(0, 1);
        }
        let any = false;
        for (const other of threads)
        {
            if (other !== thread && other.home !== undefined
                && other.state !== ThreadState.TERMINATED && homed.has(other.home))
            {
                homed.set(other.home, /** @type {number} */ (homed.get(other.home)) + 1);
                any = true;
            }
        }
        let home = /** @type {number} */ (homed.keys().next().value);
        if (any)
        {
            for (const [index, count] of homed)
            {
                if (count < /** @type {number} */ (homed.get(home)))
                {
                    home = index;
                }
            }
        }
        thread.home = home;
        return home;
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
        const { taking } = queue;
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
        const { taking } = queue;
        for (let at = 0; at < taking.count; at++)
        {
            if (isReady(taking.items[at]) && !placedElsewhere(taking.items[at]))
            {
                return true;
            }
        }
        return false;
    };
    /** Whether a thread runs on another executor and may run here too. */
    const placedMayRunHere = ()=>{
        for (let at = 0; at < placed.length; at++)
        {
            if (placed[at].thread !== dweller && allowedOn(placed[at].thread, 0))
            {
                return true;
            }
        }
        return false;
    };
    /** `choose`'s lists, kept: it runs at every turn. @type {any[]} */
    const chosenCandidates = [];
    /** @type {any[]} */
    const chosenFree = [];
    /** @type {any[]} */
    const chosenWaiting = [];
    /** Threads going to their own executors this turn, and those executors. @type {any[]} */
    const goingThreads = [];
    /** @type {any[]} */
    const goingRemotes = [];
    /** The first of `free` `thread` may run on, or -1. @param {any[]} free @param {any} thread */
    const freeFor = (free, thread)=>{
        for (let at = 0; at < free.length; at++)
        {
            if (allowedOn(thread, free[at].index))
            {
                return at;
            }
        }
        return -1;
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
        startsRunning(next);
        on.began = began;
        on.hereFrom = sharedTime.hereRetired;
        on.recalled = false;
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
        remote.start(quantum);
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
        if (turnMs === 0 || !inSlice || current === null || current.boosted && current !== raised)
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
        const held = wallMs[0] - times[BEGAN];
        if (held < turnMs)
        {
            return false;
        }
        if (held >= HOST_LOOK_MS)
        {
            return true;
        }
        const mine = current === raised ? RAISED : queue.level(current);
        const { taking } = queue;
        for (let i = 0; i < taking.count; i++)
        {
            const other = taking.items[i];
            if (other !== current && isReady(other) && rankAt(other, at) >= mine)
            {
                return true;
            }
        }
        return false;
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
            crossingAs(on.thread, reply);
        }
        finally
        {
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
     * slice and an exit ends it -- and takes the slices that ended, accounted
     * as a slice here is. Called between turns and on every crossing of the
     * process's own thread, so a trap on another executor waits at most for
     * the next of those.
     *
     * @returns {{ ran: any | null, instructions: number }} the last thread whose slice ended
     */
    const answerExecutors = ()=>{
        if (answering || placed.length === 0)
        {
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
        readWall();
        const from = wallMs[0];
        try
        {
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
                on.takenAt = wall();
                sharedTime.heldMs += wall() - on.began;
                takingOff = on;
                cpu.onExecutor(remote.index, takeContext);
                takingOff = null;
                if (on.thread.state === ThreadState.TERMINATED)
                {
                    cpu.releaseContext(on.thread.context);
                }
                const at = takenEip;
                if (ended.fault !== null)
                {
                    cpu.remoteFault(ended.fault);
                }
                account(on.thread, ended.instructions, on.from, at, quantum, on);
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
                on.thread.coupled = coupledNow(on.thread) * 0.75 + (tookTurns ? 0.25 : 0);
                on.thread.coupledAt = wall();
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
            sharedTime.answerMs += wall() - from;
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

    /** `hereNow`'s lists, kept: it runs at every turn. @type {any[]} */
    const readyHere = [];
    /** @type {any[]} */
    const mayRunHere = [];
    /** @type {any[]} */
    const NONE_OPEN = [];
    /**
     * The ready threads this executor may run while it is the only one open,
     * the others' executors asked for: one for every ready thread past the
     * one that runs that may run on it (`askFor`), and a thread whose mask
     * names another waiting for it to open.
     */
    const hereNow = ()=>{
        const candidates = ready(readyHere);
        const here = mayRunHere;
        emptied(here);
        for (let at = 0; at < candidates.length; at++)
        {
            if (!waitsForExecutor(candidates[at], NONE_OPEN))
            {
                here.push(candidates[at]);
            }
        }
        awaitingExecutor = here.length < candidates.length;
        askedFor = 0;
        // Everyone but one asks. The one who runs here meanwhile is one that
        // gets no other: bound to the host, or its mask names none.
        let stays = false;
        for (let at = 0; here.length > 1 && at < here.length - (stays ? 0 : 1); at++)
        {
            stays = keptHere(here[at]) || !askFor(here[at], NONE_OPEN) || stays;
        }
        return here;
    };

    /**
     * Gives the CPU of the process's own executor to `next` for a quantum,
     * answering the other executors at each of its crossings.
     *
     * @param {any} next
     * @param {boolean} [shared]  whether the process has other executors
     * @returns {Turn}
     */
    const runHere = (next, shared = false)=>{
        runsOnce(next);
        const resume = resumeOf(next);
        if (next !== current)
        {
            note(next, RUNS_AFTER, current?.name ?? '-', lastSlice);
        }
        const switched = switcher.switchTo(current, next, resume);

        if (current && queue.state(current) === ThreadState.RUNNING)
        {
            current.state = ThreadState.READY;
            readNow();
            threadFields.numbers(current)[READY_SINCE] = guestMs[UPTIME_MS];
        }
        current = next;
        const processor = processorHere(next);
        if (processor !== playedBy(0))
        {
            // It runs here for want of its own, which it asks for though it stands for nobody.
            askedFor = 0;
            askFor(next, cpu.executors());
        }
        play(processor);
        startsRunning(next);

        // Before the slice, not after: the value on the processor when a
        // slice ends in a fault belongs to the fault stub, and reading that
        // would report every faulting thread as having left its stack.
        watchStack(next);
        const from = cpu.eip();
        readWall();
        const began = wallMs[0];
        times[BEGAN] = began;
        noteGap(next);
        if (next.stoodWoken)
        {
            noteWoken(next, wakes.here, began);
        }
        if (next.wentOn)
        {
            const its = threadFields.numbers(next);
            its[CROWDED] += began - its[LAST_RAN];
        }
        // `next` runs by now, and is none of them.
        readyAtSlice = queue.standing();
        emptied(standing);
        const { taking } = queue;
        for (let at = 0; at < taking.count; at++)
        {
            if (isReady(taking.items[at]) && !taking.items[at].gaveTurn)
            {
                standing.push(taking.items[at]);
            }
        }
        inSlice = true;
        mostAtOnce = Math.max(mostAtOnce, placed.length + 1);
        // A thread nobody else is ready beside has nobody to be fair to: its
        // turn is longer, as the turn itself -- the host's account, the next
        // choice, the event loop's look -- was a quarter of the time of a
        // workload translated code ran at three billion instructions a second,
        // for whom a quantum is 30 microseconds. A deadline coming near keeps
        // the quantum, so a timed wait ends no later than it did. So does a
        // process whose other executors run a thread: their calls into the
        // host are answered here between turns. With none placed, a thread
        // readied mid-turn that one of them could take ends the turn at once
        // (`noteReady`) -- on two executors 7-Zip's single-threaded benchmark
        // ran a fifth slower in turns of a quantum.
        // Among ready threads a turn is a quantum, or as many instructions as
        // `turnMs` takes at the thread's rate when that is more: a quantum
        // is 30 us of translated code at its fastest, and a turn's own cost
        // about 9 us, so threads taking turns on one executor lost a fifth to
        // turning where a lone thread lost nothing; code that runs slower
        // keeps the quantum, and no ready thread waits longer than it did for
        // a quantum of it. Not with a deadline within a few such turns, nor
        // with other executors' threads running where their calls are
        // answered only between turns and at this one's crossings: where they
        // interrupt this one's slice (`interruptible`), at its next back edge,
        // its turns are as long with them running as without.
        readNow();
        readDue();
        const clear = times[DUE] - guestMs[UPTIME_MS];
        const others = placed.length === 0 || cpu.interruptible() === true;
        const solo = (!shared || others) && readyAtSlice === 0
            && clear > SOLO_CLEAR_MS;
        // The thread's own rate, this executor's until it has one: threads of different code
        // given one rate's instructions had turns of different length.
        const row = threadFields.numbers(next);
        const perMs = row[RATE] === 0 ? times[PER_MS] : row[RATE];
        // No turn past the soonest deadline, at that rate:
        // the wait due then ends at the turn's end, as a timer's interrupt
        // ends a slice on Windows, not a quantum later. A multimedia timer
        // thread, time-critical, woke behind a game thread's 100 000
        // instructions, a tick 2 to 5 ms late one time in three, and the
        // sound thread it wakes ran dry.
        const untilDeadline = clear === Infinity || perMs === 0 ? Infinity
            : Math.max(DEADLINE_SLICE, Math.floor(perMs * Math.max(0, clear)));
        const asked = Math.min(untilDeadline, solo ? soloQuantum
            : turnMs > 0 && others && clear > turnMs * TURN_CLEAR
                ? Math.min(soloQuantum, Math.max(quantum, Math.floor(perMs * turnMs)))
                : quantum);
        soloShared = shared && solo;
        longTurn = !solo && asked > quantum;
        publishReady();
        onSlice = next;
        let instructions = cpu.runSlice(asked);
        // A long copy is one instruction and is charged by what it moved: the turn's budget,
        // and the rate the next one is reckoned by, are of both.
        turnWork = cpu.sliceWork();
        const did = instructions + turnWork;
        soloShared = false;
        longTurn = false;
        inSlice = false;
        lastSlice = instructions;
        // A slice that ran out inside a routine the host placed to run
        // unbroken -- one writing a record another thread's entry into the
        // host reads -- runs on to the routine's end: none of them waits,
        // so the end is a few instructions away.
        for (let more = 0; more < ATOMIC_STEPS && atomic.starts.length !== 0
            && next.state === ThreadState.RUNNING && insideAtomic(cpu.eip()); more++)
        {
            instructions += cpu.runSlice(ATOMIC_STEP);
        }
        readWall();
        const held = wallMs[0] - began;
        if (held > 0 && (did >= asked || turnMs > 0 && held >= turnMs))
        {
            row[RATE] = row[RATE] === 0 ? did / held
                : row[RATE] * 0.75 + did / held * 0.25;
            times[PER_MS] = row[RATE];
        }
        if (next === raised)
        {
            raises.ms += held;
            if ((times[BOOST_LEFT] -= held) <= 0)
            {
                raises.used++;
                raised = null;
            }
        }
        account(next, instructions, from, cpu.eip(), asked);
        onSlice = null;
        if (next.state === ThreadState.TERMINATED)
        {
            cpu.releaseContext(next.context);
        }
        // A slice that ended on a host call still answering: the answer is the
        // thread's own call, and once it comes the thread goes on (`pick`).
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

    /** A thread's `coupled` share as it stands now. @param {any} thread */
    const coupledNow = thread=>(thread.coupled === 0 ? 0
        : thread.coupled * 0.5 ** ((wall() - thread.coupledAt) / COUPLED_HALF_MS));

    /**
     * Whether `thread` runs on this executor and no other, where it may run
     * here: it calls into the host more often than `HOST_BOUND` over its last
     * million or so instructions (`crossRate`) -- elsewhere every such call is a round trip back
     * here, and the thread waits on its calls longer than it computes: a
     * game's renderer, a call every hundred instructions, was put on the other
     * executor when its sound thread took this one's turn, and drew a fifth
     * fewer frames -- or its runs elsewhere have ended with this executor
     * calling it back (`COUPLED`), the two taking turns rather than running
     * at once. Such threads take turns here, as on one processor. Nor does the one that fills
     * this executor go in passing: it goes for good, once its code is there (`settleDweller`).
     * Sent over a slice at a time as another opened, it stood in frames of a third of a second.
     *
     * @param {any} thread
     */
    const keptHere = thread=>allowedOn(thread, 0)
        && (concentrated || thread === filling && dweller === null && options.fillerBeside !== false
        || coupledNow(thread) > COUPLED
        // One that lives on another executor has its translations there, and none here: a game's
        // main thread, brought here for its calls as it entered a room, was interpreted for four
        // turns in one frame. Windows of such calls end its living there (`settleDweller`).
        || thread !== dweller && hostBound(thread));

    /**
     * Whether `thread` runs less between its waits than `other`, or has by now; one that never
     * waited runs longer than any that did.
     * @param {any} thread @param {any} other
     */
    const runsShorter = (thread, other)=>{
        const mine = threadFields.numbers(thread);
        const its = threadFields.numbers(other);
        return mine[BETWEEN_WAITS] < 0 !== its[BETWEEN_WAITS] < 0 ? its[BETWEEN_WAITS] < 0
            : Math.max(mine[BETWEEN_WAITS], mine[SINCE_WAIT])
                < Math.max(its[BETWEEN_WAITS], its[SINCE_WAIT]);
    };
    /** The thread that waits for this executor's visitor in the turn being chosen. @type {any} */
    let staying = null;
    /**
     * Whether `thread`, at home here or run here last, waits for the one taken here rather than
     * go to another executor, be it its home: that one mostly waits again within `VISIT_MS`,
     * and has not run as long this time, and visits have cost `thread` little (`VISIT_SHARE`).
     * One thread at most: a second would find the first here after the visitor.
     * @param {any} thread @param {any} visitor
     */
    const waitsHere = (thread, visitor)=>{
        const row = threadFields.numbers(visitor);
        if (staying !== null || thread === dweller || thread.home !== 0 && !thread.ranHere
            || !allowedOn(thread, 0) || thread.patience <= 0
            || row[BETWEEN_WAITS] < 0 || row[BETWEEN_WAITS] >= VISIT_MS
            || row[SINCE_WAIT] >= VISIT_MS)
        {
            return false;
        }
        staying = thread;
        return true;
    };

    /**
     * The ready threads in the usual order, each to its own executor while
     * that one is free. A thread whose own is taken then goes to an executor
     * left free -- this one first, its translations made there too -- rather
     * than leave a processor idle while it waits; it keeps its own for the
     * next turn. Starts the others' slices and answers the thread for this
     * one, if any.
     *
     * @param {any[]} remotes @param {any} bell
     * @returns {any | null}
     */
    const choose = (remotes, bell)=>{
        awaitingExecutor = false;
        staying = null;
        const candidates = runnable(chosenCandidates);
        // One whose processor this executor is about to play takes nothing new.
        const free = chosenFree;
        emptied(free);
        for (let at = 0; at < remotes.length; at++)
        {
            if (!remotes[at].busy() && remotes[at].index !== tradeWanted)
            {
                free.push(remotes[at]);
            }
        }
        /** @type {any} */
        let here = null;
        const waiting = chosenWaiting;
        emptied(waiting);
        emptied(goingThreads);
        emptied(goingRemotes);
        while (candidates.length > 0 && (here === null || free.length > 0))
        {
            const next = pick(candidates);
            // A list of this turn's (`runnable`): the one taken goes from it in place.
            removeAt(candidates, candidates.indexOf(next));
            const home = keptHere(next) ? 0 : homeOf(next, remotes);
            let remoteAt = -1;
            for (let at = 0; at < free.length; at++)
            {
                if (free[at].index === home)
                {
                    remoteAt = at;
                    break;
                }
            }
            // One that ran here last, whatever its home, goes on here where nobody was chosen
            // before it; behind a visitor it waits for that one (`waitsHere`). Not one pinned
            // away since: it would wait for ever, its executor given to the next each time.
            const staysHere = next.ranHere && allowedOn(next, 0);
            if (here === null && (home === 0 || staysHere))
            {
                here = next;
            }
            else if (remoteAt >= 0 && !staysHere)
            {
                goingRemotes.push(free[remoteAt]);
                goingThreads.push(next);
                removeAt(free, remoteAt);
            }
            else
            {
                waiting.push(next);
            }
        }
        // This executor left with nothing of its own: it runs the first thread
        // bound for another rather than wait for it -- a program whose one
        // working thread had a home elsewhere ran it there, its calls into the
        // host crossing over, while this one waited (a tenth slower on two).
        if (here === null && waiting.length === 0)
        {
            for (let at = 0; at < goingThreads.length; at++)
            {
                if (goingThreads[at] !== dweller && allowedOn(goingThreads[at], 0))
                {
                    here = goingThreads[at];
                    free.push(goingRemotes[at]);
                    removeAt(goingThreads, at);
                    removeAt(goingRemotes, at);
                    break;
                }
            }
        }
        for (let at = 0; at < goingThreads.length; at++)
        {
            place(goingRemotes[at], goingThreads[at]);
        }
        for (let waited = 0; waited < waiting.length; waited++)
        {
            const next = waiting[waited];
            if (here === null && allowedOn(next, 0))
            {
                here = next;
                continue;
            }
            // One that outranks the thread taken here runs here instead, as
            // Windows runs the highest priority thread ready: a game's sound
            // thread, homed on an executor its renderer held, waited 40 to 900
            // ms while this one ran a thread below it, and its buffer ran dry.
            // The one it displaces goes where it may run, or waits its turn.
            if (here !== null && !keptHere(here) && allowedOn(next, 0)
                && absolutePriority(next.priority) > absolutePriority(here.priority))
            {
                const at = waitsHere(here, next) ? -1 : freeFor(free, here);
                if (at >= 0)
                {
                    place(removeAt(free, at), here);
                }
                here = next;
                continue;
            }
            // One bound to the host takes this executor's turn from one that
            // computes, which goes where it would have, or waits for its turn here.
            if (keptHere(next))
            {
                const at = here === null || keptHere(here) ? -1 : freeFor(free, here);
                if (at >= 0)
                {
                    place(removeAt(free, at), here);
                    here = next;
                }
                continue;
            }
            if (here !== null && waitsHere(next, here))
            {
                continue;
            }
            // One that ran here last and waits for the thread taken here no longer stays all the
            // same where it runs longer between its waits, and that one goes: a game's main
            // thread, sent away from its sound thread's longer visits, did half its work in play
            // on another executor, its draws crossing back.
            if (here !== null && next.ranHere && allowedOn(next, 0) && !keptHere(here)
                && runsShorter(here, next))
            {
                const goes = freeFor(free, here);
                if (goes >= 0)
                {
                    place(removeAt(free, goes), here);
                    here = next;
                    continue;
                }
            }
            const at = freeFor(free, next);
            if (at >= 0)
            {
                place(removeAt(free, at), next);
                continue;
            }
            // One that may run only here takes this executor's turn from one
            // that may run on an executor left free, which runs there: a game's
            // main thread, pinned to the first processor, waited for a thread
            // at priority 15 to end its turn here while the other executor idled.
            const there = here === null || keptHere(here) || !allowedOn(next, 0) ? -1
                : freeFor(free, here);
            if (there >= 0)
            {
                place(removeAt(free, there), here);
                here = next;
            }
            else if (here !== null && free.length === 0)
            {
                break;
            }
        }
        // Ready threads left without an executor: one more opened for each that
        // may run on it (`askFor`); until they open they take turns. One bound
        // to the host waits for this executor and wants no other, and so does
        // one that waits for a visitor to go (`waitsHere`).
        askedFor = 0;
        let left = false;
        for (let at = 0; at < candidates.length; at++)
        {
            if (!keptHere(candidates[at]))
            {
                askFor(candidates[at], remotes);
                left = true;
            }
        }
        for (let at = 0; at < waiting.length; at++)
        {
            const thread = waiting[at];
            if (thread !== here && thread !== staying && !keptHere(thread)
                && thread.state === ThreadState.READY)
            {
                left = true;
                if (!placedElsewhere(thread))
                {
                    askFor(thread, remotes);
                }
            }
        }
        // This executor with nothing to run while another keeps a thread it
        // could run: past RECALL_MS that one lets it go at its slice's end and
        // it comes here (above) -- a program whose one working thread was
        // started while its first still ran had it run elsewhere, its code
        // translated for the layout every other executor shares (a fifth
        // slower than this one's own) and its calls into the host crossing over.
        let recall = false;
        if (here === null && placedMayRunHere())
        {
            readWall();
            times[IDLE_SINCE] = times[IDLE_SINCE] < 0 ? wallMs[0] : times[IDLE_SINCE];
            let handsOff = false;
            for (let at = 0; at < placed.length; at++)
            {
                const row = threadFields.numbers(placed[at].thread);
                handsOff ||= wallMs[0] - row[WOKE_HERE] < HANDOFF_MS
                    && wallMs[0] - row[BESIDE_AT] >= HANDOFF_MS;
            }
            recall = wallMs[0] - times[IDLE_SINCE] >= (handsOff ? RECALL_MS : IDLE_RECALL_MS);
            if (recall)
            {
                for (let at = 0; at < placed.length; at++)
                {
                    placed[at].recalled = true;
                }
            }
        }
        else
        {
            times[IDLE_SINCE] = -1;
        }
        // An executor whose thread is wanted back -- suspended, ended by
        // another, called back here, bound to the host since it was placed --
        // gives it up at its slice's end, as it keeps one it is let go on with
        // past its slice. One left without an executor waits for one to give
        // its thread up at its turn's end (`hold`): the one taken here is not
        // left, it runs this turn, still ready until it does; one bound to the
        // host waits for this executor, not for them.
        let wanted = recall || tradeWanted >= 0;
        for (let at = 0; at < placed.length; at++)
        {
            const on = placed[at];
            wanted ||= on.thread.state !== ThreadState.RUNNING || on.thread.suspendCount > 0
                || keptHere(on.thread);
        }
        if (wanted || left && bell.hold === undefined)
        {
            bell.goOn(false);
        }
        else if (left)
        {
            bell.hold();
        }
        else
        {
            bell.goOn(true);
        }
        return here;
    };

    /**
     * A turn of a process with executors in workers of their own
     * (`cpu.executors`): the ready threads, chosen as ever, each on its own
     * executor (`homeOf`) while that one is free. The others' traps are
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
            times[SHARED_END] = wall();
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
        let { ran, instructions } = answerExecutors();
        const bell = cpu.executorBell();
        for (;;)
        {
            const here = choose(remotes, bell);
            publishReady();
            if (here !== null)
            {
                readWall();
                const hereFrom = wallMs[0];
                const turn = runHere(here, true);
                readWall();
                const elapsed = wallMs[0] - hereFrom;
                sharedTime.hereMs += elapsed;
                sharedTime.hereRetired += turn.instructions;
                bucket(sharedTime.hereUnder, elapsed);
                const after = answerExecutors();
                turn.instructions += instructions + after.instructions;
                return turn;
            }
            if (placed.length === 0 && awaitingExecutor)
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
            staying = null;
            for (let at = 0; at < woken.length; at++)
            {
                const thread = woken[at];
                const remote = isReady(thread) && !placedElsewhere(thread)
                    && !keptHere(thread) && !waitsHere(thread, current) && noneBefore(thread)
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
        const { taking } = queue;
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
    /** The idle executor `thread` starts on, its home first. @param {any} thread @param {any[]} remotes */
    const idleFor = (thread, remotes)=>{
        const home = homeOf(thread, remotes);
        let found = null;
        if (home === -1)
        {
            return found;
        }
        for (let at = 0; at < remotes.length; at++)
        {
            const remote = remotes[at];
            if (!remote.busy() && remote.index !== tradeWanted && allowedOn(thread, remote.index)
                && (found === null || remote.index === home))
            {
                found = remote;
            }
        }
        return found;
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
            queue.clear();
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
                // (`homeOf`): with the others opened as threads want them, the
                // first thread asked about once one opened could be a later
                // one, and the first went to the other executor, each of its
                // host calls crossing back -- an effect's renderer took 5223
                // turns for 31 while the thread spinning beside it waiting for
                // it ran 520 M instructions for 1.9 M.
                home: threads.length === 0 ? 0 : undefined,
                /**
                 * Its calls into the host, wherever it ran, and how many an
                 * instruction it made over its last million or so instructions
                 * (`crossRate`, `account`): what running it on another executor
                 * costs in crossings, for the report.
                 */
                crossings: 0,
                crossingsAt: 0,
                crossRate: 0,
                /** The mutex it waited for, for the report (`contention.js`). */
                meeting: null,
                /** What it retired on other executors. */
                elsewhere: 0,
                /** Host ms it could run since its slice ran out, and did not. */
                crowdedMs: 0,
                windowCrowded: 0,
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
                /** Whether its last slice was on the process's own executor. */
                ranHere: false,
                /** Whether its last slice ran out: it could run since. */
                wentOn: false,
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
            readLeast(thread);
            hasLeast(thread);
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
        cpuMs: thread=>(thread ? thread.cpuMs : times[CPU_MS])
            + (inSlice && (!thread || thread === current) ? wall() - times[BEGAN] : 0),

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
            // Its own mask just changed may name another than its slice was given.
            return thread === current ? playing : processorHere(thread);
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
            notePlayed(remotes);
            if (remotes.length > 0)
            {
                return runShared(remotes);
            }
            expire();
            let candidates = hereNow();
            if (candidates.length === 0 && awaitingExecutor)
            {
                return turned(null, 0, false, true);
            }
            if (candidates.length === 0)
            {
                // Nothing can run, but something is waiting for a time rather
                // than for another thread. Idling in wall clock would be a real
                // pause for no reason -- the guest's clock is ours to move, and
                // moving it to the soonest deadline is exactly what a machine
                // with nothing to do does.
                readDue();
                if (times[DUE] === Infinity)
                {
                    return turned(null, 0, false);
                }
                // Nothing to gain from sitting through a wait in real time --
                // and nothing to be had by moving past real time either, which
                // is why the clock, not this, decides how far it goes. When it
                // answers zero the machine really does have to wait.
                if (!skipTo(times[DUE]))
                {
                    return turned(null, 0, false);
                }
                expire();
                candidates = hereNow();
                if (candidates.length === 0)
                {
                    // One the deadline woke may want an executor that is
                    // still opening: a machine waiting for it, not one idle.
                    return turned(null, 0, false, awaitingExecutor);
                }
            }

            return runHere(pick(candidates));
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
            thread.state = ThreadState.BLOCKED;
            thread.waitingOn = reason ?? null;
            // Kept past the wake, so the resume can still say what was waited
            // for: the wake clears the live reason.
            thread.lastWaitingOn = reason ?? null;
            thread.timeoutResult = timed?.result ?? 0;
            const due = timed?.deadline ?? Infinity;
            readNow();
            thread.shortWait = due - guestMs[UPTIME_MS] <= SHORT_WAIT_MS;
            readWall();
            threadFields.numbers(thread)[BLOCKED_AT] = wallMs[0];
            thread.rejoined = false;
            thread.gaveTurn = quantumMs > 0 && timed?.yields === true;
            if (thread.gaveTurn)
            {
                giveWay(thread);
            }
            // Whether a queued APC may end this wait early. Set for the one
            // block made inside an alertable call and no other, and gone again
            // at the wake: a later wait that is not alertable must not be
            // interrupted by an APC queued during it.
            thread.alertable = thread.enteringAlertable === true;
            if (due === Infinity)
            {
                waits.remove(thread.waitId);
            }
            else
            {
                waits.add(due, thread.waitId);
            }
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
            thread.state = ThreadState.READY;
            thread.wokenOnly = true;
            rejoin(thread);
            readNow();
            threadFields.numbers(thread)[READY_SINCE] = guestMs[UPTIME_MS];
            thread.waitingOn = null;
            waits.remove(thread.waitId);
            thread.alertable = false;
            readWall();
            const at = wallMs[0];
            threadFields.numbers(thread)[WOKEN_AT] = at;
            thread.stoodWoken = true;
            const ms = at - threadFields.numbers(thread)[BLOCKED_AT];
            thread.blockedFor ??= new Array(BLOCKED_BOUNDS.length + 1).fill(0);
            let under = 0;
            while (under < BLOCKED_BOUNDS.length && ms >= BLOCKED_BOUNDS[under])
            {
                under++;
            }
            thread.blockedFor[under]++;
            // Woken by the running thread -- an event it set, a mutex or a
            // semaphore it released -- a thread of higher priority takes the
            // processor at once on Windows, before the next instruction of the
            // thread that woke it. A program relies on that: one hands a read
            // to its I/O worker, takes it back and hands over another, and the
            // worker it woke has taken the first by then; run on, the waker
            // takes back a job still queued and the worker, finding it there
            // first, sleeps on the rest. So the slice ends at the call.
            const outranks = current !== null && current !== thread
                && absolutePriority(thread.priority) > absolutePriority(current.priority);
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
                threadFields.numbers(current)[WOKE_HERE] = at;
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
         * @param {{ readonly size: number } | null} [among]  what the handler looks for the
         *     thread in: while it is empty there is nobody to find, and it is not told
         */
        onTimeout(told, among = null){
            onExpiry.push({ told, among });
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
            thread.wentOn = false;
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

        /**
         * Copies what changes too often to store as it changes -- a thread's
         * state, its instructions, what it waits on -- into the shared
         * tables. Once a frame, a few stores per thread.
         */
        publish(){
            counters.set(0, 2, overruns);
            counters.set(0, 3, worstSlice);
            counters.set(0, 4, worstSliceAt);
            counters.set(0, 5, worstSliceFrom);
            counters.set(0, 6, slowSlices.length > 0 ? slowSlices[0].ms * 1e6 : 0);
            counters.set(0, 7, expiries);
            counters.set(0, 8, boosts);
            counters.set(0, 9, escaped.length);
            counters.set(0, 10, threads.length);
            counters.set(0, 11, current ? current.id : -1);
            counters.set(0, 14, heaviestFrom);
            heaviestSlice = 0;
            heaviestFrom = 0;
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
                const totals = [...busyByThread]
                    .map(([name, seconds])=>({ name, ms: seconds.reduce((a, b)=>a + b, 0) }))
                    .filter(one=>one.ms > 0)
                    .sort((a, b)=>b.ms - a.ms);
                const inSlices = totals.reduce((sum, one)=>sum + one.ms, 0);
                const outside = between.reduce((a, b)=>a + b, 0);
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
            tellStood(times[BEGAN]);
            shareSecond();
            return {
                quantum,
                turns,
                // Zero is the answer everyone assumes and nobody had checked.
                overruns,
                worstSlice,
                worstSliceAt,
                worstSliceFrom,
                worstSliceOn,
                worstSliceMs: slowSlices.length > 0 ? Math.round(slowSlices[0].ms) : 0,
                parallel: { ms: parallel.ms.map(Math.round),
                    instructions: [...parallel.instructions],
                    most: together.most / (TOGETHER_SECONDS * 1000),
                    mostOver: TOGETHER_SECONDS,
                    mostAt: Math.max(0, together.mostAt - together.first),
                    shares: togetherShares.subarray(0, Math.max(0,
                        together.last - together.first + 1)).join(' ') },
                // When an executor was opened by need or let go, in ms of the run, and the share of
                // the window that made it; those opened again within a minute; and the threads
                // that ran whole windows with no call into the host.
                fills: { thread: dweller?.name ?? null, on: dwellsOn, moves: dwellerMoves,
                    crowd: need.crowd() },
                executorNeed: { share: need.share(), lostMs: Math.round(need.lost()),
                    lost: needs.lost.join(' '),
                    soonAgain: needs.soonAgain,
                    changes: needs.changes.map(({ at, index, opened, lostMs })=>
                        ({ atMs: Math.round(at - together.first * 1000), index, opened, lostMs })),
                    spun: Object.fromEntries(needs.spun) },
                slowSlices: slowSlices.map(s=>`${Math.round(s.ms)}ms ${s.instructions} ${
                    s.thread ?? '?'} 0x${s.from.toString(16)}->0x${s.at.toString(16)}`).join('; '),
                // Timed waits that ran out rather than being satisfied.
                expiries,
                // Due times the clock owes an object rather than a thread.
                timers: timers.size(),
                // Turns handed out against priority, to a thread passed over
                // too long. A steady count is a high-priority thread that
                // never yields, which a program does not mean to do.
                boosts,
                preemptions,
                hostTurns: { ...hostTurns },
                raises: { ...raises },
                // Slices given to the process's other executors, and the most
                // that ran at once: zero and zero where it has one.
                executorSlices,
                recentPlacements: recentPlacements(),
                mostAtOnce,
                sharedTime: JSON.stringify(sharedTime),
                wakes: { boundsUs: WAKE_BOUNDS_US,
                    here: { ...wakes.here, under: [...wakes.here.under] },
                    elsewhere: { ...wakes.elsewhere, under: [...wakes.elsewhere.under] } },
                placement: JSON.stringify({ way: concentrated ? 'concentrate' : 'spread' }),
                // The processor each executor plays, where a trade moved one
                // (`playPinned`), and how many trades.
                played: trades === 0 ? '' : `${Array.from({ length: Math.max(played.length, 1) },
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
                // ms ready while others' slices ran here, ms its slices elsewhere
                // waited for this executor's answers, its host calls' ms here,
                // its crossings, its priority now, the times it was raised for having
                // starved, its instructions on other executors].
                threadTimes: JSON.stringify(Object.fromEntries(threads.map(thread=>[thread.name,
                    [thread.instructions, Math.round(thread.cpuMs),
                        Math.round(thread.readyMs), Math.round(thread.waitedMs ?? 0),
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
