/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { widenBounds } from './index-bounds.js';

/**
 * The highest index of ranges of index buffers, each read once for a write into its buffer: for
 * draws whose indices nothing else reads. One written as often as it is drawn is not read.
 */
export class HighestIndices {
    constructor(){
        /** @type {WeakMap<object, { version: number, frame: number, size: number, whole: number,
         *     ranges: Map<number, number> | null }>} */
        this.kept = new WeakMap();
        this.bounds = { min: -1, max: 0 };
    }

    /**
     * @param {object} buffer @param {number} version  another after each write into it
     * @param {number} frame @param {Uint8Array} bytes  the buffer's, whole
     * @param {number} size  an index's bytes @param {number} from @param {number} count
     * @param {number} most  the highest that is in place
     * @returns {boolean} whether one of the range is above `most`; false where it is not known
     */
    past(buffer, version, frame, bytes, size, from, count, most){
        let kept = this.kept.get(buffer);
        if (!kept || kept.version !== version || kept.size !== size)
        {
            kept = { version, frame, size, whole: -1, ranges: null };
            this.kept.set(buffer, kept);
        }
        if (kept.whole < 0)
        {
            if (kept.frame === frame)
            {
                return false;
            }
            kept.whole = this.highest(bytes, 0, size, Math.floor(bytes.length / size));
        }
        if (kept.whole <= most && from % size === 0)
        {
            return false;
        }
        const key = from * 2 ** 26 + count;
        const ranges = kept.ranges ??= new Map();
        let highest = ranges.get(key);
        if (highest === undefined)
        {
            ranges.set(key, highest = this.highest(bytes, from, size, count));
        }
        return highest > most;
    }

    /** @param {Uint8Array} bytes @param {number} from @param {number} size @param {number} count */
    highest(bytes, from, size, count){
        this.bounds.min = -1;
        this.bounds.max = 0;
        widenBounds(bytes, from, size, count, this.bounds);
        return this.bounds.max;
    }
}
