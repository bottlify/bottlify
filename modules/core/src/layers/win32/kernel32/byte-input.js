/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { verifyGuestRange } from '../../../system/port.js';

/**
 * Synchronous input for codecs that look ahead or revisit earlier bytes.
 * Consume before any other guest access. Never retain a view across a refill.
 * @typedef {Uint8Array | {length: number, read: (index: number) => number}} ByteInput
 */

/** @param {ByteInput} bytes @param {number} index */
export function byteAt(bytes, index){
    return bytes instanceof Uint8Array ? bytes[index] : bytes.read(index);
}

/**
 * @param {import('../../../system/port.js').Port} guest
 * @param {number} address @param {number} length @returns {ByteInput}
 */
export function guestInput(guest, address, length){
    const direct = guest.contiguous(address, length);
    if (direct)
    {
        return direct;
    }
    verifyGuestRange(guest, address, length);
    let start = 0;
    let end = 0;
    /** @type {Uint8Array | null} */
    let part = null;
    return {
        length,
        read(index){
            if (index < 0 || index >= length)
            {
                throw new RangeError('Outside the codec input');
            }
            if (index < start || index >= end)
            {
                const within = (address + index) % 4096;
                start = Math.max(0, index - within);
                end = Math.min(length, index + 4096 - within);
                part = guest.contiguous(address + start, end - start);
            }
            return part ? part[index - start] : guest.u8(address + index);
        },
    };
}
