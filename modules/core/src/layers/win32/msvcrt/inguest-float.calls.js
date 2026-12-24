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
        sig: 'unsigned int _control87(unsigned int newControl, unsigned int mask)',
        params: ['u32', 'u32'],
        returns: 'u32',
        uses: ['controlWord', 'setControlWord', 'mxcsr', 'setMxcsr', 'pointerBytes'],
        wide: true,
    },
    _controlfp: {
        convention: 'cdecl',
        sig: 'unsigned int _controlfp(unsigned int newControl, unsigned int mask)',
        params: ['u32', 'u32'],
        returns: 'u32',
        uses: ['controlWord', 'setControlWord', 'mxcsr', 'setMxcsr', 'pointerBytes'],
        wide: true,
    },
    _controlfp_s: {
        convention: 'cdecl',
        sig: 'errno_t _controlfp_s(unsigned int *currentControl, unsigned int newControl, '
            + 'unsigned int mask)',
        params: ['ptr', 'u32', 'u32'],
        returns: 'u32',
        uses: ['controlWord', 'setControlWord', 'setU32', 'mxcsr', 'setMxcsr', 'pointerBytes'],
        wide: true,
    },
    _statusfp: {
        convention: 'cdecl',
        sig: 'unsigned int _statusfp(void)',
        params: [],
        returns: 'u32',
        uses: ['statusWord', 'mxcsr', 'pointerBytes'],
        wide: true,
    },
    _clearfp: {
        convention: 'cdecl',
        sig: 'unsigned int _clearfp(void)',
        params: [],
        returns: 'u32',
        uses: ['statusWord', 'clearExceptions', 'mxcsr', 'setMxcsr', 'pointerBytes'],
        wide: true,
    },
    _copysign: {
        convention: 'cdecl',
        sig: 'double _copysign(double x, double y)',
        params: ['f64', 'f64'],
        returns: 'f64',
        uses: ['doubleHigh'],
        wide: true,
    },
    _chgsign: {
        convention: 'cdecl',
        sig: 'double _chgsign(double x)',
        params: ['f64'],
        returns: 'f64',
        uses: [],
        wide: true,
    },
    _finite: {
        convention: 'cdecl',
        sig: 'int _finite(double x)',
        params: ['f64'],
        returns: 'i32',
        uses: ['doubleHigh'],
        wide: true,
    },
    _isnan: {
        convention: 'cdecl',
        sig: 'int _isnan(double x)',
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
        sig: 'double _logb(double x)',
        params: ['f64'],
        returns: 'f64',
        uses: ['host'],
        wide: true,
    },
    _nextafter: {
        convention: 'cdecl',
        sig: 'double _nextafter(double x, double y)',
        params: ['f64', 'f64'],
        returns: 'f64',
        uses: ['controlWord', 'setControlWord', 'host', 'pointerBytes'],
        wide: true,
    },
    strtod: {
        convention: 'cdecl',
        sig: 'double strtod(const char *text, char **end)',
        params: ['ptr', 'ptr'],
        returns: 'f64',
        uses: ['u8', 'controlWord', 'setControlWord', 'host', 'pointerBytes', 'setPtr'],
        wide: true,
    },
    atof: {
        convention: 'cdecl',
        sig: 'double atof(const char *text)',
        params: ['ptr'],
        returns: 'f64',
        uses: ['u8', 'controlWord', 'setControlWord', 'host', 'pointerBytes'],
        wide: true,
    },
    _dclass: {
        convention: 'cdecl',
        sig: 'short _dclass(double x)',
        params: ['f64'],
        returns: 'i32',
        uses: ['doubleLow', 'doubleHigh'],
        wide: true,
    },
    _fdclass: {
        convention: 'cdecl',
        sig: 'short _fdclass(float x)',
        params: ['f32'],
        returns: 'i32',
        uses: ['floatBits'],
        wide: true,
    },
    _dtest: {
        convention: 'cdecl',
        sig: 'short _dtest(double *x)',
        params: ['ptr'],
        returns: 'i32',
        uses: ['u32'],
        wide: true,
    },
    _fdtest: {
        convention: 'cdecl',
        sig: 'short _fdtest(float *x)',
        params: ['ptr'],
        returns: 'i32',
        uses: ['u32'],
        wide: true,
    },
    _dsign: {
        convention: 'cdecl',
        sig: 'int _dsign(double x)',
        params: ['f64'],
        returns: 'i32',
        uses: ['doubleHigh'],
        wide: true,
    },
    _fdsign: {
        convention: 'cdecl',
        sig: 'int _fdsign(float x)',
        params: ['f32'],
        returns: 'i32',
        uses: ['floatBits'],
        wide: true,
    },
    _dpcomp: {
        convention: 'cdecl',
        sig: 'int _dpcomp(double x, double y)',
        params: ['f64', 'f64'],
        returns: 'i32',
        uses: [],
        wide: true,
    },
    _fdpcomp: {
        convention: 'cdecl',
        sig: 'int _fdpcomp(float x, float y)',
        params: ['f32', 'f32'],
        returns: 'i32',
        uses: [],
        wide: true,
    },
    wcstod: {
        convention: 'cdecl',
        sig: 'double wcstod(const wchar_t *text, wchar_t **end)',
        params: ['ptr', 'ptr'],
        returns: 'f64',
        uses: ['u16', 'controlWord', 'setControlWord', 'host', 'pointerBytes', 'setPtr'],
        wide: true,
    },
    _wtof: {
        convention: 'cdecl',
        sig: 'double _wtof(const wchar_t *text)',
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
