/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * batch-starts - which region of a batch has each block start its regions have entries at. The
 * first with a start has it, until a later one has every start that one has: published, the first
 * would give way to it (`heldWhole`, publish.js) and its function, as large as the other's, stay
 * in the module. A function is asked for by a loop's head in it before its own start where that
 * is the hotter. Nothing is made for a region: tables are the next batch's too.
 */

import { keyOf } from './entries.js';
import { placeIn } from './key-set.js';
import { BLOCKS, WIDTHS } from './region-words.js';
import { SUMMARY_PARTS } from './summary-words.js';

/** The least room of the table, and of the counts by region, powers of two. */
const ROOM = 256, REGIONS = 64;

/** An address a region has a block at. @param {Uint32Array} summary @param {number} i */
export const startAt = (summary, i)=>summary[SUMMARY_PARTS + WIDTHS[BLOCKS] * i];

export class BatchStarts {
    /** Each key (`keyOf`) plus one by its hash, 0 for none, and the region that has it. */
    keys = new Float64Array(ROOM);
    owners = new Int32Array(ROOM);
    size = 0;
    /** By region: the starts it had as it was formed, those of them the one being added has, and
     * whether another has them all. */
    had = new Int32Array(REGIONS);
    shared = new Int32Array(REGIONS);
    whole = new Uint8Array(REGIONS);

    clear(){
        if (this.size > 0)
        {
            this.keys.fill(0);
            this.size = 0;
        }
        this.had.fill(0);
        this.whole.fill(0);
    }

    /** @param {number} key */
    has(key){
        return this.keys[placeIn(this.keys, key)] !== 0;
    }

    /**
     * Adds the starts of the batch's region `region`, those of regions before it by their numbers.
     * @param {Uint32Array} summary @param {number} top  of all its keys
     * @param {number} region @returns {number}  how many regions it has whole from now on
     */
    add(summary, top, region){
        const count = summary[BLOCKS];
        this.#room(this.size + count, region);
        const { keys, owners, had, shared, whole } = this;
        shared.fill(0, 0, region);
        for (let i = 0; i < count; i++)
        {
            const at = placeIn(keys, keyOf(startAt(summary, i), top));
            if (keys[at] !== 0)
            {
                shared[owners[at]]++;
            }
        }
        let taken = 0;
        for (let i = 0; i < count; i++)
        {
            const key = keyOf(startAt(summary, i), top);
            const at = placeIn(keys, key);
            if (keys[at] === 0)
            {
                keys[at] = key + 1;
                this.size++;
            }
            else if (shared[owners[at]] === had[owners[at]])
            {
                // Whoever has this one whole has the other too.
                taken += 1 - whole[owners[at]];
                whole[owners[at]] = 1;
            }
            else
            {
                continue;
            }
            owners[at] = region;
            had[region]++;
        }
        return taken;
    }

    /** @param {number} size @param {number} region */
    #room(size, region){
        if (region >= this.had.length)
        {
            const { had, whole } = this;
            this.had = new Int32Array(2 * region);
            this.had.set(had);
            this.shared = new Int32Array(2 * region);
            this.whole = new Uint8Array(2 * region);
            this.whole.set(whole);
        }
        if (size * 2 <= this.keys.length)
        {
            return;
        }
        const { keys, owners } = this;
        let room = keys.length;
        while (size * 2 > room)
        {
            room *= 2;
        }
        this.keys = new Float64Array(room);
        this.owners = new Int32Array(room);
        for (let k = 0; k < keys.length; k++)
        {
            if (keys[k] !== 0)
            {
                const at = placeIn(this.keys, keys[k] - 1);
                this.keys[at] = keys[k];
                this.owners[at] = owners[k];
            }
        }
    }
}
