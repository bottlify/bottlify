/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a process in a worker of its own holds of the run's memory, as it tells the run's thread:
 * its spaces and the ranges they lie in, and its executors' threads. A process that ends gives
 * all of it back itself; of one that was killed nobody else knows it, and its RAM and its slots
 * of the page file stayed taken until the run's end.
 *
 * @param {import('@bottlify/cellar').MemoryHandle} run
 * @param {import('@bottlify/cellar').PageFile | null} pageFile
 * @param {(detail: string) => void} lost
 */
export function outlivedBy(run, pageFile, lost){
    /** By the number of its space: a place is given again, its number is not. */
    const spaces = /** @type {Map<number, { page: number, pages: number }>} */ (new Map());
    /** @type {number[]} */
    const threads = [];
    return {
        /**
         * A space it made: where its head lies, and its own range.
         *
         * @param {number} at @param {number} page @param {number} pages
         */
        space(at, page, pages){
            const space = run.spaceOf(at);
            space >= 0 && spaces.set(space, { page, pages });
        },
        /** An executor's thread. @param {number} id */
        thread(id){
            threads.push(id);
        },
        /** Said once its worker has ended: what it left is the run's again. */
        async end(){
            for (const [space, { page, pages }] of spaces)
            {
                try
                {
                    if (!await run.endSpace(space, { threads, pageFile }))
                    {
                        // It ended it itself, and gave its range back.
                        continue;
                    }
                }
                catch (e){
                    lost(`killed, and its memory stays taken: ${/** @type {Error} */ (e).message}`);
                    continue;
                }
                for (let one = page; one < page + pages; one++)
                {
                    run.pages.taken(one) && run.pages.give(one);
                }
            }
            spaces.clear();
        },
    };
}
