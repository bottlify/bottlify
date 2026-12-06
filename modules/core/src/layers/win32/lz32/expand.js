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
 * A decoder fed a compressed file's bytes in order, from its header on, as
 * LZCopy and VerInstallFile expand a file a buffer at a time: what it
 * expands to is handed to `put` a piece at a time (valid only while `put`
 * runs), and no copy of the file or of its expansion is kept. A file with no
 * header is handed on as it is. `end` hands on the rest and answers the
 * count handed on: for a compressed file the header's length, an expansion
 * cut short padded with zeros. With `into` (the header's length of it) a
 * compressed file is expanded straight into it, each piece handed on a view
 * of it.
 *
 * @param {(bytes: Uint8Array) => void} put @param {Uint8Array} [into]
 */
export function createExpander(put, into){
    const head = new Uint8Array(HEADER_SIZE);
    let headAt = 0;
    /** @type {ExpandedHeader | null | undefined} Undefined until the head is read. */
    let header;
    // Room past a piece for the longest reference, written before the piece is
    // handed on; past the end of `into` a typed array drops what is written.
    const out = into ?? new Uint8Array(PIECE + 0x0f + MIN_MATCH);
    /** Where the piece being filled starts in `out`, and where it is filled to. */
    let base = 0;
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
        const count = Math.min(outAt - base, length - done);
        if (count > 0)
        {
            put(out.subarray(base, base + count));
            done += count;
        }
        base = into ? done : 0;
        outAt = base;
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
        let room = base + Math.min(PIECE, length - done);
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
            if (outIn - base >= PIECE)
            {
                outAt = outIn;
                flush();
                outIn = outAt;
                room = base + Math.min(PIECE, length - done);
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
            put(out.fill(0, base, base + count).subarray(base, base + count));
            done += count;
            base = into ? done : 0;
        }
        return done;
    };
    return { push, end };
}

/**
 * The bytes a compressed file stands for, in `into` where given (the
 * header's length of them); a file with no header is its own expansion,
 * which is what lets a program open either kind the same way.
 *
 * @param {Uint8Array} bytes @param {Uint8Array} [into]
 * @returns {Uint8Array}
 */
export function expand(bytes, into){
    const header = readHeader(bytes);
    if (!header)
    {
        return bytes;
    }
    const out = into ?? new Uint8Array(header.length);
    const expander = createExpander(()=>{}, out);
    expander.push(bytes);
    expander.end();
    return out;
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
