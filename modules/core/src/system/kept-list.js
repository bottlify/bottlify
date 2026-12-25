/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A list with its own count, for one that empties and fills again at every turn: V8 lets an
 * array's store go as the last element is popped, and the next push made a new one, 150 bytes.
 *
 * @template T
 */
export class KeptList {
    constructor(){
        /** The elements, the first `count` of them. @type {T[]} */
        this.items = [];
        this.count = 0;
    }

    /** @param {T} item */
    push(item){
        this.items[this.count++] = item;
    }

    /** The last one, taken off; undefined where there is none. @returns {T | undefined} */
    pop(){
        if (this.count === 0)
        {
            return undefined;
        }
        const item = this.items[--this.count];
        // Held no longer: what it was may be let go of.
        this.items[this.count] = /** @type {any} */ (null);
        return item;
    }

    /** The first one, taken off, those past it closing up. @returns {T | undefined} */
    shift(){
        const item = this.at(0);
        this.drop(0, Math.min(1, this.count));
        return item;
    }

    /**
     * One by its place, or below zero from the end.
     *
     * @param {number} at @returns {T}  undefined past the ends, as an array's by its number
     */
    at(at){
        const from = at < 0 ? at + this.count : at;
        return from >= 0 && from < this.count ? this.items[from]
            : /** @type {T} */ (/** @type {unknown} */ (undefined));
    }

    /** Takes `count` out from `from` on, those past them closing up. @param {number} from @param {number} count */
    drop(from, count){
        for (let at = from; at < this.count; at++)
        {
            this.items[at] = at + count < this.count ? this.items[at + count]
                : /** @type {any} */ (null);
        }
        this.count -= count;
    }

    /** Puts `item` at `at`, those from there on one further. @param {number} at @param {T} item */
    insert(at, item){
        for (let to = this.count++; to > at; to--)
        {
            this.items[to] = this.items[to - 1];
        }
        this.items[at] = item;
    }

    /** @param {T} item */
    has(item){
        for (let at = 0; at < this.count; at++)
        {
            if (this.items[at] === item)
            {
                return true;
            }
        }
        return false;
    }

    /** Takes `item` out, those past it closing up. @param {T} item @returns {boolean} whether
     *     it was in */
    remove(item){
        let at = 0;
        while (at < this.count && this.items[at] !== item)
        {
            at++;
        }
        if (at === this.count)
        {
            return false;
        }
        for (; at < this.count - 1; at++)
        {
            this.items[at] = this.items[at + 1];
        }
        this.pop();
        return true;
    }

    /** All of them as an array, for a report. @returns {T[]} */
    list(){
        return this.items.slice(0, this.count);
    }

    clear(){
        this.items.length = 0;
        this.count = 0;
    }
}
