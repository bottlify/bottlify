/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A list of numbers filled and emptied over and over - the ranges a call reads, the lends it
 * is given: its room is kept, where an array emptied by its length gives its room back.
 * An address past 2^30 is an object in V8, and the list holds the one it was given: out of an
 * array of numbers each read handed on made another.
 */
export class NumberList {
    constructor(){
        /** The numbers, the first `length` of them the list's; made of nulls, which keeps V8 from
         * making it an array of numbers. @type {any[]} */
        this.numbers = new Array(24).fill(null);
        this.length = 0;
    }

    /** @param {number} value */
    push(value){
        if (this.length === this.numbers.length)
        {
            // Its room is not given back by a clear, so it grows as an array does.
            this.numbers.push(null);
        }
        this.numbers[this.length++] = value;
    }

    /** The number at `index`, below `length`. @param {number} index @returns {number} */
    at(index){
        return this.numbers[index];
    }

    /** @param {number} index @param {number} value */
    set(index, value){
        this.numbers[index] = value;
    }

    /** @param {number} value */
    includes(value){
        for (let index = 0; index < this.length; index++)
        {
            if (this.numbers[index] === value)
            {
                return true;
            }
        }
        return false;
    }

    /** The list's numbers as an array, for whoever keeps or compares them. */
    slice(){
        const numbers = [];
        for (let index = 0; index < this.length; index++)
        {
            numbers.push(this.numbers[index]);
        }
        return numbers;
    }

    clear(){
        this.length = 0;
    }
}
