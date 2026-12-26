/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * held-under - what is made of a batch's layout, features and options, held for the batches after
 * it: a run's differ in them a few times in its life, and made anew for each it was the most of a
 * translator's garbage.
 */

import { identityOf } from '../identity.js';

/** Every option something of a module follows from: `held-under.test.js` fails on one that is read
 * and not here. */
export const UNDER = Object.freeze(['hash', 'trapPort', 'leaveOut', 'countTransfers', 'wide',
    'narrow', 'blockProfile', 'precise', 'profileCalls', 'callReturn', 'looseStacks', 'atomic',
    'checkReads', 'watchWrites', 'flat', 'expansion', 'crossTailCalls', 'checkTransfers',
    'alignedVectors', 'resume', 'place', 'memory', 'firstCallBytes']);

/** @param {any} one @param {any} other */
function same(one, other){
    for (let i = 0; i < UNDER.length; i++)
    {
        if (one[UNDER[i]] !== other[UNDER[i]])
        {
            return false;
        }
    }
    return true;
}

/** @param {any} options */
const copied = options=>Object.fromEntries(UNDER.map(name=>[name, options[name]]));

/** @template Made */
export class HeldUnder {
    /** @param {(layout: any, features: any, options: any) => Made} make */
    constructor(make){
        this.make = make;
        /** Told by their numbers, not kept alive: one emits for runtimes that come and go. */
        this.layout = this.features = 0;
        /** Copied: a batch's own may be written over for the next, and holds what is of it alone.
         * @type {any} */
        this.options = null;
        /** @type {Made | undefined} */
        this.made = undefined;
    }

    /** What was made under the same, or it made anew.
     * @param {any} layout @param {any} features @param {any} options @returns {Made} */
    of(layout, features, options){
        if (this.made === undefined || identityOf(layout) !== this.layout
            || identityOf(features) !== this.features
            || !same(options, this.options))
        {
            this.made = undefined;
            this.made = this.make(layout, features, options);
            this.layout = identityOf(layout);
            this.features = identityOf(features);
            this.options = copied(options);
        }
        return this.made;
    }
}
