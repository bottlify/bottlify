/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** @typedef {import('./guest-span.js').GuestSpan} GuestSpan */

/** The dwords copied at once. */
const WORDS = 4096;

/** Where the words being copied lie. @type {{ words: Int32Array, at: number }} */
const PLACE = { words: new Int32Array(0), at: 0 };

/**
 * The dwords of a span of guest memory by their index in it, copied a part at a time. An
 * address above 2^30 is a number a browser's V8 makes on the heap at each call it is handed
 * to, 2^31 in node: read by its address, a frame's command ring made a megabyte of them.
 * What the span holds stays as it is while it is read here: records a ring's routines have
 * finished, until its reader clears them.
 */
export class SpanWords {
    constructor(){
        this.words = new Uint32Array(WORDS);
        this.bytes = new Uint8Array(this.words.buffer);
        this.guest = /** @type {import('../../../system/port.js').Port | null} */ (null);
        this.address = 0;
        /** The span's whole dwords, and those copied: the first one's index, and how many. */
        this.length = 0;
        this.from = 0;
        this.count = 0;
    }

    /** @param {GuestSpan} span @returns {SpanWords} */
    of(span){
        return this.lay(span.guest, span.address, span.length);
    }

    /** @param {import('../../../system/port.js').Port} guest @param {number} address @param {number} length */
    lay(guest, address, length){
        this.guest = guest;
        this.address = address;
        this.length = length >>> 2;
        this.from = this.count = 0;
        return this;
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
     * @param {number} index @param {number} count @param {Uint32Array} into
     */
    copy(index, count, into){
        for (let done = 0; done < count;)
        {
            const near = index + done - this.from;
            const have = near >= 0 && near < this.count ? this.count - near
                : this.load(index + done);
            const start = near >= 0 && near < this.count ? near : 0;
            const take = Math.min(have, count - done);
            for (let k = 0; k < take; k++)
            {
                into[done + k] = this.words[start + k];
            }
            if (take === 0)
            {
                into.fill(0, done, count);
                return;
            }
            done += take;
        }
    }

    /**
     * Those from `index` on copied here: one by one where they lie together, which makes no
     * view of them, else as the port copies bytes.
     *
     * @param {number} index @returns {number}  how many, 0 past the span
     */
    load(index){
        const { guest, words } = this;
        this.from = index;
        this.count = index >= 0 ? Math.max(0, Math.min(WORDS, this.length - index)) : 0;
        if (this.count > 0 && guest?.placedWords(this.address + index * 4, this.count, PLACE))
        {
            const { words: held, at } = PLACE;
            for (let k = 0; k < this.count; k++)
            {
                words[k] = held[at + k];
            }
        }
        else if (this.count > 0)
        {
            guest?.snapshot(this.address + index * 4, this.count * 4, this.bytes);
        }
        return this.count;
    }
}
