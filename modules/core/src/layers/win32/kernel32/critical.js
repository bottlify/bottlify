/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { guestException } from '../common/raise.js';
import { COUNTERS, LOCK, CRITICAL_SECTION } from './lock-code.js';

/**
 * Critical sections that stay in the guest.
 *
 * Entering and leaving a section is the most frequent call a program makes
 * into the system, and on Windows it never leaves the process: the structure
 * the program passes is the lock, and only a contended entry or a release
 * that owes somebody a wake goes to the kernel. Crossing into the host for
 * every one of them was the largest single boundary this engine paid --
 * measured on a real title, eighty-four thousand crossings in nine seconds of
 * loading, more than all of the drawing together.
 *
 * So the fast path is a few guest instructions, written once into memory the
 * processor executes (`lock-code.js`), and every export the program binds to
 * points at them.
 * The word they take is LockCount as Windows has kept it since Server 2003 SP1
 * (`LOCK`): a bit that says free, a bit that says no waiter is on its way, and
 * the threads waiting counted down above them, -1 where it is free and nobody
 * waits. RecursionCount is how often the owner has entered, OwningThread the
 * owner's id, which is what FS:[0x24] holds.
 *
 * Leaving frees the section and hands it to nobody: one waiter is woken, which
 * tries for it when it runs, against whoever runs by then (`roadmap/decisions.md`
 * A304). Handed over, a program whose thread leaves and enters again at once lost
 * the section in between, which on Windows takes the waiter waking up within
 * nanoseconds.
 *
 * A waiter is counted in the word by the host in one step with seeing it held,
 * so a release from then on comes to the host and finds it queued. The owner is
 * written after the bit is taken, as Windows does it: a thread that loses the
 * race sees no owner or a stranger, and waits in both cases.
 */

/** What a wait on a section whose LockSemaphore is no handle raises, not continuable. */
const STATUS_INVALID_HANDLE = 0xc0000008;
const EXCEPTION_NONCONTINUABLE = 1;

/**
 * How long a waiter may be passed over by threads that enter before it runs:
 * past this a release hands it the section, or a thread that leaves and enters
 * in a loop could keep it waiting for ever.
 */
export const PASSED_OVER_MS = 100;

/**
 * @typedef {Object} CriticalHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {() => any} currentThread
 * @property {(thread: any, reason: string) => void} block
 * @property {(thread: any, result?: number) => boolean} wake
 * @property {() => number} now  The guest's clock, for how long a waiter has been passed over.
 * @property {(thread?: any) => any} park
 * @property {(address: number, expected: number, value: number) => number} [compareExchangeU32]
 *           Indivisible against the guest's threads on the process's other executors.
 * @property {(bytes: number) => number} allocate
 *           Guest memory for the two counters the fast paths keep.
 * @property {number} [pointerSize]  8 in a 64-bit process; absent, 4.
 * @property {(handle: number) => boolean} [isHandle]  Whether a handle names an
 *           object; without it a section's LockSemaphore is not looked at.
 */

/**
 * The host's half: the queue behind a contended section, the wake a release
 * owes it, and the three calls as the host makes them itself.
 *
 * @param {CriticalHost} host
 */
export function createCriticalSections(host){
    const { guest } = host;
    const cs = CRITICAL_SECTION.at(host.pointerSize ?? 4);
    /** @typedef {{ thread: any, since: number }} Waiter */
    /** Who waits for each section, in order. @type {Map<number, Waiter[]>} */
    const queues = new Map();
    /** A thread as it was woken to try for a section, for when it loses. @type {WeakMap<any, Waiter>} */
    const woken = new WeakMap();
    let waits = 0;
    let wakes = 0;
    let lost = 0;
    let handoffs = 0;
    /**
     * The counters block, zeroed once made: the fast paths only ever
     * increment it. Made on first use rather than here, because this is
     * built before the memory it would come from is mapped.
     */
    let counters = 0;
    const countersBlock = ()=>{
        if (counters === 0)
        {
            counters = host.allocate(COUNTERS.SIZE);
            guest.fill(counters, 0, COUNTERS.SIZE);
        }
        return counters;
    };
    /** One more in the fast paths' counter at `offset`. @param {number} offset */
    const tally = offset=>{
        const at = countersBlock() + offset;
        guest.set32(at, guest.i32(at) + 1);
    };

    /** @param {number} address */
    const queueAt = address=>{
        const waiters = queues.get(address) ?? [];
        queues.set(address, waiters);
        return waiters;
    };

    /**
     * LockCount changed in one step against the guest's own instructions on
     * other executors, to what `next` makes of it; null leaves it. Answers what
     * it was.
     *
     * @param {number} address @param {(was: number) => number | null} next
     */
    const change = (address, next)=>{
        const at = address + cs.LockCount;
        for (;;)
        {
            const was = guest.i32(at);
            const now = next(was);
            if (now === null)
            {
                return was;
            }
            if (host.compareExchangeU32 === undefined)
            {
                guest.set32(at, now);
                return was;
            }
            if ((host.compareExchangeU32(at, was >>> 0, now >>> 0) | 0) === was)
            {
                return was;
            }
        }
    };

    /** @param {number} address @param {any} thread */
    const own = (address, thread)=>{
        guest.set32(address + cs.OwningThread, thread.id);
        guest.set32(address + cs.RecursionCount, 1);
    };

    /** Taken by the running thread as the fast path takes it, free or its own. @param {number} address */
    const take = address=>{
        const thread = host.currentThread();
        if ((change(address, was=>(was & LOCK.FREE ? was & ~LOCK.FREE : null)) & LOCK.FREE) !== 0)
        {
            own(address, thread);
            return true;
        }
        if (guest.u32(address + cs.OwningThread) !== thread.id)
        {
            return false;
        }
        const at = address + cs.RecursionCount;
        guest.set32(at, guest.i32(at) + 1);
        return true;
    };

    /** Whether a word is of a free section with a waiter to wake and none on its way. @param {number} word */
    const owesWake = word=>(word & (LOCK.FREE | LOCK.QUIET)) === (LOCK.FREE | LOCK.QUIET)
        && word !== -1;

    const sections = {
        /** Where the fast paths count themselves; theirs to increment, ours to read. */
        counters: countersBlock,

        /**
         * EnterCriticalSection from the host, for a sleep that takes its section
         * back; answers as `wait`, and is called again as it is.
         *
         * @param {number} address @param {boolean} [again]
         */
        enter(address, again = false){
            if (!again)
            {
                tally(COUNTERS.ENTERED);
            }
            return !again && take(address) ? 1 : sections.wait(address, again);
        },

        /** LeaveCriticalSection, from the host. @param {number} address */
        leave(address){
            tally(COUNTERS.LEFT);
            const recursion = guest.i32(address + cs.RecursionCount) - 1;
            guest.set32(address + cs.RecursionCount, recursion);
            if (recursion === 0)
            {
                guest.set32(address + cs.OwningThread, 0);
                if (owesWake(change(address, was=>was | LOCK.FREE) | LOCK.FREE))
                {
                    sections.wake(address);
                }
            }
            return 0;
        },

        /** TryEnterCriticalSection, from the host. @param {number} address */
        tryEnter(address){
            if (!take(address))
            {
                return 0;
            }
            tally(COUNTERS.ENTERED);
            return 1;
        },

        /**
         * The fast path found an owner that was not the caller: counted as a
         * waiter and queued, or the section taken where it is free by now. One
         * that was woken and lost (`again`) waits on as the first, since when it
         * first waited.
         *
         * @param {number} address @param {boolean} [again]
         * @returns {any} 1 with the section the caller's; parked, what `wake` answers
         */
        wait(address, again = false){
            const thread = host.currentThread();
            // One that was on its way is so no more.
            const was = change(address, word=>(word & LOCK.FREE ? word & ~LOCK.FREE
                : word + LOCK.WAITER) | (again ? LOCK.QUIET : 0));
            if ((was & LOCK.FREE) !== 0)
            {
                own(address, thread);
                return 1;
            }
            // The semaphore a contended entry waits on is made when first
            // needed, and one there that names nothing fails the wait, which
            // Windows raises, the waiter counted (Wine's kernel32 sync.c
            // test_crit_section).
            const semaphore = guest.u32(address + cs.LockSemaphore);
            if (semaphore !== 0 && host.isHandle && !host.isHandle(semaphore))
            {
                throw guestException(STATUS_INVALID_HANDLE, EXCEPTION_NONCONTINUABLE);
            }
            waits++;
            const before = again ? woken.get(thread) : undefined;
            if (before)
            {
                lost++;
                queueAt(address).unshift(before);
            }
            else
            {
                queueAt(address).push({ thread, since: host.now() });
            }
            // The structure as the waiter saw it, for the report's blocked-thread
            // line: a wait with no owner names a lost release, not contention.
            host.block(thread, `critical section 0x${address.toString(16)}`
                + ` (lock ${guest.i32(address + cs.LockCount)},`
                + ` owner ${guest.u32(address + cs.OwningThread)},`
                + ` recursion ${guest.u32(address + cs.RecursionCount) | 0}, me ${thread.id})`);
            return host.park(thread);
        },

        /**
         * A release let the section go with somebody waiting and nobody on the
         * way: the first that can run is woken to try for it, or, passed over for
         * `PASSED_OVER_MS`, is handed it. One taken again meanwhile is left to the
         * release that comes, and so is one whose waiters are all suspended.
         *
         * @param {number} address
         */
        wake(address){
            const waiters = queueAt(address);
            const next = waiters.find(({ thread })=>!(thread.suspendCount > 0));
            const handed = next !== undefined && host.now() - next.since >= PASSED_OVER_MS;
            if (!next || !owesWake(change(address, word=>(!owesWake(word) ? null
                : (word & ~(handed ? LOCK.FREE : LOCK.QUIET)) - LOCK.WAITER))))
            {
                return 0;
            }
            waiters.splice(waiters.indexOf(next), 1);
            if (handed)
            {
                handoffs++;
                own(address, next.thread);
            }
            else
            {
                wakes++;
                woken.set(next.thread, next);
            }
            host.wake(next.thread, handed ? 1 : 0);
            return 0;
        },

        /**
         * A thread has been resumed: a section let go of while every waiter was
         * suspended has woken nobody.
         *
         * @param {any} thread
         */
        resumed(thread){
            for (const [address, waiters] of queues)
            {
                if (waiters.some(waiter=>waiter.thread === thread))
                {
                    sections.wake(address);
                    return;
                }
            }
        },

        /**
         * A section being deleted or reinitialised takes its queue with it.
         *
         * @param {number} address
         */
        forget(address){
            queues.delete(address);
        },

        /** @returns {string[]} one line per thread queued behind a section */
        waiting: ()=>[...queues].flatMap(([address, waiters])=>
            waiters.map(({ thread })=>
                `${thread.name}: critical section 0x${address.toString(16)}`)),

        diagnostics: ()=>({
            // What never crossed into the host, which is the point of all this.
            entered: counters === 0 ? 0 : guest.u32(counters + COUNTERS.ENTERED),
            left: counters === 0 ? 0 : guest.u32(counters + COUNTERS.LEFT),
            waits,
            wakes,
            // Woken, and somebody else had it first.
            lost,
            handoffs,
            queued: [...queues.values()].reduce((total, waiters)=>total + waiters.length, 0),
        }),
    };
    return sections;
}
