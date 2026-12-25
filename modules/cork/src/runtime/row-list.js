/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * row-list - what cannot be a word, a function or an object, by the number of its row: a list in
 * parts of one size, so that it grows by a part and copies nothing. An array grown by a push is
 * copied whole each time it is full, which was a fifth of what a translated region made.
 */

const PART_SHIFT = 9, PART = 1 << PART_SHIFT, PART_MASK = PART - 1;

/** @template T */
export class RowList {
    /** @param {T} none  what a row nothing was put in holds */
    constructor(none){
        this.none = none;
        /** @type {T[][]} */
        this.parts = [];
        /** One more than the last row put, whatever it holds. */
        this.length = 0;
    }

    /** @param {number} row @returns {T} */
    get(row){
        return row < this.length ? this.parts[row >>> PART_SHIFT][row & PART_MASK] : this.none;
    }

    /** @param {number} row @param {T} value */
    set(row, value){
        while (this.parts.length * PART <= row)
        {
            this.parts.push(new Array(PART).fill(this.none));
        }
        this.parts[row >>> PART_SHIFT][row & PART_MASK] = value;
        this.length = Math.max(this.length, row + 1);
    }

    clear(){
        this.parts.length = 0;
        this.length = 0;
    }
}
