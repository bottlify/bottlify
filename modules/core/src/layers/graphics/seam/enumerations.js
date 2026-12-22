/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** DDENUMRET_CANCEL and DDENUMRET_OK, which D3DENUMRET's two are as well. */
const CANCEL = 0;
const OK = 1;

/**
 * The enumerations of a library: each names a list to the program, one callback an item, with
 * memory of its own to show it in. A callback may enumerate as well, and what it was shown is
 * still there after.
 *
 * @param {{ callGuest?: (call: { entry: number, args: number[], thread?: any }) => Promise<number>,
 *     currentThread?: () => any, scratch?: { allocate: (bytes: number) => number } }} deps
 */
export function createEnumerations({ callGuest, currentThread, scratch }){
    /** Blocks given back, by their size: as many as enumerations were within one another.
     * @type {Map<number, number[]>} */
    const free = new Map();
    return {
        /**
         * Calls the program back for each of `items` with the arguments `show` answers, having
         * written the item at the address it is given, until the callback says it is enough.
         * Without a way to call the program, nothing is named.
         *
         * @template T
         * @param {number} callback @param {number} bytes  the most an item is shown in
         * @param {Iterable<T>} items @param {(item: T, at: number) => number[]} show
         * @param {{ onlyOk?: boolean }} [how]  `onlyOk`: any answer but OK ends it
         * @returns {number | Promise<number>}  S_OK
         */
        run(callback, bytes, items, show, { onlyOk = false } = {}){
            const at = callGuest ? free.get(bytes)?.pop() ?? scratch?.allocate(bytes) ?? 0 : 0;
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
                    const answer = await callGuest({ entry: callback, args: show(item, at),
                        thread }) >>> 0;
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
