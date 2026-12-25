/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The C runtime's small functions of a number's bits, a byte and a run of bytes, in the
 * guest: a program that hashes, swaps byte orders or scans calls them for every word.
 */

/** @typedef {import('./guest-code.js').Guest} Guest */
/** @typedef {import('./guest-code.js').i32} i32 */
/** @typedef {import('./guest-code.js').u32} u32 */
/** @typedef {import('./guest-code.js').ptr} ptr */
/** @typedef {import('./guest-code.js').i64} i64 */

/**
 * unsigned int _rotl(unsigned int value, int shift), and _lrotl
 *
 * @guestCode cdecl
 * @param {u32} value @param {i32} shift
 * @returns {u32}
 */
export function _rotl(value, shift){
    return (value << (shift & 31) | value >>> (-shift & 31)) >>> 0;
}

/**
 * unsigned int _rotr(unsigned int value, int shift), and _lrotr
 *
 * @guestCode cdecl
 * @param {u32} value @param {i32} shift
 * @returns {u32}
 */
export function _rotr(value, shift){
    return (value >>> (shift & 31) | value << (-shift & 31)) >>> 0;
}

/**
 * unsigned __int64 _rotl64(unsigned __int64 value, int shift)
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {i64} value @param {i32} shift
 * @returns {i64}
 */
export function _rotl64({ low64, high64, int64 }, value, shift){
    const by = shift & 31;
    let low = low64(value);
    let high = high64(value);
    if ((shift & 32) !== 0)
    {
        const kept = low;
        low = high;
        high = kept;
    }
    if (by === 0)
    {
        return int64(low, high);
    }
    const carried = high >>> (32 - by);
    high = (high << by | low >>> (32 - by)) >>> 0;
    low = (low << by | carried) >>> 0;
    return int64(low, high);
}

/**
 * unsigned __int64 _rotr64(unsigned __int64 value, int shift)
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {i64} value @param {i32} shift
 * @returns {i64}
 */
export function _rotr64({ low64, high64, int64 }, value, shift){
    const by = shift & 31;
    let low = low64(value);
    let high = high64(value);
    if ((shift & 32) !== 0)
    {
        const kept = low;
        low = high;
        high = kept;
    }
    if (by === 0)
    {
        return int64(low, high);
    }
    const carried = low << (32 - by);
    low = (low >>> by | high << (32 - by)) >>> 0;
    high = (high >>> by | carried) >>> 0;
    return int64(low, high);
}

/**
 * unsigned short _byteswap_ushort(unsigned short value)
 *
 * @guestCode cdecl
 * @param {u32} value
 * @returns {u32}
 */
export function _byteswap_ushort(value){
    return ((value & 0xff) << 8 | value >>> 8 & 0xff) >>> 0;
}

/** A dword's bytes the other way round. @param {number} x */
const swapped = x=>(x << 24 | (x & 0xff00) << 8 | x >>> 8 & 0xff00 | x >>> 24) >>> 0;

/**
 * unsigned long _byteswap_ulong(unsigned long value)
 *
 * @guestCode cdecl
 * @param {u32} value
 * @returns {u32}
 */
export function _byteswap_ulong(value){
    return swapped(value);
}

/**
 * unsigned __int64 _byteswap_uint64(unsigned __int64 value)
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {i64} value
 * @returns {i64}
 */
export function _byteswap_uint64({ low64, high64, int64 }, value){
    const low = low64(value);
    const high = high64(value);
    return int64(swapped(high), swapped(low));
}

/**
 * __int64 _abs64(__int64 value), and llabs and imaxabs
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {i64} value
 * @returns {i64}
 */
export function _abs64({ low64, high64, int64 }, value){
    const low = low64(value);
    const high = high64(value);
    if ((high | 0) >= 0)
    {
        return int64(low, high);
    }
    return int64(-low >>> 0, (~high + (low === 0 ? 1 : 0)) >>> 0);
}

/**
 * void *_memccpy(void *to, const void *from, int last, size_t count)
 *
 * Copies up to a byte and it too, and answers where the copy ends; null where the
 * byte is not among `count`.
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} to @param {ptr} from @param {i32} last @param {u32} count
 * @returns {ptr}
 */
export function _memccpy({ u8, setU8 }, to, from, last, count){
    const wanted = last & 0xff;
    for (/** @type {u32} */ let at = 0; at < count; at++)
    {
        const byte = u8(from + at);
        setU8(to + at, byte);
        if (byte === wanted)
        {
            return to + at + 1;
        }
    }
    return 0;
}

/**
 * char *_strset(char *text, int c)
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} text @param {i32} c
 * @returns {ptr}
 */
export function _strset({ u8, setU8 }, text, c){
    for (/** @type {u32} */ let at = 0; u8(text + at) !== 0; at++)
    {
        setU8(text + at, c);
    }
    return text;
}

/**
 * char *_strnset(char *text, int c, size_t count)
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} text @param {i32} c @param {u32} count
 * @returns {ptr}
 */
export function _strnset({ u8, setU8 }, text, c, count){
    for (/** @type {u32} */ let at = 0; at < count && u8(text + at) !== 0; at++)
    {
        setU8(text + at, c);
    }
    return text;
}

/**
 * wchar_t *_wcsset(wchar_t *text, wchar_t c)
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} text @param {i32} c
 * @returns {ptr}
 */
export function _wcsset({ u16, setU16 }, text, c){
    for (/** @type {u32} */ let at = 0; u16(text + at * 2) !== 0; at++)
    {
        setU16(text + at * 2, c);
    }
    return text;
}

/**
 * wchar_t *_wcsnset(wchar_t *text, wchar_t c, size_t count)
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} text @param {i32} c @param {u32} count
 * @returns {ptr}
 */
export function _wcsnset({ u16, setU16 }, text, c, count){
    for (/** @type {u32} */ let at = 0; at < count && u16(text + at * 2) !== 0; at++)
    {
        setU16(text + at * 2, c);
    }
    return text;
}

/**
 * int __isascii(int c)
 *
 * @guestCode cdecl
 * @param {u32} c
 * @returns {i32}
 */
export function __isascii(c){
    return c < 0x80 ? 1 : 0;
}

/**
 * int __toascii(int c)
 *
 * @guestCode cdecl
 * @param {i32} c
 * @returns {i32}
 */
export function __toascii(c){
    return c & 0x7f;
}

/** Whether a character is a letter of the C locale, or an underscore. @param {number} c */
const begins = c=>(c >= 0x41 && c <= 0x5a || c >= 0x61 && c <= 0x7a || c === 0x5f ? 1 : 0);

/**
 * int __iscsymf(int c): whether a C name may begin with it.
 *
 * @guestCode cdecl
 * @param {i32} c
 * @returns {i32}
 */
export function __iscsymf(c){
    return begins(c);
}

/**
 * int __iscsym(int c): whether one may go on with it.
 *
 * @guestCode cdecl
 * @param {i32} c
 * @returns {i32}
 */
export function __iscsym(c){
    return c >= 0x30 && c <= 0x39 ? 1 : begins(c);
}
