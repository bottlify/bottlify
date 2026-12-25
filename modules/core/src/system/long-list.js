/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

const PLACES = 256;

/**
 * Thousands of values by number, put one after another: in rows made as they are reached, where
 * an array makes itself anew, half as long again, each time it is full. For what is read
 * seldom, a read being two.
 *
 * @template T
 */
export class LongList {
    constructor(){
        /** @type {((T | undefined)[] | undefined)[]} */
        this.rows = [];
        this.length = 0;
    }

    /** @param {number} at @returns {T | undefined} */
    get(at){
        return this.rows[at / PLACES | 0]?.[at % PLACES];
    }

    /** @param {number} at @param {T | undefined} value */
    put(at, value){
        const row = this.rows[at / PLACES | 0] ??= new Array(PLACES).fill(undefined);
        row[at % PLACES] = value;
        this.length = Math.max(this.length, at + 1);
    }

    /** The number of the first `value`, -1 for none. @param {T} value */
    indexOf(value){
        for (let row = 0; row < this.rows.length; row++)
        {
            const at = this.rows[row]?.indexOf(value) ?? -1;
            if (at >= 0)
            {
                return row * PLACES + at;
            }
        }
        return -1;
    }
}
