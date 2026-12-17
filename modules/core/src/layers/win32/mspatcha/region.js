/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { verifyGuestRange, writeRange } from '../../../system/port.js';

/** @param {Uint8Array} into @param {number} offset @param {Uint8Array} part */
function copyPart(into, offset, part){
    writeRange(into, offset, part);
    return into;
}

/** A PA19 source borrows addresses only. The reader never crosses a callback. */
export class PatchRegion {
    /**
     * @param {import('../../../system/port.js').Port} guest
     * @param {number} address @param {number} length
     * @param {import('../../../system/byte-range.js').ByteRange} scratch
     */
    constructor(guest, address, length, scratch){
        this.guest = guest;
        this.address = address < 0 ? address >>> 0 : address;
        this.length = length;
        this.scratch = scratch;
        verifyGuestRange(guest, this.address, length);
    }

    /** @param {number} index */
    read(index){
        return this.guest.u8(this.address + index);
    }

    /** @param {number} index */
    word(index){
        return this.guest.u16(this.address + index);
    }

    /** @param {number} start @param {number} end @returns {PatchRegion} */
    subarray(start, end){
        return new PatchRegion(this.guest, this.address + start, end - start, this.scratch);
    }

    /** @param {number} start @param {Uint8Array} into */
    copyInto(start, into){
        this.guest.foldBytes(this.address + start, into.length, copyPart, into);
    }

    /** @param {{ update: (part: Uint8Array) => void }} digest */
    update(digest){
        this.guest.foldBytes(this.address, this.length, (state, at, part)=>{
            state.update(part);
            return state;
        }, digest);
    }

    /**
     * Only the PE header reader needs a contiguous table, at most one page.
     * Its contract permits reusing that space for every subsequent table.
     * @param {number} offset @param {number} size
     */
    at(offset, size){
        const length = Math.min(size, Math.max(0, this.length - offset));
        if (length)
        {
            const direct = this.guest.contiguous(this.address + offset, length);
            if (direct)
            {
                return direct;
            }
        }
        this.scratch.reserve(length);
        const part = this.scratch.bytes.subarray(0, length);
        if (length)
        {
            this.copyInto(offset, part);
        }
        return part;
    }
}
