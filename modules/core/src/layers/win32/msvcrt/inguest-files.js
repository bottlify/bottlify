/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The C++ library's files that kernel32 may take a while over, in the guest:
 * each calls kernel32's export and reads the calling thread's own last error
 * after it, whatever ran in between.
 */

/** @typedef {import('./guest-code.js').Guest} Guest */
/** @typedef {import('./guest-code.js').i32} i32 */
/** @typedef {import('./guest-code.js').u32} u32 */
/** @typedef {import('./guest-code.js').ptr} ptr */

/** kernel32's export the function stands on, and its GetLastError. */
export const EXPORT = new Uint32Array(1);
export const LAST_ERROR = new Uint32Array(1);
/** What a null name of two answers before kernel32 is asked: the narrow forms' own, else 0. */
export const NO_NAME = new Uint32Array(1);

const ERROR_ALREADY_EXISTS = 183;

/**
 * int _Copy_file(const T *from, const T *to, bool failIfExists)
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} from @param {ptr} to @param {u32} failIfExists
 * @returns {u32}  0, or the Windows error.
 */
export function copyFile({ callStd }, from, to, failIfExists){
    if (NO_NAME[0] !== 0 && (from === 0 || to === 0))
    {
        return NO_NAME[0];
    }
    if (callStd(EXPORT[0], from, to, failIfExists & 0xff) !== 0)
    {
        return 0;
    }
    return callStd(LAST_ERROR[0]) >>> 0;
}

/**
 * int _Rename(const T *from, const T *to)
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} from @param {ptr} to
 * @returns {u32}
 */
export function moveFile({ callStd }, from, to){
    if (NO_NAME[0] !== 0 && (from === 0 || to === 0))
    {
        return NO_NAME[0];
    }
    if (callStd(EXPORT[0], from, to) !== 0)
    {
        return 0;
    }
    return callStd(LAST_ERROR[0]) >>> 0;
}

/**
 * int _Link(const T *existing, const T *link), and _Symlink, whose export answers a BOOLEAN.
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} existing @param {ptr} link
 * @returns {u32}
 */
export function linkFile({ callStd }, existing, link){
    if (NO_NAME[0] !== 0 && (existing === 0 || link === 0))
    {
        return NO_NAME[0];
    }
    const made = callStd(EXPORT[0], link, existing, 0);
    if ((made & 0xff) !== 0)
    {
        return 0;
    }
    return callStd(LAST_ERROR[0]) >>> 0;
}

/**
 * int _Unlink(const T *name)
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} name
 * @returns {u32}
 */
export function removeFile({ callStd }, name){
    if (callStd(EXPORT[0], name) !== 0)
    {
        return 0;
    }
    return callStd(LAST_ERROR[0]) >>> 0;
}

/**
 * int _Make_dir(const T *name): 1 made, 0 there already, -1 not made.
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} name
 * @returns {i32}
 */
export function makeDirectory({ callStd }, name){
    if (callStd(EXPORT[0], name, 0) !== 0)
    {
        return 1;
    }
    return callStd(LAST_ERROR[0]) === ERROR_ALREADY_EXISTS ? 0 : -1;
}

/**
 * bool _Remove_dir(const T *name)
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} name
 * @returns {i32}
 */
export function removeDirectory({ callStd }, name){
    return callStd(EXPORT[0], name) !== 0 ? 1 : 0;
}
