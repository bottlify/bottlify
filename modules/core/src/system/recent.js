/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The last few answers by what they were asked of: one call of a program asks the volume
 * several things of one path and of the folder it is in, and each is worked out once.
 */

/**
 * @template K, V
 * @param {number} count  answers kept, the oldest given up for a new one
 */
export function createRecent(count){
    /** @type {(K | undefined)[]} */
    const keys = new Array(count).fill(undefined);
    /** @type {(V | undefined)[]} */
    const values = new Array(count).fill(undefined);
    let next = 0;
    return {
        /** @param {K} key @returns {V | undefined} */
        get(key){
            const at = keys.indexOf(key);
            return at < 0 ? undefined : values[at];
        },
        /** @param {K} key @param {V} value @returns {V} */
        keep(key, value){
            keys[next] = key;
            values[next] = value;
            next = (next + 1) % count;
            return value;
        },
        clear(){
            for (let at = 0; at < count; at++)
            {
                keys[at] = values[at] = undefined;
            }
        },
    };
}
