/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** What a callback answers: DDENUMRET_, D3DENUMRET_ and DIENUM_ name the same two. */
const CANCEL = 0;
const OK = 1;

/**
 * The enumerations of a library: each names a list to the program, one callback an item, with
 * memory of its own to show it in. A callback may enumerate as well, and what it was shown is
 * still there after.
 *
 * @param {Object} deps
 * @param {(entry: number, args: number[], thread?: any) => Promise<number>} [deps.callGuest]
 * @param {() => any} [deps.currentThread]
 * @param {(bytes: number) => number} [deps.allocate]  Room the program can read, kept for good.
 */
export function createEnumerations({ callGuest, currentThread, allocate }){
    /**
     * Blocks given back, by their size: as many as enumerations were within one another.
     *
     * @type {Map<number, number[]>}
     */
    const free = new Map();
    return {
        /**
         * Calls the program back for each of `items`, written by `show`, which answers the
         * arguments, until the callback says it is enough. Nothing without a way to call it.
         *
         * @template T
         * @param {number} callback @param {number} bytes  the most an item is shown in
         * @param {Iterable<T>} items @param {(item: T, at: number) => number[]} show
         * @param {{ onlyOk?: boolean }} [how]  `onlyOk`: any answer but OK ends it
         * @returns {number | Promise<number>}  S_OK
         */
        run(callback, bytes, items, show, { onlyOk = false } = {}){
            const at = callGuest ? free.get(bytes)?.pop() ?? allocate?.(bytes) ?? 0 : 0;
            if (!callGuest || at === 0)
            {
                return 0;
            }
            // Whose call this is, before anything is awaited: only the first callback runs on
            // the thread standing here.
            const thread = currentThread?.();
            return (async()=>{
                for (const item of items)
                {
                    const answer = await callGuest(callback, show(item, at), thread) >>> 0;
                    if (answer === CANCEL || (onlyOk && answer !== OK))
                    {
                        break;
                    }
                }
                const spare = free.get(bytes);
                if (spare)
                {
                    spare.push(at);
                }
                else
                {
                    free.set(bytes, [at]);
                }
                return 0;
            })();
        },
    };
}
