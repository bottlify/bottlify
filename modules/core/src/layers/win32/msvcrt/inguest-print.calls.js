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
    realInGuest: {
        convention: 'cdecl',
        params: ['ptr', 'i32'],
        returns: 'u32',
        uses: ['u32'],
        wide: true,
    },
    roundAt: {
        convention: 'cdecl',
        params: ['ptr', 'i32', 'i32', 'u32', 'u32'],
        returns: 'u32',
        uses: ['u8', 'setU8'],
        wide: true,
    },
    realText: {
        convention: 'cdecl',
        params: ['ptr', 'u32', 'u32', 'i32', 'i32', 'u32', 'u32'],
        returns: 'i32',
        uses: ['u8', 'setU8'],
        wide: true,
    },
    digitAt: {
        convention: 'cdecl',
        params: ['ptr', 'i32', 'i32'],
        returns: 'u32',
        uses: ['u8'],
        wide: true,
    },
    longText: {
        convention: 'cdecl',
        params: ['ptr', 'u32', 'u32', 'u32', 'u32'],
        returns: 'i32',
        uses: ['setU8'],
        wide: true,
    },
    formatInGuest: {
        convention: 'cdecl',
        params: ['ptr', 'ptr', 'u32'],
        returns: 'u32',
        uses: ['u8', 'u16', 'u32', 'ptr', 'pointerBytes'],
        wide: true,
    },
    printInto: {
        convention: 'cdecl',
        params: ['ptr', 'u32', 'ptr', 'ptr', 'u32', 'ptr', 'u32'],
        returns: 'u32',
        uses: ['u8', 'u16', 'u32', 'ptr', 'setU8', 'setU32', 'pointerBytes'],
        wide: true,
    },
    styleOf: {
        convention: 'cdecl',
        params: [],
        returns: 'u32',
        uses: ['u32'],
        wide: true,
    },
    vsprintf: {
        convention: 'cdecl',
        sig: 'int vsprintf(char *buffer, const char *format, va_list args)',
        params: ['ptr', 'ptr', 'ptr'],
        returns: 'i32',
        uses: ['u8', 'u16', 'u32', 'ptr', 'setU8', 'setU32', 'teb', 'host', 'pointerBytes'],
        wide: true,
    },
    _vsnprintf: {
        convention: 'cdecl',
        sig: 'int _vsnprintf(char *buffer, size_t count, const char *format, va_list args)',
        params: ['ptr', 'u32', 'ptr', 'ptr'],
        returns: 'i32',
        uses: ['u8', 'u16', 'u32', 'ptr', 'setU8', 'setU32', 'teb', 'host', 'pointerBytes'],
        wide: true,
    },
    _vscprintf: {
        convention: 'cdecl',
        sig: 'int _vscprintf(const char *format, va_list args)',
        params: ['ptr', 'ptr'],
        returns: 'i32',
        uses: ['u8', 'u16', 'u32', 'ptr', 'setU8', 'setU32', 'teb', 'host', 'pointerBytes'],
        wide: true,
    },
    _vsnprintf_s: {
        convention: 'cdecl',
        sig: 'int _vsnprintf_s(char *buffer, size_t size, size_t count, const char *format, '
            + 'va_list args)',
        params: ['ptr', 'u32', 'u32', 'ptr', 'ptr'],
        returns: 'i32',
        uses: ['u8', 'u16', 'u32', 'ptr', 'setU8', 'setU32', 'teb', 'host', 'pointerBytes'],
        wide: true,
    },
    vsprintf_s: {
        convention: 'cdecl',
        sig: 'int vsprintf_s(char *buffer, size_t size, const char *format, va_list args)',
        params: ['ptr', 'u32', 'ptr', 'ptr'],
        returns: 'i32',
        uses: ['u8', 'u16', 'u32', 'ptr', 'setU8', 'setU32', 'teb', 'host', 'pointerBytes'],
        wide: true,
    },
    __stdio_common_vsprintf: {
        convention: 'cdecl',
        sig: 'int __stdio_common_vsprintf(unsigned __int64 options, char *buffer, size_t count, '
            + 'const char *format, _locale_t locale, va_list args)',
        params: ['i64', 'ptr', 'u32', 'ptr', 'ptr', 'ptr'],
        returns: 'i32',
        uses: [
            'u8', 'u16', 'u32', 'ptr', 'setU8', 'setU32', 'teb', 'host', 'pointerBytes', 'low64',
        ],
        wide: true,
    },
    __stdio_common_vsprintf_s: {
        convention: 'cdecl',
        sig: 'int __stdio_common_vsprintf_s(unsigned __int64 options, char *buffer, size_t size, '
            + 'const char *format, _locale_t locale, va_list args)',
        params: ['i64', 'ptr', 'u32', 'ptr', 'ptr', 'ptr'],
        returns: 'i32',
        uses: [
            'u8', 'u16', 'u32', 'ptr', 'setU8', 'setU32', 'teb', 'host', 'pointerBytes', 'low64',
        ],
        wide: true,
    },
    formatInGuestWide: {
        convention: 'cdecl',
        params: ['ptr', 'ptr', 'u32'],
        returns: 'u32',
        uses: ['u8', 'u16', 'u32', 'ptr', 'pointerBytes'],
        wide: true,
    },
    printIntoWide: {
        convention: 'cdecl',
        params: ['ptr', 'u32', 'ptr', 'ptr', 'u32', 'ptr', 'u32'],
        returns: 'u32',
        uses: ['u8', 'u16', 'u32', 'ptr', 'setU8', 'setU16', 'setU32', 'pointerBytes'],
        wide: true,
    },
    _vsnwprintf: {
        convention: 'cdecl',
        sig: 'int _vsnwprintf(wchar_t *buffer, size_t count, const wchar_t *format, va_list args)',
        params: ['ptr', 'u32', 'ptr', 'ptr'],
        returns: 'i32',
        uses: [
            'u8', 'u16', 'u32', 'ptr', 'setU8', 'setU16', 'setU32', 'teb', 'host', 'pointerBytes',
        ],
        wide: true,
    },
    vswprintf: {
        convention: 'cdecl',
        sig: 'int vswprintf(wchar_t *buffer, const wchar_t *format, va_list args)',
        params: ['ptr', 'ptr', 'ptr'],
        returns: 'i32',
        uses: [
            'u8', 'u16', 'u32', 'ptr', 'setU8', 'setU16', 'setU32', 'teb', 'host', 'pointerBytes',
        ],
        wide: true,
    },
    _vscwprintf: {
        convention: 'cdecl',
        sig: 'int _vscwprintf(const wchar_t *format, va_list args)',
        params: ['ptr', 'ptr'],
        returns: 'i32',
        uses: [
            'u8', 'u16', 'u32', 'ptr', 'setU8', 'setU16', 'setU32', 'teb', 'host', 'pointerBytes',
        ],
        wide: true,
    },
    vswprintf_s: {
        convention: 'cdecl',
        sig: 'int vswprintf_s(wchar_t *buffer, size_t size, const wchar_t *format, va_list args)',
        params: ['ptr', 'u32', 'ptr', 'ptr'],
        returns: 'i32',
        uses: [
            'u8', 'u16', 'u32', 'ptr', 'setU8', 'setU16', 'setU32', 'teb', 'host', 'pointerBytes',
        ],
        wide: true,
    },
    __stdio_common_vswprintf: {
        convention: 'cdecl',
        sig: 'int __stdio_common_vswprintf(unsigned __int64 options, wchar_t *buffer, '
            + 'size_t count, const wchar_t *format, _locale_t locale, va_list args)',
        params: ['i64', 'ptr', 'u32', 'ptr', 'ptr', 'ptr'],
        returns: 'i32',
        uses: [
            'u8', 'u16', 'u32', 'ptr', 'setU8', 'setU16', 'setU32', 'teb', 'host', 'pointerBytes',
            'low64',
        ],
        wide: true,
    },
    __stdio_common_vswprintf_s: {
        convention: 'cdecl',
        sig: 'int __stdio_common_vswprintf_s(unsigned __int64 options, wchar_t *buffer, '
            + 'size_t size, const wchar_t *format, _locale_t locale, va_list args)',
        params: ['i64', 'ptr', 'u32', 'ptr', 'ptr', 'ptr'],
        returns: 'i32',
        uses: [
            'u8', 'u16', 'u32', 'ptr', 'setU8', 'setU16', 'setU32', 'teb', 'host', 'pointerBytes',
            'low64',
        ],
        wide: true,
    },
});

export const COMPILED = declareGuestCode('layers/win32/msvcrt/inguest-print.js', FUNCTIONS, {
    32: ()=>import('./inguest-print.x86.js'),
    64: ()=>import('./inguest-print.x64.js'),
});
