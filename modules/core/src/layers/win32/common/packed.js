/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { verifyGuestRange } from '../../../system/port.js';
import { writeRecords } from '../../../system/records.js';

/**
 * Move MSB-first indices at bit precision. Compare bit positions before
 * choosing the direction, even for a shift inside the same byte. Read the
 * two contributing bytes before each store. No source window survives it.
 *
 * @param {import('./guest.js').Guest} guest
 * @param {number | Uint8Array} src @param {number} shift
 * @param {number} dest @param {number} skip @param {number} count
 * @param {boolean} [preserveTail] WIC crops clear unused low bits.
 */
export function writePacked(guest, src, shift, dest, skip, count, preserveTail = true){
    if (!count)
    {
        return;
    }
    const size = Math.ceil((skip + count) / 8);
    const length = Math.ceil((shift + count) / 8);
    if (typeof src === 'number')
    {
        verifyGuestRange(guest, src, length);
    }
    verifyGuestRange(guest, dest, size, 'write');
    const first = skip ? guest.u8(dest) & (0xff << (8 - skip)) : 0;
    const tail = (skip + count) & 7;
    const last = tail && preserveTail ? guest.u8(dest + size - 1) & (0xff >>> tail) : 0;
    const delta = shift - skip;
    /** @param {number} i */
    const read = i=>i < 0 || i >= length ? 0
        : typeof src === 'number' ? guest.u8(src + i) : src[i];
    /** @param {number} i */
    const value = i=>{
        let byte = delta < 0 ? read(i - 1) << (8 + delta) | read(i) >>> -delta
            : read(i) << delta | read(i + 1) >>> (8 - delta);
        if (!i && skip)
        {
            byte = first | byte & (0xff >>> skip);
        }
        if (i === size - 1 && tail)
        {
            byte = last | byte & (0xff << (8 - tail));
        }
        return byte & 255;
    };
    if (typeof src !== 'number')
    {
        writeRecords(guest, dest, size, (part, offset)=>{
            for (let i = 0; i < part.length; i++)
            {
                part[i] = value(offset + i);
            }
        });
        return;
    }
    const reverse = dest < src + length && (dest > src || (dest === src && delta < 0));
    for (let done = 0; done < size; done++)
    {
        const i = reverse ? size - 1 - done : done;
        guest.set8(dest + i, value(i));
    }
}
