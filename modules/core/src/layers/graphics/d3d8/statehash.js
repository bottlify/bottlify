/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Maps of states that keep one hash of all a device's as they change.
 *
 * The renderer names a device's state by its render and stage states, some
 * hundreds of pairs, whenever any of them changes -- between most draws of a
 * program that toggles a state per model. The hash moves by one pair's worth
 * on each `set`, and the renderer reads it.
 *
 * The hash is a sum of each pair's mix, so it does not depend on the order
 * pairs were set in, and two sums of independent mixes make it 64 bits: two
 * different states share it with a chance far below anything a session sees.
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

/**
 * The hash of a device's maps, each pair by its map's place. Kept from the first time it is
 * read: a device that records what another draws names no state, and hashed every one the
 * program set for nobody.
 */
export class StateHash {
    #halves = new Int32Array(2);
    /** The maps it is of, until it is read. @type {HashedStates[]} */
    #maps = [];
    #kept = false;

    /** @param {HashedStates} map */
    add(map){
        this.#kept || this.#maps.push(map);
    }

    /** @param {number} key  with its map's place @param {number} value @param {1 | -1} sign */
    move(key, value, sign){
        this.#kept && mix(this.#halves, key, value, sign);
    }

    /**
     * Writes its two halves among the words of a state. Not answered: a number of 32 bits
     * handed back is an object made (`mix`), wherever the browser leaves this a call.
     *
     * @param {Int32Array} words @param {number} at  of the first
     */
    into(words, at){
        this.#kept || this.#keep();
        words[at] = this.#halves[0];
        words[at + 1] = this.#halves[1];
    }

    /** Apart from `into`: a function with a closure in it makes the closure's room at each call. */
    #keep(){
        this.#kept = true;
        for (const map of this.#maps)
        {
            map.forEach((value, key)=>mix(this.#halves, map.place + key, value, 1));
        }
        this.#maps.length = 0;
    }
}

/** More than any state's number: a map's place among a device's is a multiple of it. */
const STATES_A_MAP = 1024;
/** The render states' place, past every stage's and sampler's. */
export const RENDER_STATES = 1023;

/** @extends {Map<number, number>} */
export class HashedStates extends Map {
    /** How many writes changed something: what is worked out of the states stands while it does. */
    changes = 0;
    /** The device's, where it keeps one: null for a map read by its pairs. */
    hash;
    place;

    /** @param {StateHash | null} [hash] @param {number} [which]  its stage, or `RENDER_STATES` */
    constructor(hash = null, which = 0){
        super();
        this.hash = hash;
        this.place = which * STATES_A_MAP;
        hash?.add(this);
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
        if (this.hash !== null)
        {
            old === undefined || this.hash.move(this.place + key, old, -1);
            this.hash.move(this.place + key, value, 1);
        }
        return this;
    }

    /** @param {number} key */
    delete(key){
        const old = super.get(key);
        if (old !== undefined)
        {
            this.hash?.move(this.place + key, old, -1);
            this.changes++;
        }
        return super.delete(key);
    }

    clear(){
        super.forEach((value, key)=>this.hash?.move(this.place + key, value, -1));
        super.clear();
        this.changes++;
    }
}
