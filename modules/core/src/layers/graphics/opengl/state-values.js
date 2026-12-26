/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The one place a context's state values are written (`check-gl-state-writes.mjs`), and the
 * count of their changes: a draw's scene keeps what it read of the state while `version`
 * stands (`context-scene.js`). A record counts once it is read by `counted`, so what is kept
 * and what raises the version are the same. A value written again as it was, as it is stored,
 * raises nothing: programs set their stencil and masks anew at every pass.
 */

import { Mark } from '../internal/mark.js';

/** @typedef {import('./state.js').StateRecord} StateRecord */

/**
 * A list for `one` and `four` to write numbers into, of any values rather than of doubles:
 * one site makes every such list, and once it made one of doubles (a float state) it makes
 * them all so, and an integer read from one is a new heap number at every read, which turns
 * a field it is stored in (a buffer binding) into one too.
 *
 * @param {number} length @returns {number[]}
 */
const ownList = length=>/** @type {any[]} */ (new Array(length).fill(null));

/** @param {ArrayLike<number>} a @param {ArrayLike<number>} b */
const sameList = (a, b)=>{
    let same = a.length === b.length;
    for (let k = 0; same && k < a.length; k++)
    {
        same = Object.is(a[k], b[k]);
    }
    return same;
};

/** A context's writer of its state's records, and the mark a counted one's change raises. */
export class StateValues extends Mark {
    constructor(){
        super();
        /** The lists `one` and `four` made, which they alone write again in place. */
        this.lists = new WeakSet();
        /** The typed lists `floats` and `numbers` write again in place. */
        this.typed = new WeakSet();
    }

    /**
     * A record whose changes raise a version from here on, this one's or the reader's own, for
     * a reader that keeps what it reads of it while the version stands.
     *
     * @param {StateRecord} entry @param {Mark} [by] @returns {StateRecord}
     */
    counted(entry, by = this){
        if (entry.counted && entry.counted !== by)
        {
            throw new Error('a state is counted by one version already');
        }
        entry.counted = by;
        return entry;
    }

    /** @param {StateRecord} entry @param {number[]} values  the record's own from here on */
    list(entry, values){
        if (entry.counted && !sameList(entry.values, values))
        {
            entry.counted.raise();
        }
        entry.values = values;
    }

    /**
     * A one-value record, as most calls set it: the list is made once and written in place
     * after, where a list a frame's calls made each was most of the garbage they left. A list
     * someone else handed `list` is replaced, never written.
     *
     * @param {StateRecord} entry @param {number} value
     */
    one(entry, value){
        const values = entry.values;
        const own = this.lists.has(values);
        if (entry.counted && !(values.length === 1 && Object.is(values[0], value)))
        {
            entry.counted.raise();
        }
        if (own)
        {
            values[0] = value;
            return;
        }
        const made = ownList(1);
        made[0] = value;
        this.lists.add(made);
        entry.values = made;
    }

    /**
     * A four-value record (a box, a colour mask), written in place as `one` writes its value.
     *
     * @param {StateRecord} entry @param {number} a @param {number} b @param {number} c
     * @param {number} d
     */
    four(entry, a, b, c, d){
        const values = entry.values;
        if (entry.counted && !(values.length === 4 && Object.is(values[0], a)
            && Object.is(values[1], b) && Object.is(values[2], c) && Object.is(values[3], d)))
        {
            entry.counted.raise();
        }
        const own = values.length === 4 && this.lists.has(values);
        const into = own ? values : ownList(4);
        into[0] = a;
        into[1] = b;
        into[2] = c;
        into[3] = d;
        if (!own)
        {
            this.lists.add(into);
            entry.values = into;
        }
    }

    /**
     * A record's one float, as most calls of floats set. Apart from `floats`, small enough to
     * be compiled into its callers whole: a fraction handed on to a function is made on the heap.
     *
     * @param {StateRecord} entry @param {number} value
     */
    float(entry, value){
        const values = this.typed.has(entry.values) ? entry.values : this.typedOf(entry, 1);
        const same = Object.is(values[0], value);
        values[0] = value;
        if (!same && entry.counted)
        {
            entry.counted.raise();
        }
    }

    /**
     * A record's floats, two to four, written in place: a typed list holds them where a list
     * of any values made a number of each.
     *
     * @param {StateRecord} entry @param {number} length @param {number} a @param {number} b
     * @param {number} [c] @param {number} [d]
     */
    floats(entry, length, a, b, c = 0, d = 0){
        const values = this.typed.has(entry.values) ? entry.values : this.typedOf(entry, length);
        let same = Object.is(values[0], a) && Object.is(values[1], b);
        values[0] = a;
        values[1] = b;
        if (length > 2)
        {
            // Past a list of three the fourth is no value, and reads as the one not there.
            same &&= Object.is(values[2], c) && (length === 3 || Object.is(values[3], d));
            values[2] = c;
            values[3] = d;
        }
        if (!same && entry.counted)
        {
            entry.counted.raise();
        }
    }

    /**
     * A record's floats, the context's own list to read or write in: a call that works them
     * out writes them there itself, as a fraction handed on to another function is made on
     * the heap. A counted record's are counted as changed.
     *
     * @param {StateRecord} entry @param {number} length @returns {Float64Array}
     */
    numbers(entry, length){
        if (entry.counted)
        {
            entry.counted.raise();
        }
        return this.typedOf(entry, length);
    }

    /**
     * A record's floats taken from a list as they lie there, in place: a colour or a normal
     * given again as it was, which a program does at each of its draws, raises nothing.
     *
     * @param {StateRecord} entry @param {number} length @param {ArrayLike<number>} from
     */
    taken(entry, length, from){
        const values = this.typedOf(entry, length);
        let same = true;
        for (let k = 0; k < length; k++)
        {
            if (!Object.is(values[k], from[k]))
            {
                values[k] = from[k];
                same = false;
            }
        }
        if (!same && entry.counted)
        {
            entry.counted.raise();
        }
    }

    /** @param {StateRecord} entry @param {number} length @returns {Float64Array} */
    typedOf(entry, length){
        let values = /** @type {any} */ (entry.values);
        if (!this.typed.has(values))
        {
            const given = values;
            values = new Float64Array(length);
            for (let k = 0; k < length; k++)
            {
                values[k] = given[k];
            }
            this.typed.add(values);
            entry.values = values;
        }
        return values;
    }
}
