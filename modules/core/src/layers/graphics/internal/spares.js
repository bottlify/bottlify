/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { KeptList } from '../../../system/kept-list.js';

/**
 * Objects of one kind let go of, for the next of the kind to be filled out of: a program makes
 * and deletes buffers and textures as its world comes and goes, and Safari leaves what each made
 * uncollected for minutes. Whoever lets one go says that nothing names it any more; what is kept
 * by the object and a number of it (a version) is safe if the number only rises.
 *
 * @template {object} T
 */
export class Spares {
    /**
     * @param {() => T} make  one empty, where none is spare
     * @param {number} [most]  spare at once, past which one let go of goes to the collector
     */
    constructor(make, most = Infinity){
        this.make = make;
        this.most = most;
        /** @type {KeptList<T>} */
        this.free = new KeptList();
    }

    /** One to be filled. @returns {T} */
    take(){
        return this.free.pop() ?? this.make();
    }

    /** @param {T} object  what it held is let go of already */
    letGo(object){
        if (poisoned)
        {
            poison(object);
            return;
        }
        if (this.free.count < this.most)
        {
            this.free.push(object);
        }
    }
}

let poisoned = false;

/**
 * For tests: an object let go of is no other's from now on, and whatever reads or writes a field
 * of it throws. A stale name is found so where it is used, not by what it does to the next object.
 *
 * @param {boolean} on
 */
export const poisonSpares = on=>{
    poisoned = on;
};

/** @param {any} object */
function poison(object){
    for (const key of Object.keys(object))
    {
        const said = `${key} of a ${object.constructor?.name} let go of`;
        Object.defineProperty(object, key, {
            get(){
                throw new Error(`${said} was read`);
            },
            set(){
                throw new Error(`${said} was written`);
            },
        });
    }
}
