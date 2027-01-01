/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the C runtime keeps for each thread, answered in the guest: where errno is, the sequence
 * of rand, and where strtok and its kin left off. The words lie past the thread's own block, a
 * part for each runtime (`thread-words.js`), so a thread finds its own with no call and no lock.
 */

/** @typedef {import('./guest-code.js').Guest} Guest */
/** @typedef {import('./guest-code.js').i32} i32 */
/** @typedef {import('./guest-code.js').u32} u32 */
/** @typedef {import('./guest-code.js').ptr} ptr */

/** From the thread's block to the runtime's part of it; the handler is given the part itself. */
export const THREAD_WORDS = new Uint32Array(1);

/** A runtime's part, by byte; zero is how each begins. */
export const DOSERRNO = 4;
/** rand's state with its lowest bit turned, as it begins at 1. */
const SEED = 8;
const STRTOK = 0x10;
const WCSTOK = 0x20;
export const MBSTOK = 0x28;

/**
 * int *_errno(void)
 *
 * @guestCode cdecl
 * @param {Guest} guest
 * @returns {ptr}
 */
export function _errno({ teb }){
    return teb() + THREAD_WORDS[0];
}

/**
 * unsigned long *__doserrno(void)
 *
 * @guestCode cdecl
 * @param {Guest} guest
 * @returns {ptr}
 */
export function __doserrno({ teb }){
    return teb() + THREAD_WORDS[0] + DOSERRNO;
}

/**
 * void srand(unsigned int seed)
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {u32} seed
 * @returns {void}
 */
export function srand({ setU32, teb }, seed){
    setU32(teb() + THREAD_WORDS[0] + SEED, seed ^ 1);
}

/**
 * int rand(void)
 *
 * @guestCode cdecl
 * @param {Guest} guest
 * @returns {i32}
 */
export function rand({ u32, setU32, teb }){
    /** @type {ptr} */
    const at = teb() + THREAD_WORDS[0] + SEED;
    const next = (Math.imul(u32(at) ^ 1, 214013) + 2531011) | 0;
    setU32(at, next ^ 1);
    return (next >>> 16) & 0x7fff;
}

/**
 * 1 where a byte is one of a string's, else 0.
 *
 * @guestCode cdecl
 * @param {Pick<Guest, 'u8'>} guest @param {ptr} set @param {u32} byte
 * @returns {u32}
 */
export function isAmong({ u8 }, set, byte){
    for (/** @type {ptr} */ let at = set; u8(at) !== 0; at++)
    {
        if (u8(at) === byte)
        {
            return 1;
        }
    }
    return 0;
}

/**
 * 1 where a unit is one of a wide string's, else 0.
 *
 * @guestCode cdecl
 * @param {Pick<Guest, 'u16'>} guest @param {ptr} set @param {u32} unit
 * @returns {u32}
 */
export function isAmongWide({ u16 }, set, unit){
    for (/** @type {ptr} */ let at = set; u16(at) !== 0; at += 2)
    {
        if (u16(at) === unit)
        {
            return 1;
        }
    }
    return 0;
}

/**
 * char *strtok(char *str, const char *delimiters)
 *
 * It writes a terminator over each delimiter it stops at, and a null string carries on from there.
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} text @param {ptr} delimiters
 * @returns {ptr}
 */
export function strtok({ u8, setU8, ptr, setPtr, teb }, text, delimiters){
    /** @type {ptr} */
    const left = teb() + THREAD_WORDS[0] + STRTOK;
    /** @type {ptr} */
    let at = text;
    if (at === 0)
    {
        at = ptr(left);
    }
    if (at === 0)
    {
        return 0;
    }
    while (u8(at) !== 0 && isAmong({ u8 }, delimiters, u8(at)) !== 0)
    {
        at++;
    }
    if (u8(at) === 0)
    {
        setPtr(left, 0);
        return 0;
    }
    /** @type {ptr} */
    const token = at;
    while (u8(at) !== 0 && isAmong({ u8 }, delimiters, u8(at)) === 0)
    {
        at++;
    }
    if (u8(at) === 0)
    {
        setPtr(left, 0);
        return token;
    }
    setU8(at, 0);
    setPtr(left, at + 1);
    return token;
}

/**
 * wchar_t *wcstok(wchar_t *text, const wchar_t *delimiters)
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} text @param {ptr} delimiters
 * @returns {ptr}
 */
export function wcstok({ u16, setU16, ptr, setPtr, teb }, text, delimiters){
    /** @type {ptr} */
    const left = teb() + THREAD_WORDS[0] + WCSTOK;
    /** @type {ptr} */
    let at = text;
    if (at === 0)
    {
        at = ptr(left);
    }
    if (at === 0)
    {
        return 0;
    }
    while (u16(at) !== 0 && isAmongWide({ u16 }, delimiters, u16(at)) !== 0)
    {
        at += 2;
    }
    if (u16(at) === 0)
    {
        setPtr(left, 0);
        return 0;
    }
    /** @type {ptr} */
    const token = at;
    while (u16(at) !== 0 && isAmongWide({ u16 }, delimiters, u16(at)) === 0)
    {
        at += 2;
    }
    if (u16(at) === 0)
    {
        setPtr(left, 0);
        return token;
    }
    setU16(at, 0);
    setPtr(left, at + 2);
    return token;
}

/**
 * unsigned char *_mbstok(unsigned char *string, const unsigned char *delimiters)
 *
 * strtok while no byte could begin a character of two; else the host's, with nothing written.
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} text @param {ptr} delimiters
 * @returns {ptr}
 */
export function _mbstok({ u8, setU8, ptr, setPtr, teb, host }, text, delimiters){
    /** @type {ptr} */
    const left = teb() + THREAD_WORDS[0] + MBSTOK;
    /** @type {ptr} */
    let at = text;
    if (at === 0)
    {
        at = ptr(left);
    }
    if (at === 0)
    {
        return 0;
    }
    for (/** @type {ptr} */ let each = delimiters; u8(each) !== 0; each++)
    {
        if (u8(each) >= 0x80)
        {
            return host();
        }
    }
    while (u8(at) !== 0 && isAmong({ u8 }, delimiters, u8(at)) !== 0)
    {
        at++;
    }
    if (u8(at) === 0)
    {
        setPtr(left, 0);
        return 0;
    }
    /** @type {ptr} */
    const token = at;
    while (u8(at) !== 0 && isAmong({ u8 }, delimiters, u8(at)) === 0)
    {
        if (u8(at) >= 0x80)
        {
            return host();
        }
        at++;
    }
    if (u8(at) === 0)
    {
        setPtr(left, 0);
        return token;
    }
    setU8(at, 0);
    setPtr(left, at + 1);
    return token;
}
