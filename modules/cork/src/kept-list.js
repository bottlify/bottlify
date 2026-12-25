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
 * Empties a list's places, its length kept. Not `fill(undefined)`: V8 of Chrome 159 answers that
 * by a new array of the whole length, 500 bytes for forty places (node 24's does not).
 * @param {any[]} list
 */
export function emptyPlaces(list){
    for (let i = 0; i < list.length; i++)
    {
        list[i] = undefined;
    }
}

/**
 * Lists of a length known before they are filled, one kept for each length asked for: a list
 * made longer and shorter by its `length` would give its room up and take it again.
 * @template T
 */
export class ListsByLength {
    /** @type {(T[] | undefined)[]} */
    lists = [];
    /** Those lent, and how many. @type {T[][]} */
    lent = [];
    count = 0;

    /** What it holds is the last one's until it is written. @param {number} length
     * @returns {T[]}  of this length, the asker's until `clear`; one at a time of a length */
    of(length){
        const list = this.lists[length] ??= new Array(length);
        this.lent[this.count++] = list;
        return list;
    }

    /** What they held is let go of. */
    clear(){
        while (this.count > 0)
        {
            emptyPlaces(this.lent[--this.count]);
        }
    }
}
