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
import { RowList } from './row-list.js';

/** @template {object} T */
export function createEntryTable(){
    const kept = new RowList(/** @type {T | undefined} */ (undefined));
    const keptFor = new RowList(-1);
    return Object.freeze({
        /** @param {number} index @returns {T | undefined} */
        get(index){
            const row = index & ROW_OF;
            return keptFor.get(row) === index ? kept.get(row) : undefined;
        },
        /** @param {number} index @param {T} value */
        set(index, value){
            const row = index & ROW_OF;
            kept.set(row, value);
            keptFor.set(row, index);
        },
        /** @param {number} index */
        delete(index){
            const row = index & ROW_OF;
            if (keptFor.get(row) === index)
            {
                kept.set(row, undefined);
                keptFor.set(row, -1);
            }
        },
    });
}
