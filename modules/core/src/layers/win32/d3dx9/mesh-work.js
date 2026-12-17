/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { ImageBytes } from '../../media/internal/encoded-image.js';
import { roomDenied } from '../../../system/byte-range.js';

const E_OUTOFMEMORY = 0x8007000e;

/** Storage for a mesh operation that spans several independent buffer locks. */
export class MeshWork {
    /** @param {import('../common/guest.js').Guest} guest */
    constructor(guest){
        this.guest = guest;
        this.storage = new ImageBytes(guest.run);
    }

    /** @param {number} size */
    bytes(size){
        return this.storage.allocate(size);
    }

    /** @param {number} count @param {boolean} wide @param {number} [source] */
    indices(count, wide, source){
        const Index = wide ? Uint32Array : Uint16Array;
        const bytes = this.bytes(count * Index.BYTES_PER_ELEMENT);
        if (source !== undefined)
        {
            this.guest.snapshot(source, bytes.length, bytes);
        }
        return wide ? new Uint32Array(bytes.buffer, bytes.byteOffset, count)
            : new Uint16Array(bytes.buffer, bytes.byteOffset, count);
    }

    /** @param {number} count */
    words(count){
        const bytes = this.bytes(count * 4);
        return new Uint32Array(bytes.buffer, bytes.byteOffset, count);
    }
}

/**
 * @template T
 * @param {import('../common/guest.js').Guest} guest
 * @param {(work: MeshWork) => Promise<T>} use
 */
export async function withMeshWork(guest, use){
    const work = new MeshWork(guest);
    try
    {
        return await use(work);
    }
    catch (e){
        if (roomDenied(e))
        {
            return E_OUTOFMEMORY;
        }
        throw e;
    }
    finally
    {
        work.storage.release();
    }
}
