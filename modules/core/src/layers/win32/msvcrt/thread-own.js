/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the runtime keeps for each thread apart, as Microsoft's does in the record it makes a
 * thread: errno and _doserrno, where strtok and its kin left off, and the buffers that functions
 * such as localtime, _ecvt and strerror answer in. Two threads that each cut a string or read a
 * date would otherwise have each other's.
 */

/** @typedef {<T extends object>(make: () => T) => () => T} ThreadOwned  a thing of each thread's,
 *     made the first time it asks; the caller's own */

/**
 * @param {(() => any) | undefined} currentThread  the thread whose call is answered; without one
 *     there is a single thing
 * @returns {ThreadOwned}
 */
export const threadOwned = currentThread=>make=>{
    /** @type {WeakMap<object, any>} */
    const owned = new WeakMap();
    /** @type {any} */
    let alone = null;
    return ()=>{
        const thread = currentThread?.();
        if (thread === null || typeof thread !== 'object')
        {
            return alone ??= make();
        }
        let own = owned.get(thread);
        if (own === undefined)
        {
            own = make();
            owned.set(thread, own);
        }
        return own;
    };
};

/** One for all, where a runtime's part is made by itself. @type {ThreadOwned} */
export const ownedByAll = threadOwned(undefined);
