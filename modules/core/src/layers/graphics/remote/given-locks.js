/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A lock of a render target given at once: the GPU is asked for its pixels at the first touch of
 * them, and never where the program touches none. Many lock their back buffer each frame to hold
 * the GPU back, and read nothing of it: a third of such a frame was the wait.
 *
 * Nothing of the lock is sent till then, and any other call the recording makes asks first. The
 * thread that locked is followed (`cpu/internal/watched-thread.js`): the pixels' address is on its
 * stack alone, and taken from there is taken for touched. Decision A375.
 */

/** Frames in a row with a lock that waited, before the next is given. */
export const FRAMES = 8;
/** Instructions a thread is followed for; past them its lock is made as any is. */
export const FOLLOWED = 5000;
/** Locks given between two looks at how many were touched. */
export const LOOKED = 32;

/**
 * @typedef {{ untilTouched: (address: number, length: number, come: () => void) =>
 *         { end: () => void } | null,
 *     followed: (what: { slot: number, from: number, to: number, most: number,
 *         has: () => void }) => { end: () => void } | null }} Touches  the memory layer's
 * @typedef {{ given: () => void, touched: () => void }} Told
 */

export class GivenLocks {
    #touches;
    #told;
    #frame = 0;
    #waitedAt = -1;
    #inRow = 0;
    #given = 0;
    #touched = 0;
    #off = false;
    /** The lock given and not touched: whose, its wait for a touch, and what makes it then.
     * @type {{ target: object, wait: { end: () => void }, make: () => void } | null} */
    #held = null;

    /** @param {Touches} touches @param {Partial<Told>} told */
    constructor(touches, told){
        this.#touches = touches;
        this.#told = told;
    }

    /** The target whose lock was given and is untouched, or null. */
    get target(){
        return this.#held?.target ?? null;
    }

    presented(){
        this.#frame++;
    }

    /** A lock waited for the GPU. */
    waited(){
        if (this.#waitedAt !== this.#frame)
        {
            this.#inRow = this.#waitedAt === this.#frame - 1 ? this.#inRow + 1 : 1;
            this.#waitedAt = this.#frame;
        }
    }

    /** Whether the next may be given. */
    may(){
        return !this.#off && this.#held === null && this.#inRow >= FRAMES;
    }

    /**
     * @param {object} target @param {{ address: number, length: number }} pixels
     * @param {number} slot  where the program is given their address
     * @param {() => void} make  locks it as ever, and waits
     * @returns {boolean} false where a touch there cannot be told
     */
    give(target, { address, length }, slot, make){
        const come = ()=>this.come();
        const thread = this.#touches.followed({ slot, from: address, to: address + length,
            most: FOLLOWED, has: come });
        const touch = thread && this.#touches.untilTouched(address, length, come);
        if (!thread || !touch)
        {
            thread?.end();
            return false;
        }
        const wait = { end(){ // cold: a lock of a target, once a frame.
            thread.end();
            touch.end();
        } };
        this.#held = { target, wait, make }; // cold: a lock of a target, once a frame.
        this.#given++;
        this.#told.given?.();
        return true;
    }

    /** The lock is made now: it was touched, or something is to come after it. */
    come(){
        const held = this.#held;
        if (held !== null)
        {
            this.#held = null;
            held.wait.end();
            this.#touched++;
            this.#told.touched?.();
            held.make();
        }
        this.#look();
    }

    /** Unlocked with no touch. */
    unlocked(){
        this.#held?.wait.end();
        this.#held = null;
        this.#look();
    }

    /** One that touches most of them waits all the same, and is asked for them sooner. */
    #look(){
        if (this.#given >= LOOKED)
        {
            this.#off = this.#touched * 2 > this.#given;
            this.#given = 0;
            this.#touched = 0;
        }
    }
}
