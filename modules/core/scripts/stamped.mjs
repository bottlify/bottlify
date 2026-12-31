/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { SECTION } from '../src/layers/graphics/internal/command-table.js';

/**
 * A module's bytes with the stamp of the command table it was built with after them, in a section
 * of its own (`command-table.js` reads it as the module is loaded).
 *
 * @param {Uint8Array} wasm @param {string} stamp
 */
export function stamped(wasm, stamp){
    const body = Buffer.concat([Buffer.from([SECTION.length]), Buffer.from(SECTION + stamp)]);
    if (body.length > 127)
    {
        throw new Error('a stamp fits a length of one byte');
    }
    return Buffer.concat([wasm, Buffer.from([0, body.length]), body]);
}
