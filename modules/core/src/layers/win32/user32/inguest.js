/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * user32's functions a frame loop calls to read or count something, answered
 * in the guest from the words the host keeps for it (`user-words.js`). What a
 * word does not say goes to the host as the call was made, before anything is
 * written.
 */

/** @typedef {import('../msvcrt/guest-code.js').Guest} Guest */
/** @typedef {import('../msvcrt/guest-code.js').u32} u32 */
/** @typedef {import('../msvcrt/guest-code.js').i32} i32 */
/** @typedef {import('../msvcrt/guest-code.js').ptr} ptr */

/** Where each word lies in the block (`user-words.js`'s USER_WORD). */
const CURSOR = 0;
const SHOW_COUNT = 4;
const FOREGROUND = 8;
/** The cursor's word where it does not say the position (`CURSOR_UNKNOWN`). */
const UNKNOWN = 0x80008000;

/** What the first word of a thread's queue says (`QUEUE_WORD`). */
const ASK = 0;
const UNTIL = 2;

/** The block's address, written into the code's copy of this table where the code is placed. */
export const USER_WORDS = new Uint32Array(1);

/**
 * BOOL GetCursorPos(LPPOINT lpPoint): into a POINT on the calling thread's own stack, all of
 * it committed, so the write cannot fault. Any other pointer, a bad one among them, is the host's.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} point
 * @returns {i32}
 */
export function GetCursorPos({ u32, setU32, ptr, teb, host, pointerBytes }, point){
    const block = teb();
    const top = ptr(block + pointerBytes);
    const limit = ptr(block + pointerBytes * 2);
    const at = u32(USER_WORDS[0] + CURSOR);
    if (point < limit || point >= top || point + 7 >= top || at === UNKNOWN)
    {
        return host();
    }
    setU32(point, at << 16 >> 16);
    setU32(point + 4, at >> 16);
    return 1;
}

/**
 * int ShowCursor(BOOL bShow)
 *
 * The cursor shows or hides only as the count crosses zero: that step is the
 * host's, which shows the page the picture; any other changes the word alone.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {u32} show
 * @returns {i32}
 */
export function ShowCursor({ i32, compareExchange, host }, show){
    const at = USER_WORDS[0] + SHOW_COUNT >>> 0;
    const count = i32(at);
    const next = show !== 0 ? count + 1 | 0 : count - 1 | 0;
    if ((count ^ next) < 0 || (compareExchange(at, count, next) | 0) !== count)
    {
        return host();
    }
    return next;
}

/**
 * HWND GetForegroundWindow(void): the run's, or at none the host's to say, which
 * looks for a window of the program's own.
 *
 * @guestCode stdcall
 * @param {Guest} guest
 * @returns {u32}
 */
export function GetForegroundWindow({ u32, host }){
    const hwnd = u32(USER_WORDS[0] + FOREGROUND);
    if (hwnd === 0)
    {
        return host();
    }
    return hwnd;
}

/**
 * BOOL PeekMessage(LPMSG, HWND, UINT, UINT, UINT), in either encoding: FALSE while the
 * calling thread's word says its queue is empty, or is till a timer not due yet. One that names a
 * window is the host's, which knows whether there is such a window.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} message @param {u32} window @param {u32} first
 * @param {u32} last @param {u32} remove
 * @returns {i32}
 */
export function PeekMessage({ u32, teb, tscMid, host, pointerBytes }, message,
    window, first, last, remove) // eslint-disable-line no-unused-vars
{
    const word = u32(teb() + (pointerBytes === 8 ? 0x800 : 0x6cc));
    if (window !== 0 || word === ASK)
    {
        return host();
    }
    if (word === UNTIL
        && ((tscMid() - u32(teb() + (pointerBytes === 8 ? 0x804 : 0x6d0))) | 0) >= 0)
    {
        return host();
    }
    return 0;
}
