/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { GuestSpan, putBytes } from '../../../system/byte-source.js';
import { verifyGuestRange } from '../../../system/port.js';

export { BytePieces, ByteWindow, GuestSpan, sourceAt, sourceFields, putBytes, viewOf }
    from '../../../system/byte-source.js';

/** @typedef {import('../../../system/byte-source.js').ByteSource} ByteSource */
/** @typedef {import('../../../system/byte-source.js').ByteData} ByteData */

/**
 * Says a context reads `bytes` of the program's without looking at one: a recording lends the
 * played side what its own contexts read (`observed`, seam/port), and one that makes nothing of
 * an upload has no other reason to.
 *
 * @param {ByteSource} bytes
 */
export function noteRead(bytes){
    if (bytes instanceof GuestSpan)
    {
        verifyGuestRange(bytes.guest, bytes.address, bytes.length);
    }
}

/**
 * Transfer packed rows in one pass. A zero source pitch repeats the same
 * row for each destination row.
 *
 * @param {Uint8Array} into @param {number} at @param {number} stride
 * @param {ByteSource} source @param {number} from @param {number} pitch
 * @param {number} rowBytes @param {number} rows
 */
export function putRows(into, at, stride, source, from, pitch, rowBytes, rows){
    if (pitch === rowBytes && stride === rowBytes)
    {
        putBytes(into, at, source, from, rowBytes * rows);
        return;
    }
    for (let row = 0; row < rows; row++)
    {
        putBytes(into, at + row * stride, source, from + row * pitch, rowBytes);
    }
}
