/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// inguest-bits.js's @guestCode functions as the engine reaches them, each width's code
// loaded when a process of that width is made. Written by `npm run build`
// (scripts/build-guest-code.mjs), not edited by hand: a unit test compares.

import { declareGuestCode } from '../../../system/guest-code.js';

const FUNCTIONS = /** @type {const} */ ({
    _rotl: {
        convention: 'cdecl',
        sig: 'unsigned int _rotl(unsigned int value, int shift)',
        params: ['u32', 'i32'],
        returns: 'u32',
        uses: [],
        wide: true,
    },
    _rotr: {
        convention: 'cdecl',
        sig: 'unsigned int _rotr(unsigned int value, int shift)',
        params: ['u32', 'i32'],
        returns: 'u32',
        uses: [],
        wide: true,
    },
    _rotl64: {
        convention: 'cdecl',
        sig: 'unsigned __int64 _rotl64(unsigned __int64 value, int shift)',
        params: ['i64', 'i32'],
        returns: 'i64',
        uses: ['low64', 'high64', 'int64'],
        wide: true,
    },
    _rotr64: {
        convention: 'cdecl',
        sig: 'unsigned __int64 _rotr64(unsigned __int64 value, int shift)',
        params: ['i64', 'i32'],
        returns: 'i64',
        uses: ['low64', 'high64', 'int64'],
        wide: true,
    },
    _byteswap_ushort: {
        convention: 'cdecl',
        sig: 'unsigned short _byteswap_ushort(unsigned short value)',
        params: ['u32'],
        returns: 'u32',
        uses: [],
        wide: true,
    },
    _byteswap_ulong: {
        convention: 'cdecl',
        sig: 'unsigned long _byteswap_ulong(unsigned long value)',
        params: ['u32'],
        returns: 'u32',
        uses: [],
        wide: true,
    },
    _byteswap_uint64: {
        convention: 'cdecl',
        sig: 'unsigned __int64 _byteswap_uint64(unsigned __int64 value)',
        params: ['i64'],
        returns: 'i64',
        uses: ['low64', 'high64', 'int64'],
        wide: true,
    },
    _abs64: {
        convention: 'cdecl',
        sig: '__int64 _abs64(__int64 value)',
        params: ['i64'],
        returns: 'i64',
        uses: ['low64', 'high64', 'int64'],
        wide: true,
    },
    _memccpy: {
        convention: 'cdecl',
        sig: 'void *_memccpy(void *to, const void *from, int last, size_t count)',
        params: ['ptr', 'ptr', 'i32', 'u32'],
        returns: 'ptr',
        uses: ['u8', 'setU8'],
        wide: true,
    },
    _strset: {
        convention: 'cdecl',
        sig: 'char *_strset(char *text, int c)',
        params: ['ptr', 'i32'],
        returns: 'ptr',
        uses: ['u8', 'setU8'],
        wide: true,
    },
    _strnset: {
        convention: 'cdecl',
        sig: 'char *_strnset(char *text, int c, size_t count)',
        params: ['ptr', 'i32', 'u32'],
        returns: 'ptr',
        uses: ['u8', 'setU8'],
        wide: true,
    },
    _wcsset: {
        convention: 'cdecl',
        sig: 'wchar_t *_wcsset(wchar_t *text, wchar_t c)',
        params: ['ptr', 'i32'],
        returns: 'ptr',
        uses: ['u16', 'setU16'],
        wide: true,
    },
    _wcsnset: {
        convention: 'cdecl',
        sig: 'wchar_t *_wcsnset(wchar_t *text, wchar_t c, size_t count)',
        params: ['ptr', 'i32', 'u32'],
        returns: 'ptr',
        uses: ['u16', 'setU16'],
        wide: true,
    },
    __isascii: {
        convention: 'cdecl',
        sig: 'int __isascii(int c)',
        params: ['u32'],
        returns: 'i32',
        uses: [],
        wide: true,
    },
    __toascii: {
        convention: 'cdecl',
        sig: 'int __toascii(int c)',
        params: ['i32'],
        returns: 'i32',
        uses: [],
        wide: true,
    },
    __iscsymf: {
        convention: 'cdecl',
        sig: 'int __iscsymf(int c)',
        params: ['i32'],
        returns: 'i32',
        uses: [],
        wide: true,
    },
    __iscsym: {
        convention: 'cdecl',
        sig: 'int __iscsym(int c)',
        params: ['i32'],
        returns: 'i32',
        uses: [],
        wide: true,
    },
});

export const COMPILED = declareGuestCode('layers/win32/msvcrt/inguest-bits.js', FUNCTIONS, {
    32: ()=>import('./inguest-bits.x86.js'),
    64: ()=>import('./inguest-bits.x64.js'),
});
