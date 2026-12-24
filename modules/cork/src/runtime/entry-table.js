/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What belongs to each live entry, by its index (`entries.js`): kept by the entry's row, with
 * the index it was kept for, so one of an entry gone is no answer for the next of its row. A
 * Map from the index held each in some fifty bytes.
 */

import { ROW_OF } from './entries.js';

/** @template {object} T */
export function createEntryTable(){
    /** @type {(T | undefined)[]} */
    const kept = [];
    /** @type {number[]} */
    const keptFor = [];
    return Object.freeze({
        /** @param {number} index @returns {T | undefined} */
        get(index){
            const row = index & ROW_OF;
            return keptFor[row] === index ? kept[row] : undefined;
        },
        /**
         * Neither array is left with a gap, which would make it a dictionary.
         *
         * @param {number} index @param {T} value
         */
        set(index, value){
            const row = index & ROW_OF;
            while (kept.length < row)
            {
                kept.push(undefined);
                keptFor.push(-1);
            }
            kept[row] = value;
            keptFor[row] = index;
        },
        /** @param {number} index */
        delete(index){
            const row = index & ROW_OF;
            if (keptFor[row] === index)
            {
                kept[row] = undefined;
                keptFor[row] = -1;
            }
        },
    });
}
