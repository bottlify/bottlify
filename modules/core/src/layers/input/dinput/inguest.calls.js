/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// inguest.js's @guestCode functions as the engine reaches them, each width's code
// loaded when a process of that width is made. Written by `npm run build`
// (scripts/build-guest-code.mjs), not edited by hand: a unit test compares.

import { declareGuestCode } from '../../../system/guest-code.js';

const FUNCTIONS = /** @type {const} */ ({
    GetDeviceData: {
        convention: 'stdcall',
        params: ['ptr', 'u32', 'ptr', 'ptr', 'u32'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'ptr', 'teb', 'pointerBytes', 'host'],
        wide: true,
    },
});

export const COMPILED = declareGuestCode('layers/input/dinput/inguest.js', FUNCTIONS, {
    32: ()=>import('./inguest.x86.js'),
    64: ()=>import('./inguest.x64.js'),
});
