/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A map of states that keeps a hash of its whole contents as it changes.
 *
 * The renderer names a device's state by its render and stage states, some
 * hundreds of pairs, whenever any of them changes -- between most draws of a
 * program that toggles a state per model. Laid out and hashed in full, that
 * naming was the largest share of a draw's preparation. Kept here instead, the
 * hash moves by one pair's worth on each `set`, and the renderer reads it.
 *
 * The hash is a sum of each pair's mix, so it does not depend on the order
 * pairs were set in, and two sums of independent mixes make it 64 bits: two
 * different states share it with a chance far below anything a session sees.
 *
 * Kept from the first time it is read: a device that records what another draws names no state,
 * and hashed every one the program set for nobody.
 */

/**
 * Adds a pair's two mixes to a hash's halves, or takes them away. The mixes are written out and
 * not answered by a function each: a number of 32 bits handed back is an object made.
 *
 * @param {Int32Array} hash @param {number} key @param {number} value
 * @param {1 | -1} sign
 */
const mix = (hash, key, value, sign)=>{
    let low = Math.imul(key ^ 0x9e3779b9, 0x85ebca6b) ^ (value | 0);
    let high = Math.imul(value | 0, 0xcc9e2d51) ^ Math.imul((key + 0x7f4a7c15) | 0, 0x1b873593);
    low = Math.imul(low ^ low >>> 16, 0x85ebca6b);
    low = Math.imul(low ^ low >>> 13, 0xc2b2ae35);
    high = Math.imul(high ^ high >>> 16, 0x85ebca6b);
    high = Math.imul(high ^ high >>> 13, 0xc2b2ae35);
    hash[0] += sign * (low ^ low >>> 16);
    hash[1] += sign * (high ^ high >>> 16);
};

/** @extends {Map<number, number>} */
export class HashedStates extends Map {
    /** The hash's two halves; set before any pair is, since nothing is passed to the constructor. */
    #hash = new Int32Array(2);
    /** How many writes changed something: what is worked out of the states stands while it does. */
    changes = 0;
    #hashed = false;

    /**
     * Writes the hash's two halves among the words of a state. Not answered: a number of 32 bits
     * handed back is an object made (`mix`), wherever the browser leaves this a call.
     *
     * @param {Int32Array} words @param {number} at  of the first
     */
    hashInto(words, at){
        this.#hashed || this.#hashAll();
        words[at] = this.#hash[0];
        words[at + 1] = this.#hash[1];
    }

    /** Apart from `hashInto`: a function with a closure in it makes the closure's room at each call. */
    #hashAll(){
        this.#hashed = true;
        super.forEach((value, key)=>mix(this.#hash, key, value, 1));
    }

    /** @param {number} key @param {number} value */
    set(key, value){
        const old = super.get(key);
        if (old === value)
        {
            return this;
        }
        super.set(key, value);
        this.changes++;
        if (this.#hashed)
        {
            if (old !== undefined)
            {
                mix(this.#hash, key, old, -1);
            }
            mix(this.#hash, key, value, 1);
        }
        return this;
    }

    /** @param {number} key */
    delete(key){
        const old = super.get(key);
        if (old !== undefined)
        {
            if (this.#hashed)
            {
                mix(this.#hash, key, old, -1);
            }
            this.changes++;
        }
        return super.delete(key);
    }

    clear(){
        super.clear();
        this.changes++;
        this.#hash.fill(0);
    }
}
