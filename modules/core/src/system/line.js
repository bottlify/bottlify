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

    /** @template T @param {T[]} values @returns {Line<T>} */
    static of(values){
        const line = new Line();
        values.forEach(value=>line.push(value));
        return line;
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

    /** Its place from the oldest, or -1. @param {T} value */
    indexOf(value){
        for (let at = 0; at < this.length; at++)
        {
            if (this.at(at) === value)
            {
                return at;
            }
        }
        return -1;
    }

    /** Puts one in before what stands at a place. @param {number} at @param {T} value */
    insert(at, value){
        this.push(value);
        const { places, first } = this;
        const last = places.length - 1;
        for (let to = this.length - 1; to > at; to--)
        {
            places[(first + to) & last] = places[(first + to - 1) & last];
        }
        places[(first + at) & last] = value;
    }

    /** Takes one out, wherever it stands. @param {T} value @returns {boolean} whether it was in */
    remove(value){
        const found = this.indexOf(value);
        if (found < 0)
        {
            return false;
        }
        const { places, first } = this;
        const last = places.length - 1;
        for (let at = found; at < this.length - 1; at++)
        {
            places[(first + at) & last] = places[(first + at + 1) & last];
        }
        this.pop();
        return true;
    }

    /** Lets all of them go. */
    clear(){
        while (this.length > 0)
        {
            this.pop();
        }
    }

    /** All of them, the oldest first, for a report. @returns {T[]} */
    list(){
        return Array.from({ length: this.length }, (_, at)=>this.at(at));
    }
}
