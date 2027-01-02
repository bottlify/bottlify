/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Calls into the host whose answer is known before they are made: ReleaseSemaphore, SetEvent and
 * ReleaseMutex of an object somebody waits for. An executor leaves the call in a ring, rings the
 * process and goes on with its thread: asked and waited for, they took 6.5 s of three minutes of
 * System Shock. What is posted, and when, is the Rust's (`kernel/internal/sched-rust/calls.rs`).
 */
/*
 * The process's thread takes what is there before it answers any other call and before it chooses
 * a thread, so nobody has the host's answer from before one. Nor the guest's own code's: an
 * object's word goes back to it only while the ring is empty and shut (`whileEmpty`), one that
 * posts looks at the word once its place in the ring is its own, and of an object the host keeps
 * the guest says nothing while the word past the handles' is set (`FLAG`).
 */

import { openWords } from '@bottlify/cellar';

/** What is posted, and what a row of the table of calls does (`posts.rs`): the last are
 * waits, which their executor sleeps through (`sleeps.rs`). */
export const Posted = Object.freeze({ NOTHING: 0, SEMAPHORE: 1, EVENT: 2, MUTEX: 3, WAIT: 4,
    WAIT_SET: 5, SLEEP: 6 });
/** Of each, its name as an export is declared and how many arguments it has. */
const WHAT = Object.freeze({ semaphore: [Posted.SEMAPHORE, 3], event: [Posted.EVENT, 1],
    mutex: [Posted.MUTEX, 1], wait: [Posted.WAIT, 2],
    waitSet: [Posted.WAIT_SET, 4], waitEx: [Posted.WAIT, 3], waitSetEx: [Posted.WAIT_SET, 5],
    sleep: [Posted.SLEEP, 1], sleepEx: [Posted.SLEEP, 2] });
/** What a report calls each, by its number here. */
const NAMES = Object.freeze(['', 'semaphore', 'event', 'mutex', 'wait', 'waitSet', 'sleep']);
/** Why a wait was the process's to answer after all, by its number (`sleeps.rs`); the last four
 * are of one that slept: its thread wanted back, as long as it may at once, for a call queued to
 * it, and its executor wanted by a ready thread that has none. */
const WHY = Object.freeze(['', 'not here', 'asks only', 'mutex', 'no word', 'no place yet',
    'too many', 'there already', 'posted', 'wanted back', 'long', 'call queued', 'others wait']);
export const [WANTED_BACK, LONG, CALL_QUEUED, OTHERS_WAIT] = [9, 10, 11, 12];

const ENTRIES = 256;
/** The next place to take and to read, its lowest bit of the first the ring being shut; where
 * what the calls are told lies; the table of calls. Between them, what is posted of semaphores'
 * counts is the Rust's. */
const [TAIL, HEAD, TABLES, CALLS] = [0, 1, 3, 4];
/** A row of it: its trap and one, 0 for none; what it does, how many arguments it has and how
 * often an executor answered it. */
const [KEY, KIND_OF, ARGUMENTS, DONE, ROW] = [0, 1, 2, 3, 4];
const ROWS = 12;
export const ENTRY = CALLS + ROWS * ROW;
/** An entry: its turn plus one once it is written, and the call. */
const [TURN, KIND, WIDTH] = [0, 1, 4];
const SHUT = 1;
/** What an entry's turn says once it is written, never the zero of a new one.
 * @param {number} turn */
const writtenAt = turn=>(turn & 0x3fffffff) + 1;
/** How many of what a taker answers, past its sign. */
const COUNTED = 0x7fffffff;
/** How long a place claimed is waited for before its executor is taken for gone, ms. */
const GONE_MS = 1000;
/** Past the entries: the guest's address of the word that counts the calls queued to threads
 * (`apc.js`), 0 before it is said, by which an alertable wait is over; how often a thread of any
 * executor slept there by itself, and how long in all, in tenths of a ms. */
const QUEUED = ENTRY + ENTRIES * WIDTH;
const SLEEPS = QUEUED + 1;
const SLEPT = SLEEPS + 1;
/** And how often each of `WHY`. */
const REASONS = SLEPT + 1;
export const POST_WORDS = REASONS + WHY.length;
/** Where the word is, past the handles', that says something is posted. */
export const FLAG = 0x4000 * 4;

/**
 * @param {import('../../../system/placed-words.js').PlacedWords} placed
 */
export function openPosts(placed){
    const { view } = openWords(placed);
    /** Does what there is, by the ring's first word: how many, below zero where it stopped at a
     * place claimed and not written. @type {((ring: number) => number) | null} */
    let taker = null;
    /** What an executor answers the calls of the table by. @type {WebAssembly.Module | null} */
    let rust = null;
    let done = 0;
    /** Where the guest finds `FLAG`, and how it is written here. */
    let flagAt = 0;
    /** @type {(at: number, value: number) => void} */
    let store = ()=>{};
    const unflag = ()=>store(flagAt, 0);
    /** What was bound before there was a taker: each trap and what it does. @type {any[]} */
    const before = [];

    // cold: once an executor.
    return {
        placed,
        /** Who does what is posted: nothing is before there is.
         * @param {(ring: number) => number} work
         * @param {number} tables  what the calls are told, by word (`pinWords`) */
        takenBy(work, tables){
            taker = work;
            view[TABLES] = tables;
            while (before.length > 0)
            {
                const posted = before.pop();
                this.serves(before.pop(), posted, 0, store);
            }
        },
        /** @param {WebAssembly.Module} module  `calls.rs`, of the memory's width */
        answeredBy(module){
            rust = module;
        },
        rust: ()=>rust,
        /** What the trap numbered `id` does; the process's alone.
         * @param {number} id @param {keyof typeof WHAT} posted
         * @param {number} handles  where the guest's handles' words lie
         * @param {(at: number, value: number) => void} write  a word of the guest's memory
         * @param {number} [queued]  where the guest's word of queued calls lies (`QUEUED`) */
        serves(id, posted, handles, write, queued = 0){
            queued !== 0 && Atomics.store(view, QUEUED, queued);
            store = write;
            if (WHAT[posted][0] === Posted.SLEEP)
            {
                // It goes by no handle, and may be bound before any is.
                taker === null && before.push(id, posted);
            }
            else
            {
                flagAt = (handles >>> 0) + FLAG;
            }
            if (taker === null)
            {
                return;
            }
            for (let at = CALLS; at < ENTRY; at += ROW)
            {
                if (view[at + KEY] === 0)
                {
                    [view[at + KIND_OF], view[at + ARGUMENTS]] = WHAT[posted];
                    Atomics.store(view, at + KEY, id + 1);
                    return;
                }
            }
            throw new Error(`cpu: the table of calls has no row left for ${posted}`);
        },
        /** How many arguments the trap `id` has where an executor may answer it by itself, below
         * zero for nearly all. @param {number} id */
        argumentsOf(id){
            for (let at = CALLS; at < ENTRY; at += ROW)
            {
                const key = Atomics.load(view, at + KEY);
                if (key === id + 1 || key === 0)
                {
                    return key === 0 ? -1 : view[at + ARGUMENTS];
                }
            }
            return -1;
        },
        /** Where the guest's word of queued calls lies, 0 for nowhere. */
        queuedAt: ()=>Atomics.load(view, QUEUED) >>> 0,
        /** A thread slept through a wait, trap `id`, for so long. @param {number} id
         * @param {number} ms @param {boolean} through  the process was not asked for the rest */
        slept(id, ms, through){
            Atomics.add(view, SLEEPS, 1);
            Atomics.add(view, SLEPT, Math.round(ms * 10));
            if (!through)
            {
                return;
            }
            for (let at = CALLS; at < ENTRY; at += ROW)
            {
                if (view[at + KEY] === id + 1)
                {
                    Atomics.add(view, at + DONE, 1);
                    return;
                }
            }
        },
        /** A wait goes to the process. @param {number} why */
        refused: why=>void Atomics.add(view, REASONS + why, 1),
        /** How often each. */
        // cold: for a report.
        refusals: ()=>Object.fromEntries(WHY.map((name, why)=>[name, view[REASONS + why]])
            // cold: the same.
            .filter(([, count])=>count !== 0)),
        /** How often and for how many ms threads slept so. */
        // cold: for a report.
        sleeps: ()=>({ count: view[SLEEPS], ms: (view[SLEPT] >>> 0) / 10 }),
        /** How many of each were answered by an executor. */
        // cold: for a report.
        answered(){
            /** @type {Record<string, number>} */
            const counts = { semaphore: 0, event: 0, mutex: 0, wait: 0, waitSet: 0, sleep: 0 };
            for (let at = CALLS; at < ENTRY; at += ROW)
            {
                if (view[at + KEY] !== 0)
                {
                    counts[NAMES[view[at + KIND_OF]]] += view[at + DONE];
                }
            }
            return counts;
        },
        /** How many were done so far. */
        done: ()=>done,
        /** Whether there is any to take: one look at two words. */
        waiting: ()=>view[HEAD] !== Atomics.load(view, TAIL) >> 1,
        /** Does those there are, in their order, and how many: the process's thread alone. */
        take(){
            let did = 0;
            let since = 0;
            for (;;)
            {
                const said = /** @type {NonNullable<typeof taker>} */ (taker)(placed.at / 4);
                did += said & COUNTED;
                if (said >= 0)
                {
                    break;
                }
                since ||= performance.now();
                if (performance.now() - since > GONE_MS)
                {
                    // Its executor is gone: nothing was asked.
                    const head = view[HEAD];
                    const at = ENTRY + (head & ENTRIES - 1) * WIDTH;
                    view[at + KIND] = Posted.NOTHING;
                    Atomics.store(view, at + TURN, writtenAt(head));
                    since = 0;
                }
            }
            done += did;
            did > 0 && this.whileEmpty(unflag);
            return did;
        },
        /**
         * Runs `work` with the ring empty and shut to all: nothing is posted until it is over.
         * Not run where there is something in it. @param {() => void} work
         */
        whileEmpty(work){
            const empty = view[HEAD] << 1;
            if (Atomics.compareExchange(view, TAIL, empty, empty | SHUT) !== empty)
            {
                return false;
            }
            try
            {
                work();
            }
            finally
            {
                Atomics.store(view, TAIL, empty);
            }
            return true;
        },
    };
}
