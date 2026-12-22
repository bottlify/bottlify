/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// inguest-print.js's @guestCode functions as the engine reaches them, each width's code
// loaded when a process of that width is made. Written by `npm run build`
// (scripts/build-guest-code.mjs), not edited by hand: a unit test compares.

import { declareGuestCode } from '../../../system/guest-code.js';

const FUNCTIONS = /** @type {const} */ ({
    formatInGuest: {
        convention: 'cdecl',
        params: ['ptr'],
        returns: 'u32',
        uses: ['u8', 'pointerBytes'],
        wide: true,
    },
    printInto: {
        convention: 'cdecl',
        params: ['ptr', 'u32', 'ptr', 'ptr', 'u32'],
        returns: 'u32',
        uses: ['u8', 'u32', 'ptr', 'setU8', 'setU32', 'pointerBytes'],
        wide: true,
    },
    vsprintf: {
        convention: 'cdecl',
        params: ['ptr', 'ptr', 'ptr'],
        returns: 'i32',
        uses: ['u8', 'u32', 'ptr', 'setU8', 'setU32', 'host', 'pointerBytes'],
        wide: true,
    },
    _vsnprintf: {
        convention: 'cdecl',
        params: ['ptr', 'u32', 'ptr', 'ptr'],
        returns: 'i32',
        uses: ['u8', 'u32', 'ptr', 'setU8', 'setU32', 'host', 'pointerBytes'],
        wide: true,
    },
    _vscprintf: {
        convention: 'cdecl',
        params: ['ptr', 'ptr'],
        returns: 'i32',
        uses: ['u8', 'u32', 'ptr', 'setU8', 'setU32', 'host', 'pointerBytes'],
        wide: true,
    },
    _vsnprintf_s: {
        convention: 'cdecl',
        params: ['ptr', 'u32', 'u32', 'ptr', 'ptr'],
        returns: 'i32',
        uses: ['u8', 'u32', 'ptr', 'setU8', 'setU32', 'host', 'pointerBytes'],
        wide: true,
    },
    vsprintf_s: {
        convention: 'cdecl',
        params: ['ptr', 'u32', 'ptr', 'ptr'],
        returns: 'i32',
        uses: ['u8', 'u32', 'ptr', 'setU8', 'setU32', 'host', 'pointerBytes'],
        wide: true,
    },
    __stdio_common_vsprintf: {
        convention: 'cdecl',
        params: ['i64', 'ptr', 'u32', 'ptr', 'ptr', 'ptr'],
        returns: 'i32',
        uses: ['u8', 'u32', 'ptr', 'setU8', 'setU32', 'host', 'pointerBytes', 'low64'],
        wide: true,
    },
    __stdio_common_vsprintf_s: {
        convention: 'cdecl',
        params: ['i64', 'ptr', 'u32', 'ptr', 'ptr', 'ptr'],
        returns: 'i32',
        uses: ['u8', 'u32', 'ptr', 'setU8', 'setU32', 'host', 'pointerBytes'],
        wide: true,
    },
    formatInGuestWide: {
        convention: 'cdecl',
        params: ['ptr'],
        returns: 'u32',
        uses: ['u16', 'pointerBytes'],
        wide: true,
    },
    printIntoWide: {
        convention: 'cdecl',
        params: ['ptr', 'u32', 'ptr', 'ptr', 'u32'],
        returns: 'u32',
        uses: ['u16', 'u32', 'ptr', 'setU16', 'setU32', 'pointerBytes'],
        wide: true,
    },
    _vsnwprintf: {
        convention: 'cdecl',
        params: ['ptr', 'u32', 'ptr', 'ptr'],
        returns: 'i32',
        uses: ['u16', 'u32', 'ptr', 'setU16', 'setU32', 'host', 'pointerBytes'],
        wide: true,
    },
    vswprintf: {
        convention: 'cdecl',
        params: ['ptr', 'ptr', 'ptr'],
        returns: 'i32',
        uses: ['u16', 'u32', 'ptr', 'setU16', 'setU32', 'host', 'pointerBytes'],
        wide: true,
    },
    _vscwprintf: {
        convention: 'cdecl',
        params: ['ptr', 'ptr'],
        returns: 'i32',
        uses: ['u16', 'u32', 'ptr', 'setU16', 'setU32', 'host', 'pointerBytes'],
        wide: true,
    },
    vswprintf_s: {
        convention: 'cdecl',
        params: ['ptr', 'u32', 'ptr', 'ptr'],
        returns: 'i32',
        uses: ['u16', 'u32', 'ptr', 'setU16', 'setU32', 'host', 'pointerBytes'],
        wide: true,
    },
    __stdio_common_vswprintf: {
        convention: 'cdecl',
        params: ['i64', 'ptr', 'u32', 'ptr', 'ptr', 'ptr'],
        returns: 'i32',
        uses: ['u16', 'u32', 'ptr', 'setU16', 'setU32', 'host', 'pointerBytes', 'low64'],
        wide: true,
    },
    __stdio_common_vswprintf_s: {
        convention: 'cdecl',
        params: ['i64', 'ptr', 'u32', 'ptr', 'ptr', 'ptr'],
        returns: 'i32',
        uses: ['u16', 'u32', 'ptr', 'setU16', 'setU32', 'host', 'pointerBytes'],
        wide: true,
    },
});

export const COMPILED = declareGuestCode('layers/win32/msvcrt/inguest-print.js', FUNCTIONS, {
    32: ()=>import('./inguest-print.x86.js'),
    64: ()=>import('./inguest-print.x64.js'),
});
