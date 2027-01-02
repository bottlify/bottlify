/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The scheduler's Rust (`sched-rust/lib.rs`) linked to a run's memory, one instance a thread that
 * schedules, compiled where it is asked for.
 */

import { SCHED_32, SCHED_64 } from './sched-kernel.bytes.js';

/** A place's words that whoever makes one fills, and how many it has (`lib.rs`). */
export const PLACE = Object.freeze({ STATE: 4, FLAGS: 5, LEVEL: 7, MASK: 8, ROW: 9, BOOSTS: 16,
    ID: 17, BUSY: 18, ON: 40, WORDS: 44 });
/** The queue's head: where its lists begin, its counts, its processors, and its words. */
export const HEAD = Object.freeze({ TAKING: 2, HELD: 4, PASSED: 6, READY: 8, STANDING: 9,
    NAMED: 80, PINNED: 112, RAISED: 144, AT: 2294, DUE: 2296,
    STAND: 2299, STOOD_FOR: 2300, STOOD_BESIDE: 2302, NEEDS: 2303,
    TELLS: 2304, SOLO: 2308, WORDS: 2310 });
/** `next`'s answer where the choice is not the queue's alone. */
export const ASK = 1;
/** What the choice counts, and the numbers of 64 bits, by word of the head: those of `SLICE` are
 * `of` of `slice-account.js`. */
export const CHOICE = Object.freeze({ BOOSTS: 145, USED: 146, WAITED: 147, REPLACED: 148,
    CONTINUED: 149, OUTRANKED: 150, STARVED: 151, LATE: 152, STARVATION: 154, QUANTUM_MS: 156,
    LEAD_MS: 158, BOOST_MS: 160, BOOST_LEFT: 162, RAISED_MS: 164,
    QUANTUM: 166, SOLO_QUANTUM: 168, TURN_MS: 170, SLICE: 172 });
/** What slices came to, each a number of 64 bits but the ring's place, by word of the head. */
export const SUMS = Object.freeze({ LAST_END: 186, CPU: 188, TURNS: 190, OVERRUNS: 192, WORST: 194,
    WORST_AT: 196, WORST_FROM: 198, WORST_ON: 200, HEAVIEST: 202, HEAVIEST_FROM: 204,
    BESIDE_MS: 206, BESIDE_RAN: 214, RECENT: 224, BETWEEN: 2272 });
/** The turns kept, and the seconds of a thread's time. */
export const [RECENT_TURNS, SECONDS] = [256, 10];
/** A row's numbers that it reads, by their names there (`threadFields`). */
export const ROW = Object.freeze({ lastRanAt: 0, readySince: 1, quantumUsed: 2, sinceWait: 3,
    betweenWaits: 4, perMs: 5, cpuMs: 6, crossRate: 7, instructions: 8, elsewhere: 9, had: 14,
    wokeHereAt: 18, besideAt: 19, home: 24, patience: 25, coupled: 26, coupledAt: 27 });
/** What a turn among several executors is told and answers, by word of its block (`among.rs`): the
 * numbers of 64 bits by word too. */
export const AMONG = Object.freeze({ OPEN: 0, FREE: 1, CAN_OPEN: 2, PROCESSORS: 3, TRADE: 4,
    DWELLER: 5, DWELLS_ON: 6, HOW: 7, COUNT: 8, RECALL: 9, GO_ON: 10, STAYING: 11, AWAITING: 12,
    ASKS: 13, ASKS_PINNED: 14, WALL: 16, IDLE_SINCE: 18, PLAYED: 20, OUT: 52, SENT: 84,
    ASLEEP: 181, WORDS: 182 });
/** How threads are placed there. */
export const HOW = Object.freeze({ CONCENTRATED: 1, BESIDE: 2, BY_NEED: 4, WANTS: 8 });
/** Where a place has its next in each list. */
export const NEXT = Object.freeze({ TAKING: 11, HELD: 13, PASSED: 15 });
/** A place's flags. */
export const FLAG = Object.freeze({ HELD: 1, SUSPENDED: 2, TAKES: 4, MASKED: 32, RESUMED: 64,
    REJOINED: 128, CONTINUES: 256, AWAY: 512, GAVE_TURN: 1024, TAKES_TURN: 2048,
    BOOSTED: 4096, OFFERED: 8192, ON_SLICE: 16384, RAN_HERE: 32768, CROSS_SEEN: 65536,
    SHORT_WAIT: 1 << 17, STOOD_WOKEN: 1 << 18 });
/** Of `wakes`, past the count's number: it outranks who woke it. */
export const OUTRANKS = 16;
/** What `closes` is told of a slice, and what it answers (`turn.rs`). */
export const ENDS = Object.freeze({ ELSEWHERE: 1, DWELLS: 2, CALLS: 4, LOOKS: 8 });
export const SAYS = Object.freeze({ LONG: 1, TOLD: 2, NEEDED: 4, TOLD_WITH_IT: 8,
    NEEDED_WITH_IT: 16 });
/** What `opens` is told. */
export const BEGINS = Object.freeze({ OTHERS: 1, SHARED: 2 });

/** @typedef {(head: number, place: number) => void} OfPlace */
/** @typedef {(head: number, place: number, ms: number) => number} OfPlaceAndTime */
/**
 * @typedef {{ changed: (head: number, place: number, field: number, value: number) => number,
 *     level: (head: number, place: number, to: number) => void,
 *     mask: (head: number, place: number, masked: number, mask: number) => void,
 *     flag: (head: number, place: number, which: number, on: number) => void,
 *     had_most: (head: number, place: number, level: number) => number,
 *     answered_before: (one: number, other: number) => number,
 *     continues_late: (head: number) => number }} OfQueue
 */
/**
 * @typedef {{ due_open: (of: number, room: number) => void,
 *     due_grown: (from: number, to: number) => void, due_claim: (of: number) => number,
 *     due_release: (of: number, id: number) => number,
 *     due_set: (of: number, id: number, due: number, keeps: number) => number,
 *     due_remove: (of: number, id: number) => number,
 *     due_taken: (of: number, now: number) => number,
 *     due_visit: (of: number, at: number) => number,
 *     due_back: (of: number, at: number, count: number) => void }} OfDeadlines
 */
/**
 * @typedef {{ wait_begin: (woken: number, thread: number, count: number,
 *         all: number) => void,
 *     wait_over: (woken: number, thread: number) => void,
 *     place_free: (woken: number, object: number, named: number) => number,
 *     released: (woken: number, object: number) => number,
 *     woken_next: (woken: number) => number,
 *     posts_take: (ring: number, tables: number, woken: number) => number,
 *     answers: (ring: number, call: number) => number }} OfWaits
 */
/** A slice begins, and is over (`turn.rs`): of a place, who had the processor and the deadlines;
 * the turn's block, the instructions, with the work past them, and those it was given, its calls,
 * the guest's time, and how it ran.
 * @typedef {{ opens: (head: number, place: number, before: number, waits: number, timers: number,
 *         now: number, how: number) => number,
 *     closes: (head: number, block: number, place: number, instructions: number, did: number,
 *         asked: number, crossed: number, now: number, how: number) => number }} OfTurns
 */
/** A thread stops to wait, and is woken (`stops.rs`).
 * @typedef {{ blocks: (head: number, place: number, dues: number, wait: number, now: number,
 *         gives: number) => number,
 *     wakes: (head: number, place: number, dues: number, wait: number, now: number,
 *         by: number) => number }} OfStops
 */
/** Whether what it waits for is there now: handed to it, or only said.
 * @typedef {Record<'wait_again' | 'wait_missed',
 *     (woken: number, thread: number) => number>} OfLooks
 */
/**
 * @typedef {{ sleeps_on: (sleeper: number) => number,
 *     sleep_over: (woken: number, sleeper: number) => number,
 *     sleeper_ended: (woken: number, sleeper: number) => void,
 *     sleep_ends: (ring: number, sleeper: number) => number }} OfSleeps
 */
/**
 * @typedef {{ word_take: (row: number, index: number) => number,
 *     word_forget: (row: number, index: number) => void,
 *     words_back: (row: number) => void }} OfWords
 */
/**
 * @typedef {{ among: (head: number, block: number, at: number) => number,
 *     alone: (head: number, block: number, at: number) => number,
 *     may_run: (block: number, place: number, index: number) => number,
 *     stays_here: (block: number, place: number) => number,
 *     waits_for: (block: number, place: number, visitor: number) => number,
 *     starts_on: (head: number, block: number, place: number) => number,
 *     took_turns: (place: number, turns: number, wall: number) => void }} OfExecutors
 */
/**
 * @typedef {OfQueue & OfDeadlines & OfWaits & OfLooks & OfSleeps & OfWords
 *     & OfStops & OfTurns & OfExecutors & { join: OfPlace,
 *     to_back: OfPlace, to_front: OfPlace, had_more: OfPlace,
 *     give_way: OfPlace, begins: OfPlace, rejoin: OfPlace, settle: (head: number) => void,
 *     pick: (head: number, at: number) => number,
 *     next: (head: number, processor: number, asks: number, at: number) => number,
 *     outranked: OfPlaceAndTime }} SchedKernel
 */

/** What is called in place of `kernel` by who was closed and gave its memory back: each answers 0
 * and writes nothing. @param {SchedKernel} kernel @returns {SchedKernel} */
export const closedKernel = kernel=>/** @type {any} */ (
    Object.fromEntries(Object.keys(kernel).map(name=>[name, ()=>0]))); // cold: as one closes.

/** @type {WeakMap<object, SchedKernel>} */
const kernels = new WeakMap();
/** Of each memory, the module it was made of. @type {WeakMap<object, WebAssembly.Module>} */
const modules = new WeakMap();

/** The same module for another thread over the memory, which links it itself.
 * @param {WebAssembly.Memory} memory */
export const schedModuleOf = memory=>{
    schedKernelOf(memory);
    return /** @type {WebAssembly.Module} */ (modules.get(memory));
};

/** @param {WebAssembly.Memory} memory  shared, of either width @returns {SchedKernel} */
export function schedKernelOf(memory){
    const known = kernels.get(memory);
    if (known !== undefined)
    {
        return known;
    }
    const made = linked(SCHED_32, memory, 0) ?? linked(SCHED_64, memory, 0n);
    if (made === null)
    {
        throw new Error('kernel: the scheduler\'s module takes no memory of the run\'s kind');
    }
    kernels.set(memory, made);
    return made;
}

/** Null where the memory is of the other width: a module says which it takes.
 * @param {Uint8Array} bytes @param {WebAssembly.Memory} memory
 * @param {any} zero  where its statics and its table would be, at that width
 * @returns {SchedKernel | null} */
function linked(bytes, memory, zero){
    try
    {
        const module = new WebAssembly.Module(/** @type {BufferSource} */ (bytes));
        const { exports } = new WebAssembly.Instance(module, { env: { memory, __memory_base: zero,
            __table_base: zero } });
        modules.set(memory, module);
        return /** @type {SchedKernel} */ (/** @type {unknown} */ (exports));
    }
    catch (e){
        if (e instanceof WebAssembly.LinkError || e instanceof WebAssembly.CompileError)
        {
            return null;
        }
        throw e;
    }
}
