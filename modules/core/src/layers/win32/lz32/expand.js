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
 * cut short padded with zeros.
 *
 * @param {(bytes: Uint8Array) => void} put
 */
export function createExpander(put){
    const head = new Uint8Array(HEADER_SIZE);
    let headAt = 0;
    /** @type {ExpandedHeader | null | undefined} Undefined until the head is read. */
    let header;
    // Room past a piece for the longest reference, written before the piece is handed on.
    const out = new Uint8Array(PIECE + 0x0f + MIN_MATCH);
    let outAt = 0;
    let done = 0;
    const ring = new Uint8Array(RING_SIZE).fill(0x20);
    let ringAt = RING_START;
    let control = 0;
    let bit = 8;
    /** A reference's first byte, waiting for its second; -1 for none. */
    let low = -1;
    let length = 0;
    /** Whether less than the header's length is expanded yet. */
    const short = ()=>done + outAt < length;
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
    /** @param {number} byte */
    const emit = byte=>{
        out[outAt++] = byte;
        ring[ringAt] = byte;
        ringAt = (ringAt + 1) & (RING_SIZE - 1);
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
        while (at < bytes.length && short())
        {
            if (low >= 0)
            {
                const high = bytes[at++];
                const from = low | (high & 0xf0) << 4;
                for (let step = 0; step < (high & 0x0f) + MIN_MATCH; step++)
                {
                    emit(ring[(from + step) & (RING_SIZE - 1)]);
                }
                low = -1;
                if (outAt >= PIECE)
                {
                    flush();
                }
            }
            else if (bit === 8)
            {
                control = bytes[at++];
                bit = 0;
            }
            else if ((control >> bit++) & 1)
            {
                emit(bytes[at++]);
                if (outAt >= PIECE)
                {
                    flush();
                }
            }
            else
            {
                low = bytes[at++];
            }
        }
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
    let at = 0;
    const expander = createExpander(piece=>{
        out.set(piece.subarray(0, Math.max(0, out.length - at)), at);
        at += piece.length;
    });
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
