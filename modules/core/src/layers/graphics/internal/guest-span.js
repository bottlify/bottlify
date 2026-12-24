/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { putBytes } from '../../../system/byte-source.js';

export { BytePieces, ByteWindow, GuestSpan, sourceAt, sourceFields, putBytes, viewOf }
    from '../../../system/byte-source.js';

/** @typedef {import('../../../system/byte-source.js').ByteSource} ByteSource */
/** @typedef {import('../../../system/byte-source.js').ByteData} ByteData */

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
