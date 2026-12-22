/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// inguest-scan.js's @guestCode functions as the engine reaches them, each width's code
// loaded when a process of that width is made. Written by `npm run build`
// (scripts/build-guest-code.mjs), not edited by hand: a unit test compares.

import { declareGuestCode } from '../../../system/guest-code.js';

const FUNCTIONS = /** @type {const} */ ({
    scanInto: {
        convention: 'cdecl',
        params: ['ptr', 'ptr', 'ptr', 'u32'],
        returns: 'i32',
        uses: [
            'u8', 'u32', 'setU8', 'setU16', 'setU32', 'setF32', 'setF64', 'controlWord',
            'setControlWord', 'pointerBytes',
        ],
        wide: true,
    },
    scanList: {
        convention: 'cdecl',
        params: ['ptr', 'ptr', 'ptr'],
        returns: 'i32',
        uses: [
            'u8', 'u32', 'setU8', 'setU16', 'setU32', 'setF32', 'setF64', 'controlWord',
            'setControlWord', 'host', 'pointerBytes',
        ],
        wide: true,
    },
});

export const COMPILED = declareGuestCode('layers/win32/msvcrt/inguest-scan.js', FUNCTIONS, {
    32: ()=>import('./inguest-scan.x86.js'),
    64: ()=>import('./inguest-scan.x64.js'),
});
