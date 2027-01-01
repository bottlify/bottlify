/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The reference of the choice in `sched-rust/lib.rs`, in JavaScript, as the product had it.
 *
 * Who of a process's ready threads runs next, and where in the queue one stands that comes back
 * from a wait: by priority, by what each has had of the processors, and by how long it stood.
 */

import { ThreadState } from './thread-state.js';
import { UPTIME_MS } from '../../../system/guest-time.js';

/** Above anything a thread can ask for: what a starved thread is raised to for its next turn. */
const STARVED = 16;
/** And for the rest of its boost (`boostMs`): Windows' own, level with time-critical threads. */
const RAISED = 15;

/** What `kept` holds: what `readLeast` was asked, and the processor's ms left of the boost. */
const [LEAST, BOOST_LEFT] = [0, 1];

/**
 * @param {{ queue: import('./run-queue.reference.fixture.js').RunQueue,
 *     numbers: (thread: any) => Float64Array,
 *     clock: Float64Array, columns: { had: number, used: number, readySince: number },
 *     starvation: number,
 *     quantumMs: number, leadMs: number, boostMs: number }} how  the numbers of a thread's row
 *     and which are read: what it has had, what it used of its quantum, since when it is ready;
 *     the rest as the scheduler's options say
 */
export function createTurnChoice({ queue, numbers, clock, columns: { had, used, readySince },
    starvation, quantumMs, leadMs, boostMs })
{
    const kept = new Float64Array(2);
    /** Turns given to a thread because it had been passed over too long. */
    let boosts = 0;
    /** What became of turns a host call's answer could have continued (`pick`). */
    const hostTurns = { continued: 0, outranked: 0, starved: 0, late: 0 };
    /** The processor's ms the raised had, and their raises by end: used up, ended as it waited, or
     * by another's raise while the host still owed an answer. */
    const raises = { ms: 0, used: 0, waited: 0, replaced: 0 };
    /**
     * To the back of the queue, its quantum whole again: what it had is used, or given away.
     * @param {any} thread
     */
    const giveWay = thread=>{
        numbers(thread)[used] = 0;
        queue.toBack(thread);
    };
    /**
     * A thread has had at least `kept[LEAST]` ms of the processors.
     * @param {any} thread
     */
    const hasLeast = thread=>{
        const row = numbers(thread);
        if (row[had] < kept[LEAST])
        {
            row[had] = kept[LEAST];
        }
        queue.hadMore(thread);
    };
    /** Set where `readLeast` met a thread that is back and not settled (`settleReturned`). */
    let metReturned = false;
    /**
     * The least that a ready or running thread of `thread`'s priority or above, other than it,
     * has had of the processors, less those back and not settled; where there is none, the most
     * that any such thread has had. Into `kept[LEAST]`.
     * @param {any} thread
     */
    const readLeast = thread=>{
        const priority = queue.level(thread);
        const taking = queue.taking();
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
                const its = numbers(other)[had];
                least = its < least ? its : least;
            }
        }
        if (least === Infinity)
        {
            const most = queue.hadMost(thread, priority);
            least = most === null ? 0 : numbers(most)[had];
        }
        kept[LEAST] = least;
    };
    /**
     * A thread that waited, was suspended or stood in a host call has saved nothing up: back, it
     * has had as much as the least of its equals that stayed. It leaves at its own slice's end or
     * by a suspension; the ways back are many and some are not the scheduler's, so those back are
     * settled where a wait ends beside them or one of them runs, not at each slice.
     */
    const settleReturned = ()=>{
        const taking = queue.taking();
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
            numbers(thread)[used] = 0;
            return;
        }
        const row = numbers(thread);
        readLeast(thread);
        if (metReturned)
        {
            settleReturned();
            readLeast(thread);
        }
        thread.away = false;
        hasLeast(thread);
        row[used] = row[had] - kept[LEAST];
        if (row[used] >= leadMs)
        {
            giveWay(thread);
            return;
        }
        queue.toFront(thread);
        thread.rejoined = true;
    };

    /** The starved thread whose boost lasts still, one at a time. @type {any} */
    let raised = null;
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
            && at - numbers(thread)[readySince] >= starvation
            ? STARVED : queue.level(thread);
    };
    /**
     * The thread to run of the ready `candidates`: the highest priority, the
     * queue's order among equals, one passed over too long first of all.
     *
     * @param {any[]} candidates  in the queue's order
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
            const at = clock[UPTIME_MS];
            // A thread whose slice ended on a host call that has answered goes
            // on, as a call into the host and back is one call on Windows, not
            // a wait: a host call that runs guest code -- D3DX applying a pass
            // through the device's methods -- otherwise handed the processor
            // to every other ready thread for a whole slice each, per call.
            // Unless someone has starved or outranks it.
            // Walked, not filtered: a choice is made at every turn.
            // Of several, the one answered first: their places are from before they asked.
            let resumed = null;
            for (let i = 0; i < candidates.length; i++)
            {
                const one = candidates[i];
                if (one.hostContinues && (resumed === null || queue.answeredBefore(one, resumed)))
                {
                    resumed = one;
                }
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
                    kept[BOOST_LEFT] = boostMs;
                }
            }
        }

        return next;
    };

    return {
        pick, rejoin, giveWay,
        /** @param {number} processor @param {boolean} asks @returns {any} */
        next(processor, asks){
            const taking = queue.taking();
            const ready = taking.items.slice(0, taking.count).filter(queue.isReady);
            const masked = ready.some(one=>(queue.mask(one) ?? -1) >>> processor & 1 ^ 1);
            return masked || asks && ready.length > 1 ? undefined
                : ready.length === 0 ? null : pick(ready);
        },
        /** Those that are back have had as much as their equals, before one of them runs. */
        settle: settleReturned,
        /** A new thread has had as much as its equals. @param {any} thread */
        begins(thread){
            readLeast(thread);
            hasLeast(thread);
        },
        /** A slice of it here took `held` ms, its boost's. @param {any} thread @param {number} held */
        ran(thread, held){
            if (thread !== raised)
            {
                return;
            }
            raises.ms += held;
            if ((kept[BOOST_LEFT] -= held) <= 0)
            {
                raises.used++;
                raised = null;
            }
        },
        /** Whether its boost lasts. @param {any} thread */
        isRaised: thread=>thread === raised,
        /** Whether a ready thread would be chosen before the one that runs.
         * @param {any} thread */
        outranked(thread){
            const at = clock[UPTIME_MS];
            const mine = thread === raised ? RAISED : queue.level(thread);
            const taking = queue.taking();
            for (let i = 0; i < taking.count; i++)
            {
                const other = taking.items[i];
                if (other !== thread && queue.isReady(other) && rankAt(other, at) >= mine)
                {
                    return true;
                }
            }
            return false;
        },
        boosts: ()=>boosts,
        /** Read where they lie, by the report. */
        hostTurns: ()=>hostTurns,
        raises: ()=>raises,
    };
}

/** @typedef {ReturnType<typeof createTurnChoice>} TurnChoice */
