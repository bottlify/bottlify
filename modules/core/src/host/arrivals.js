/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What comes to this thread from the run's others, met without a trip to its event loop where it
 * need not be one: what lies in shared memory is read at every turn (`hear`), and a message posted
 * is told of by a count its sender raises (`posted`). What the browser answers tells nobody: a
 * thread of the program that waits for it is looked for every millisecond (`PENDING_YIELD_MS`), a
 * row of such answers, each asking for the next, is told of as it begins (`during`), and the rest
 * waits for the trip made by the clock.
 */
export function createArrivals(){
    /** @type {(() => unknown)[]} */
    const readers = [];
    /** @type {{ count: () => number, seen: number }[]} */
    const counts = [];
    let rows = 0;
    return {
        /** Has `read` called at every turn: what it reads is there then. @param {() => unknown} read */
        reads(read){
            readers.push(read);
            return ()=>{
                const at = readers.indexOf(read);
                if (at >= 0)
                {
                    readers.splice(at, 1);
                }
            };
        },
        /** Takes `count` for that of the messages a sender posted. @param {() => number} count */
        posts(count){
            counts.push({ count, seen: count() });
        },
        hear(){
            // One may end, and another begin, in what is read.
            for (let at = readers.length - 1; at >= 0; at--)
            {
                readers[at]?.();
            }
        },
        /**
         * Has the trips made as often as they were while `row` is not settled: it is the browser's
         * answers, one after another, that no thread of the program waits for.
         * @template T @param {Promise<T>} row @returns {Promise<T>}
         */
        during(row){
            rows++;
            // cold: once a row.
            return row.finally(()=>{
                rows--;
            });
        },
        /** Whether such a row is under way. */
        inRow: ()=>rows > 0,
        /** Whether a message was posted since the last trip. */
        posted(){
            for (let at = 0; at < counts.length; at++)
            {
                if (counts[at].count() !== counts[at].seen)
                {
                    return true;
                }
            }
            return false;
        },
        /** A trip begins: it brings all that was posted so far, and what is posted meanwhile asks
         * for another. */
        taken(){
            for (let at = 0; at < counts.length; at++)
            {
                counts[at].seen = counts[at].count();
            }
        },
    };
}
