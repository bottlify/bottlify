/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Typed access to guest memory, validated against the region map.
 *
 * Every read and write in the codebase should come through here rather than
 * packing bytes by hand at the call site. Two reasons, and the second is the
 * one that matters: hand-rolled little-endian packing is easy to get subtly
 * wrong and impossible to grep for, and a raw byte poke bypasses the region
 * map entirely, which is where an out-of-bounds or wrong-permission access
 * would otherwise have been caught.
 */

import { guestFault, unterminated } from './faults.js';
import { windows1252 } from '../../../system/text.js';
import { wholeAddress } from '../../../system/address.js';
import { writeMade } from '../../../system/port.js';

/**
 * @typedef {Object} RawMemory
 * @property {(address: number, bytes: Uint8Array) => void} [writeData]
 *     Writes bytes the guest cannot execute, without telling the translator
 *     anything. Absent in a build whose memory is a plain buffer.
 * @property {(address: number, value: number, length: number) => void} [fillData]
 *     The same, for a run of one repeated byte, with no buffer to hold the
 *     pattern. Absent in a build whose memory has no such path.
 * @property {(address: number, value: number) => void} [writeU32Data]
 *     A dword stored into data, with no bytes made for it; the region
 *     checks are the caller's, as writeData's are.
 * @property {(address: number, length: number) => Uint8Array} readPhysical
 * @property {(address: number) => number} [readU32]
 *     A dword read in place, with nothing allocated. Absent in a build whose
 *     memory has no such path.
 * @property {(address: number) => number} [readF32]
 *     The same, reinterpreted as a float. Absent in a build whose memory has
 *     no such path.
 * @property {(address: number, count: number, into: number[], at: number) => void}
 *     [readU32sInto]  Several dwords at once, signed, into an array. Absent in
 *     a build whose memory has no such path.
 * @property {() => Uint8Array | null} [ramView]
 *     The RAM in place, byte 0 at address 0; stale once empty or detached.
 * @property {(address: number) => number} [placed]
 *     Where a guest address's byte lies in `ramView` (the frame table's place);
 *     a span lies there whole only within one 64 KiB frame.
 * @property {(address: number, bytes: Uint8Array) => void} writePhysical
 * @property {(address: number, length: number) => void} [markWritten]
 * @property {(address: number, length: number) => void} [wrote]  bytes already in the
 *     RAM taken as written here: the translator drops what it made of them, nothing is copied
 *     Bytes another thread wrote in place: a watch of their pages finds them
 *     written. Absent where the engine watches no writes.
 * @property {(address: number, length: number) =>
 *     ({ take: (address: number, length: number) => number[] } | null)} [watchWrites]
 *     A watch over the range's writes (`write-clock.js`); null where the engine cannot say.
 */

/**
 * How much a scan for a string's terminator reads at a time.
 *
 * A limit on a string read is how far the caller is willing to look, not how
 * long the string is, and the two differ by orders of magnitude: a handler that
 * reads a name hands over a megabyte of headroom for a few dozen bytes. Reading
 * the whole span to find the end copied that megabyte for every string however
 * short, so the scan walks the same span a chunk at a time and copies only the
 * string it found. The chunk is large enough that a long string is not a
 * thousand reads and small enough that a short one is not a region copied.
 */
const SCAN_CHUNK = 256;

/** The scan table that marks nothing: only a terminator ends the walk. */
const NO_BYTES = new Uint8Array(256);

/**
 * Windows-1252 from 0x80 to 0x9F, where it parts from Latin-1: the character
 * each byte stands for, 0 where the page defines none and the byte reads as
 * its own code point.
 */
const CP1252_C1 = [
    0x20ac, 0x0000, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021,
    0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, 0x0000, 0x017d, 0x0000,
    0x0000, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014,
    0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0x0000, 0x017e, 0x0178,
];
const LATIN1 = windows1252;
const C1 = /[\u0080-\u009f]/;
const C1_ALL = /[\u0080-\u009f]/g;

/** Units given to `String.fromCharCode` at once: well under any engine's argument limit. */
const TEXT_CHUNK = 0x2000;

/** Units made of bytes that are not them already, a chunk at a time. */
const unitScratch = new Uint16Array(TEXT_CHUNK);

/**
 * A string's bytes put where the decoder takes them: `TextDecoder` refuses a
 * view of shared memory, and a string of guest memory is one. Made once; a
 * longer string is copied on its own.
 */
const ansiScratch = new Uint8Array(4096);

/** Whether this host lays a 16-bit unit out low byte first, as the guest does. */
const LITTLE_ENDIAN = new Uint8Array(Uint16Array.of(1).buffer)[0] === 1;

/**
 * Bytes of the ANSI page as text. The encoding standard makes 'latin1' a
 * label of windows-1252, and Chrome decodes it so; Node 22 decodes it -- and
 * 'windows-1252' itself -- as ISO-8859-1, reading 0x80 to 0x9F as C1
 * controls, so what those come back as is mapped here and both hosts agree.
 * A view of shared memory is decoded through one buffer made once, not a
 * copy of its own: the native decoder over a copy is faster than decoding
 * the view by code units, and the copy is no allocation.
 *
 * @param {Uint8Array} bytes
 */
export const decodeAnsiBytes = bytes=>{
    let plain = bytes;
    if (typeof SharedArrayBuffer === 'function' && bytes.buffer instanceof SharedArrayBuffer)
    {
        if (bytes.length <= ansiScratch.length)
        {
            ansiScratch.set(bytes);
            plain = ansiScratch.subarray(0, bytes.length);
        }
        else
        {
            plain = bytes.slice();
        }
    }
    const text = LATIN1.decode(plain);
    return C1.test(text)
        ? text.replace(C1_ALL, c=>String.fromCharCode(CP1252_C1[c.charCodeAt(0) - 0x80]
            || c.charCodeAt(0)))
        : text;
};

/**
 * @param {Object} options
 * @param {RawMemory} options.raw            Physical memory, normally the cpu layer.
 * @param {ReturnType<import('./regions.js').createRegionMap>} options.regions
 * @param {((length: number) => void) | null} [options.charge]
 *     Charges a write to whoever is in flight. Absent where nothing publishes
 *     the account, so the write path keeps a branch rather than a call.
 * @param {import('./reader.js').DwordReader | null} [options.reader]
 * @param {{ writing: (address: number, length: number) => void } | null} [options.holds]
 *     pages held while another thread reads them (`page-holds.js`): a write over one
 *     waits for it first
 *     The dword reads, checked and made out of the machine's RAM.
 */
export function createAccessors({ raw, regions, charge = null, reader = null, holds = null }){

    /**
     * The last regions a read validated, by span and the table's version. A
     * host call reads several dwords -- its arguments on the stack, the fields
     * behind them, the TEB for the thread's last error -- and nearly all of
     * them fall in one of a handful of regions; asking the table each time
     * cost a fifth of what a call cost. Four, because a call's stack, its
     * data and the TEB are three, and a two-entry cache missed on every read
     * of that cycle.
     * @type {{ from: number, to: number, version: number }[]}
     */
    const readable = [];
    let replace = 0;

    /**
     * Validates a span for reading and answers the cached region it fell in.
     *
     * @param {number} address
     * @param {number} length
     */
    const readableSpan = (address, length)=>{
        address = wholeAddress(address);
        const version = regions.version;
        for (let i = 0; i < readable.length; i++)
        {
            const span = readable[i];
            if (span.version === version && address >= span.from && address + length <= span.to)
            {
                return span;
            }
        }
        const region = regions.assert(address, length, 'read');
        const span = { from: region.base, to: region.base + region.size, version };
        if (readable.length < 4)
        {
            readable.push(span);
        }
        else
        {
            readable[replace++ & 3] = span;
        }
        return span;
    };

    /**
     * @param {number} address
     * @param {number} length
     * @returns {Uint8Array}
     */
    const read = (address, length)=>{
        address = wholeAddress(address);
        // The region the last read fell in, as for a dword below: a handler
        // that reads a structure reads it out of the region its pointer is in.
        readableSpan(address, length);
        // A copy, not a window. The engine hands back a subarray of its own
        // memory, and a caller that holds one has a value that changes under it
        // -- read two ranges, write one, and the other has silently moved. The
        // shape of that bug is a wrong result with nothing to point at. A hot
        // path that genuinely wants the window can ask for one explicitly, once
        // there is a measurement saying the copy costs something.
        return raw.readPhysical(address, length).slice();
    };

    /**
     * The bytes in place, for a scan or a decode done with them before
     * anything else runs: the search for a terminator, the string's text.
     * Each chunk of a string's scan copied by `read` was most of what reading
     * a string cost a host call.
     *
     * @param {number} address @param {number} length
     */
    const view = (address, length)=>{
        address = wholeAddress(address);
        readableSpan(address, length);
        return raw.readPhysical(address, length);
    };

    /**
     * The terminator's place in a UTF-16 string, in code units: its length,
     * for a caller that does not want the text.
     *
     * @param {number} address
     * @param {number} [limit]  Bytes, not characters.
     * @returns {number}
     */
    const scanWideString = (address, limit = 8192)=>{
        // The span and the chunk are both even, so a code unit never straddles
        // two chunks and the scan can read a chunk at a time like the byte one.
        const span = scannable(address, limit) & ~1;
        for (let at = 0; at < span; at += SCAN_CHUNK)
        {
            const bytes = view(address + at, Math.min(SCAN_CHUNK, span - at));
            for (let i = 0; i + 1 < bytes.length; i += 2)
            {
                if (bytes[i] === 0 && bytes[i + 1] === 0)
                {
                    return (at + i) >>> 1;
                }
            }
        }
        throw unended('wide NUL', address, limit & ~1, span, 2);
    };

    /**
     * How far a scan for a terminator may actually read.
     *
     * A limit is how far the caller is willing to look, not a claim that all of
     * it is mapped -- a string at the end of a region is ordinary, and demanding
     * the whole limit be readable fails on it. Clamped to where the readable
     * regions from it end, so the scan still cannot wander past them.
     *
     * @param {number} address
     * @param {number} limit
     */
    const scannable = (address, limit)=>{
        address = wholeAddress(address);
        const end = regions.extent(address, 'read');
        return end > address ? Math.min(limit, end - address) : limit;
    };

    /**
     * Why a scan found no terminator: its region ended first -- the next
     * byte is a fault, as the processor would have taken it -- or the limit
     * did, and the string is only longer than the caller would look.
     *
     * @param {string} what @param {number} address @param {number} limit
     * @param {number} span  How far the scan read. @param {number} unit
     */
    const unended = (what, address, limit, span, unit)=>(span < limit
        ? guestFault(`No ${what} before the end of the region, from 0x${address.toString(16)}`,
            address + span, unit, 'read')
        : unterminated(`No ${what} within ${limit} bytes of 0x${address.toString(16)}`,
            address, limit));

    /**
     * @param {number} address
     * @param {Uint8Array} bytes
     */
    const write = (address, bytes)=>{
        address = wholeAddress(address);
        regions.assert(address, bytes.length, 'write');
        holds?.writing(address, bytes.length);
        if (charge)
        {
            charge(bytes.length);
        }
        // Only a write the guest could execute has anything to tell the
        // translator. Everything else -- a structure field, an
        // out-parameter, a surface -- goes straight into memory.
        if (raw.writeData && !regions.executable(address, bytes.length))
        {
            raw.writeData(address, bytes);
            return;
        }
        raw.writePhysical(address, bytes);
    };

    /**
     * Sets a range to one byte value.
     *
     * The point is the buffer that is not made. Clearing recycled guest memory
     * through `writeBytes` means allocating the range on the host, having the
     * runtime zero it and copying it across -- three passes over bytes the
     * guest's memory can be filled with in one, and a large short-lived
     * allocation besides. The lengths are whole heap blocks, so this runs
     * inside the guest's own call and holds its thread for the duration.
     *
     * @param {number} address
     * @param {number} value    The byte; only its low eight bits are used.
     * @param {number} length
     */
    const fill = (address, value, length)=>{
        address = wholeAddress(address);
        if (length <= 0)
        {
            return;
        }
        // Refused before anything is made: a buffer the length of a span
        // that is not there -- a program's memset of a stray pointer and
        // size -- is gigabytes the host would allocate only to throw away.
        regions.assert(address, length, 'write');
        holds?.writing(address, length);
        // An executable target has the translator to tell: filled in place and
        // told (`wrote`) where the memory can, else through the write path a
        // chunk at a time, never a buffer of the range (an image zeroed before
        // it is laid out is tens of megabytes).
        const code = regions.executable(address, length);
        if (!raw.fillData || (code && !raw.wrote))
        {
            writeMade(write, address, length, chunk=>void chunk.fill(value & 0xff));
            return;
        }
        if (charge)
        {
            // Once for the range, as the equivalent write would be charged.
            charge(length);
        }
        raw.fillData(address, value & 0xff, length);
        if (code)
        {
            raw.wrote?.(address, length);
        }
    };

    /** Scratch for the integer writers, so a dword does not cost an allocation. */
    const scratch = new Uint8Array(8);

    /** Scratch for reinterpreting a dword's bits as the float it carries. */
    const floatBits = new DataView(new ArrayBuffer(4));

    /**
     * @param {number} address
     * @param {number} length
     * @returns {number}
     */
    const readInteger = (address, length)=>{
        address = wholeAddress(address);
        if (reader !== null)
        {
            if (length === 4)
            {
                return reader.readU32(address);
            }
            const small = reader.readSmall(address, /** @type {1 | 2} */ (length));
            if (small >= 0)
            {
                return small;
            }
        }
        if (length === 4 && raw.readU32)
        {
            // The one read every host call makes several of -- an argument, a
            // pointer, a field -- and the one that must not cost a copy.
            readableSpan(address, 4);
            return raw.readU32(address);
        }
        // In place: a byte or a word read is never a copy of its own.
        const bytes = view(address, length);
        let value = 0;
        for (let i = length - 1; i >= 0; i--)
        {
            value = value * 0x100 + bytes[i];
        }
        return value >>> 0;
    };

    /**
     * A host call's stack words, straight into the array it fills: one span
     * check rather than one per word, and nothing allocated.
     *
     * A stack is one region on every guest this engine has run, but nothing
     * guarantees it -- a thread's stack straddling two adjacent regions is
     * legal layout, and the span check refuses a span that crosses one. That
     * rare case falls back here to reading each word on its own, so the
     * caller never has to.
     *
     * @param {number} address
     * @param {number} count
     * @param {number[]} into
     * @param {number} [at]  Where in `into` the first word lands.
     */
    const readU32sInto = (address, count, into, at = 0)=>{
        address = wholeAddress(address);
        if (reader !== null)
        {
            try
            {
                reader.readU32sInto(address, count, into, at);
                return;
            }
            catch {
                // Not one readable region: word by word below, each word
                // failing as a read of it alone does.
            }
        }
        else if (raw.readU32)
        {
            let region;
            try
            {
                region = readableSpan(address, count * 4);
            }
            catch {
                region = null;
            }
            if (region)
            {
                // One call into the machine for the span, where there is one:
                // the words of a crossing are read on every host call, and each
                // word's own call down through the cpu layer's api to its host
                // cost more than the read -- and several times more in a
                // process's second machine, whose code finds no single machine's
                // functions to count on.
                if (raw.readU32sInto)
                {
                    raw.readU32sInto(address, count, into, at);
                    return;
                }
                for (let word = 0; word < count; word++)
                {
                    into[at + word] = raw.readU32(address + word * 4) | 0;
                }
                return;
            }
        }
        for (let word = 0; word < count; word++)
        {
            into[at + word] = readInteger(address + word * 4, 4) | 0;
        }
    };

    /**
     * The float form of the same read, for a fixed-count vector argument
     * (`glProgramEnvParameter4fvARB`'s four words, `glLoadMatrixf`'s sixteen):
     * one span check, `raw.readF32` per word, nothing allocated.
     *
     * @param {number} address
     * @param {number} count
     * @param {number[] | Float32Array} into
     */
    const readF32sInto = (address, count, into)=>{
        address = wholeAddress(address);
        if (raw.readF32)
        {
            let region;
            try
            {
                region = readableSpan(address, count * 4);
            }
            catch {
                region = null;
            }
            if (region)
            {
                for (let word = 0; word < count; word++)
                {
                    into[word] = raw.readF32(address + word * 4);
                }
                return;
            }
        }
        for (let word = 0; word < count; word++)
        {
            floatBits.setUint32(0, readInteger(address + word * 4, 4) >>> 0, true);
            into[word] = floatBits.getFloat32(0, true);
        }
    };

    /**
     * @param {number} address
     * @param {number} value
     * @param {number} length
     */
    const writeInteger = (address, value, length)=>{
        if (length === 4 && raw.writeU32Data)
        {
            // The store every host call makes several of -- an out-parameter,
            // a field, a count: one word into the RAM, no bytes made for it.
            address = wholeAddress(address);
            regions.assert(address, 4, 'write');
            holds?.writing(address, 4);
            if (!regions.executable(address, 4))
            {
                if (charge)
                {
                    charge(4);
                }
                raw.writeU32Data(address, value);
                return;
            }
        }
        for (let i = 0; i < length; i++)
        {
            scratch[i] = (value >>> (i * 8)) & 0xff;
        }
        write(address, scratch.subarray(0, length));
    };

    /**
     * Copies `length` bytes from `from` to `to` inside the guest's memory as memmove
     * does, nothing made on the host: each piece read in place, within one 64 KiB
     * frame so it is one run of the RAM, and written through the write path (its
     * charge, its watch, the translator told). Overlapping ranges go from the far end.
     * A copy onto itself is copied too: Windows' memmove reads and writes it, and
     * faults where it is not there or not writable.
     *
     * @param {number} to @param {number} from @param {number} length
     */
    const copy = (to, from, length)=>{
        if (length <= 0)
        {
            return;
        }
        // Piece by piece as it goes, no list of them first: a length the guest made up
        // faults at its first piece not there, as memmove does.
        if (to > from && to < from + length)
        {
            // A destination past the source within it would be overwritten before it is read.
            for (let end = length; end > 0;)
            {
                const start = Math.max(0, end - 1 - (from + end - 1) % 0x10000);
                write(to + start, view(from + start, end - start));
                end = start;
            }
            return;
        }
        for (let done = 0; done < length;)
        {
            const piece = Math.min(length - done, 0x10000 - (from + done) % 0x10000);
            write(to + done, view(from + done, piece));
            done += piece;
        }
    };

    return {
        readBytes: read,
        writeBytes: write,
        fillBytes: fill,
        copyBytes: copy,

        /**
         * Bytes another thread wrote into the guest's memory in place -- a
         * worker sharing it -- taken as this thread's own write: the range is
         * the program's to have written, it is charged, and a range the
         * guest could execute is told to the translator, as a write
         * through here would have been.
         *
         * @param {number} address @param {number} length
         */
        adopt(address, length){
            address = wholeAddress(address);
            if (length <= 0)
            {
                return;
            }
            regions.assert(address, length, 'write');
            if (charge)
            {
                charge(length);
            }
            // Told, never written again: a copy read and written back would
            // undo another thread's store between the two, a guest's swap of
            // the same word on another executor among them.
            if (raw.wrote && regions.executable(address, length))
            {
                raw.wrote(address, length);
            }
            else if (!raw.writeData || regions.executable(address, length))
            {
                // The bytes written back where they lie: the write copies them
                // over themselves.
                raw.writePhysical(address, raw.readPhysical(address, length));
            }
            else
            {
                raw.markWritten?.(address, length);
            }
        },

        /**
         * The window the copy above refuses: the engine's own bytes, valid
         * only until control returns to the guest. For a path that reads a
         * block every call and has measured what the copy costs.
         *
         * @param {number} address @param {number} length
         */
        window(address, length){
            address = wholeAddress(address);
            regions.assert(address, length, 'read');
            return raw.readPhysical(address, length);
        },

        /** @param {number} address */
        readU8: address=>readInteger(address, 1),
        /** @param {number} address */
        readU16: address=>readInteger(address, 2),
        /** @param {number} address */
        readU32: address=>readInteger(address, 4),

        readU32sInto,
        readF32sInto,

        /** @param {number} address @param {number} value */
        writeU8: (address, value)=>writeInteger(address, value, 1),
        /** @param {number} address @param {number} value */
        writeU16: (address, value)=>writeInteger(address, value, 2),
        /** @param {number} address @param {number} value */
        writeU32: (address, value)=>writeInteger(address, value, 4),

        /**
         * Reads a NUL-terminated byte string, as the guest's own APIs hand them over.
         *
         * @param {number} address
         * @param {number} [limit]  Refuses to scan past this many bytes.
         * @returns {string}
         */
        readCString(address, limit = 4096){
            const span = scannable(address, limit);
            let length = -1;
            for (let at = 0; at < span; at += SCAN_CHUNK)
            {
                const end = view(address + at, Math.min(SCAN_CHUNK, span - at)).indexOf(0);
                if (end !== -1)
                {
                    length = at + end;
                    break;
                }
            }
            if (length === -1)
            {
                throw unended('NUL', address, limit, span, 1);
            }
            // Decoded where it lies: nothing runs between the scan and the decode.
            return decodeAnsiBytes(view(address, length));
        },

        /**
         * The scan form of the same walk: the first byte a table marks, or the
         * terminator, whichever comes first, as an index and the byte itself.
         *
         * For the C functions whose answer sits near the front of a string that
         * is not near -- a span, a search -- and for the ones that want the
         * string's length rather than its text. readCString answers those too,
         * but only by materialising the whole string as a JS string first: a
         * copy, a decode and a byte of garbage collection per character, for a
         * caller that was only ever going to look at the first few.
         *
         * @param {number} address
         * @param {number} limit    Refuses to scan past this many bytes.
         * @param {Uint8Array} wanted  Byte values that end the scan, nonzero at
         *     the ones that do. The terminator ends it whether marked or not.
         * @returns {{ index: number, byte: number }}
         */
        scanCString(address, limit = 4096, wanted = NO_BYTES){
            const span = scannable(address, limit);
            for (let at = 0; at < span; at += SCAN_CHUNK)
            {
                const bytes = view(address + at, Math.min(SCAN_CHUNK, span - at));
                for (let i = 0; i < bytes.length; i++)
                {
                    const byte = bytes[i];
                    if (byte === 0 || wanted[byte] !== 0)
                    {
                        return { index: at + i, byte };
                    }
                }
            }
            throw unended('NUL', address, limit, span, 1);
        },

        /**
         * The same for a UTF-16 string, which is what every W-suffixed entry
         * point is handed.
         *
         * @param {number} address
         * @param {number} [limit]  Bytes, not characters.
         * @returns {string}
         */
        readWideString(address, limit = 8192){
            const units = scanWideString(address, limit);
            return unitsText(view(address, units * 2));
        },

        scanWideString,
    };
}

/**
 * UTF-16 units as a string, unit for unit. A Windows string is a sequence of
 * units, not of characters: half a surrogate pair is a legal unit in a file
 * name or a message, and a decoder would replace it with U+FFFD.
 *
 * @param {Uint8Array} bytes  little-endian, an even count
 * @returns {string}
 */
function unitsText(bytes){
    const count = bytes.length >> 1;
    // The units themselves where they lie on a unit's boundary and the host
    // reads them as the guest wrote them; made a chunk at a time otherwise.
    const units = LITTLE_ENDIAN && (bytes.byteOffset & 1) === 0
        ? new Uint16Array(bytes.buffer, bytes.byteOffset, count) : null;
    let text = '';
    for (let at = 0; at < count; at += TEXT_CHUNK)
    {
        const end = Math.min(count, at + TEXT_CHUNK);
        if (units)
        {
            text += String.fromCharCode.apply(null, /** @type {any} */ (units.subarray(at, end)));
            continue;
        }
        for (let i = at; i < end; i++)
        {
            unitScratch[i - at] = bytes[i * 2] | bytes[i * 2 + 1] << 8;
        }
        text += String.fromCharCode.apply(null,
            /** @type {any} */ (unitScratch.subarray(0, end - at)));
    }
    return text;
}
