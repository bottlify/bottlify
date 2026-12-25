/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * named-modules - how many of a store's records name each module: a relink puts its regions'
 * records over, naming the new one, and a module none names is read by nothing and lay in the
 * store till it was the least used. Counted from as many as it has regions, each of which has a
 * record: where fewer do, it stays, as it did.
 */
export class NamedModules {
    constructor(){
        /** By module key. @type {Map<string, number>} */
        this.names = new Map();
    }

    /** A module stored, whose regions' records follow. @param {string} key
     * @param {number} regions */
    made(key, regions){
        this.names.set(key, regions);
    }

    /**
     * A record that named a module names another now.
     *
     * @param {string} key @param {number} regions  how many the module has, for one an earlier
     *     run stored
     * @returns {boolean} whether none names it any more
     */
    left(key, regions){
        const names = (this.names.get(key) ?? regions) - 1;
        if (names > 0)
        {
            this.names.set(key, names);
            return false;
        }
        this.names.delete(key);
        return true;
    }
}
