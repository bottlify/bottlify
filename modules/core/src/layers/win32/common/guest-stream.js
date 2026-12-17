/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { guestFields } from '../../../system/port.js';
import { wholeAddress } from './pointers.js';

/**
 * Keep a guest address across callbacks, never a translated view. The
 * prefix holds pcbRead and may be reused for a header when writing.
 * @typedef {{allocate: (bytes: number) => number, free: (address: number) => unknown,
 *     resize?: (address: number, bytes: number, trim?: boolean) => boolean}} Heap
 */
export class GuestStream {
    /**
     * @param {import('./guest.js').Guest} guest @param {Heap} heap
     * @param {number} prefix @param {number} [at] @param {number} [used]
     */
    constructor(guest, heap, prefix, at = 0, used = 0){
        this.guest = guest;
        this.heap = heap;
        this.prefix = prefix;
        this.base = at;
        this.start = at + prefix;
        this.capacity = used;
        this.used = used;
        this.refs = 1;
    }

    /** @param {number} size */
    reserve(size){
        if (this.capacity >= size)
        {
            return true;
        }
        const room = Math.max(size, this.capacity * 2);
        return this.grow(room) || (room > size && this.grow(size));
    }

    /** @param {number} room */
    grow(room){
        if (this.base && this.heap.resize?.(this.base, room + this.prefix))
        {
            this.capacity = room;
            return true;
        }
        const block = wholeAddress(this.heap.allocate(room + this.prefix));
        if (!block)
        {
            return false;
        }
        if (this.base)
        {
            try
            {
                if (this.used)
                {
                    this.guest.copy(block + this.prefix, this.start, this.used);
                }
            }
            catch (e){
                this.heap.free(block);
                throw e;
            }
            this.heap.free(this.base);
        }
        this.base = block;
        this.start = block + this.prefix;
        this.capacity = room;
        return true;
    }

    /** End of loading. Keep the header and the bytes actually read. */
    finish(){
        if (this.base && this.used < this.capacity
            && this.heap.resize?.(this.base, this.prefix + this.used, true))
        {
            this.capacity = this.used;
        }
    }

    /** Read fields synchronously. A split stream keeps its addresses. */
    fields(){
        return guestFields(this.guest, this.start, this.used);
    }

    /** Once loading is over retain the payload by offset.
     * @param {number} offset @param {number} [length] */
    trim(offset, length = this.used){
        const skip = Math.min(offset, this.used);
        this.start += skip;
        this.used = Math.min(this.used - skip, length);
        this.capacity -= skip;
    }

    dispose(){
        if (--this.refs === 0 && this.base)
        {
            this.heap.free(this.base);
            this.base = 0;
        }
    }
}
