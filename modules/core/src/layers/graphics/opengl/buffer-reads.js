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
 *
 * A buffer no recorded draw reads keeps no record of any: a program has thousands of them.
 */

import { Spares } from '../internal/spares.js';

/** What the draws of one frame read of a buffer. One flushed is any buffer's next. */
class FrameReads
{
    constructor(){
        this.frame = 0;
        /** The hull of the frame's ranges. */
        this.start = 0;
        this.end = 0;
        /**
         * Start and end pairs, `used` of its numbers; the last extended in place when a draw
         * reads on from where the previous one stopped. One range alone, as most buffers have,
         * is the hull and makes no list; a list made stays for the next.
         * @type {number[] | null}
         */
        this.spans = null;
        this.used = 0;
        /** The frame's before it. @type {FrameReads | null} */
        this.before = null;
    }
}
const spares = new Spares(()=>new FrameReads());

export class BufferReads
{
    /**
     * @param {(frame: number) => boolean} unflushed  whether a frame's draws may
     *        still read the buffer's current backing
     */
    constructor(unflushed){
        this.unflushed = unflushed;
        /** The last frame's, and by it those before. @type {FrameReads | null} */
        this.last = null;
        /** How many ranges a write has been compared against in all. */
        this.examined = 0;
    }

    /** The flushed frames' ranges dropped. */
    prune(){
        /** @type {FrameReads | null} */
        let later = null;
        for (let reads = this.last; reads !== null;)
        {
            const { before } = reads;
            if (this.unflushed(reads.frame))
            {
                later = reads;
            }
            else
            {
                if (later === null)
                {
                    this.last = before;
                }
                else
                {
                    later.before = before;
                }
                reads.before = null;
                spares.letGo(reads);
            }
            reads = before;
        }
    }

    /**
     * A draw of `frame` reads `[start, end)`.
     *
     * @param {number} frame @param {number} start @param {number} end
     */
    note(frame, start, end){
        const { last } = this;
        if (last === null || last.frame !== frame)
        {
            this.prune();
            const made = spares.take();
            made.frame = frame;
            made.start = start;
            made.end = end;
            made.used = 0;
            made.before = this.last;
            this.last = made;
            return;
        }
        if (last.used === 0)
        {
            if (start <= last.end && end >= last.start)
            {
                last.start = Math.min(last.start, start);
                last.end = Math.max(last.end, end);
                return;
            }
            last.spans ??= [];
            last.spans[0] = last.start;
            last.spans[1] = last.end;
            last.used = 2;
        }
        last.start = Math.min(last.start, start);
        last.end = Math.max(last.end, end);
        const spans = /** @type {number[]} */ (last.spans);
        const at = last.used - 2;
        if (start <= spans[at + 1] && end >= spans[at])
        {
            spans[at] = Math.min(spans[at], start);
            spans[at + 1] = Math.max(spans[at + 1], end);
            return;
        }
        spans[last.used++] = start;
        spans[last.used++] = end;
    }

    /**
     * Whether a draw of an unflushed frame read any byte of `[start, end)`.
     *
     * @param {number} start @param {number} end
     * @returns {boolean}
     */
    overlaps(start, end){
        this.prune();
        for (let reads = this.last; reads !== null; reads = reads.before)
        {
            if (reads.start >= end || start >= reads.end)
            {
                continue;
            }
            if (reads.used === 0)
            {
                this.examined++;
                return true;
            }
            const spans = /** @type {number[]} */ (reads.spans);
            for (let k = 0; k < reads.used; k += 2)
            {
                this.examined++;
                if (spans[k] < end && start < spans[k + 1])
                {
                    return true;
                }
            }
        }
        return false;
    }

    /** Nothing reads the buffer's new backing. */
    clear(){
        for (let reads = this.last; reads !== null;)
        {
            const { before } = reads;
            reads.before = null;
            spares.letGo(reads);
            reads = before;
        }
        this.last = null;
    }

    /** The ranges held, and how many a write has been compared against in all. */
    stats(){
        let ranges = 0;
        for (let reads = this.last; reads !== null; reads = reads.before)
        {
            ranges += Math.max(1, reads.used / 2);
        }
        return { ranges, examined: this.examined };
    }
}
