/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A list filled for one region after another: emptied, it keeps its room, where an array whose
 * `length` is set to 0 gives it up and grows from nothing again.
 * @template T
 */
export class KeptList {
    /** What it holds is the first `length` of these; past them it holds nothing.
     * @type {T[]} */
    items = [];
    length = 0;

    /** @param {T} item @returns {number}  where it is */
    push(item){
        this.items[this.length] = item;
        return this.length++;
    }

    /** What it held is let go of. */
    clear(){
        this.items.fill(/** @type {any} */ (undefined), 0, this.length);
        this.length = 0;
    }
}

/**
 * Lists of a length known before they are filled, kept by it for the next asked for: a list made
 * longer and shorter by its `length` would give its room up and take it again.
 * @template T
 */
export class ListsByLength {
    /** By length, those made and how many are lent. @type {({ lists: T[][], lent: number }
     * | undefined)[]} */
    of = [];
    /** The lengths some of which are lent. @type {KeptList<number>} */
    lengths = new KeptList();

    /** A list of a length, the asker's until `clear`; what it holds is the last one's.
     * @param {number} length @returns {T[]} */
    take(length){
        const kept = this.of[length] ??= { lists: [], lent: 0 };
        if (kept.lent === 0)
        {
            this.lengths.push(length);
        }
        return kept.lists[kept.lent++] ??= new Array(length);
    }

    /** All are given back, and what they held is let go of. */
    clear(){
        for (let i = 0; i < this.lengths.length; i++)
        {
            const kept = /** @type {{ lists: T[][], lent: number }} */ (
                this.of[this.lengths.items[i]]);
            while (kept.lent > 0)
            {
                kept.lists[--kept.lent].fill(/** @type {any} */ (undefined));
            }
        }
        this.lengths.length = 0;
    }
}

/** Records written again from one use to the next, made as they are first needed.
 * @template T */
export class Records {
    /** @type {T[]} */
    made = [];
    count = 0;

    /** @param {() => T} make */
    constructor(make){
        this.make = make;
    }

    next(){
        const at = this.count++;
        return this.made[at] ??= this.make();
    }
}
