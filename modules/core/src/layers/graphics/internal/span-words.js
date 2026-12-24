/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { atRunsEnd } from '../../../system/run-scratch.js';

/** @typedef {import('./guest-span.js').GuestSpan} GuestSpan */

/**
 * The dwords `at` keeps from the one asked for: a record's head and its arguments, no more after
 * a jump over what a draw's record carries behind them, its indices. A walk that goes straight
 * on is given twice as many each time, to `MOST`: every ask of where they lie is made with
 * numbers for its addresses.
 */
const WORDS = 32;
const MOST = 512;

/** The dwords `copy` asks the place of at once. */
const RUN = 4096;

/** Where the words being copied lie. @type {{ words: Int32Array, at: number }} */
const PLACE = { words: new Int32Array(0), at: 0 };
atRunsEnd(()=>{
    PLACE.words = new Int32Array(0);
});

/** The words a port reads where they do not lie together. */
const APART = new Int32Array(RUN);

/**
 * The dwords of a span of guest memory by their index in it, copied a few at a time. An
 * address above 2^30 is a number a browser's V8 makes on the heap at each call it is handed
 * to, 2^31 in node: read by its address, a frame's command ring made a megabyte of them.
 * What the span holds stays as it is while it is read here: records a ring's routines have
 * finished, until its reader clears them.
 */
export class SpanWords {
    constructor(){
        this.words = new Uint32Array(MOST);
        this.reach = WORDS;
        this.guest = /** @type {import('../../../system/port.js').Port | null} */ (null);
        this.address = 0;
        /** The block the span is of, if it is of one, and where in it. */
        this.block = /** @type {import('../../../system/guest-block.js').GuestBlock | null} */ (
            null);
        this.offset = 0;
        /** The span's whole dwords, and those copied: the first one's index, and how many. */
        this.length = 0;
        this.from = 0;
        this.count = 0;
    }

    /** @param {GuestSpan} span @param {number} [length]  of it, from its start */
    of(span, length = span.length){
        this.lay(span.guest, span.address, length);
        this.block = span.block;
        this.offset = span.offset;
        return this;
    }

    /**
     * @param {import('../../../system/port.js').Port} guest @param {number} address
     * @param {number} length
     */
    lay(guest, address, length){
        this.guest = guest;
        this.address = address;
        this.block = null;
        this.length = length >>> 2;
        this.from = this.count = 0;
        this.reach = WORDS;
        return this;
    }

    /** Lets go of the memory it read. */
    leave(){
        this.guest = this.block = null;
        this.length = this.count = 0;
    }

    /** @param {number} index @returns {number}  0 past the span */
    at(index){
        const near = index - this.from;
        if (near >= 0 && near < this.count)
        {
            return this.words[near];
        }
        return this.load(index) > 0 ? this.words[0] : 0;
    }

    /**
     * `count` of them from `index` into `into`, not one handed on as a number.
     *
     * @param {number} index @param {number} count @param {Uint32Array | Int32Array} into
     */
    copy(index, count, into){
        const near = index - this.from;
        if (near >= 0 && near + count <= this.count)
        {
            for (let k = 0; k < count; k++)
            {
                into[k] = this.words[near + k];
            }
            return;
        }
        for (let done = 0; done < count;)
        {
            const take = this.put(index + done, Math.min(RUN, count - done), into, done);
            if (take === 0)
            {
                into.fill(0, done, count);
                return;
            }
            done += take;
        }
    }

    /**
     * Up to `count` of them, `RUN` at most, from `index` into `into` from `to`: where they lie
     * together, by their place, else as the port reads a run of dwords.
     *
     * @param {number} index @param {number} count @param {Uint32Array | Int32Array} into
     * @param {number} to
     * @returns {number}  how many, 0 past the span
     */
    put(index, count, into, to){
        const { guest } = this;
        const take = index >= 0 ? Math.max(0, Math.min(count, this.length - index)) : 0;
        if (take > 0 && (this.block
            ? this.block.placedWords(this.offset + index * 4, take, PLACE)
            : guest?.placedWords(this.address + index * 4, take, PLACE)))
        {
            const { words, at } = PLACE;
            for (let k = 0; k < take; k++)
            {
                into[to + k] = words[at + k];
            }
            return take;
        }
        if (take > 0)
        {
            guest?.i32s(this.address + index * 4, take, APART);
        }
        for (let k = 0; k < take; k++)
        {
            into[to + k] = APART[k];
        }
        return take;
    }

    /**
     * The words from `index` kept here for `at`.
     *
     * @param {number} index @returns {number}  how many, 0 past the span
     */
    load(index){
        const past = index - this.from - this.count;
        this.reach = past >= 0 && past < WORDS && this.count > 0
            ? Math.min(this.reach * 2, MOST) : WORDS;
        this.from = index;
        this.count = this.put(index, this.reach, this.words, 0);
        return this.count;
    }
}

/** One a module keeps for every run: it lets go of the last run's memory with the run. */
export function lastingSpanWords(){
    const kept = new SpanWords();
    atRunsEnd(()=>kept.leave());
    return kept;
}
