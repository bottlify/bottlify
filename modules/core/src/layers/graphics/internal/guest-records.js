/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { wholeAddress } from '../../../system/address.js';
import { verifyGuestRange } from '../../../system/port.js';
import { GuestSpan } from './guest-span.js';

/**
 * Validate the input now but keep only its address across draw preparation.
 * The local ring or remote packet takes the bytes before the call returns.
 * @param {import('../../../system/port.js').Port} guest
 * @param {number} pointer @param {number} length
 */
export function drawArray(guest, pointer, length){
    const address = wholeAddress(pointer);
    if (!address || !(length > 0))
    {
        return null;
    }
    verifyGuestRange(guest, address, length);
    return new GuestSpan(guest, address, length);
}

export { visitRecordRanges, visitRecords } from '../../../system/byte-source.js';
