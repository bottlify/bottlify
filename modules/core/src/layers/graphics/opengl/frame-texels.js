/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * frame-texels - the texels of a frame's small uploads until it is replayed, one after another in
 * rooms of the run's memory: a body each in the store of texels was kilobytes of objects made for
 * a kilobyte of texels, every upload of every frame.
 */

/** An upload of more goes into the store. */
export const SMALL_TEXELS = 8 << 10;
export const ROOM_BYTES = 64 << 10;
/** What a texel, and a word of the copy to the device, begins at. */
const ALIGNED = 16;

/** @typedef {import('../../cache/scratch.js').Held} Held */

export class FrameTexels {
    /** @param {((name: string, length: number) => Held) | undefined} hold */
    constructor(hold){
        this.hold = hold;
        /** Its rooms, the first `rooms` of them this frame's. @type {Held[]} */
        this.held = [];
        this.rooms = 0;
        this.used = 0;
        /** Where the last taken lies. @type {Held | null} */
        this.room = null;
        this.at = 0;
    }

    /**
     * Room for `length` bytes, at `at` of `room` from now on; false where the run has none.
     *
     * @param {number} length  `SMALL_TEXELS` at the most
     */
    take(length){
        if (this.hold === undefined)
        {
            return false;
        }
        if (this.rooms === 0 || this.used + length > ROOM_BYTES)
        {
            if (this.rooms === this.held.length)
            {
                try
                {
                    const held = this.hold('gl/frame-texels', ROOM_BYTES);
                    // A frame that was never replayed is let go of with all it has.
                    held.until(this);
                    this.held.push(held);
                }
                catch (e){
                    if (/** @type {any} */ (e)?.name !== 'NoRoom')
                    {
                        throw e;
                    }
                    return false;
                }
            }
            this.rooms++;
            this.used = 0;
        }
        this.room = this.held[this.rooms - 1];
        this.at = this.used;
        this.used += Math.ceil(length / ALIGNED) * ALIGNED;
        return true;
    }

    /** The frame is on the queue. The rooms it filled are the next one's, and those past them
     * go back: all of them, of a frame that took none. */
    replayed(){
        while (this.held.length > this.rooms)
        {
            this.held.pop()?.release();
        }
        this.rooms = this.used = this.at = 0;
        this.room = null;
    }

    release(){
        this.rooms = 0;
        this.replayed();
    }
}
