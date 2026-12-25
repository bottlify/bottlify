/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A collection walked at every call and changed seldom: its `list` is an array, a new one at
 * each change, so a walk under way goes on over what was there. It is walked by index: in
 * JavaScriptCore `for...of` makes an iterator for an empty Set each time, and before the code
 * is optimised, as while a program loads, for an array too. For a Set or a Map that a fixed
 * function is given each of, `forEach` makes nothing and is enough.
 *
 * @template T
 */
export class Walked {
    constructor(){
        /** @type {readonly T[]} */
        this.list = [];
    }

    /** @param {T} one  Once, however often it is added. */
    add(one){
        if (!this.list.includes(one))
        {
            this.list = [...this.list, one];
        }
    }

    /** @param {T} one @returns {boolean} whether it was there */
    delete(one){
        const left = this.list.filter(other=>other !== one);
        const there = left.length < this.list.length;
        this.list = left;
        return there;
    }
}
