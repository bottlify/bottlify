/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { fnv1aKey } from '../../../../system/hash.js';
import { resourceId } from './bindings.js';
import { ObjectCache } from './object-cache.js';

/**
 * The textures and samplers draws bind together, as one object: asked for where a draw is
 * recorded (`createBindingSets`), carried by its command, and bound with the group it had last
 * (`Pass.bindSet`), so that a replay compares no texture. It is never written again: the k-th
 * view or sampler and, first of two words of its key, its binding. An entry of each as an object
 * was most of what the thousands kept held.
 */
export class BindingSet {
    /** @type {any} */
    layout = null;
    /** The buffers and sizes of the uniform blocks the group was made with. @type {any} */
    firstBuffer = null;
    firstSize = 0;
    /** @type {any} */
    secondBuffer = null;
    secondSize = 0;
    /** @type {any} */
    group = null;
    /** The next set whose key has the same hash. @type {BindingSet | undefined} */
    next = undefined;

    /** @param {any[]} resources @param {Int32Array} words */
    constructor(resources, words){
        this.resources = resources;
        this.words = words;
    }

    /**
     * Its entries written over `into`'s from `at` on, which has as many.
     *
     * @param {{ binding: number, resource: any }[]} into @param {number} at
     */
    entriesInto(into, at){
        const { resources, words } = this;
        for (let k = 0; k < resources.length; k++)
        {
            const entry = into[at + k];
            entry.binding = words[k * 2];
            entry.resource = resources[k];
        }
    }

    /**
     * Whether the group is of this layout, which says how many blocks there are and where, and
     * of these, wherever in their buffers they lie.
     *
     * @param {any} layout @param {import('./bindings.js').UniformSlot | null} first
     * @param {import('./bindings.js').UniformSlot | null} second
     */
    holds(layout, first, second){
        return this.layout === layout
            && (first === null
                || (this.firstBuffer === first.buffer && this.firstSize === first.size))
            && (second === null
                || (this.secondBuffer === second.buffer && this.secondSize === second.size));
    }

    /**
     * @param {any} layout @param {import('./bindings.js').UniformSlot | null} first
     * @param {import('./bindings.js').UniformSlot | null} second @param {any} group
     */
    keep(layout, first, second, group){
        this.layout = layout;
        this.firstBuffer = first === null ? null : first.buffer;
        this.firstSize = first === null ? 0 : first.size;
        this.secondBuffer = second === null ? null : second.buffer;
        this.secondSize = second === null ? 0 : second.size;
        this.group = group;
    }
}

/** The uniform blocks bound last at one place of a pass (`Pass.bindBlocks`). */
export class BlocksBound {
    /** @type {any} */
    layout = null;
    /** @type {any} */
    group = null;
    /** @type {any[]} */
    blocks = [];

    /** @param {any} layout @param {readonly any[]} blocks @param {any} bound  the group there now */
    holds(layout, blocks, bound){
        const { blocks: own } = this;
        // The layout says how many there are.
        let same = this.group !== null && this.group === bound && this.layout === layout;
        for (let k = 0; same && k < blocks.length; k++)
        {
            same = own[k] === blocks[k];
        }
        return same;
    }

    /** @param {any} layout @param {readonly any[]} blocks @param {any} group */
    keep(layout, blocks, group){
        this.layout = layout;
        this.group = group;
        if (this.blocks.length !== blocks.length)
        {
            this.blocks = blocks.slice();
            return;
        }
        for (let k = 0; k < blocks.length; k++)
        {
            this.blocks[k] = blocks[k];
        }
    }

    /** Another group, or another place, is bound there. */
    forget(){
        this.group = null;
    }
}

/**
 * The sets asked for of late, one for each list of bindings and what they bind.
 *
 * @param {{ generation?: number, frames?: import('./scope.js').Cuts }} [options]
 */
export function createBindingSets(options = {}){
    /** @type {ObjectCache<number, BindingSet>} */
    const sets = new ObjectCache('bind group', options);
    let words = new Int32Array(64);
    /** The set asked for last, a run of draws of one material's. @type {BindingSet | null} */
    let last = null;

    /** @param {BindingSet} set @param {number} count */
    const isOf = (set, count)=>{
        const own = set.words;
        let same = own.length === count;
        for (let k = 0; same && k < count; k++)
        {
            same = own[k] === words[k];
        }
        return same;
    };

    return {
        /**
         * The set of the first `count` of `entries`, which are the caller's to write over.
         *
         * @param {{ binding: number, resource: any }[]} entries  views and samplers, no buffer
         * @param {number} [count] @returns {BindingSet}
         */
        of(entries, count = entries.length){
            const length = count * 2;
            if (length > words.length)
            {
                words = new Int32Array(length * 2);
            }
            for (let k = 0; k < count; k++)
            {
                const { binding, resource } = entries[k];
                words[k * 2] = binding;
                words[k * 2 + 1] = resourceId(resource);
            }
            if (last !== null && isOf(last, length))
            {
                return last;
            }
            const hash = fnv1aKey(words, length);
            const first = sets.get(hash);
            for (let set = first; set !== undefined; set = set.next)
            {
                if (isOf(set, length))
                {
                    last = set;
                    return set;
                }
            }
            const resources = new Array(count);
            for (let k = 0; k < count; k++)
            {
                resources[k] = entries[k].resource;
            }
            last = new BindingSet(resources, words.slice(0, length));
            if (first === undefined)
            {
                sets.set(hash, last);
            }
            else
            {
                last.next = first.next;
                first.next = last;
            }
            return last;
        },

        held: ()=>sets.young.size + sets.old.size,

        /** Sets that name what is gone go: no draw to come asks for one.
         * @param {ReadonlySet<number>} gone */
        dropNaming(gone){
            last = null;
            sets.cut(({ words: own })=>{
                for (let at = 1; at < own.length; at += 2)
                {
                    if (gone.has(own[at]))
                    {
                        return true;
                    }
                }
                return false;
            });
        },

        clear(){
            last = null;
            sets.clear();
        },
    };
}
