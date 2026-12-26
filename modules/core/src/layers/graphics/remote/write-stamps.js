/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { createStamps } from '@bottlify/cellar/advanced';
import { wholeAddress } from '../../../system/address.js';

/** The pages a take found: one list for every watch, filled again by the next. @type {number[]} */
const pages = [];

/** A look at the writes over a range, since the last of its own. */
class WriteWatch {
    #watch;

    /** @param {ReturnType<ReturnType<typeof createStamps>['watch']>} watch */
    constructor(watch){
        this.#watch = watch;
    }

    /**
     * The pages written since they were last taken: read before the next take of any, as the
     * engine's clock hands them. A list a take was a draw's garbage.
     *
     * @param {number} from @param {number} bytes
     */
    take(from, bytes){
        pages.length = this.#watch.take(wholeAddress(from), Math.max(bytes, 1), pages);
        return pages;
    }

    /**
     * What `take` does, answering how many pages it found and making no list: for a caller that
     * asks only whether the bytes were written.
     *
     * @param {number} from @param {number} bytes
     */
    changed(from, bytes){
        return this.#watch.changed(wholeAddress(from), Math.max(bytes, 1));
    }
}

/**
 * Guest pointers can reach the device as signed 32-bit values. Cellar
 * owns the table and keeps independent cursors for partial reads.
 *
 * @param {Parameters<typeof createStamps>[0]} run
 */
export function createWriteStamps(run){
    const stamps = createStamps(run);
    return {
        /** @param {number} address @param {number} length */
        mark(address, length){
            if (length > 0)
            {
                stamps.mark(wholeAddress(address), length);
            }
        },
        /** @param {number} address @param {number} length */
        watch: (address, length)=>new WriteWatch(stamps.watch(wholeAddress(address),
            Math.max(length, 1))),
        close: stamps.close,
    };
}
