/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The run loop's pacing with `concurrency` above 1, over a link's bell and
 * pump: the page's (`page-link.js`) on the engine's thread, a process's on its
 * worker.
 */

import { pacedYield } from '../app.js';

/**
 * How long an idle engine sleeps on the doorbell before it gives its event
 * loop a turn anyway. Nothing the guest waits on needs the event loop while
 * it sleeps -- the wait is taken only when no host answer is outstanding --
 * but a frame to compose or a session to save does, and this bounds how long
 * they wait behind an idle machine.
 */
const IDLE_SLEEP_MS = 50;

/**
 * The pacing of an engine fed through a ring: what the page says is read at
 * every turn boundary without giving the thread away, the thread is given to
 * the event loop only for what arrives there -- host answers, fetches, a turn
 * that ran nothing, and the interval bound for the rest -- and a machine with
 * nothing to run and nothing outstanding sleeps on the doorbell.
 *
 * @param {Object} deps
 * @param {Pick<import('@bottlify/cellar').Link,
 *     'pump' | 'idle' | 'idleAsync' | 'bell' | 'closed'>} deps.inbound
 *     the engine's side of the link: its waits pump it first and wait from the bell's count
 *     taken before that pump (`idle`), so nothing written meanwhile is slept through
 * @param {() => Promise<void>} deps.macrotask
 * @param {() => number} [deps.now]  the host's own clock, where it has one (`pacedYield`)
 * @param {number} deps.intervalMs
 * @param {(inbound: Pick<import('@bottlify/cellar').Link, 'idle'>,
 *     timeoutMs: number) => 'handled' | import('@bottlify/cellar').WaitEnd} [deps.sleep]
 *     a blocking idle wait; the link's own unless a test says
 * @param {{ buffer: SharedArrayBuffer, index: number } | null} [deps.posted]
 *     A count the threads that post to this one -- the translation worker --
 *     raise after each message, ringing the inbound doorbell with it: a
 *     message is waiting on the event loop, and the next yield is now rather
 *     than when the interval is up.
 * @returns {import('../app.js').RunPacing & { counts: () => Record<string, number> }}
 */
export function ringPacing({ inbound, macrotask, now, intervalMs,
    sleep, posted = null })
{
    const counts = { drained: 0, yields: 0, slept: 0, sleptMs: 0, woken: 0, heard: 0 };
    const postedWords = posted ? new Int32Array(posted.buffer) : null;
    const postedCount = ()=>postedWords && posted ? Atomics.load(postedWords, posted.index) : 0;
    let postedSeen = postedCount();
    const clock = now ?? (()=>performance.now());
    // A wait may notice a post, but only a yield consumes it.
    const waitingPost = posted ? ()=>postedCount() !== postedSeen : undefined;
    /** Whether something was posted to this thread since the last look. */
    const signalled = ()=>{
        const count = postedCount();
        if (count === postedSeen)
        {
            return false;
        }
        postedSeen = count;
        counts.heard++;
        return true;
    };
    /** Machines taking turns on this thread: one of several may not block it. */
    let machines = 1;
    /**
     * How much later than asked a timed sleep last ended, the timer's grain:
     * risen at once to a later one, eased down after.
     */
    let grain = 0;
    const paced = pacedYield({ macrotask: ()=>{
        counts.yields++;
        return macrotask();
    }, now, intervalMs, signalled });
    const drain = ()=>{
        const taken = inbound.pump();
        counts.drained += taken;
        return taken;
    };
    return {
        counts: ()=>({ ...counts }),
        /** @param {number} count */
        machines(count){
            machines = count;
        },
        yield(pending){
            drain();
            return paced.yield(pending);
        },
        resumed: paced.resumed,
        wait({ sleep: idle, deadlineMs, wakes }){
            // A short deadline may skip idle entirely. Sample before the first
            // pump so a ring during that pump still wakes the final spin.
            if (inbound.closed())
            {
                counts.yields++;
                paced.waited();
                return macrotask();
            }
            const seen = idle && !wakes.length && machines <= 1 ? inbound.bell.seen() : null;
            if (drain() > 0)
            {
                return Promise.resolve();
            }
            if (!idle || signalled() || inbound.closed())
            {
                counts.yields++;
                paced.waited();
                return macrotask();
            }
            // With another machine on the thread, or an answer due on the
            // event loop, the wait is the event loop's: blocking would stop
            // the other machine, or the answer, with it.
            if (seen === null || wakes.length > 0 || machines > 1)
            {
                // An answer is due on the event loop: wait there, for it, the
                // deadline or the doorbell.
                // The deadline is the doorbell wait's own timeout, not a timer
                // beside it: a setTimeout nested in the loop's turns is clamped
                // to 4 ms and more, and a guest timer due in one woke two to
                // five late a third of the time, and one tick in sixty past its
                // whole period - a game's sound thread, refilled once a tick,
                // starved by as much.
                const limitMs = Math.min(deadlineMs ?? IDLE_SLEEP_MS, IDLE_SLEEP_MS);
                counts.yields++;
                paced.waited();
                return inbound.idleAsync(limitMs, waitingPost, wakes);
            }
            const limit = Math.max(0, Math.min(deadlineMs ?? IDLE_SLEEP_MS, IDLE_SLEEP_MS));
            const started = clock();
            const end = started + limit;
            counts.slept++;
            let woken = false;
            // Slept short of the deadline by the timer's grain, the rest spun:
            // a timed sleep ends when the system's timer next ticks, on Windows
            // 8-15 ms after a wait of 1 (up to 29), and a program sleeping a
            // millisecond at a time had its timers and its sound events fire
            // that late. ponytail: a program that sleeps 1 ms in a loop spins
            // this thread, as the engine's own thread spins macrotasks.
            if (limit > grain)
            {
                const asked = limit - grain;
                const result = sleep ? sleep(inbound, asked) : inbound.idle(asked, waitingPost);
                woken = result !== 'timed-out';
                if (!woken)
                {
                    const late = Math.max(0, clock() - started - asked);
                    grain = late > grain ? late : grain * 0.95 + late * 0.05;
                }
            }
            while (!woken && clock() < end)
            {
                if (inbound.bell.seen() !== seen)
                {
                    drain();
                    woken = true;
                }
            }
            if (woken)
            {
                counts.woken++;
            }
            counts.sleptMs += clock() - started;
            return Promise.resolve();
        },
    };
}
