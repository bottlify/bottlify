/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The compressed file format the system's own COMPRESS tool wrote, and that
 * the LZ library and VerInstallFile expand: a `SETUP.DL_` beside a `SETUP.EXE`.
 *
 * The header is a signature, a mode byte, the last character of the original
 * name (which the tool replaced with an underscore) and the expanded length.
 * The body is LZSS over a 4 KiB ring that starts full of spaces, read sixteen
 * positions from its end: every control byte covers eight items, a set bit is
 * a literal and a clear one a two-byte reference whose twelve-bit position and
 * four-bit length name a run already in the ring.
 */

import { decodeAnsi } from '../kernel32/locale.js';
import { readInOrder, writeAt } from '../kernel32/vfs.js';

/** The eight signature bytes: `SZDD` and four that spell nothing. */
const SIGNATURE = [0x53, 0x5a, 0x44, 0x44, 0x88, 0xf0, 0x27, 0x33];
/** The header's bytes: the signature, the mode, the last character, the length. */
export const HEADER_SIZE = 14;
/** The one compression mode the tool ever wrote. */
const MODE_A = 0x41;

const RING_SIZE = 4096;
const RING_START = RING_SIZE - 16;
const MIN_MATCH = 3;

/**
 * @typedef {Object} ExpandedHeader
 * @property {number} lastCharacter  What the underscore in the name stands for; zero when unknown.
 * @property {number} length         The expanded size the header promises.
 */

/**
 * The header, when the bytes carry one.
 *
 * @param {Uint8Array} bytes
 * @returns {ExpandedHeader | null}
 */
export function readHeader(bytes){
    if (bytes.length < HEADER_SIZE || SIGNATURE.some((byte, at)=>bytes[at] !== byte)
        || bytes[8] !== MODE_A)
    {
        return null;
    }
    return {
        lastCharacter: bytes[9],
        length: new DataView(bytes.buffer, bytes.byteOffset).getUint32(10, true),
    };
}

/** What a file expands to is handed on in pieces of this many bytes. */
const PIECE = 0x10000;

/**
 * A decoder fed a file's bytes in order, as LZCopy and VerInstallFile expand a
 * buffer at a time, handing `put` each piece (valid while it runs) and keeping
 * no copy; a file with no header goes on as it is. `end` answers the count handed
 * on: the header's length, a short expansion padded with zeros.
 *
 * @param {(bytes: Uint8Array) => void} put
 */
export function createExpander(put){
    const head = new Uint8Array(HEADER_SIZE);
    let headAt = 0;
    /** @type {ExpandedHeader | null | undefined} Undefined until the head is read. */
    let header;
    // Room past a piece for the longest reference, written before the piece is
    // handed on.
    const out = new Uint8Array(PIECE + 0x0f + MIN_MATCH);
    /** Where the piece is filled to. */
    let outAt = 0;
    let done = 0;
    const ring = new Uint8Array(RING_SIZE).fill(0x20);
    let ringAt = RING_START;
    let control = 0;
    let bit = 8;
    /** A reference's first byte, waiting for its second; -1 for none. */
    let low = -1;
    let length = 0;
    /** Hands on what is expanded, none of it past the header's length. */
    const flush = ()=>{
        const count = Math.min(outAt, length - done);
        if (count > 0)
        {
            put(out.subarray(0, count));
            done += count;
        }
        outAt = 0;
    };
    /** @param {Uint8Array} bytes */
    const passed = bytes=>{
        if (bytes.length > 0)
        {
            put(bytes);
            done += bytes.length;
        }
    };
    /** @param {Uint8Array} bytes */
    const push = bytes=>{
        let at = 0;
        if (header === undefined)
        {
            at = Math.min(HEADER_SIZE - headAt, bytes.length);
            head.set(bytes.subarray(0, at), headAt);
            headAt += at;
            if (headAt < HEADER_SIZE)
            {
                return;
            }
            header = readHeader(head);
            length = header?.length ?? 0;
            if (!header)
            {
                passed(head);
            }
        }
        if (header === null)
        {
            passed(bytes.subarray(at));
            return;
        }
        // State in locals and each byte written straight into the piece: the
        // loop runs once a byte of the file, where a call or a closure's
        // variable costs it half its speed.
        const piece = out;
        const window = ring;
        /** Where this piece is full: a piece, or the rest of the header's length. */
        let room = Math.min(PIECE, length - done);
        let outIn = outAt;
        let ringIn = ringAt;
        let word = control;
        let next = bit;
        let first = low;
        const stop = bytes.length;
        if (first >= 0 && at < stop && outIn < room)
        {
            // A reference whose second byte begins these bytes: the last
            // pushed ended on its first.
            const high = bytes[at++];
            const from = first | (high & 0xf0) << 4;
            const count = (high & 0x0f) + MIN_MATCH;
            for (let step = 0; step < count; step++)
            {
                const byte = window[(from + step) & (RING_SIZE - 1)];
                piece[outIn++] = byte;
                window[ringIn] = byte;
                ringIn = (ringIn + 1) & (RING_SIZE - 1);
            }
            first = -1;
        }
        while (at < stop && outIn < room)
        {
            if (next === 8)
            {
                word = bytes[at++];
                next = 0;
            }
            // The bit a loop of its own counts, where the optimiser keeps it in a register.
            let b = next;
            for (; b < 8 && at < stop && outIn < room; b++)
            {
                if ((word >> b) & 1)
                {
                    const byte = bytes[at++];
                    piece[outIn++] = byte;
                    window[ringIn] = byte;
                    ringIn = (ringIn + 1) & (RING_SIZE - 1);
                    continue;
                }
                if (at + 1 === stop)
                {
                    first = bytes[at++];
                    continue;
                }
                const near = bytes[at++];
                const high = bytes[at++];
                const from = near | (high & 0xf0) << 4;
                const count = (high & 0x0f) + MIN_MATCH;
                for (let step = 0; step < count; step++)
                {
                    const byte = window[(from + step) & (RING_SIZE - 1)];
                    piece[outIn++] = byte;
                    window[ringIn] = byte;
                    ringIn = (ringIn + 1) & (RING_SIZE - 1);
                }
            }
            next = b;
            if (outIn >= PIECE)
            {
                outAt = outIn;
                flush();
                outIn = outAt;
                room = Math.min(PIECE, length - done);
            }
        }
        outAt = outIn;
        ringAt = ringIn;
        control = word;
        bit = next;
        low = first;
    };
    const end = ()=>{
        if (header === undefined)
        {
            header = null;
            passed(head.subarray(0, headAt));
        }
        flush();
        while (done < length)
        {
            const count = Math.min(PIECE, length - done);
            put(out.fill(0, 0, count).subarray(0, count));
            done += count;
        }
        return done;
    };
    return { push, end };
}

/** Unwinds the read of a source whose output the volume has no more room for. */
const REFUSED = Symbol('no room for the output');

/**
 * A file on the volume expanded into another as it is read, neither of them
 * held: the count written, or null where the volume had no room for it all.
 *
 * @param {import('../kernel32/vfs.js').ReadsInto & import('../kernel32/vfs.js').Writer} files
 * @param {any} input @param {number} size @param {any} output
 * @returns {number | null | Promise<number | null>}
 */
export function expandFile(files, input, size, output){
    let at = 0;
    const expander = createExpander(piece=>{
        if (writeAt(files, output, at, piece) !== piece.length)
        {
            throw REFUSED;
        }
        at += piece.length;
    });
    /** @param {unknown} e */
    const refused = e=>{
        if (e !== REFUSED)
        {
            throw e;
        }
        return null;
    };
    try
    {
        const read = readInOrder(files, input, 0, size, bytes=>expander.push(bytes));
        return typeof read === 'number' ? expander.end()
            : read.then(()=>expander.end()).catch(refused);
    }
    catch (e){
        return refused(e);
    }
}

/**
 * The name a compressed file had before the tool replaced its last letter,
 * which the header keeps as a byte of the ANSI page the name is read in.
 *
 * @param {string} name @param {ExpandedHeader | null} header
 */
export function expandedName(name, header){
    if (!header || header.lastCharacter === 0 || !name.endsWith('_'))
    {
        return name;
    }
    return name.slice(0, -1) + decodeAnsi(Uint8Array.of(header.lastCharacter));
}
