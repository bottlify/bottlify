/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A list filled for one region after another: emptied, it keeps its room, where an array whose
 * `length` is set to 0 gives it up and grows from nothing again.
 * @template T
 */
export class KeptList {
    /** What it holds is the first `length` of these; past them it holds nothing.
     * @type {T[]} */
    items = [];
    length = 0;

    /** @param {T} item @returns {number}  where it is */
    push(item){
        this.items[this.length] = item;
        return this.length++;
    }

    /** What it held is let go of. */
    clear(){
        this.items.fill(/** @type {any} */ (undefined), 0, this.length);
        this.length = 0;
    }
}
