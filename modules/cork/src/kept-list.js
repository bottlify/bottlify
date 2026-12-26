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
        this.cut(0);
    }

    /** All past the first `length` is let go of. @param {number} length */
    cut(length){
        for (let i = length; i < this.length; i++)
        {
            this.items[i] = /** @type {any} */ (undefined);
        }
        this.length = length;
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

    /** One to be filled, the asker's until one of its length is asked for again.
     * @param {number} length @returns {T[]} */
    sized(length){
        return this.lists[length] ??= new Array(length);
    }

    /** What a list holds, in one of its length: the asker's until one is asked for again.
     * @param {KeptList<T>} from @returns {T[]} */
    of(from){
        const { length, items } = from;
        const list = this.sized(length);
        for (let i = 0; i < length; i++)
        {
            list[i] = items[i];
        }
        return list;
    }
}
