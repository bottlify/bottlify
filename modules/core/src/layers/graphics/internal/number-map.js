/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A Map of a few numbers, found by a walk: each key and then its value in one list, which keeps
 * its room as keys come and go. An object that lives by the thousand and has a handful of each -
 * a texture's levels, those written, its parameters - had a Map's table for each of them, kept
 * emptied or not and made anew in between; `SmallMap` (system/small.js), whose list is as long
 * as what it holds, makes that anew at every key. For keys by the dozen, not by the hundred.
 *
 * @template V
 */
export class NumberMap
{
    /** @param {Iterable<readonly [number, V]>} [entries] */
    constructor(entries){
        /** The pairs in the order their keys came, then room left by those gone. @type {any[]} */
        this.pairs = [];
        this.size = 0;
        if (entries)
        {
            for (const [key, value] of entries)
            {
                NumberMap.prototype.set.call(this, key, value);
            }
        }
    }

    /** Where a key's pair is in the list, -1 for none. @param {number} key @returns {number} */
    indexOf(key){
        const end = this.size * 2;
        for (let at = 0; at < end; at += 2)
        {
            if (this.pairs[at] === key)
            {
                return at;
            }
        }
        return -1;
    }

    /** @param {number} key */
    has(key){
        return this.indexOf(key) >= 0;
    }

    /** @param {number} key @returns {V | undefined} */
    get(key){
        const at = this.indexOf(key);
        return at < 0 ? undefined : this.pairs[at + 1];
    }

    /** @param {number} key @param {V} value @returns {this} */
    set(key, value){
        const known = this.indexOf(key);
        const at = known < 0 ? this.size++ * 2 : known;
        this.pairs[at] = key;
        this.pairs[at + 1] = value;
        return this;
    }

    /** @param {number} key @returns {boolean} */
    delete(key){
        const at = this.indexOf(key);
        if (at < 0)
        {
            return false;
        }
        this.size--;
        const end = this.size * 2;
        for (let k = at; k < end; k++)
        {
            this.pairs[k] = this.pairs[k + 2];
        }
        this.pairs[end + 1] = undefined;
        return true;
    }

    clear(){
        for (let k = 0; k < this.size; k++)
        {
            this.pairs[k * 2 + 1] = undefined;
        }
        this.size = 0;
    }

    /**
     * In the order the keys came; `each` may delete the key it is told of, as of a Map.
     *
     * @param {(value: V, key: number) => void} each @param {any} [self]
     */
    forEach(each, self){
        for (let at = 0; at < this.size * 2;)
        {
            const key = this.pairs[at];
            each.call(self, this.pairs[at + 1], key);
            at += at < this.size * 2 && this.pairs[at] === key ? 2 : 0;
        }
    }

    /** @returns {[number, V][]}  made at each asking, as the two after it */
    entries(){
        return Array.from({ length: this.size }, (_, k)=>[this.pairs[k * 2],
            this.pairs[k * 2 + 1]]);
    }

    /** @returns {number[]} */
    keys(){
        return this.entries().map(([key])=>key);
    }

    /** @returns {V[]} */
    values(){
        return this.entries().map(([, value])=>value);
    }

    /** @returns {Iterator<[number, V]>} */
    [Symbol.iterator](){
        return this.entries()[Symbol.iterator]();
    }
}
