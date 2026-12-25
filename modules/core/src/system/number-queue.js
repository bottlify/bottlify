/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The numbers a queue has room for at first; doubled as it fills. */
const FIRST = 32;

/**
 * Numbers in the order they came, any of them taken out: a Set whose table is not made anew
 * as numbers come and go, which in some engines is garbage at every few of them. A table of
 * places, open-addressed and at most half full, over records in a list.
 */
export class NumberQueue {
    constructor(){
        this.size = 0;
        this.#room(FIRST);
    }

    #values = new Float64Array(0);
    #before = new Int32Array(0);
    /** The record after each; of a free one, the free one after it. */
    #after = new Int32Array(0);
    /** The record at each place, 1 the first; 0 for none. */
    #table = new Int32Array(0);
    #first = -1;
    #last = -1;
    #free = -1;

    /** Records for `count` numbers, those held kept. @param {number} count */
    #room(count){
        const from = this.#values.length;
        const grown = (/** @type {any} */ old, /** @type {any} */ kind)=>{
            const wide = new kind(count);
            wide.set(old);
            return wide;
        };
        this.#values = grown(this.#values, Float64Array);
        this.#before = grown(this.#before, Int32Array);
        this.#after = grown(this.#after, Int32Array);
        for (let at = count - 1; at >= from; at--)
        {
            this.#after[at] = this.#free;
            this.#free = at;
        }
        this.#table = new Int32Array(count * 2);
        for (let at = this.#first; at >= 0; at = this.#after[at])
        {
            this.#table[this.#placeOf(this.#values[at])] = at + 1;
        }
    }

    /** @param {number} value */
    #homeOf(value){
        // Past 32 bits too: the high part taken in.
        const mixed = Math.imul(value ^ Math.floor(value / 2 ** 32), 0x9e3779b1);
        return (mixed ^ mixed >>> 15) & this.#table.length - 1;
    }

    /** Where a number is in the table, or the free place it would take. @param {number} value */
    #placeOf(value){
        const mask = this.#table.length - 1;
        let place = this.#homeOf(value);
        while (this.#table[place] !== 0 && this.#values[this.#table[place] - 1] !== value)
        {
            place = place + 1 & mask;
        }
        return place;
    }

    /** At the end, but where it is there already. @param {number} value */
    add(value){
        if (this.#free < 0)
        {
            this.#room(this.#values.length * 2);
        }
        const place = this.#placeOf(value);
        if (this.#table[place] !== 0)
        {
            return;
        }
        const at = this.#free;
        this.#free = this.#after[at];
        this.#table[place] = at + 1;
        this.#values[at] = value;
        this.#before[at] = this.#last;
        this.#after[at] = -1;
        if (this.#last < 0)
        {
            this.#first = at;
        }
        else
        {
            this.#after[this.#last] = at;
        }
        this.#last = at;
        this.size++;
    }

    /** @param {number} value @returns {boolean} whether it was there */
    delete(value){
        let hole = this.#placeOf(value);
        const at = this.#table[hole] - 1;
        if (at < 0)
        {
            return false;
        }
        const before = this.#before[at];
        const after = this.#after[at];
        if (before < 0)
        {
            this.#first = after;
        }
        else
        {
            this.#after[before] = after;
        }
        if (after < 0)
        {
            this.#last = before;
        }
        else
        {
            this.#before[after] = before;
        }
        this.#after[at] = this.#free;
        this.#free = at;
        this.size--;
        // Those after it that a search from their home would stop short of are moved up.
        const mask = this.#table.length - 1;
        for (let place = hole + 1 & mask; this.#table[place] !== 0; place = place + 1 & mask)
        {
            const home = this.#homeOf(this.#values[this.#table[place] - 1]);
            if ((place - home & mask) >= (place - hole & mask))
            {
                this.#table[hole] = this.#table[place];
                hole = place;
            }
        }
        this.#table[hole] = 0;
        return true;
    }

    /** The one that came first, taken out. @returns {number} NaN with none */
    shift(){
        if (this.#first < 0)
        {
            return NaN;
        }
        const value = this.#values[this.#first];
        this.delete(value);
        return value;
    }
}
