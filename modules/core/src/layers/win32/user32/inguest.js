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
const FOCUS = 12;
const TURN = 16;
const FOCUSED = 20;
const ACTIVE = 28;
const PLACES = 36;
/** A window and the thread it is answered to, and where a window kept there lies. */
const TO_THREAD = 4;
const PLACE_SIZE = 36;
const PLACE_COUNT = 4;
const LEFT = 4;
const TOP = 8;
const RIGHT = 12;
const BOTTOM = 16;
const CLIENT_X = 20;
const CLIENT_Y = 24;
const CLIENT_WIDTH = 28;
const CLIENT_HEIGHT = 32;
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
 * The count alone: that the cursor shows or hides by it the host sees in the word at
 * its next turn, before the page can show anything.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {u32} show
 * @returns {i32}
 */
export function ShowCursor({ i32, compareExchange, host }, show){
    const at = USER_WORDS[0] + SHOW_COUNT >>> 0;
    const count = i32(at);
    const next = show !== 0 ? count + 1 | 0 : count - 1 | 0;
    if ((compareExchange(at, count, next) | 0) !== count)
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

/**
 * BOOL GetWindowRect(HWND hWnd, LPRECT lpRect)
 *
 * From where the host keeps a window asked of until anything moves (`placeKept`), into the calling
 * thread's own stack. What was written between the two looks at the turn is the host's to answer.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {u32} window @param {ptr} rect
 * @returns {i32}
 */
export function GetWindowRect(
    { u32, setU32, ptr, teb, compareExchange, host, pointerBytes }, window, rect)
{
    const block = teb();
    const top = ptr(block + pointerBytes);
    const limit = ptr(block + pointerBytes * 2);
    if (window === 0 || rect < limit || rect >= top || rect + 15 >= top)
    {
        return host();
    }
    const at = USER_WORDS[0] + TURN >>> 0;
    const turn = u32(at);
    if ((turn & 1) !== 0 || (compareExchange(at, turn, turn) >>> 0) !== turn)
    {
        return host();
    }
    let place = USER_WORDS[0] + PLACES >>> 0;
    let left = PLACE_COUNT;
    while (left !== 0 && u32(place) !== window)
    {
        place = place + PLACE_SIZE >>> 0;
        left = left - 1 | 0;
    }
    if (left === 0)
    {
        return host();
    }
    const leftSide = u32(place + LEFT);
    const topSide = u32(place + TOP);
    const right = u32(place + RIGHT);
    const bottom = u32(place + BOTTOM);
    if ((compareExchange(at, turn, turn) >>> 0) !== turn)
    {
        return host();
    }
    setU32(rect, leftSide);
    setU32(rect + 4, topSide);
    setU32(rect + 8, right);
    setU32(rect + 12, bottom);
    return 1;
}

/**
 * BOOL GetClientRect(HWND hWnd, LPRECT lpRect)
 *
 * As GetWindowRect.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {u32} window @param {ptr} rect
 * @returns {i32}
 */
export function GetClientRect(
    { u32, setU32, ptr, teb, compareExchange, host, pointerBytes }, window, rect)
{
    const block = teb();
    const top = ptr(block + pointerBytes);
    const limit = ptr(block + pointerBytes * 2);
    if (window === 0 || rect < limit || rect >= top || rect + 15 >= top)
    {
        return host();
    }
    const at = USER_WORDS[0] + TURN >>> 0;
    const turn = u32(at);
    if ((turn & 1) !== 0 || (compareExchange(at, turn, turn) >>> 0) !== turn)
    {
        return host();
    }
    let place = USER_WORDS[0] + PLACES >>> 0;
    let left = PLACE_COUNT;
    while (left !== 0 && u32(place) !== window)
    {
        place = place + PLACE_SIZE >>> 0;
        left = left - 1 | 0;
    }
    if (left === 0)
    {
        return host();
    }
    const width = u32(place + CLIENT_WIDTH);
    const height = u32(place + CLIENT_HEIGHT);
    if ((compareExchange(at, turn, turn) >>> 0) !== turn)
    {
        return host();
    }
    setU32(rect, 0);
    setU32(rect + 4, 0);
    setU32(rect + 8, width);
    setU32(rect + 12, height);
    return 1;
}

/**
 * BOOL ClientToScreen(HWND hWnd, LPPOINT lpPoint)
 *
 * As GetWindowRect.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {u32} window @param {ptr} point
 * @returns {i32}
 */
export function ClientToScreen(
    { u32, setU32, ptr, teb, compareExchange, host, pointerBytes }, window, point)
{
    const block = teb();
    const top = ptr(block + pointerBytes);
    const limit = ptr(block + pointerBytes * 2);
    if (window === 0 || point < limit || point >= top || point + 7 >= top)
    {
        return host();
    }
    const at = USER_WORDS[0] + TURN >>> 0;
    const turn = u32(at);
    if ((turn & 1) !== 0 || (compareExchange(at, turn, turn) >>> 0) !== turn)
    {
        return host();
    }
    let place = USER_WORDS[0] + PLACES >>> 0;
    let left = PLACE_COUNT;
    while (left !== 0 && u32(place) !== window)
    {
        place = place + PLACE_SIZE >>> 0;
        left = left - 1 | 0;
    }
    if (left === 0)
    {
        return host();
    }
    const x = u32(place + CLIENT_X);
    const y = u32(place + CLIENT_Y);
    if ((compareExchange(at, turn, turn) >>> 0) !== turn)
    {
        return host();
    }
    setU32(point, u32(point) + x >>> 0);
    setU32(point + 4, u32(point + 4) + y >>> 0);
    return 1;
}

/**
 * BOOL ScreenToClient(HWND hWnd, LPPOINT lpPoint)
 *
 * As GetWindowRect.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {u32} window @param {ptr} point
 * @returns {i32}
 */
export function ScreenToClient(
    { u32, setU32, ptr, teb, compareExchange, host, pointerBytes }, window, point)
{
    const block = teb();
    const top = ptr(block + pointerBytes);
    const limit = ptr(block + pointerBytes * 2);
    if (window === 0 || point < limit || point >= top || point + 7 >= top)
    {
        return host();
    }
    const at = USER_WORDS[0] + TURN >>> 0;
    const turn = u32(at);
    if ((turn & 1) !== 0 || (compareExchange(at, turn, turn) >>> 0) !== turn)
    {
        return host();
    }
    let place = USER_WORDS[0] + PLACES >>> 0;
    let left = PLACE_COUNT;
    while (left !== 0 && u32(place) !== window)
    {
        place = place + PLACE_SIZE >>> 0;
        left = left - 1 | 0;
    }
    if (left === 0)
    {
        return host();
    }
    const x = u32(place + CLIENT_X);
    const y = u32(place + CLIENT_Y);
    if ((compareExchange(at, turn, turn) >>> 0) !== turn)
    {
        return host();
    }
    setU32(point, u32(point) - x >>> 0);
    setU32(point + 4, u32(point + 4) - y >>> 0);
    return 1;
}

/**
 * HWND GetFocus(void): the run's focus, where the host has said already that it is a window of the
 * calling thread's. Any other, none among them, is the host's.
 *
 * @guestCode stdcall
 * @param {Guest} guest
 * @returns {u32}
 */
export function GetFocus({ u32, teb, compareExchange, host, pointerBytes }){
    const at = USER_WORDS[0] + TURN >>> 0;
    const turn = u32(at);
    if ((turn & 1) !== 0 || (compareExchange(at, turn, turn) >>> 0) !== turn)
    {
        return host();
    }
    const hwnd = u32(USER_WORDS[0] + FOCUS);
    const known = u32(USER_WORDS[0] + FOCUSED);
    const thread = u32(USER_WORDS[0] + FOCUSED + TO_THREAD);
    if (hwnd === 0 || known !== hwnd || thread !== u32(teb() + (pointerBytes === 8 ? 0x48 : 0x24))
        || (compareExchange(at, turn, turn) >>> 0) !== turn)
    {
        return host();
    }
    return hwnd;
}

/**
 * HWND GetActiveWindow(void): as GetFocus, of the program's active window.
 *
 * @guestCode stdcall
 * @param {Guest} guest
 * @returns {u32}
 */
export function GetActiveWindow({ u32, teb, compareExchange, host, pointerBytes }){
    const at = USER_WORDS[0] + TURN >>> 0;
    const turn = u32(at);
    if ((turn & 1) !== 0 || (compareExchange(at, turn, turn) >>> 0) !== turn)
    {
        return host();
    }
    const hwnd = u32(USER_WORDS[0] + ACTIVE);
    const thread = u32(USER_WORDS[0] + ACTIVE + TO_THREAD);
    if (hwnd === 0 || thread !== u32(teb() + (pointerBytes === 8 ? 0x48 : 0x24))
        || (compareExchange(at, turn, turn) >>> 0) !== turn)
    {
        return host();
    }
    return hwnd;
}
