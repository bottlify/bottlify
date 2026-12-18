/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Which byte ranges of one buffer object the recorded draws of frames not yet
 * flushed read: what decides whether a write into the buffer must rename it
 * (`gpu.js`, `bufferFor`).
 *
 * Two costs this keeps bounded, both of which grew with the draws a frame
 * makes:
 *
 * - **Memory.** A frame's ranges are dropped once it has flushed, at the next
 *   frame's first read of the buffer and not only when the buffer is written:
 *   a buffer drawn every frame and never written again would otherwise keep
 *   every draw's range for the life of the run.
 * - **Time per write.** A write is checked against each frame's hull before
 *   any of its ranges. A program that fills a buffer at rising offsets between
 *   its draws -- a vertex cache for one frame's generated vertices -- writes
 *   past everything the frame has read so far, and scanning the frame's ranges
 *   for each such write made a frame cost the square of its draws.
 */

/**
 * @typedef {Object} FrameReads
 * @property {number} frame
 * @property {number} start  the hull of the frame's ranges
 * @property {number} end
 * @property {number[]} spans  start/end pairs, `used` of its numbers; the last one
 *           extended in place when a draw reads on from where the previous one stopped
 * @property {number} used  kept apart from the list's length, which stays for the next frame
 */

/**
 * @param {(frame: number) => boolean} unflushed  whether a frame's draws may
 *        still read the buffer's current backing
 */
export function createBufferReads(unflushed){
    /**
     * The first `held`, oldest first; past them, `spare` records of frames flushed, for the
     * next frames' first reads: a buffer drawn every frame made a record and its list each
     * frame, which a level of models made per model. Counted, not cut to length, so that
     * the lists keep their room.
     * @type {FrameReads[]}
     */
    const frames = [];
    let held = 0;
    let ranges = 0;
    let examined = 0;

    const prune = ()=>{
        let kept = 0;
        for (let i = 0; i < held; i++)
        {
            const frameReads = frames[i];
            if (unflushed(frameReads.frame))
            {
                // Swapped, not copied over: the one flushed goes past the held, a spare.
                frames[i] = frames[kept];
                frames[kept++] = frameReads;
            }
            else
            {
                ranges -= frameReads.used / 2;
            }
        }
        held = kept;
    };

    return {
        /**
         * A draw of `frame` reads `[start, end)`.
         *
         * @param {number} frame @param {number} start @param {number} end
         */
        note(frame, start, end){
            const last = held > 0 ? frames[held - 1] : null;
            if (last === null || last.frame !== frame)
            {
                prune();
                const made = frames[held];
                if (made)
                {
                    made.frame = frame;
                    made.start = start;
                    made.end = end;
                    made.spans[0] = start;
                    made.spans[1] = end;
                    made.used = 2;
                }
                else
                {
                    frames[held] = { frame, start, end, spans: [start, end], used: 2 };
                }
                held++;
                ranges++;
                return;
            }
            last.start = Math.min(last.start, start);
            last.end = Math.max(last.end, end);
            const spans = last.spans;
            const at = last.used - 2;
            if (start <= spans[at + 1] && end >= spans[at])
            {
                spans[at] = Math.min(spans[at], start);
                spans[at + 1] = Math.max(spans[at + 1], end);
                return;
            }
            spans[last.used++] = start;
            spans[last.used++] = end;
            ranges++;
        },

        /**
         * Whether a draw of an unflushed frame read any byte of `[start, end)`.
         *
         * @param {number} start @param {number} end
         * @returns {boolean}
         */
        overlaps(start, end){
            prune();
            for (let k = 0; k < held; k++)
            {
                const frameReads = frames[k];
                if (frameReads.start >= end || start >= frameReads.end)
                {
                    continue;
                }
                const spans = frameReads.spans;
                for (let i = 0; i < frameReads.used; i += 2)
                {
                    examined++;
                    if (spans[i] < end && start < spans[i + 1])
                    {
                        return true;
                    }
                }
            }
            return false;
        },

        /** The backing was renamed: nothing recorded reads the new one. */
        clear(){
            held = 0;
            ranges = 0;
        },

        /** The ranges held, and how many a write has been compared against in all. */
        stats: ()=>({ ranges, examined }),
    };
}
