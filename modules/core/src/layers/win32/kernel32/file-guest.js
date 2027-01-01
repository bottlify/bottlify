/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * ReadFile, SetFilePointer, GetFileSize and their Ex forms in the guest, over the rows of
 * `file-rows.js`, which a handle's word names (`kernel/internal/handle-words.js`). A row's place is
 * taken with its generation, another once the host has had the row: one exchange says that all
 * read of it still held, and until it nothing is changed, so a call handed over is as it was made.
 */

// Bytes are copied after the exchange, out of a window the host writes nothing in while the row
// counts a reader. The generation is read by a locked instruction, which keeps the rest behind it;
// the handle's word is read again after it, as the row may have become another file's in between.
// And what is said of the file is so while its change word stands as it stood when the window was
// filled (`filesystem/internal/change-words.js`): any process may change it, with no word to the row.

/** @typedef {import('../msvcrt/guest-code.js').Guest} Guest */
/** @typedef {import('../msvcrt/guest-code.js').u32} u32 */
/** @typedef {import('../msvcrt/guest-code.js').i32} i32 */
/** @typedef {import('../msvcrt/guest-code.js').i64} i64 */
/** @typedef {import('../msvcrt/guest-code.js').ptr} ptr */

/** Handles below four times this have a word, as `sync-guest.js` has it. */
const HANDLE_SLOTS = 0x4000;
/** A row, by byte: the file pointer less BASE; the generation, odd while the host has the row; the
 * window's first byte in the file, how many it has and where it lies; the file's size; where its
 * change word is, and what it said; and how many calls are copying out of the window. */
export const PLACE = 0;
export const GENERATION = 4;
export const BASE_LOW = 8;
export const BASE_HIGH = 12;
export const LENGTH = 16;
export const WINDOW = 20;
export const SIZE_LOW = 24;
export const SIZE_HIGH = 28;
export const CHANGE_AT = 32;
export const CHANGE_WAS = 36;
export const READERS = 40;
export const HOST = 1;

const PAGE = 4096;

const FILE_BEGIN = 0;
const FILE_CURRENT = 1;
const FILE_END = 2;

/** The kernel's table of handle words: its address, written where the code is placed. */
export const HANDLE_WORDS = new Uint32Array(1);

/**
 * BOOL ReadFile(HANDLE, LPVOID, DWORD count, LPDWORD lpNumberOfBytesRead, LPOVERLAPPED)
 *
 * @guestCode stdcall
 * @faults host
 * @param {Guest} guest @param {u32} handle @param {ptr} buffer @param {u32} count
 * @param {ptr} read @param {ptr} overlapped
 * @returns {u32}
 */
export function ReadFile({ u8, u32, setU8, setU32, copyUp, compareExchange, exchangePair, host },
    handle, buffer, count, read, overlapped)
{
    const index = handle >>> 2;
    if (index >= HANDLE_SLOTS || overlapped !== 0 || read === 0 || count === 0)
    {
        return host();
    }
    const row = u32(HANDLE_WORDS[0] + index * 4);
    if (row < 4 || (row & 3) !== 0)
    {
        return host();
    }
    const generation = compareExchange(row + GENERATION, HOST, HOST);
    const place = u32(row + PLACE);
    const length = u32(row + LENGTH);
    if ((generation & HOST) !== 0 || u32(HANDLE_WORDS[0] + index * 4) !== row
        || place > length || count > (length - place) >>> 0
        || u32(u32(row + CHANGE_AT)) !== u32(row + CHANGE_WAS))
    {
        return host();
    }
    // What is not there to be written refuses the read with nothing changed, so each page of the
    // buffer, and the count, is written as it is before the place is taken.
    setU32(read, u32(read));
    for (let at = 0; at < (count | 0); at = (at + PAGE) | 0)
    {
        setU8(buffer + at, u8(buffer + at));
    }
    const last = (count - 1) >>> 0;
    setU8(buffer + last, u8(buffer + last));
    const window = u32(row + WINDOW);
    let readers = u32(row + READERS);
    while (compareExchange(row + READERS, readers, (readers + 1) >>> 0) !== readers)
    {
        readers = u32(row + READERS);
    }
    const isTaken = exchangePair(row, place, generation, (place + count) >>> 0, generation);
    if (isTaken !== 0)
    {
        copyUp(buffer, (window + place) >>> 0, count);
    }
    readers = u32(row + READERS);
    while (compareExchange(row + READERS, readers, (readers - 1) >>> 0) !== readers)
    {
        readers = u32(row + READERS);
    }
    if (isTaken === 0)
    {
        return host();
    }
    setU32(read, count);
    return 1;
}

/**
 * DWORD SetFilePointer(HANDLE, LONG lDistanceToMove, PLONG lpDistanceToMoveHigh, DWORD method)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {u32} handle @param {i32} distance @param {ptr} high
 * @param {u32} method
 * @returns {u32}
 */
export function SetFilePointer({ u32, setU32, compareExchange, exchangePair, teb, host,
    pointerBytes }, handle, distance, high, method)
{
    const index = handle >>> 2;
    if (index >= HANDLE_SLOTS || high !== 0 || method > FILE_END)
    {
        return host();
    }
    const row = u32(HANDLE_WORDS[0] + index * 4);
    if (row < 4 || (row & 3) !== 0)
    {
        return host();
    }
    const generation = compareExchange(row + GENERATION, HOST, HOST);
    const place = u32(row + PLACE);
    const base = u32(row + BASE_LOW);
    const length = u32(row + LENGTH);
    if ((generation & HOST) !== 0 || u32(HANDLE_WORDS[0] + index * 4) !== row
        || (u32(row + BASE_HIGH) | u32(row + SIZE_HIGH)) !== 0)
    {
        return host();
    }
    // From the window's start; what is before it wraps, and is past its end.
    let next = (distance - base) >>> 0;
    if (method === FILE_BEGIN)
    {
        if (distance < 0)
        {
            return host();
        }
    }
    else
    {
        if (method === FILE_END && u32(u32(row + CHANGE_AT)) !== u32(row + CHANGE_WAS))
        {
            return host();
        }
        const from = method === FILE_CURRENT ? place : (u32(row + SIZE_LOW) - base) >>> 0;
        next = (from + distance) >>> 0;
        // A sum that wrapped went the other way than the distance.
        if ((distance < 0 && next >= from) || (distance >= 0 && next < from))
        {
            return host();
        }
    }
    if (next > length || exchangePair(row, place, generation, next, generation) === 0)
    {
        return host();
    }
    setU32(teb() + (pointerBytes === 8 ? 0x68 : 0x34), 0);
    return (base + next) >>> 0;
}

/**
 * BOOL SetFilePointerEx(HANDLE, LARGE_INTEGER liDistanceToMove, PLARGE_INTEGER lpNewFilePointer,
 *     DWORD dwMoveMethod)
 *
 * @guestCode stdcall
 * @faults host
 * @param {Guest} guest @param {u32} handle @param {i64} distance @param {ptr} moved
 * @param {u32} method
 * @returns {u32}
 */
export function SetFilePointerEx({ u32, setU32, compareExchange, exchangePair, low64, high64,
    host }, handle, distance, moved, method)
{
    const index = handle >>> 2;
    if (index >= HANDLE_SLOTS || method > FILE_END)
    {
        return host();
    }
    const row = u32(HANDLE_WORDS[0] + index * 4);
    if (row < 4 || (row & 3) !== 0)
    {
        return host();
    }
    const generation = compareExchange(row + GENERATION, HOST, HOST);
    const place = u32(row + PLACE);
    const base = u32(row + BASE_LOW);
    const length = u32(row + LENGTH);
    const by = low64(distance) | 0;
    // Below 2 GB either way, as each of these is of a file below 4 GB.
    if ((generation & HOST) !== 0 || u32(HANDLE_WORDS[0] + index * 4) !== row
        || (u32(row + BASE_HIGH) | u32(row + SIZE_HIGH)) !== 0
        || (high64(distance) | 0) !== by >> 31)
    {
        return host();
    }
    let next = (by - base) >>> 0;
    if (method === FILE_BEGIN)
    {
        if (by < 0)
        {
            return host();
        }
    }
    else
    {
        if (method === FILE_END && u32(u32(row + CHANGE_AT)) !== u32(row + CHANGE_WAS))
        {
            return host();
        }
        const from = method === FILE_CURRENT ? place : (u32(row + SIZE_LOW) - base) >>> 0;
        next = (from + by) >>> 0;
        if ((by < 0 && next >= from) || (by >= 0 && next < from))
        {
            return host();
        }
    }
    if (next > length)
    {
        return host();
    }
    if (moved !== 0)
    {
        // As it is, so that what is not there to be written takes no place.
        setU32(moved, u32(moved));
        setU32(moved + 4, u32(moved + 4));
    }
    if (exchangePair(row, place, generation, next, generation) === 0)
    {
        return host();
    }
    if (moved !== 0)
    {
        setU32(moved, (base + next) >>> 0);
        setU32(moved + 4, 0);
    }
    return 1;
}

/**
 * DWORD GetFileSize(HANDLE, LPDWORD lpFileSizeHigh)
 *
 * @guestCode stdcall
 * @faults host
 * @param {Guest} guest @param {u32} handle @param {ptr} high
 * @returns {u32}
 */
export function GetFileSize({ u32, setU32, compareExchange, teb, host, pointerBytes }, handle,
    high)
{
    const index = handle >>> 2;
    if (index >= HANDLE_SLOTS)
    {
        return host();
    }
    const row = u32(HANDLE_WORDS[0] + index * 4);
    if (row < 4 || (row & 3) !== 0)
    {
        return host();
    }
    const generation = compareExchange(row + GENERATION, HOST, HOST);
    const size = u32(row + SIZE_LOW);
    const sizeHigh = u32(row + SIZE_HIGH);
    if ((generation & HOST) !== 0 || u32(HANDLE_WORDS[0] + index * 4) !== row
        || u32(u32(row + CHANGE_AT)) !== u32(row + CHANGE_WAS)
        || compareExchange(row + GENERATION, generation, generation) !== generation)
    {
        return host();
    }
    if (high !== 0)
    {
        setU32(high, sizeHigh);
    }
    setU32(teb() + (pointerBytes === 8 ? 0x68 : 0x34), 0);
    return size;
}

/**
 * BOOL GetFileSizeEx(HANDLE, PLARGE_INTEGER lpFileSize)
 *
 * @guestCode stdcall
 * @faults host
 * @param {Guest} guest @param {u32} handle @param {ptr} into
 * @returns {u32}
 */
export function GetFileSizeEx({ u32, setU32, compareExchange, host }, handle, into){
    const index = handle >>> 2;
    if (index >= HANDLE_SLOTS || into === 0)
    {
        return host();
    }
    const row = u32(HANDLE_WORDS[0] + index * 4);
    if (row < 4 || (row & 3) !== 0)
    {
        return host();
    }
    const generation = compareExchange(row + GENERATION, HOST, HOST);
    const size = u32(row + SIZE_LOW);
    const sizeHigh = u32(row + SIZE_HIGH);
    if ((generation & HOST) !== 0 || u32(HANDLE_WORDS[0] + index * 4) !== row
        || u32(u32(row + CHANGE_AT)) !== u32(row + CHANGE_WAS)
        || compareExchange(row + GENERATION, generation, generation) !== generation)
    {
        return host();
    }
    setU32(into, size);
    setU32(into + 4, sizeHigh);
    return 1;
}
