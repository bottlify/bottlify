/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { runWords } from './placed-words.js';

/**
 * How a wait on the run's object ends, told once for both sides of a link: a
 * word of the run's memory, zero while the wait is queued, then the result,
 * written before the thread is told. A wait given up reads there whether it
 * had ended already.
 *
 * The run's side places the words: the places of a process that crashed are
 * given to others while its waits are still queued and the run yet to write.
 */

/** The words the run lends a link at a time. */
export const LENT_WORDS = 64;
/** Over a result, so that a result of zero is no queued wait's. */
const ENDED = 0x10000;

/** @typedef {{ memory: WebAssembly.Memory | SharedArrayBuffer }} Memory */

/** The run's side: ends a wait. @param {Memory} run @returns {(token: number, result: number) => void} */
export function waitEnder(run){
    const words = runWords(run);
    return (token, result)=>void Atomics.store(words(token), token, ENDED | result);
}

/**
 * The process's side: the words of its waits, those free chained through
 * the words themselves.
 *
 * @param {Memory} run
 * @param {() => number} lend  the index of the first of `LENT_WORDS` more
 */
export function waitWords(run, lend){
    const words = runWords(run);
    let free = 0;
    /** @param {number} token */
    const endWait = token=>{
        Atomics.store(words(token), token, free);
        free = token;
    };
    return {
        /** A word for a wait about to be asked for. */
        newWait(){
            if (free === 0)
            {
                const first = lend();
                for (let index = LENT_WORDS - 1; index >= 0; index--)
                {
                    endWait(first + index);
                }
            }
            const token = free;
            free = Atomics.exchange(words(token), token, 0);
            return token;
        },
        /** The word of a wait neither side has queued any more. */
        endWait,
        /** How a wait ended, null while it is queued. @param {number} token @returns {number | null} */
        resultOf(token){
            const word = Atomics.load(words(token), token);
            return word === 0 ? null : word & ~ENDED;
        },
    };
}
