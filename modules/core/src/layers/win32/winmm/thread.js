/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The thread a wave device calls back on.
 *
 * Windows delivers WOM_DONE from a thread of its own, never from inside the
 * call that queued the buffer. A program is written against that: the routine
 * that writes buffers holds a lock while it does, and its callback takes the
 * same lock -- which is fine across two threads and a deadlock, or a recursion
 * that runs the stack out, on one. Delivering the callback by parking the
 * caller and running it on the caller's stack was that recursion.
 *
 * So there is a thread here, made the first time a callback is owed. It runs a
 * loop of a few guest instructions (`common/job-loop.js`): ask the host for the
 * next notice, call the program's routine with it, ask again. Asking is a trap;
 * when nothing is owed it parks the thread, and the next notice wakes it.
 *
 * The same thread serves anything else that owes a program calls from a thread
 * of its own: a filter graph feeding a renderer the program wrote is one.
 */

import { JOB_TRAP_BYTES, RAN, RUN, jobLoopCode, writeJob } from '../common/job-loop.js';

/**
 * The widest routine's arguments, IPin::NewSegment's: in an i386 process the pin, two
 * REFERENCE_TIMEs and a double are seven words.
 */
const ARGUMENTS = 7;

/**
 * @typedef {Object} NoticeThreadDeps
 * @property {(bytes: number) => number} allocate
 *           Guest memory the processor may execute and the host may write.
 * @property {import('../common/guest.js').Guest} guest
 * @property {(name: string, fn: { argBytes?: number, sig?: string, handler: (args: number[]) =>
 *     any })
 *     => number} register
 *           Puts a host function behind a guest address.
 * @property {(options: { entry: number, name: string }) => any} createThread
 * @property {() => any} currentThread
 * @property {(thread: any, reason: string) => void} block
 * @property {(thread: any, result: number) => boolean} wake
 * @property {(thread: any) => any} park
 *           Stops the thread inside the trap; only legal from a handler.
 * @property {string} [name]    The thread's name; a wave device's by default.
 * @property {string} [reason]  What the thread is said to wait on while idle.
 * @property {string} [trap]    The name its trap is registered under.
 */

/**
 * @param {NoticeThreadDeps} deps
 */
export function createNoticeThread(deps){
    const name = deps.name ?? 'winmm';
    const reason = deps.reason ?? 'a wave notice';
    const trap = deps.trap ?? '<wave-notices>';
    /** @type {{ entry: number, args: readonly (number | bigint)[], done?: (answer: number) => void, tag?: any }[]} */
    const queue = [];
    /** The notice whose routine is running: its loop has not asked again yet. */
    /** @type {{ done?: (answer: number) => void } | null} */
    let running = null;
    /** @type {any} */
    let thread = null;
    /** The thread, while it is parked in the trap with nothing to do. */
    /** @type {any} */
    let waiting = null;
    /** The loop's record, on the thread's stack: known once it has asked. */
    let record = 0;
    let delivered = 0;

    /** Writes the next notice where the loop reads it. @returns {number} */
    const handOut = ()=>{
        const next = /** @type {{ entry: number, args: readonly (number | bigint)[], done?: (answer: number) => void }} */ (
            queue.shift());
        writeJob(deps.guest, record, ARGUMENTS, next.entry, next.args);
        delivered++;
        running = next;
        return RUN;
    };

    /**
     * The loop's trap: the next notice, or nothing until there is one. What the last routine
     * returned comes with the question: a COM method's HRESULT.
     *
     * @param {number[]} args
     */
    const fetch = ([at, last, answer])=>{
        record = at >>> 0;
        if (last === RAN)
        {
            const finished = running;
            running = null;
            finished?.done?.(answer >>> 0);
        }
        if (queue.length > 0)
        {
            return handOut();
        }
        const me = deps.currentThread();
        waiting = me;
        deps.block(me, reason);
        return deps.park(me);
    };

    const start = ()=>{
        const stub = deps.register(trap, { argBytes: JOB_TRAP_BYTES, handler: fetch });
        const code = jobLoopCode(stub, ARGUMENTS, deps.guest.pointerSize);
        const entry = deps.allocate(code.length);
        deps.guest.setBytes(entry, code);
        thread = deps.createThread({ entry, name });
    };

    return {
        /**
         * Queues a call to the program's routine, on the thread, in order.
         *
         * @param {number} entry
         * @param {(number | bigint)[]} args  Up to seven, as `writeJob` takes them; the
         *        missing ones are zero.
         * @param {(answer: number) => void} [done]  Called once the routine has
         *        returned, with what it returned.
         * @param {any} [tag]  What `drop` finds it by.
         */
        deliver(entry, args, done, tag){
            queue.push({ entry, args, done, tag });
            if (thread === null)
            {
                start();
            }
            else if (waiting !== null)
            {
                const woken = waiting;
                waiting = null;
                deps.wake(woken, handOut());
            }
        },

        /**
         * Takes back every queued notice with this tag that has not started:
         * the object it was for is going, and a call made after it went is a
         * call into freed memory. One already running is the caller's to wait
         * for.
         *
         * @param {any} tag
         * @returns {{ entry: number, args: readonly (number | bigint)[],
         *     done?: (answer: number) => void }[]}
         *          what was taken back
         */
        drop(tag){
            /** @type {{ entry: number, args: readonly (number | bigint)[], done?: (answer: number) => void }[]} */
            const dropped = [];
            for (let at = queue.length - 1; at >= 0; at--)
            {
                if (queue[at].tag === tag)
                {
                    dropped.unshift(...queue.splice(at, 1));
                }
            }
            return dropped;
        },

        diagnostics: ()=>({
            started: thread !== null,
            waiting: waiting !== null,
            queued: queue.length,
            delivered,
            running: running !== null,
        }),
    };
}
