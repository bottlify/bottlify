/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// inguest-words.js's @guestCode functions as the engine reaches them, each width's code
// loaded when a process of that width is made. Written by `npm run build`
// (scripts/build-guest-code.mjs), not edited by hand: a unit test compares.

import { declareGuestCode } from '../../../system/guest-code.js';

const FUNCTIONS = /** @type {const} */ ({
    _errno: {
        convention: 'cdecl',
        sig: 'int *_errno(void)',
        params: [],
        returns: 'ptr',
        uses: ['teb'],
        wide: true,
    },
    __doserrno: {
        convention: 'cdecl',
        sig: 'unsigned long *__doserrno(void)',
        params: [],
        returns: 'ptr',
        uses: ['teb'],
        wide: true,
    },
    srand: {
        convention: 'cdecl',
        sig: 'void srand(unsigned int seed)',
        params: ['u32'],
        returns: 'void',
        uses: ['setU32', 'teb'],
        wide: true,
    },
    rand: {
        convention: 'cdecl',
        sig: 'int rand(void)',
        params: [],
        returns: 'i32',
        uses: ['u32', 'setU32', 'teb'],
        wide: true,
    },
    isAmong: {
        convention: 'cdecl',
        params: ['ptr', 'u32'],
        returns: 'u32',
        uses: ['u8'],
        wide: true,
    },
    isAmongWide: {
        convention: 'cdecl',
        params: ['ptr', 'u32'],
        returns: 'u32',
        uses: ['u16'],
        wide: true,
    },
    strtok: {
        convention: 'cdecl',
        sig: 'char *strtok(char *str, const char *delimiters)',
        params: ['ptr', 'ptr'],
        returns: 'ptr',
        uses: ['u8', 'setU8', 'ptr', 'setPtr', 'teb'],
        wide: true,
    },
    wcstok: {
        convention: 'cdecl',
        sig: 'wchar_t *wcstok(wchar_t *text, const wchar_t *delimiters)',
        params: ['ptr', 'ptr'],
        returns: 'ptr',
        uses: ['u16', 'setU16', 'ptr', 'setPtr', 'teb'],
        wide: true,
    },
    _mbstok: {
        convention: 'cdecl',
        sig: 'unsigned char *_mbstok(unsigned char *string, const unsigned char *delimiters)',
        params: ['ptr', 'ptr'],
        returns: 'ptr',
        uses: ['u8', 'setU8', 'ptr', 'setPtr', 'teb', 'host'],
        wide: true,
    },
});

export const COMPILED = declareGuestCode('layers/win32/msvcrt/inguest-words.js', FUNCTIONS, {
    32: ()=>import('./inguest-words.x86.js'),
    64: ()=>import('./inguest-words.x64.js'),
});
