/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { wholeAddress } from '../common/pointers.js';
import { crc32 } from '../../../system/hash.js';

/**
 * The checksums ntdll computes over a caller's bytes.
 *
 * RtlComputeCrc32 is the CRC-32 of zlib and PNG (the reflected polynomial
 * 0xEDB88320, the value inverted on the way in and out), continued from the
 * value the caller passes: CRC over two pieces is the CRC of the first passed
 * to the second.
 */

/** @param {number} value @param {number} _offset @param {Uint8Array} bytes */
const continueCrc = (value, _offset, bytes)=>crc32(bytes, value);

/**
 * @param {{ guest: import('../common/guest.js').Guest }} host
 */
export function createChecksumFunctions(host){
    return {
        RtlComputeCrc32: {
            sig: 'DWORD RtlComputeCrc32(DWORD dwInitial, const BYTE *pData, INT iLen)',
            /** @param {number[]} args */
            handler: ([initial, data, length])=>(length | 0) <= 0 ? initial >>> 0
                : host.guest.foldBytes(wholeAddress(data), length | 0, continueCrc, initial >>> 0),
        },
    };
}
