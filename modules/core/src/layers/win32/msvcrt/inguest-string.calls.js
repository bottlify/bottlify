/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// inguest-string.js's @guestCode functions as the engine reaches them, each width's code
// loaded when a process of that width is made. Written by `npm run build`
// (scripts/build-guest-code.mjs), not edited by hand: a unit test compares.

import { declareGuestCode } from '../../../system/guest-code.js';

const FUNCTIONS = /** @type {const} */ ({
    stringConstruct: {
        convention: 'thiscall',
        params: ['ptr'],
        returns: 'ptr',
        uses: ['setU8', 'setU32', 'pointerBytes'],
        wide: true,
    },
    stringFromText: {
        convention: 'thiscall',
        params: ['ptr', 'ptr'],
        returns: 'ptr',
        uses: ['u8', 'setU32', 'copyUp', 'host', 'pointerBytes'],
        wide: true,
    },
    stringCopy: {
        convention: 'thiscall',
        params: ['ptr', 'ptr'],
        returns: 'ptr',
        uses: ['u32', 'setU32', 'copyUp', 'host', 'pointerBytes', 'ptr'],
        wide: true,
    },
    stringDestroy: {
        convention: 'thiscall',
        params: ['ptr'],
        returns: 'u32',
        uses: ['u32', 'setU8', 'setU32', 'host', 'pointerBytes'],
        wide: true,
    },
    stringText: {
        convention: 'thiscall',
        params: ['ptr'],
        returns: 'ptr',
        uses: ['u32', 'pointerBytes', 'ptr'],
        wide: true,
    },
    stringAt: {
        convention: 'thiscall',
        params: ['ptr', 'u32'],
        returns: 'ptr',
        uses: ['u32', 'pointerBytes', 'ptr'],
        wide: true,
    },
    stringSize: {
        convention: 'thiscall',
        params: ['ptr'],
        returns: 'u32',
        uses: ['u32', 'pointerBytes'],
        wide: true,
    },
    stringAppendChar: {
        convention: 'thiscall',
        params: ['ptr', 'u32'],
        returns: 'ptr',
        uses: ['u32', 'setU8', 'setU32', 'host', 'pointerBytes', 'ptr'],
        wide: true,
    },
    stringResize: {
        convention: 'thiscall',
        params: ['ptr', 'u32'],
        returns: 'u32',
        uses: ['u32', 'setU8', 'setU32', 'host', 'pointerBytes', 'ptr'],
        wide: true,
    },
    stringReserve: {
        convention: 'thiscall',
        params: ['ptr', 'u32'],
        returns: 'u32',
        uses: ['u32', 'host', 'pointerBytes'],
        wide: true,
    },
});

export const COMPILED = declareGuestCode('layers/win32/msvcrt/inguest-string.js', FUNCTIONS, {
    32: ()=>import('./inguest-string.x86.js'),
    64: ()=>import('./inguest-string.x64.js'),
});
