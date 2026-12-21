/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// inguest-float.js's @guestCode functions as the engine reaches them, each width's code
// loaded when a process of that width is made. Written by `npm run build`
// (scripts/build-guest-code.mjs), not edited by hand: a unit test compares.

import { declareGuestCode } from '../../../system/guest-code.js';

const FUNCTIONS = /** @type {const} */ ({
    _control87: {
        convention: 'cdecl',
        params: ['u32', 'u32'],
        returns: 'u32',
        uses: ['controlWord', 'setControlWord', 'mxcsr', 'setMxcsr', 'pointerBytes'],
        wide: true,
    },
    _controlfp: {
        convention: 'cdecl',
        params: ['u32', 'u32'],
        returns: 'u32',
        uses: ['controlWord', 'setControlWord', 'mxcsr', 'setMxcsr', 'pointerBytes'],
        wide: true,
    },
    _controlfp_s: {
        convention: 'cdecl',
        params: ['ptr', 'u32', 'u32'],
        returns: 'u32',
        uses: ['controlWord', 'setControlWord', 'setU32', 'mxcsr', 'setMxcsr', 'pointerBytes'],
        wide: true,
    },
    _statusfp: {
        convention: 'cdecl',
        params: [],
        returns: 'u32',
        uses: ['statusWord', 'mxcsr', 'pointerBytes'],
        wide: true,
    },
    _clearfp: {
        convention: 'cdecl',
        params: [],
        returns: 'u32',
        uses: ['statusWord', 'clearExceptions', 'mxcsr', 'setMxcsr', 'pointerBytes'],
        wide: true,
    },
    _copysign: {
        convention: 'cdecl',
        params: ['f64', 'f64'],
        returns: 'f64',
        uses: ['doubleHigh'],
        wide: true,
    },
    _chgsign: {
        convention: 'cdecl',
        params: ['f64'],
        returns: 'f64',
        uses: [],
        wide: true,
    },
    _finite: {
        convention: 'cdecl',
        params: ['f64'],
        returns: 'i32',
        uses: ['doubleHigh'],
        wide: true,
    },
    _isnan: {
        convention: 'cdecl',
        params: ['f64'],
        returns: 'i32',
        uses: ['doubleLow', 'doubleHigh'],
        wide: true,
    },
    _fpclass: {
        convention: 'cdecl',
        params: ['u32', 'i32'],
        returns: 'i32',
        uses: [],
        wide: true,
    },
    _logb: {
        convention: 'cdecl',
        params: ['f64'],
        returns: 'f64',
        uses: ['host'],
        wide: true,
    },
    _nextafter: {
        convention: 'cdecl',
        params: ['f64', 'f64'],
        returns: 'f64',
        uses: ['controlWord', 'setControlWord', 'host', 'pointerBytes'],
        wide: true,
    },
    strtod: {
        convention: 'cdecl',
        params: ['ptr', 'ptr'],
        returns: 'f64',
        uses: ['u8', 'controlWord', 'setControlWord', 'host', 'pointerBytes', 'setPtr'],
        wide: true,
    },
    atof: {
        convention: 'cdecl',
        params: ['ptr'],
        returns: 'f64',
        uses: ['u8', 'controlWord', 'setControlWord', 'host', 'pointerBytes'],
        wide: true,
    },
    _dclass: {
        convention: 'cdecl',
        params: ['f64'],
        returns: 'i32',
        uses: ['doubleLow', 'doubleHigh'],
        wide: true,
    },
    _fdclass: {
        convention: 'cdecl',
        params: ['f32'],
        returns: 'i32',
        uses: ['floatBits'],
        wide: true,
    },
    _dtest: {
        convention: 'cdecl',
        params: ['ptr'],
        returns: 'i32',
        uses: ['u32'],
        wide: true,
    },
    _fdtest: {
        convention: 'cdecl',
        params: ['ptr'],
        returns: 'i32',
        uses: ['u32'],
        wide: true,
    },
    _dsign: {
        convention: 'cdecl',
        params: ['f64'],
        returns: 'i32',
        uses: ['doubleHigh'],
        wide: true,
    },
    _fdsign: {
        convention: 'cdecl',
        params: ['f32'],
        returns: 'i32',
        uses: ['floatBits'],
        wide: true,
    },
    wcstod: {
        convention: 'cdecl',
        params: ['ptr', 'ptr'],
        returns: 'f64',
        uses: ['u16', 'controlWord', 'setControlWord', 'host', 'pointerBytes', 'setPtr'],
        wide: true,
    },
    _wtof: {
        convention: 'cdecl',
        params: ['ptr'],
        returns: 'f64',
        uses: ['u16', 'controlWord', 'setControlWord', 'host', 'pointerBytes'],
        wide: true,
    },
});

export const COMPILED = declareGuestCode('layers/win32/msvcrt/inguest-float.js', FUNCTIONS, {
    32: ()=>import('./inguest-float.x86.js'),
    64: ()=>import('./inguest-float.x64.js'),
});
