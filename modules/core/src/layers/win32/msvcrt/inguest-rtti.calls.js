/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// inguest-rtti.js's @guestCode functions as the engine reaches them, each width's code
// loaded when a process of that width is made. Written by `npm run build`
// (scripts/build-guest-code.mjs), not edited by hand: a unit test compares.

import { declareGuestCode } from '../../../system/guest-code.js';

const FUNCTIONS = /** @type {const} */ ({
    __RTDynamicCast: {
        convention: 'cdecl',
        sig: 'void *__RTDynamicCast(void *object, LONG delta, void *from, void *to, '
            + 'BOOL isReference)',
        params: ['ptr', 'i32', 'ptr', 'ptr', 'i32'],
        returns: 'ptr',
        uses: ['u8', 'u32', 'i32', 'ptr', 'pointerBytes', 'host'],
        wide: true,
    },
});

export const COMPILED = declareGuestCode('layers/win32/msvcrt/inguest-rtti.js', FUNCTIONS, {
    32: ()=>import('./inguest-rtti.x86.js'),
    64: ()=>import('./inguest-rtti.x64.js'),
});
