/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** How long after a fetch failed the next is not made: a save of many files is one wait. */
const REFUSED_MS = 5000;
/** The longest the fetches of a process that ended are waited for, all of them together. */
const ENDED_MS = 20000;

/**
 * `fetch` for the reads of a save. For `REFUSED_MS` after it failed it fails at once with
 * the same reason: each failure has taken all of a bundle's retries, some 8 s with no
 * connection. Once `end` is called, one still out `ENDED_MS` later has failed: a request
 * may hang for ever, and the end of the run waits for the save.
 *
 * @param {(blocks: any[]) => Promise<void>} fetch
 */
export function fetchToSave(fetch){
    /** @type {{ until: number, reason: any } | null} */
    let refused = null;
    let endBy = Infinity;
    /** What sets the limit of each fetch under way. @type {Set<() => void>} */
    const under = new Set();
    /** @param {Promise<void>} fetching @returns {Promise<void>} */
    const limited = fetching=>new Promise((resolve, reject)=>{
        /** @type {ReturnType<typeof setTimeout> | undefined} */
        let timer;
        const limit = ()=>{
            timer = setTimeout(()=>reject(new Error('the run ended, and its bundle did not'
                + ` answer in ${ENDED_MS / 1000} s`)), Math.max(0, endBy - performance.now()));
        };
        if (endBy !== Infinity)
        {
            limit();
        }
        under.add(limit);
        fetching.then(resolve, reject).finally(()=>{
            clearTimeout(timer);
            under.delete(limit);
        });
    });
    return {
        /** @param {any[]} blocks */
        async fetch(blocks){
            if (refused && performance.now() < refused.until)
            {
                throw refused.reason;
            }
            try
            {
                await limited(fetch(blocks));
                refused = null;
            }
            catch (e){
                refused = { until: performance.now() + REFUSED_MS, reason: e };
                throw e;
            }
        },
        end(){
            endBy = performance.now() + ENDED_MS;
            under.forEach(limit=>limit());
        },
    };
}
