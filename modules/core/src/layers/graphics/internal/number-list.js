/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A list of numbers filled and emptied over and over - the ranges a call reads, the lends it
 * is given: its room is kept, where an array emptied by its length gives its room back and
 * one of addresses past 2^31 makes a number on the heap for each.
 */
export class NumberList {
    constructor(){
        /** The numbers, the first `length` of them the list's. */
        this.numbers = new Float64Array(24);
        this.length = 0;
    }

    /** @param {number} value */
    push(value){
        if (this.length === this.numbers.length)
        {
            const grown = new Float64Array(this.length * 2);
            for (let index = 0; index < this.length; index++)
            {
                grown[index] = this.numbers[index];
            }
            this.numbers = grown;
        }
        this.numbers[this.length++] = value;
    }

    /** The number at `index`, below `length`. @param {number} index */
    at(index){
        return this.numbers[index];
    }

    /** @param {number} index @param {number} value */
    set(index, value){
        this.numbers[index] = value;
    }

    /** `count` numbers from `index` on taken out, those after them moved down.
     * @param {number} index @param {number} count */
    remove(index, count){
        this.numbers.copyWithin(index, index + count, this.length);
        this.length -= count;
    }

    /** @param {number} value */
    indexOf(value){
        for (let index = 0; index < this.length; index++)
        {
            if (this.numbers[index] === value)
            {
                return index;
            }
        }
        return -1;
    }

    /** @param {number} value */
    includes(value){
        return this.indexOf(value) >= 0;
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
