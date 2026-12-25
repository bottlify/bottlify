/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What waits its turn, taken from either end: a queue, a stack, or records kept for their next
 * use. An array that empties gives its storage up and makes another at the next `push`, 152 bytes
 * in V8; this keeps the most it ever held.
 *
 * @template T
 */
export class Line {
    constructor(){
        /** A power of two of places. @type {(T | undefined)[]} */
        this.places = [undefined, undefined, undefined, undefined];
        this.first = 0;
        this.length = 0;
    }

    /** @param {T} value */
    push(value){
        if (this.length === this.places.length)
        {
            const { places, first, length } = this;
            this.places = Array.from({ length: length * 2 },
                (_, at)=>(at < length ? places[(first + at) & length - 1] : undefined));
            this.first = 0;
        }
        this.places[(this.first + this.length) & this.places.length - 1] = value;
        this.length++;
    }

    /** The newest, taken out. @returns {T | undefined} */
    pop(){
        if (this.length === 0)
        {
            return undefined;
        }
        this.length--;
        return this.taken((this.first + this.length) & this.places.length - 1);
    }

    /** The oldest, taken out. @returns {T | undefined} */
    shift(){
        if (this.length === 0)
        {
            return undefined;
        }
        const at = this.first;
        this.first = at + 1 & this.places.length - 1;
        this.length--;
        return this.taken(at);
    }

    /** `count` of them from the place `from` out, those past them closing up. @param {number} from @param {number} count */
    drop(from, count){
        const last = this.places.length - 1;
        for (let at = from; at < this.length; at++)
        {
            this.places[(this.first + at) & last] = at + count < this.length
                ? this.places[(this.first + at + count) & last] : undefined;
        }
        this.length -= count;
    }

    /** @param {number} at @returns {T | undefined} */
    taken(at){
        const value = this.places[at];
        this.places[at] = undefined;
        return value;
    }

    /**
     * One by its place from the oldest, or below zero from the newest.
     *
     * @param {number} at @returns {T}  undefined past the ends, as an array's by its number
     */
    at(at){
        const from = at < 0 ? at + this.length : at;
        return /** @type {T} */ (from >= 0 && from < this.length
            ? this.places[(this.first + from) & this.places.length - 1] : undefined);
    }

    /** All of them, the oldest first, for a report. @returns {T[]} */
    list(){
        return Array.from({ length: this.length }, (_, at)=>this.at(at));
    }
}
