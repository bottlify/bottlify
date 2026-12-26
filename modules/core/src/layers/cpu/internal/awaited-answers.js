/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Which calls the executors waited for the process to answer: by the call's trap number, how many
 * times, how long in all and at the most, and how many of them long. The histogram beside it
 * (`answerWaits`) says how long the waits were and not whose. One table a process, in the run's
 * memory, written by every executor, outliving each and read with none asked. A build without
 * diagnostics has none.
 */

import { openWords } from '@bottlify/cellar';

/** From how long on a wait is counted as a long one. */
export const LONG_ANSWER_US = 5000;
/** What an executor waits for that is no trap, by the numbers traps do not have. */
export const Asked = Object.freeze({ HELD: -1, FAULT: -2, OTHERS: -3 });
/** Rows, the last of them for calls that found none left. */
const ROWS = 512;
/** A row's words: the number and four, zero while it is free; the count; the microseconds in
 * all, good for 71 minutes of waiting, and at the most; how many were long. */
const [KEY, COUNT, SUM, MOST, LONG, ROW] = [0, 1, 2, 3, 4, 5];
export const AWAITED_WORDS = ROWS * ROW;

/** @param {import('../../../system/placed-words.js').PlacedWords} placed */
export function awaitedAnswers(placed){
    const { view } = openWords(placed);
    /** The first word of a call's row, made its own. @param {number} asked */
    const rowOf = asked=>{
        const key = asked + 4;
        for (let tried = 0; tried < ROWS - 1; tried++)
        {
            // From its own row on: it is there at once but where another call has it.
            const at = (key + tried) % (ROWS - 1) * ROW;
            const had = Atomics.compareExchange(view, at + KEY, 0, key);
            if (had === 0 || had === key)
            {
                return at;
            }
        }
        Atomics.store(view, (ROWS - 1) * ROW + KEY, Asked.OTHERS + 4);
        return (ROWS - 1) * ROW;
    };
    return {
        placed,
        /** A wait over. @param {number} asked  a trap, or of `Asked`
         * @param {number} us */
        note(asked, us){
            const at = rowOf(asked);
            Atomics.add(view, at + COUNT, 1);
            Atomics.add(view, at + SUM, us);
            us >= LONG_ANSWER_US && Atomics.add(view, at + LONG, 1);
            let most = Atomics.load(view, at + MOST);
            while (us > most)
            {
                const had = Atomics.compareExchange(view, at + MOST, most, us);
                most = had === most ? us : had;
            }
        },
        /** The rows there are, the longest in all first; `asked` as noted. */
        rows(){
            const rows = [];
            for (let at = 0; at < AWAITED_WORDS; at += ROW)
            {
                const key = Atomics.load(view, at + KEY);
                const count = Atomics.load(view, at + COUNT);
                if (key !== 0 && count > 0)
                {
                    rows.push({ asked: key - 4, count,
                        ms: (Atomics.load(view, at + SUM) >>> 0) / 1000,
                        worstMs: Atomics.load(view, at + MOST) / 1000,
                        long: Atomics.load(view, at + LONG) });
                }
            }
            return rows.sort((a, b)=>b.ms - a.ms);
        },
    };
}
