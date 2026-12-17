/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { verifyGuestRange } from '../../../system/port.js';

/** Each source byte is one character, including the C1 range. @param {Uint8Array} bytes */
export function latin1(bytes){
    let text = '';
    for (let at = 0; at < bytes.length; at += 8192)
    {
        text += String.fromCharCode(...bytes.subarray(at, at + 8192));
    }
    return text;
}

/** @param {string} text @param {number} offset @param {Uint8Array} bytes */
export function latinPart(text, offset, bytes){
    return text + latin1(bytes);
}

/** @param {import('../common/guest.js').Guest} guest @param {number} at @param {number} length */
export function sourceAt(guest, at, length){
    verifyGuestRange(guest, at, length);
    return guest.foldBytes(at, guest.stringByteLength(at, false, length), latinPart, '');
}
