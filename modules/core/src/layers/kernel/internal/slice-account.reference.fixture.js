/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The reference of the slices in `sched-rust/lib.rs`, in JavaScript, as the product had it.
 *
 * How long a thread's slice is, and what it is counted as in the thread's row once it ended: its
 * rate, its calls into the host, what it has had, and how long it runs between its waits.
 */

import { ASKED, BEGAN, CLEAR, FROM, HELD, TO } from './scheduling.js';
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
const SOLO_CLEAR_MS = 16;

/** How many turns of `turnMs` a deadline must be beyond for a turn to take one. */
const TURN_CLEAR = 4;

/** In `of` past what the product names there: the rate of the last thread measured, for one not
 * measured yet. */
const LAST_RATE = 6;
const SECONDS = 10;
const LONG_MS = 5;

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
 * @param {{ queue: import('./run-queue.reference.fixture.js').RunQueue,
 *     choice: import('./turn-choice.reference.fixture.js').TurnChoice,
 *     numbers: (thread: any) => Float64Array,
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
    const of = new Float64Array(7);
    /** What slices came to, for the report. @type {any} */
    const all = { turns: 0, overruns: 0, worst: 0, worstAt: 0, worstFrom: 0, worstOn: -1,
        ms: [0, 0, 0, 0], instructions: [0, 0, 0, 0] };
    let [lastEnd, cpuMs, heaviest, heaviestFrom, latest] = [0, 0, 0, 0, -1];
    /** @type {{ id: number, ms: number, end: number, outside: number }[]} */
    const recent = [];
    /** Time by second, of each thread and between slices. @type {Map<any, Map<number, number>>} */
    const bySecond = new Map();
    const between = {};
    /** @param {any} whose @param {number} second @param {number} ms */
    const addTo = (whose, second, ms)=>{
        const its = bySecond.get(whose) ?? new Map();
        bySecond.set(whose, its.set(second, (its.get(second) ?? 0) + ms));
    };
    const inWindow = (/** @type {any} */ whose)=>{
        let sum = 0;
        for (let second = Math.max(0, latest - SECONDS + 1); second <= latest; second++)
        {
            sum += bySecond.get(whose)?.get(second) ?? 0;
        }
        return sum;
    };
    /** A slice among the machine's. @param {any} thread @param {number} instructions
     * @param {number} could */
    const sum = (thread, instructions, could)=>{
        const [held, began] = [of[HELD], of[BEGAN]];
        all.turns++;
        cpuMs += held;
        all.ms[could] += held;
        all.instructions[could] += instructions;
        recent.push({ id: thread.id, ms: held, end: began + held,
            outside: lastEnd === 0 || began < lastEnd ? 0 : began - lastEnd });
        recent.splice(0, recent.length - 256);
        const second = Math.floor(began / 1000);
        latest = Math.max(latest, second);
        addTo(thread, second, held);
        const since = Math.max(lastEnd, (second - SECONDS + 1) * 1000);
        addTo(between, second, lastEnd === 0 || began < since ? 0 : began - since);
        lastEnd = Math.max(lastEnd, began + held);
        if (instructions > heaviest)
        {
            [heaviest, heaviestFrom] = [instructions, of[FROM]];
        }
        if (instructions > of[ASKED])
        {
            all.overruns++;
            if (instructions > all.worst)
            {
                Object.assign(all, { worst: instructions, worstAt: of[TO], worstFrom: of[FROM],
                    worstOn: thread.id });
            }
        }
    };
    return {
        of,
        /** Whether the soonest deadline is far enough for a turn longer than others'. */
        isClear: ()=>of[CLEAR] > SOLO_CLEAR_MS,
        /**
         * A thread alone has nobody to be fair to, and a turn itself costs: its slice is longer.
         * Among ready ones it is a quantum, or `turnMs` at its rate where that is more and no
         * deadline is near nor another executor's call waiting for its end.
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
         * Its slice ended, told of in `of`; one that `runs` on and used its quantum gives way.
         * @param {any} thread @param {number} instructions @param {boolean} away  on another
         *     executor @param {boolean} runs @param {number} could
         */
        ended(thread, instructions, away, runs, could){
            sum(thread, instructions, could);
            const row = numbers(thread);
            const held = of[HELD];
            row[lastRan] = lastEnd;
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
            return held >= LONG_MS;
        },
        cpuMs: ()=>cpuMs,
        busyMs: (/** @type {any} */ thread)=>inWindow(thread),
        betweenMs: ()=>inWindow(between),
        sums: ()=>all,
        heaviestFrom(){
            const from = heaviestFrom;
            [heaviest, heaviestFrom] = [0, 0];
            return from;
        },
        /** @param {number} since
         * @param {(id: number, ms: number, outside: number) => void} visit */
        endedSince(since, visit){
            recent.filter(({ end })=>end > since)
                .forEach(({ id, ms, outside })=>visit(id, ms, outside));
        },
    };
}
