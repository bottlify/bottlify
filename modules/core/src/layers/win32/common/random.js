/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The host's cryptographic generator into guest memory, which is shared. */

import { writeRecords } from '../../../system/records.js';

/** The bytes drawn at a time: the platform fills no shared buffer, so they pass through these. */
const DRAWN = 1024;

/**
 * Fills a buffer of the program's, checked and drawn a piece at a time: a
 * length it does not have faults where it ends, nothing drawn for the rest.
 *
 * @param {import('./guest.js').Guest} guest @param {number} address @param {number} length
 */
export function writeRandom(guest, address, length){
    const drawn = new Uint8Array(Math.min(length, DRAWN));
    writeRecords(guest, address, length, chunk=>{
        for (let at = 0; at < chunk.length; at += drawn.length)
        {
            chunk.set(crypto.getRandomValues(drawn).subarray(0, chunk.length - at), at);
        }
    });
}
