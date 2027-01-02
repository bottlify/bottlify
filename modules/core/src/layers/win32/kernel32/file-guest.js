/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * ReadFile, SetFilePointer, GetFileSize, their Ex forms and GetFileType in the guest, over the rows
 * of `file-rows.js`, which a handle's word names (`kernel/internal/handle-words.js`), and the pieces
 * of files every open of one shares. A row's place is taken with its generation, another once the
 * host has had the row: one exchange says that all read of it still held, and until it nothing is
 * changed, so a call handed over is as it was made.
 */

// Bytes are copied after the exchange, out of pieces that are written for no other file, nor again
// for this one, while a thread reads them. A thread says what it reads in two words of its own
// block by a locked instruction, and looks whose the pieces are after it; the host takes a piece
// from its file by another, and looks at every thread's words after that (`isRead`). So a thread
// stopped or suspended in its copy keeps the piece as it is, and one ended there has no words to
// keep it by. The handle's word is read again after the generation, as the row may have become
// another file's. What is said of a file is so while its change word stands as it stood when the
// bytes were read (`filesystem/internal/change-words.js`): any process may change it, with no word
// to the row. A change made once that was looked at leaves the bytes as they were before it, all
// of them, which a read beside it may answer with.

/** @typedef {import('../msvcrt/guest-code.js').Guest} Guest */
/** @typedef {import('../msvcrt/guest-code.js').u32} u32 */
/** @typedef {import('../msvcrt/guest-code.js').i32} i32 */
/** @typedef {import('../msvcrt/guest-code.js').i64} i64 */
/** @typedef {import('../msvcrt/guest-code.js').ptr} ptr */

/** Handles below four times this have a word, as `sync-guest.js` has it. */
const HANDLE_SLOTS = 0x4000;
/** A row, by byte: the file pointer less BASE pieces; the generation, odd while the host has the
 * row; the pieces before the pointer's count, none in a file below 4 GiB; the file's number, by
 * which its pieces are found in the table at PIECES; its size; where its change word is, and what
 * it said. */
export const PLACE = 0;
export const GENERATION = 4;
export const BASE = 8;
export const FILE = 12;
export const PIECES = 16;
export const SIZE_LOW = 20;
export const SIZE_HIGH = 24;
export const CHANGE_AT = 28;
export const CHANGE_WAS = 32;
export const HOST = 1;

/** A piece of a file, by byte: whose it is, 0 for nobody's, and which of its 64 KB; how many bytes
 * it has, less where the file ends in it; where they lie; and what the file's change word said
 * before they were read. */
export const OWNER = 0;
export const NUMBER = 4;
export const LENGTH = 8;
export const LIES = 12;
export const READ_AT = 16;
export const PIECE_BYTES = 32;
/** What a piece has but where its file ends. */
export const PIECE_LENGTH = 0x10000;
/** Where a thread's block has the two pieces it reads (`teb.js`, FILE_READS), by width. */
export const READING_32 = 0x1240;
export const READING_64 = 0x1a80;
/** A piece is in one of the two places its number and its file's give it. */
export const SETS = 32;
/** @param {u32} file @param {u32} number @returns {u32} the first of them, by byte in the table */
export function placesOf(file, number){
    return (((Math.imul(file, 7) + number) & (SETS - 1)) * (PIECE_BYTES * 2)) >>> 0;
}

const PAGE = 4096;

const FILE_BEGIN = 0;
const FILE_CURRENT = 1;
const FILE_END = 2;
const FILE_TYPE_DISK = 1;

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
export function ReadFile({ u8, u32, setU8, setU32, copyUp, compareExchange, exchangePair, teb, host,
    pointerBytes }, handle, buffer, count, read, overlapped)
{
    const index = handle >>> 2;
    if (index >= HANDLE_SLOTS || overlapped !== 0 || read === 0 || count === 0)
    {
        return host();
    }
    const row = u32(HANDLE_WORDS[0] + index * 4);
    if (row < 4 || (row & 7) !== 0)
    {
        return host();
    }
    const generation = compareExchange(row + GENERATION, HOST, HOST);
    const place = u32(row + PLACE);
    const file = u32(row + FILE);
    const last = (place + count - 1) >>> 0;
    const change = u32(row + CHANGE_AT);
    if ((generation & HOST) !== 0 || u32(HANDLE_WORDS[0] + index * 4) !== row
        || file === 0 || count >= (0xffffffff - place) >>> 0
        || ((last >>> 16) - (place >>> 16)) >>> 0 > 1)
    {
        return host();
    }
    const number = u32(row + BASE);
    const first = (number + (place >>> 16)) >>> 0;
    const second = (number + (last >>> 16)) >>> 0;
    let one = (u32(row + PIECES) + placesOf(file, first)) >>> 0;
    if (u32(one + OWNER) !== file || u32(one + NUMBER) !== first)
    {
        one = (one + PIECE_BYTES) >>> 0;
    }
    let two = (u32(row + PIECES) + placesOf(file, second)) >>> 0;
    if (u32(two + OWNER) !== file || u32(two + NUMBER) !== second)
    {
        two = (two + PIECE_BYTES) >>> 0;
    }
    if (u32(one + OWNER) !== file || u32(two + OWNER) !== file)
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
    setU8(buffer + ((count - 1) >>> 0), u8(buffer + ((count - 1) >>> 0)));
    // Said by locked instructions: whose the pieces are is looked at again after them.
    const reading = teb() + (pointerBytes === 8 ? READING_64 : READING_32);
    compareExchange(reading, u32(reading), one);
    compareExchange(reading + 4, u32(reading + 4), two);
    const said = u32(change);
    const from = place & 0xffff;
    let isTaken = 0;
    if (u32(one + OWNER) === file && u32(one + NUMBER) === first && u32(one + READ_AT) === said
        && u32(two + OWNER) === file && u32(two + NUMBER) === second && u32(two + READ_AT) === said
        && u32(two + LENGTH) > (last & 0xffff) >>> 0
        && (first === second || u32(one + LENGTH) === PIECE_LENGTH))
    {
        isTaken = exchangePair(row, place, generation, (last + 1) >>> 0, generation) | 0;
    }
    if (isTaken !== 0)
    {
        const here = first === second ? count : (PIECE_LENGTH - from) >>> 0;
        copyUp(buffer, (u32(one + LIES) + from) >>> 0, here);
        if (here !== count)
        {
            copyUp(buffer + here, u32(two + LIES), (count - here) >>> 0);
        }
    }
    compareExchange(reading, one, 0);
    compareExchange(reading + 4, two, 0);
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
 * @faults host
 * @param {Guest} guest @param {u32} handle @param {i32} distance @param {ptr} high
 * @param {u32} method
 * @returns {u32}
 */
export function SetFilePointer({ u32, setU32, compareExchange, exchangePair, teb, host,
    pointerBytes }, handle, distance, high, method)
{
    const index = handle >>> 2;
    if (index >= HANDLE_SLOTS || method > FILE_END)
    {
        return host();
    }
    const row = u32(HANDLE_WORDS[0] + index * 4);
    if (row < 4 || (row & 7) !== 0)
    {
        return host();
    }
    const generation = compareExchange(row + GENERATION, HOST, HOST);
    const place = u32(row + PLACE);
    let by = distance >> 31;
    if (high !== 0)
    {
        by = u32(high) | 0;
        // As it is, so that what is not there to be written moves nothing.
        setU32(high, by);
    }
    // A file below 4 GiB, and less than that either way.
    if ((generation & HOST) !== 0 || u32(HANDLE_WORDS[0] + index * 4) !== row
        || (u32(row + BASE) | u32(row + SIZE_HIGH)) !== 0 || by >> 31 !== by
        || (method === FILE_BEGIN && by !== 0)
        || (method === FILE_END && u32(u32(row + CHANGE_AT)) !== u32(row + CHANGE_WAS)))
    {
        return host();
    }
    let from = u32(row + SIZE_LOW);
    if (method !== FILE_END)
    {
        from = method === FILE_CURRENT ? place : 0;
    }
    const next = (from + distance) >>> 0;
    // A sum that wrapped went the other way than the distance.
    if ((by !== 0 && next >= from) || (by === 0 && next < from)
        || exchangePair(row, place, generation, next, generation) === 0)
    {
        return host();
    }
    if (high !== 0)
    {
        setU32(high, 0);
    }
    setU32(teb() + (pointerBytes === 8 ? 0x68 : 0x34), 0);
    return next;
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
    if (row < 4 || (row & 7) !== 0)
    {
        return host();
    }
    const generation = compareExchange(row + GENERATION, HOST, HOST);
    const place = u32(row + PLACE);
    const by = low64(distance) >>> 0;
    const sign = high64(distance) | 0;
    // Of a file below 4 GiB, and less than that either way.
    if ((generation & HOST) !== 0 || u32(HANDLE_WORDS[0] + index * 4) !== row
        || (u32(row + BASE) | u32(row + SIZE_HIGH)) !== 0 || sign >> 31 !== sign
        || (method === FILE_BEGIN && sign !== 0)
        || (method === FILE_END && u32(u32(row + CHANGE_AT)) !== u32(row + CHANGE_WAS)))
    {
        return host();
    }
    let from = u32(row + SIZE_LOW);
    if (method !== FILE_END)
    {
        from = method === FILE_CURRENT ? place : 0;
    }
    const next = (from + by) >>> 0;
    if ((sign !== 0 && next >= from) || (sign === 0 && next < from))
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
        setU32(moved, next);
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
    if (row < 4 || (row & 7) !== 0)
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
    if (row < 4 || (row & 7) !== 0)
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

/**
 * DWORD GetFileType(HANDLE hFile)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {u32} handle
 * @returns {u32}
 */
export function GetFileType({ u32, compareExchange, host }, handle){
    const index = handle >>> 2;
    if (index >= HANDLE_SLOTS)
    {
        return host();
    }
    const row = u32(HANDLE_WORDS[0] + index * 4);
    // A row is a file's that the host has read, or opened to be.
    if (row < 4 || (row & 7) !== 0 || (compareExchange(row + GENERATION, HOST, HOST) & HOST) !== 0
        || u32(HANDLE_WORDS[0] + index * 4) !== row)
    {
        return host();
    }
    return FILE_TYPE_DISK;
}
