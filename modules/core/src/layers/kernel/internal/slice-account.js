/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How long a thread's slice is, and what it is counted as in the thread's row once it ended: its
 * rate, its calls into the host, what it has had, and how long it runs between its waits.
 */

import { ThreadState } from './thread-state.js';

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
 * The fewest instructions a turn cut short by a deadline still runs: a deadline
 * already past ends the turn at once, never with nothing run.
 */
const DEADLINE_SLICE = 1000;

/** How far off, in guest ms, the soonest deadline must be for a turn to be a solo one. */
export const SOLO_CLEAR_MS = 16;

/** How many turns of `turnMs` a deadline must be beyond for a turn to take one. */
const TURN_CLEAR = 4;

/** What `of` holds, host ms: to the soonest deadline, how long the slice took, when the last of
 * any ended; and the rate of the last thread measured, for one not measured yet. */
export const [CLEAR, HELD, ENDED] = [0, 1, 2];
const LAST_RATE = 3;

/** The terms of `halved`: the next is under a number's last digit. */
const TERMS = 17;
/**
 * 0.5 to the power of `x`, at least 0, by sums and products alone, which every engine and the same
 * function in Rust answer alike: `Math.pow` is as an engine has it.
 * @param {number} x
 */
export function halved(x){
    const whole = Math.floor(x);
    if (whole > 1023)
    {
        return 0;
    }
    const part = (x - whole) * Math.LN2;
    let sum = 1;
    for (let term = TERMS; term > 0; term--)
    {
        sum = 1 - part / term * sum;
    }
    for (let half = 0; half < whole; half++)
    {
        sum *= 0.5;
    }
    return sum;
}

/**
 * @param {{ queue: import('./run-queue.js').RunQueue,
 *     choice: import('./turn-choice.js').TurnChoice, numbers: (thread: any) => Float64Array,
 *     columns: Record<'used' | 'sinceWait' | 'betweenWaits' | 'rate' | 'cpu' | 'crossed'
 *         | 'retired' | 'elsewhere' | 'had' | 'lastRan', number>, quantum: number,
 *     soloQuantum: number, turnMs: number, quantumMs: number }} how  the numbers of a thread's row
 *     and which are which; the rest as the scheduler's options say
 */
export function createSliceAccount({ queue, choice, numbers, columns, quantum, soloQuantum, turnMs,
    quantumMs })
{
    const { used, sinceWait, betweenWaits, rate, cpu, crossed, retired, elsewhere, had,
        lastRan } = columns;
    /** Fractions in and out: one handed over is a number made. */
    const of = new Float64Array(4);
    return {
        of,
        /** Whether the soonest deadline is far enough for a turn longer than others'. */
        isClear: ()=>of[CLEAR] > SOLO_CLEAR_MS,
        /**
         * A thread nobody else is ready beside has nobody to be fair to: its turn is longer, as
         * the turn itself was a quarter of the time of a workload whose quantum is 30 us. Among
         * ready threads a turn is a quantum, or as many instructions as `turnMs` takes at the
         * thread's rate when that is more: threads taking turns lost a fifth to turning. Not with
         * a deadline within a few such turns, nor with other executors' threads running whose
         * calls are answered only between turns.
         *
         * @param {any} thread @param {boolean} solo  nobody is ready beside it
         * @param {boolean} others  other executors' threads do not wait for its end
         * @returns {number} the instructions its slice is given
         */
        asked(thread, solo, others){
            // The thread's own rate, this executor's until it has one: threads of different code
            // given one rate's instructions had turns of different length.
            const its = numbers(thread)[rate];
            const perMs = its === 0 ? of[LAST_RATE] : its;
            const clear = of[CLEAR];
            let most = quantum;
            if (solo)
            {
                most = soloQuantum;
            }
            else if (turnMs > 0 && others && clear > turnMs * TURN_CLEAR)
            {
                most = Math.min(soloQuantum, Math.max(quantum, Math.floor(perMs * turnMs)));
            }
            // No turn past the soonest deadline, at that rate: the wait due then ends at the turn's
            // end, as a timer's interrupt ends a slice on Windows, not a quantum later. A game's
            // timer thread ticked 2 to 5 ms late one time in three, and its sound ran dry.
            if (clear === Infinity || perMs === 0)
            {
                return most;
            }
            return Math.min(most, Math.max(DEADLINE_SLICE,
                Math.floor(perMs * Math.max(0, clear))));
        },
        /** Its rate, of a slice that ran its length: `did` instructions of `asked` in `of[HELD]`.
         * @param {any} thread @param {number} did @param {number} asked */
        rated(thread, did, asked){
            const held = of[HELD];
            if (held > 0 && (did >= asked || turnMs > 0 && held >= turnMs))
            {
                const row = numbers(thread);
                row[rate] = row[rate] === 0 ? did / held : row[rate] * 0.75 + did / held * 0.25;
                of[LAST_RATE] = row[rate];
            }
        },
        /**
         * Its rate of calls, once it ran `instructions` more and called `calls` times in them:
         * before the slice is counted (`ended`).
         * @param {any} thread @param {number} instructions @param {number} calls
         */
        calledIn(thread, instructions, calls){
            const row = numbers(thread);
            const ran = instructions > 0 ? instructions : 1;
            const kept = halved(ran / CROSS_HALF);
            // The part of the window it had filled before, and has now.
            const filled = 1 - halved(row[retired] / CROSS_HALF);
            const known = filled * kept + 1 - kept;
            row[crossed] = (row[crossed] * filled * kept + calls * (1 - kept) / ran) / known;
        },
        /**
         * Its slice took `of[HELD]` ms and the last of any ended at `of[ENDED]`; one that `runs`
         * on and used its quantum gives way.
         * @param {any} thread @param {number} instructions @param {boolean} away  on another
         *     executor @param {boolean} runs
         */
        ended(thread, instructions, away, runs){
            const row = numbers(thread);
            const held = of[HELD];
            row[lastRan] = of[ENDED];
            row[retired] += instructions;
            if (away)
            {
                row[elsewhere] += instructions;
            }
            // The processor time Windows reports (GetThreadTimes, GetProcessTimes): a slice's own,
            // so the process's adds up past the wall clock where its threads run at once.
            row[cpu] += held;
            row[used] += held;
            row[had] += held;
            queue.hadMore(thread);
            thread.away = !queue.takesPart(thread);
            row[sinceWait] += held;
            // A turn given away is no wait: a thread spinning on Sleep(0) is no short visitor.
            if (queue.state(thread) === ThreadState.BLOCKED && !thread.gaveTurn)
            {
                row[betweenWaits] = row[betweenWaits] < 0 ? row[sinceWait]
                    : row[betweenWaits] * 0.75 + row[sinceWait] * 0.25;
                row[sinceWait] = 0;
            }
            if (runs && row[used] >= quantumMs)
            {
                choice.giveWay(thread);
            }
        },
    };
}
