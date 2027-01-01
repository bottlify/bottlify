/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// long-blocks-guest.js's @guestCode functions as the engine reaches them, each width's code
// loaded when a process of that width is made. Written by `npm run build`
// (scripts/build-guest-code.mjs), not edited by hand: a unit test compares.

import { declareGuestCode } from '../../../system/guest-code.js';

const FUNCTIONS = /** @type {const} */ ({
    kindOf: {
        convention: 'cdecl',
        params: ['u32'],
        returns: 'u32',
        uses: [],
        wide: true,
    },
    placesOf: {
        convention: 'cdecl',
        params: ['u32'],
        returns: 'u32',
        uses: [],
        wide: true,
    },
    rowOf: {
        convention: 'cdecl',
        params: ['u32', 'ptr'],
        returns: 'u32',
        uses: ['u32'],
        wide: true,
    },
    takeOff: {
        convention: 'cdecl',
        params: ['u32', 'u32'],
        returns: 'u32',
        uses: ['u32', 'exchangePair'],
        wide: true,
    },
    layDown: {
        convention: 'cdecl',
        params: ['u32', 'u32'],
        returns: 'u32',
        uses: ['u32', 'exchangePair'],
        wide: true,
    },
    slabOf: {
        convention: 'cdecl',
        params: ['ptr'],
        returns: 'u32',
        uses: ['u32'],
        wide: true,
    },
    movedCell: {
        convention: 'cdecl',
        params: ['u32', 'u32', 'u32', 'u32'],
        returns: 'u32',
        uses: [
            'u8', 'u16', 'u32', 'setU16', 'setU32', 'copyUp', 'fill', 'compareExchange',
            'exchangePair',
        ],
        wide: true,
    },
    longAlloc: {
        convention: 'stdcall',
        params: ['ptr', 'u32', 'ptr'],
        returns: 'ptr',
        uses: ['u32', 'fill', 'exchangePair', 'host', 'pointerBytes'],
        wide: true,
    },
    longFree: {
        convention: 'stdcall',
        params: ['ptr', 'u32', 'ptr'],
        returns: 'u32',
        uses: ['u32', 'exchangePair', 'host'],
        wide: true,
    },
    longSize: {
        convention: 'stdcall',
        params: ['ptr', 'u32', 'ptr'],
        returns: 'u32',
        uses: ['u32', 'exchangePair', 'host'],
        wide: true,
    },
    longReAlloc: {
        convention: 'stdcall',
        params: ['ptr', 'u32', 'ptr', 'ptr'],
        returns: 'ptr',
        uses: [
            'u8', 'u16', 'u32', 'setU16', 'setU32', 'copyUp', 'fill', 'compareExchange',
            'exchangePair', 'host', 'pointerBytes',
        ],
        wide: true,
    },
    longMalloc: {
        convention: 'cdecl',
        params: ['ptr'],
        returns: 'ptr',
        uses: ['u32', 'exchangePair', 'host'],
        wide: true,
    },
    longCalloc: {
        convention: 'cdecl',
        params: ['ptr', 'ptr'],
        returns: 'ptr',
        uses: ['u32', 'fill', 'exchangePair', 'host', 'pointerBytes'],
        wide: true,
    },
    longFreeOfC: {
        convention: 'cdecl',
        params: ['ptr'],
        returns: 'void',
        uses: ['u32', 'exchangePair', 'host'],
        wide: true,
    },
    longMsize: {
        convention: 'cdecl',
        params: ['ptr'],
        returns: 'u32',
        uses: ['u32', 'exchangePair', 'host'],
        wide: true,
    },
    longRealloc: {
        convention: 'cdecl',
        params: ['ptr', 'ptr'],
        returns: 'ptr',
        uses: [
            'u8', 'u16', 'u32', 'setU16', 'setU32', 'copyUp', 'fill', 'compareExchange',
            'exchangePair', 'host',
        ],
        wide: true,
    },
});

export const COMPILED = declareGuestCode('layers/win32/kernel32/long-blocks-guest.js', FUNCTIONS, {
    32: ()=>import('./long-blocks-guest.x86.js'),
    64: ()=>import('./long-blocks-guest.x64.js'),
});
