/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// inguest-int64.js's @guestCode functions as the engine reaches them, each width's code
// loaded when a process of that width is made. Written by `npm run build`
// (scripts/build-guest-code.mjs), not edited by hand: a unit test compares.

import { declareGuestCode } from '../../../system/guest-code.js';

const FUNCTIONS = /** @type {const} */ ({
    _strtoi64: {
        convention: 'cdecl',
        sig: '__int64 _strtoi64(const char *text, char **end, int base)',
        params: ['ptr', 'ptr', 'i32'],
        returns: 'i64',
        uses: ['u8', 'host', 'int64', 'setPtr'],
        wide: true,
    },
    _strtoui64: {
        convention: 'cdecl',
        sig: 'unsigned __int64 _strtoui64(const char *text, char **end, int base)',
        params: ['ptr', 'ptr', 'i32'],
        returns: 'i64',
        uses: ['u8', 'host', 'int64', 'setPtr'],
        wide: true,
    },
    _atoi64: {
        convention: 'cdecl',
        sig: '__int64 _atoi64(const char *text)',
        params: ['ptr'],
        returns: 'i64',
        uses: ['u8', 'host', 'int64'],
        wide: true,
    },
    text64: {
        convention: 'cdecl',
        params: ['u32', 'u32', 'ptr', 'i32', 'i32', 'i32'],
        returns: 'ptr',
        uses: ['setU8', 'setU16'],
        wide: true,
    },
    _i64toa: {
        convention: 'cdecl',
        sig: 'char *_i64toa(__int64 value, char *buffer, int radix)',
        params: ['i64', 'ptr', 'i32'],
        returns: 'ptr',
        uses: ['setU8', 'setU16', 'host', 'low64', 'high64'],
        wide: true,
    },
    _ui64toa: {
        convention: 'cdecl',
        sig: 'char *_ui64toa(unsigned __int64 value, char *buffer, int radix)',
        params: ['i64', 'ptr', 'i32'],
        returns: 'ptr',
        uses: ['setU8', 'setU16', 'host', 'low64', 'high64'],
        wide: true,
    },
    _i64tow: {
        convention: 'cdecl',
        sig: 'wchar_t *_i64tow(__int64 value, wchar_t *buffer, int radix)',
        params: ['i64', 'ptr', 'i32'],
        returns: 'ptr',
        uses: ['setU8', 'setU16', 'host', 'low64', 'high64'],
        wide: true,
    },
    _ui64tow: {
        convention: 'cdecl',
        sig: 'wchar_t *_ui64tow(unsigned __int64 value, wchar_t *buffer, int radix)',
        params: ['i64', 'ptr', 'i32'],
        returns: 'ptr',
        uses: ['setU8', 'setU16', 'host', 'low64', 'high64'],
        wide: true,
    },
});

export const COMPILED = declareGuestCode('layers/win32/msvcrt/inguest-int64.js', FUNCTIONS, {
    32: ()=>import('./inguest-int64.x86.js'),
    64: ()=>import('./inguest-int64.x64.js'),
});
