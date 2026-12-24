/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A block of guest memory opened once - a command ring - and read by offsets into it.
 *
 * An address past 2^30 is a number a browser's V8 makes on the heap at every call it is handed
 * to, past 2^31 in node: a ring read by `ring + offset` made three to six of them a read. The
 * block keeps the address of its part of each frame, made when it was opened, and hands on
 * only those; an offset is a small integer.
 */

import { copyWithinRun } from '@bottlify/cellar';
import { wholeAddress } from './address.js';
import { atRunsEnd } from './run-scratch.js';

/** @typedef {{ words: Int32Array, at: number }} Place  dwords, and the index of one */

/** A frame's bytes are 2^16, and its dwords. */
const FRAME_SHIFT = 16;
const FRAME_BYTES = 1 << FRAME_SHIFT;
const FRAME_WORDS = FRAME_BYTES / 4;

/** @type {Int32Array} */
const NO_WORDS = new Int32Array(0);
/** @type {Uint8Array} */
const NO_BYTES = new Uint8Array(0);
/** Where a frame's part lies. @type {Place} */
const PART = { words: NO_WORDS, at: 0 };
/** Where what `snapshot` copies lies. @type {Place} */
const COPIED = { words: NO_WORDS, at: 0 };
/** The bytes of the memory copied from last. @type {Uint8Array} */
let bytes = NO_BYTES;
atRunsEnd(()=>{
    PART.words = COPIED.words = NO_WORDS;
    bytes = NO_BYTES;
});

export class GuestBlock {
    /** @param {import('./port.js').Port} guest @param {number} address @param {number} length */
    constructor(guest, address, length){
        this.guest = guest;
        const whole = this.address = wholeAddress(address);
        this.length = length;
        /** Where in its first frame the block begins. */
        this.first = whole % FRAME_BYTES;
        /** And its first whole dword, which its part of that frame is kept from. */
        this.dword = this.first + (-this.first & 3);
        /**
         * By frame, the address of the block's part of it. The null keeps this a list of
         * values: a list of numbers alone holds them bare, and makes each anew as it is read.
         *
         * @type {(number | null)[]}
         */
        this.parts = [null];
        for (let at = -this.first; at < length; at += FRAME_BYTES)
        {
            this.parts.push(whole + (at > 0 ? at : this.dword - this.first));
        }
    }

    /**
     * Where `count` dwords from `offset` lie together in the shared RAM (`Port.placedWords`);
     * false where they do not, or are not all the block's.
     *
     * @param {number} offset @param {number} count @param {Place} into
     */
    placedWords(offset, count, into){
        const from = this.first + offset;
        if (offset < 0 || count < 0 || offset + count * 4 > this.length || (from & 3) !== 0)
        {
            return false;
        }
        const last = Math.max(from, from + count * 4 - 1) >>> FRAME_SHIFT;
        /** Where the first frame's first dword would lie, by each of the frames alike. */
        let origin = 0;
        for (let frame = from >>> FRAME_SHIFT, k = 0; frame <= last; frame++, k++)
        {
            const skipped = frame === 0 ? this.dword : 0;
            const end = Math.min(FRAME_BYTES, this.first + this.length - frame * FRAME_BYTES);
            // The whole of the block's part, so that no address but the kept one is made.
            if (!this.guest.placedWords(/** @type {number} */ (this.parts[frame + 1]),
                (end - skipped) >>> 2, PART))
            {
                return false;
            }
            const found = PART.at - (skipped >>> 2) - frame * FRAME_WORDS;
            if (k > 0 && found !== origin)
            {
                return false;
            }
            origin = found;
        }
        into.words = PART.words;
        into.at = origin + (from >>> 2);
        return true;
    }

    /**
     * `length` bytes from `offset` copied into `into` at `at`: within the run's memory both lie
     * in, where they lie so; else as the port copies them, by their address.
     *
     * @param {number} offset @param {number} length @param {Uint8Array} into @param {number} at
     */
    snapshot(offset, length, into, at){
        if ((length & 3) === 0 && this.placedWords(offset, length >>> 2, COPIED))
        {
            const { words } = COPIED;
            if (bytes.buffer !== words.buffer)
            {
                bytes = new Uint8Array(words.buffer);
            }
            if (copyWithinRun(into, at, bytes, words.byteOffset + COPIED.at * 4, length))
            {
                return;
            }
        }
        this.guest.snapshot(this.address + offset, length, into, at);
    }
}
