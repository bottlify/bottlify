/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The run loop's rounds in which the program retired nothing, by what sent the loop round. One
 * is how a machine waits; thousands on end, none of them slept, are a thread spent on nothing:
 * a load of Doom 3 stood 19 s longer over them, one run in nine. The longest such row says what
 * it was made of, so that a run it happens in tells why.
 */

/** What sends the loop round with nothing run. */
export const ROUND = Object.freeze({
    /** No wait: a thread was said to be ready, or the machine had nothing to wait on yet. */
    STRAIGHT: 0,
    /** The soonest deadline was past already, and whose it was did not become ready. */
    DUE: 1,
    /** The run's bell had moved before the sleep began, or a message was handled in place. */
    RUNG: 2,
    /** Woken by the bell, with no promise waited for. */
    WOKEN: 3,
    /** Woken with a fetch, a call on the host or another executor's bell waited for. */
    FETCH: 4,
    CALL: 5,
    OTHERS: 6,
    /** A trip to the event loop in a wait's place. */
    TRIP: 7,
    /** A thread had the turn and gave it back having run nothing. */
    GAVE: 8,
    /** Slept its time out. */
    SLEPT: 9,
});
const NAMES = Object.freeze(Object.keys(ROUND).map(name=>name.toLowerCase()));
const REASONS = NAMES.length;

/** A round that took longer than this waited: it ends a row, ms. */
const WAITED_MS = 1;

/**
 * What a wait's end says of it.
 *
 * @param {unknown} end  as `RunPacing.wait` answers: Cellar's, or nothing from another wait
 * @param {number | null} deadlineMs  what it was asked to wait at most
 * @param {number} wake  the promise it was handed, by its reason; `WOKEN` with none
 */
export function reasonOf(end, deadlineMs, wake){
    if (deadlineMs !== null && deadlineMs <= 0)
    {
        return ROUND.DUE;
    }
    return end === 'moved' || end === 'handled' ? ROUND.RUNG
        : end === 'woke' ? wake : end === 'timed-out' ? ROUND.SLEPT : ROUND.TRIP;
}

/** @param {{ now?: () => number }} [options]  milliseconds, the machine's where none are given */
export function idleRounds({ now = ()=>performance.now() } = {}){
    // Numbers in one place: rounds by reason, those of the row under way, and of the longest.
    const all = new Uint32Array(REASONS * 3);
    const row = REASONS;
    const longest = REASONS * 2;
    /** When the row began and when its last round ended; the longest's milliseconds. */
    const times = new Float64Array(3);
    let length = 0;
    let most = 0;
    let reason = /** @type {number} */ (ROUND.STRAIGHT);

    const begin = ()=>{
        all.fill(0, row, row + REASONS);
        length = 0;
    };
    return {
        /** A wait of this round has ended. @param {number} why  `reasonOf` */
        waited(why){
            reason = why;
        },

        /**
         * The turn after it is over.
         *
         * @param {boolean} empty  whether the program retired nothing in it, here or elsewhere
         * @param {boolean} ran  whether a thread had it
         */
        turned(empty, ran){
            const why = ran ? ROUND.GAVE : reason;
            reason = ROUND.STRAIGHT;
            if (!empty)
            {
                if (length > 0)
                {
                    begin();
                }
                return;
            }
            all[why]++;
            const at = now();
            if (length === 0 || at - times[1] >= WAITED_MS)
            {
                begin();
                times[0] = at;
            }
            times[1] = at;
            length++;
            all[row + why]++;
            if (length > most)
            {
                most = length;
                times[2] = at - times[0];
                all.copyWithin(longest, row, row + REASONS);
            }
        },

        /**
         * Every round by its reason, and of the longest row that never waited its rounds, its
         * milliseconds and its reasons (`row due`). Numbers alone, one deep: what prints a
         * layer's figures leaves out what lies deeper.
         *
         * @returns {Record<string, number>}
         */
        report(){
            /** @param {number} from @param {string} before */
            const named = (from, before)=>NAMES.map((name, at)=>[`${before}${name}`,
                all[from + at]]).filter(([, count])=>count !== 0);
            return Object.fromEntries([...named(0, ''), ['row', most],
                ['row ms', Math.round(times[2])], ...named(longest, 'row ')]);
        },
    };
}
