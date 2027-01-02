/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Objects in a list that empties and fills again each frame. An array cut short gives its room back
 * and takes it again as it grows; this one keeps it, and holds nothing past its count.
 */
export class ObjectList {
    constructor(){
        /** @type {any[]} */
        this.items = [];
        this.count = 0;
    }

    /** @param {any} item */
    push(item){
        this.items[this.count++] = item;
    }

    /** The last, out of the list. */
    pop(){
        return this.take(this.count - 1);
    }

    /** One out of the list, the last in its place. @param {number} at */
    take(at){
        const { items } = this;
        const item = items[at];
        const last = --this.count;
        items[at] = items[last];
        items[last] = null;
        return item;
    }
}
