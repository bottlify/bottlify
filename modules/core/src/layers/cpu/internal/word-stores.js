/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Dwords the engine stores into a program's memory - an answer's field, a RECT's sides - with one
 * look, in Rust, at what says whether it may (`words-rust/lib.rs`). In JavaScript each dword asked
 * its frame, its page, Cellar and the translator by a call each, half a microsecond together.
 *
 * It answers false, nothing stored, where anything is out of the ordinary: the caller's long way
 * then makes the store, or refuses it, as it always did.
 */

import { TOLD_BYTES } from '@bottlify/cellar';
import { bufferNow } from '../../../system/buffer-now.js';
import { rustModule } from '../../../system/rust-module.js';
import { WORDS_32, WORDS_64 } from './words.bytes.js';

/** Two words of ours, before what Cellar tells: that grows with its versions. */
const OURS_BYTES = 8;
/** What a space says of itself to the module. */
export const WORD_STORES_BYTES = OURS_BYTES + TOLD_BYTES;

/**
 * @param {Object} space
 * @param {WebAssembly.Memory} space.memory  the run's
 * @param {import('@bottlify/cellar').Frames} space.frames
 * @param {number} space.at  `WORD_STORES_BYTES` of the process's own: every executor of it says
 *     the same there
 * @param {number} space.flagsAt  the first byte of the pages' flags
 * @param {number} space.nullFrame  where the frame lies that stands for one no one has
 */
export function createWordStores({ memory, frames, at, flagsAt, nullFrame }){
    frames.tell(at + OURS_BYTES);
    new Int32Array(bufferNow(memory), at, 2).set([flagsAt / 4, nullFrame]);
    const { words } = /** @type {{ words: (told: number, address: number, count: number, a: number,
        b: number, c: number, d: number) => number }} */ (
        /** @type {unknown} */ (rustModule(memory, WORDS_32, WORDS_64)));
    const told = (at + OURS_BYTES) / 4;
    const counts = { made: 0, left: 0 };
    return {
        counts,
        /**
         * Whether the first `count` of the four were stored at `address`, a multiple of 4.
         *
         * @param {number} address @param {number} count  1 to 4
         * @param {number} a @param {number} b @param {number} c @param {number} d
         */
        store: (address, count, a, b, c, d)=>{
            const made = words(told, address, count, a, b, c, d) !== 0;
            counts[made ? 'made' : 'left']++;
            return made;
        },
    };
}
