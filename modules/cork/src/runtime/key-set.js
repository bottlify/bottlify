/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A set of keys (`keyOf`) for one batch at a time, used again by the next: a `Set` boxes each key,
 * as one is past a small integer, and grows from nothing every batch.
 */

/** The least room, a power of two. */
const ROOM = 256;

/** Where a key is in a table of keys plus one, 0 for none, or would go.
 * @param {Float64Array} table  a power of two long, not full @param {number} key */
export function placeIn(table, key){
    const mask = table.length - 1;
    let at = Math.imul(key % 4294967296 ^ key / 4294967296, 0x9e3779b1) >>> 7 & mask;
    while (table[at] !== 0 && table[at] !== key + 1)
    {
        at = at + 1 & mask;
    }
    return at;
}

export class KeySet {
    /** Each key plus one by its hash, the place after it where that is taken; 0 for none. */
    table = new Float64Array(ROOM);
    size = 0;

    clear(){
        if (this.size > 0)
        {
            this.table.fill(0);
            this.size = 0;
        }
    }

    /** @param {number} key */
    has(key){
        return this.table[placeIn(this.table, key)] !== 0;
    }

    /** @param {number} key @returns {boolean}  whether it was not there */
    add(key){
        const at = placeIn(this.table, key);
        if (this.table[at] !== 0)
        {
            return false;
        }
        this.table[at] = key + 1;
        if (++this.size * 2 > this.table.length)
        {
            const before = this.table;
            this.table = new Float64Array(before.length * 2);
            for (let k = 0; k < before.length; k++)
            {
                if (before[k] !== 0)
                {
                    this.table[placeIn(this.table, before[k] - 1)] = before[k];
                }
            }
        }
        return true;
    }
}
