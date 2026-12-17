/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { verifyGuestRange } from '../../../system/port.js';

/**
 * Compare by the caller's SBCS table, including the magnitude of the first
 * difference. Frame boundaries on opposite sides need not coincide.
 * @param {import('../../../system/port.js').Port} guest
 * @param {number} left @param {number} right @param {number} count
 * @param {Uint8Array} table
 */
export function compareMapped(guest, left, right, count, table){
    verifyGuestRange(guest, left, count);
    verifyGuestRange(guest, right, count);
    return guest.foldBytes(left, count, (order, at, a)=>{
        if (order)
        {
            return order;
        }
        return guest.foldBytes(right + at, a.length, (result, start, b)=>{
            if (!result)
            {
                for (let i = 0; i < b.length; i++)
                {
                    const difference = table[a[start + i]] - table[b[i]];
                    if (difference)
                    {
                        return difference;
                    }
                }
            }
            return result;
        }, 0);
    }, 0);
}

/**
 * Swap byte pairs or translate bytes with an SBCS table. A pair may straddle
 * two frames. For a forward overlap, make the last output unit first.
 * @param {import('../../../system/port.js').Port} guest
 * @param {number} to @param {number} from @param {number} length
 * @param {Uint8Array | 'swap'} mode
 */
export function transformBytes(guest, to, from, length, mode){
    if (!length)
    {
        return;
    }
    verifyGuestRange(guest, from, length);
    verifyGuestRange(guest, to, length, 'write');
    const backward = from < to && to < from + length;
    // Read each source unit completely before writing it. A checked word
    // access also handles an odd address on either side of a frame boundary.
    const unit = mode === 'swap' ? 2 : 1;
    for (let done = 0; done < length; done += unit)
    {
        const at = backward ? length - done - unit : done;
        if (mode === 'swap')
        {
            const pair = guest.u16(from + at);
            guest.set16(to + at, (pair >>> 8) | ((pair & 255) << 8));
        }
        else
        {
            guest.set8(to + at, mode[guest.u8(from + at)]);
        }
    }
}
