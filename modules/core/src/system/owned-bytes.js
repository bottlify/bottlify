/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { ownedBytes } from './port.js';

/**
 * Retain bytes the sender gave up. A private array decoded by Cellar owns
 * its buffer. A shared lend is returned on handler exit or link close, and
 * a subrange must not retain an unrelated allocation.
 *
 * @param {Uint8Array} bytes
 */
export function takeBytes(bytes){
    return bytes.buffer instanceof ArrayBuffer && bytes.byteLength === bytes.buffer.byteLength
        ? bytes : ownedBytes(bytes);
}
