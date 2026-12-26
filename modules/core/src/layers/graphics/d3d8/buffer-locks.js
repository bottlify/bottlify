/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { D3DLOCK } from './constants.js';

/**
 * A Direct3D 8 or 9 vertex or index buffer's locks, which nest: the runtime
 * counts them, and a buffer is free again once every lock has its unlock. A
 * program that fills a dynamic index buffer a piece at a time may lock the
 * next piece before it unlocks the last, and a refusal there was an
 * assertion box a frame.
 *
 * The renderer holds one lock of a buffer at a time, so a nested lock that
 * reaches outside what is held lets it go and takes the union again under
 * NOOVERWRITE: what the first lock wrote is kept, and the last unlock sends
 * all of it. A lock to read is none to the renderer, so the first to write
 * inside one is taken as its own.
 *
 * One record with its methods on the class: a program that makes its buffers anew each frame had
 * a scope and six functions made for each.
 */
export class BufferLocks {
    #owner;
    /** How many locks are held. */
    count = 0;
    #from = 0;
    #to = 0;
    /** Whether a lock held may write. */
    #writes = false;

    /**
     * @param {{ length: number, locked: (offset: number, length: number, flags: number) => void,
     *     unlocked: () => void }} owner  the buffer, told what its renderer is to hold
     */
    constructor(owner){
        this.#owner = owner;
    }

    // The recorder lends the same span the renderer will read, only
    // when this unlock will release it. Read locks have no such span.
    get writtenFrom(){
        return this.count === 1 && this.#writes ? this.#from : 0;
    }

    get writtenTo(){
        return this.count === 1 && this.#writes ? this.#to : 0;
    }

    /**
     * A lock of `size` bytes from `offset`, zero meaning to the end.
     *
     * @param {number} offset @param {number} size @param {number} flags D3DLOCK
     * @returns {number | null} the length locked, or null for a range the
     *     buffer does not have
     */
    take(offset, size, flags){
        const { length } = this.#owner;
        const locked = size === 0 ? length - offset : size;
        if (offset < 0 || !(locked > 0) || offset + locked > length)
        {
            return null;
        }
        const writing = (flags & D3DLOCK.READONLY) === 0;
        if (this.count === 0 || (writing && !this.#writes))
        {
            this.#from = offset;
            this.#to = offset + locked;
            this.#writes = writing;
            this.#owner.locked(offset, locked, flags);
        }
        else if (writing && (offset < this.#from || offset + locked > this.#to))
        {
            this.#from = Math.min(this.#from, offset);
            this.#to = Math.max(this.#to, offset + locked);
            this.#owner.unlocked();
            this.#owner.locked(this.#from, this.#to - this.#from, D3DLOCK.NOOVERWRITE);
        }
        this.count++;
        return locked;
    }

    /** @returns {boolean} false when nothing was locked */
    release(){
        if (this.count === 0)
        {
            return false;
        }
        this.count--;
        if (this.count === 0)
        {
            this.#owner.unlocked();
        }
        return true;
    }
}
