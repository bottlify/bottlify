/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * fread, fgets, getc, ungetc, fseek, ftell and their kin in the guest, over what a stream has read
 * ahead. A stream's row (`stream-rows.js`) is found by the descriptor its FILE names and holds only
 * while it says that FILE. Its place is taken with its generation, as a file's is in
 * `kernel32/file-guest.js`: one exchange says that all read of the row still held, and until it
 * nothing is changed, so that a call the host has to answer goes there as it was made: what is not
 * whole in the window, ends the file or sets errno, and one that lost the exchange. Bytes are
 * copied after it, out of a window the host writes nothing in while the row counts a reader.
 */

/** @typedef {import('./guest-code.js').Guest} Guest */
/** @typedef {import('./guest-code.js').i32} i32 */
/** @typedef {import('./guest-code.js').u32} u32 */
/** @typedef {import('./guest-code.js').i64} i64 */
/** @typedef {import('./guest-code.js').ptr} ptr */

/** The rows, one for each of the first descriptors; 0 where there is none. */
export const STREAM_ROWS = new Uint32Array(1);
export const ROWS = 128;
export const ROW_BYTES = 64;
/**
 * A row, by byte: the next byte's place from the window's first, signed; the generation, odd
 * while the host has the row; where the window begins in the file and how many bytes it has; the
 * place ungetc went back from or 0; the file's size; where the file's change word is, and what it
 * said as the window was read; the FILE the row is lent for; where the window lies; whether it is
 * text; and how many calls are copying out of the window.
 */
export const PLACE = 0;
export const GENERATION = 4;
export const BASE_LOW = 8;
export const BASE_HIGH = 12;
export const LENGTH = 16;
export const UNGOT = 20;
export const SIZE_LOW = 24;
export const SIZE_HIGH = 28;
export const CHANGE_AT = 32;
export const CHANGE_WAS = 36;
export const OWNER = 40;
export const BYTES_AT = 48;
export const TEXT = 56;
export const READERS = 60;
export const HOST = 1;

const IOEOF = 0x10;
const IOERR = 0x20;
const SEEK_CUR = 1;
const SEEK_END = 2;
const CR = 13;
const LF = 10;
const CTRL_Z = 26;
const EOF = -1;
const PAGE = 4096;

/**
 * A stream's row, whoever has it now, or 0.
 *
 * @guestCode cdecl
 * @param {Pick<Guest, 'u32' | 'pointerBytes'>} guest @param {ptr} stream
 * @returns {u32}
 */
export function rowAt({ u32, pointerBytes }, stream){
    if (stream === 0 || STREAM_ROWS[0] === 0)
    {
        return 0;
    }
    const descriptor = u32(stream + (pointerBytes === 8 ? 28 : 16));
    return descriptor < ROWS ? (STREAM_ROWS[0] + descriptor * ROW_BYTES) >>> 0 : 0;
}

/**
 * How many of a window's bytes are the stream's to give: all of them while the file is as it was
 * when they were read, else what Windows' stream would have yet, four kilobytes read at a time.
 *
 * @guestCode cdecl
 * @param {Pick<Guest, 'u32'>} guest @param {u32} row  the guest's @param {u32} place
 * @returns {u32}
 */
export function heldOf({ u32 }, row, place){
    const length = u32(row + LENGTH);
    if (length <= PAGE || u32(u32(row + CHANGE_AT)) === u32(row + CHANGE_WAS))
    {
        return length;
    }
    const piece = (place + PAGE - 1 & -PAGE) >>> 0;
    return piece < length ? piece : length;
}

/**
 * int feof(FILE *stream)
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} stream
 * @returns {i32}
 */
export function feof({ u32, host, pointerBytes }, stream){
    if (stream === 0)
    {
        return host();
    }
    return u32(stream + (pointerBytes === 8 ? 24 : 12)) & IOEOF;
}

/**
 * int ferror(FILE *stream)
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} stream
 * @returns {i32}
 */
export function ferror({ u32, host, pointerBytes }, stream){
    if (stream === 0)
    {
        return host();
    }
    return u32(stream + (pointerBytes === 8 ? 24 : 12)) & IOERR;
}

/**
 * int fgetc(FILE *stream)
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} stream
 * @returns {i32}
 */
export function fgetc({ u8, u32, ptr, compareExchange, exchangePair, host, pointerBytes }, stream){
    const row = rowAt({ u32, pointerBytes }, stream);
    if (row === 0)
    {
        return host();
    }
    const generation = compareExchange(row + GENERATION, HOST, HOST);
    const place = u32(row + PLACE);
    if ((generation & HOST) !== 0 || ptr(row + OWNER) !== stream)
    {
        return host();
    }
    const length = heldOf({ u32 }, row, place);
    if (place >= length)
    {
        return host();
    }
    /** @type {ptr} */
    const window = ptr(row + BYTES_AT);
    let next = (place + 1) >>> 0;
    let byte = u8(window + place);
    if (u32(row + TEXT) !== 0)
    {
        if (byte === CTRL_Z || byte === CR && next === length)
        {
            return host();
        }
        if (byte === CR && u8(window + next) === LF)
        {
            byte = LF;
            next++;
        }
    }
    if (exchangePair(row, place, generation, next, generation) === 0)
    {
        return host();
    }
    return byte;
}

/**
 * int _filbuf(FILE *stream)
 *
 * What the getc macro calls with `_cnt` counted below zero, which goes back to it.
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} stream
 * @returns {i32}
 */
export function _filbuf({ u8, u32, setU32, ptr, compareExchange, exchangePair, host,
    pointerBytes }, stream)
{
    const row = rowAt({ u32, pointerBytes }, stream);
    if (row === 0)
    {
        return host();
    }
    const generation = compareExchange(row + GENERATION, HOST, HOST);
    const place = u32(row + PLACE);
    if ((generation & HOST) !== 0 || ptr(row + OWNER) !== stream)
    {
        return host();
    }
    const length = heldOf({ u32 }, row, place);
    if (place >= length)
    {
        return host();
    }
    /** @type {ptr} */
    const window = ptr(row + BYTES_AT);
    let next = (place + 1) >>> 0;
    let byte = u8(window + place);
    if (u32(row + TEXT) !== 0)
    {
        if (byte === CTRL_Z || byte === CR && next === length)
        {
            return host();
        }
        if (byte === CR && u8(window + next) === LF)
        {
            byte = LF;
            next++;
        }
    }
    if (exchangePair(row, place, generation, next, generation) === 0)
    {
        return host();
    }
    setU32(stream + pointerBytes, 0);
    return byte;
}

/**
 * int ungetc(int c, FILE *stream)
 *
 * The byte read last, given back: the place goes back over it. Any other is the host's to keep.
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {i32} c @param {ptr} stream
 * @returns {i32}
 */
export function ungetc({ u8, u32, setU32, ptr, compareExchange, exchangePair, host,
    pointerBytes }, c, stream)
{
    const row = rowAt({ u32, pointerBytes }, stream);
    if (row === 0 || c === EOF)
    {
        return host();
    }
    const generation = compareExchange(row + GENERATION, HOST, HOST);
    const place = u32(row + PLACE);
    if ((generation & HOST) !== 0 || ptr(row + OWNER) !== stream || place === 0
        || place > u32(row + LENGTH))
    {
        return host();
    }
    /** @type {ptr} */
    const window = ptr(row + BYTES_AT);
    const before = (place - 1) >>> 0;
    if (u8(window + before) !== (c & 0xff)
        || exchangePair(row, place, generation, before, generation) === 0)
    {
        return host();
    }
    if (u32(row + UNGOT) < place)
    {
        setU32(row + UNGOT, place);
    }
    const at = pointerBytes === 8 ? 24 : 12;
    const flags = u32(stream + at);
    if ((flags & IOEOF) !== 0)
    {
        setU32(stream + at, flags & ~IOEOF);
    }
    return c & 0xff;
}

/**
 * How many of a text window's bytes from `place` on are read for `limit` of the program's, or to
 * the end of a line; 0 where the window does not say.
 *
 * @guestCode cdecl
 * @param {Pick<Guest, 'u8'>} guest @param {ptr} window @param {u32} place @param {u32} length
 * @param {u32} limit @param {u32} text @param {u32} line
 * @returns {u32}
 */
export function bytesFor({ u8 }, window, place, length, limit, text, line){
    let at = place;
    for (/** @type {u32} */ let done = 0; done < limit; done++)
    {
        if (at >= length)
        {
            return 0;
        }
        let byte = u8(window + at);
        at++;
        if (text !== 0)
        {
            if (byte === CTRL_Z || byte === CR && at === length)
            {
                return 0;
            }
            if (byte === CR && u8(window + at) === LF)
            {
                byte = LF;
                at++;
            }
        }
        if (line !== 0 && byte === LF)
        {
            return (at - place) >>> 0;
        }
    }
    return (at - place) >>> 0;
}

/**
 * A text window's bytes as the program reads them, CR LF one LF: how many.
 *
 * @guestCode cdecl
 * @param {Pick<Guest, 'u8' | 'setU8'>} guest @param {ptr} to @param {ptr} from @param {u32} count
 * @returns {u32}
 */
export function foldInto({ u8, setU8 }, to, from, count){
    /** @type {u32} */
    let done = 0;
    for (/** @type {u32} */ let at = 0; at < count; at++)
    {
        let byte = u8(from + at);
        if (byte === CR && (at + 1) >>> 0 < count && u8(from + at + 1) === LF)
        {
            byte = LF;
            at++;
        }
        setU8(to + done, byte);
        done++;
    }
    return done;
}

/**
 * The buffer written as it is, a byte of each page: one that is not there faults before anything
 * is changed.
 *
 * @guestCode cdecl
 * @param {Pick<Guest, 'u8' | 'setU8'>} guest @param {ptr} buffer @param {u32} count  not 0
 * @returns {void}
 */
export function touch({ u8, setU8 }, buffer, count){
    for (/** @type {u32} */ let at = 0; at < count; at = (at + PAGE) >>> 0)
    {
        setU8(buffer + at, u8(buffer + at));
    }
    const last = (count - 1) >>> 0;
    setU8(buffer + last, u8(buffer + last));
}

/**
 * One more reader of a row's window, or one less.
 *
 * @guestCode cdecl
 * @param {Pick<Guest, 'u32' | 'compareExchange'>} guest @param {u32} row @param {i32} by
 * @returns {void}
 */
export function countReader({ u32, compareExchange }, row, by){
    for (;;)
    {
        const readers = u32(row + READERS);
        if (compareExchange(row + READERS, readers, (readers + by) >>> 0) === readers)
        {
            return;
        }
    }
}

/**
 * size_t fread(void *buffer, size_t size, size_t count, FILE *stream)
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} buffer @param {u32} size @param {u32} count @param {ptr} stream
 * @returns {u32}
 */
export function fread({ u8, u32, setU8, ptr, copyUp, compareExchange, exchangePair, host,
    pointerBytes }, buffer, size, count, stream)
{
    const row = rowAt({ u32, pointerBytes }, stream);
    const wanted = Math.imul(size, count) >>> 0;
    if (row === 0 || wanted === 0 || size >= 0x10000 || count >= 0x10000)
    {
        return host();
    }
    const generation = compareExchange(row + GENERATION, HOST, HOST);
    const place = u32(row + PLACE);
    if ((generation & HOST) !== 0 || ptr(row + OWNER) !== stream)
    {
        return host();
    }
    const length = heldOf({ u32 }, row, place);
    if (place > length || wanted > (length - place) >>> 0)
    {
        return host();
    }
    /** @type {ptr} */
    const window = ptr(row + BYTES_AT);
    const text = u32(row + TEXT);
    let taken = wanted;
    if (text !== 0)
    {
        taken = bytesFor({ u8 }, window, place, length, wanted, 1, 0);
        if (taken === 0)
        {
            return host();
        }
    }
    touch({ u8, setU8 }, buffer, wanted);
    countReader({ u32, compareExchange }, row, 1);
    if (exchangePair(row, place, generation, (place + taken) >>> 0, generation) === 0)
    {
        countReader({ u32, compareExchange }, row, -1);
        return host();
    }
    if (text === 0)
    {
        copyUp(buffer, window + place, wanted);
    }
    else
    {
        foldInto({ u8, setU8 }, buffer, window + place, taken);
    }
    countReader({ u32, compareExchange }, row, -1);
    return count;
}

/**
 * char *fgets(char *buffer, int count, FILE *stream)
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} buffer @param {i32} count @param {ptr} stream
 * @returns {ptr}
 */
export function fgets({ u8, u32, setU8, ptr, copyUp, compareExchange, exchangePair, host,
    pointerBytes }, buffer, count, stream)
{
    const row = rowAt({ u32, pointerBytes }, stream);
    if (row === 0 || buffer === 0 || count < 2)
    {
        return host();
    }
    const generation = compareExchange(row + GENERATION, HOST, HOST);
    const place = u32(row + PLACE);
    if ((generation & HOST) !== 0 || ptr(row + OWNER) !== stream)
    {
        return host();
    }
    const length = heldOf({ u32 }, row, place);
    if (place >= length)
    {
        return host();
    }
    /** @type {ptr} */
    const window = ptr(row + BYTES_AT);
    const text = u32(row + TEXT);
    const taken = bytesFor({ u8 }, window, place, length, (count - 1) >>> 0, text, 1);
    if (taken === 0)
    {
        return host();
    }
    // Of two bytes only a line's end is one, and the terminator has a byte of its own.
    const end = window + place + taken;
    touch({ u8, setU8 }, buffer, text !== 0 && taken > 1 && u8(end - 2) === CR && u8(end - 1) === LF
        ? taken : (taken + 1) >>> 0);
    countReader({ u32, compareExchange }, row, 1);
    if (exchangePair(row, place, generation, (place + taken) >>> 0, generation) === 0)
    {
        countReader({ u32, compareExchange }, row, -1);
        return host();
    }
    let read = taken;
    if (text === 0)
    {
        copyUp(buffer, window + place, taken);
    }
    else
    {
        read = foldInto({ u8, setU8 }, buffer, window + place, taken);
    }
    countReader({ u32, compareExchange }, row, -1);
    setU8(buffer + read, 0);
    return buffer;
}

/**
 * A stream moved to a place in its file, anywhere within 2 GB of its window: 1, or 0 where that is
 * the host's. What it read ahead holds on while the file is as it was then.
 *
 * @guestCode cdecl
 * @param {Pick<Guest, 'u32' | 'setU32' | 'ptr' | 'compareExchange' | 'exchangePair'
 *     | 'pointerBytes'>} guest @param {u32} row @param {ptr} stream
 * @param {u32} low @param {i32} high @param {u32} origin @param {u32} cleared  flags to clear
 * @returns {u32}
 */
export function moveTo({ u32, setU32, ptr, compareExchange, exchangePair, pointerBytes }, row,
    stream, low, high, origin, cleared)
{
    if (row === 0 || origin > SEEK_END)
    {
        return 0;
    }
    const generation = compareExchange(row + GENERATION, HOST, HOST);
    const place = u32(row + PLACE);
    const baseLow = u32(row + BASE_LOW);
    const baseHigh = u32(row + BASE_HIGH);
    if ((generation & HOST) !== 0 || ptr(row + OWNER) !== stream
        || u32(u32(row + CHANGE_AT)) !== u32(row + CHANGE_WAS))
    {
        return 0;
    }
    /** @type {u32} */
    let fromLow = 0;
    /** @type {u32} */
    let fromHigh = 0;
    if (origin === SEEK_CUR)
    {
        fromLow = (baseLow + place) >>> 0;
        fromHigh = (baseHigh + (place >> 31) + (fromLow < baseLow ? 1 : 0)) >>> 0;
    }
    else if (origin === SEEK_END)
    {
        fromLow = u32(row + SIZE_LOW);
        fromHigh = u32(row + SIZE_HIGH);
    }
    const toLow = (fromLow + low) >>> 0;
    const toHigh = (fromHigh + high + (toLow < low ? 1 : 0)) | 0;
    const next = (toLow - baseLow) | 0;
    const far = (toHigh - baseHigh - (toLow < baseLow ? 1 : 0)) | 0;
    if (toHigh < 0 || far !== next >> 31
        || exchangePair(row, place, generation, next >>> 0, generation) === 0)
    {
        return 0;
    }
    setU32(row + UNGOT, 0);
    const at = pointerBytes === 8 ? 24 : 12;
    const flags = u32(stream + at);
    if ((flags & cleared) !== 0)
    {
        setU32(stream + at, flags & ~cleared);
    }
    return 1;
}

/**
 * int fseek(FILE *stream, long offset, int origin)
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} stream @param {i32} offset @param {u32} origin
 * @returns {i32}
 */
export function fseek({ u32, setU32, ptr, compareExchange, exchangePair, host, pointerBytes },
    stream, offset, origin)
{
    const row = rowAt({ u32, pointerBytes }, stream);
    if (moveTo({ u32, setU32, ptr, compareExchange, exchangePair, pointerBytes }, row, stream,
        offset >>> 0, offset >> 31, origin, IOEOF) === 0)
    {
        return host();
    }
    return 0;
}

/**
 * int _fseeki64(FILE *stream, __int64 offset, int origin)
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} stream @param {i64} offset @param {u32} origin
 * @returns {i32}
 */
export function _fseeki64({ u32, setU32, ptr, compareExchange, exchangePair, low64, high64, host,
    pointerBytes }, stream, offset, origin)
{
    const row = rowAt({ u32, pointerBytes }, stream);
    if (moveTo({ u32, setU32, ptr, compareExchange, exchangePair, pointerBytes }, row, stream,
        low64(offset), high64(offset) | 0, origin, IOEOF) === 0)
    {
        return host();
    }
    return 0;
}

/**
 * void rewind(FILE *stream)
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} stream
 * @returns {void}
 */
export function rewind({ u32, setU32, ptr, compareExchange, exchangePair, host, pointerBytes },
    stream)
{
    const row = rowAt({ u32, pointerBytes }, stream);
    if (moveTo({ u32, setU32, ptr, compareExchange, exchangePair, pointerBytes }, row, stream, 0, 0,
        0, IOEOF | IOERR) === 0)
    {
        return /** @type {any} */ (host());
    }
}

/**
 * long ftell(FILE *stream)
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} stream
 * @returns {i32}
 */
export function ftell({ u32, ptr, compareExchange, host, pointerBytes }, stream){
    const row = rowAt({ u32, pointerBytes }, stream);
    if (row === 0)
    {
        return host();
    }
    const generation = compareExchange(row + GENERATION, HOST, HOST);
    const at = (u32(row + BASE_LOW) + u32(row + PLACE)) | 0;
    if ((generation & HOST) !== 0 || ptr(row + OWNER) !== stream
        || compareExchange(row + GENERATION, generation, generation) !== generation)
    {
        return host();
    }
    return at;
}

/**
 * __int64 _ftelli64(FILE *stream)
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} stream
 * @returns {i64}
 */
export function _ftelli64({ u32, ptr, compareExchange, int64, host, pointerBytes }, stream){
    const row = rowAt({ u32, pointerBytes }, stream);
    if (row === 0)
    {
        return host();
    }
    const generation = compareExchange(row + GENERATION, HOST, HOST);
    const base = u32(row + BASE_LOW);
    const place = u32(row + PLACE);
    const low = (base + place) >>> 0;
    const high = (u32(row + BASE_HIGH) + (place >> 31) + (low < base ? 1 : 0)) | 0;
    if ((generation & HOST) !== 0 || ptr(row + OWNER) !== stream
        || compareExchange(row + GENERATION, generation, generation) !== generation)
    {
        return host();
    }
    return int64(low, high);
}
