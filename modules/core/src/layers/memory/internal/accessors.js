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
import { scanUnits } from '../../../system/text-kernel.js';
import { readGuestText } from '../../../system/text.js';
import { wholeAddress } from '../../../system/address.js';
import { writeByParts, writeMade } from '../../../system/port.js';

/** @param {Uint8Array} into @param {number} offset @param {Uint8Array} part */
const copyAt = (into, offset, part)=>{
    into.set(part, offset);
    return into;
};

/**
 * @typedef {Object} RawMemory
 * @property {(address: number, bytes: Uint8Array) => void} [writeData]
 *     Writes bytes the guest cannot execute, without telling the translator
 *     anything. Absent in a build whose memory is a plain buffer.
 * @property {(to: number, from: number, length: number) => void} [moveData]
 *     memmove within the memory, the region checks the caller's. Absent in a build
 *     whose writes copy their bytes before they store them.
 * @property {(address: number, value: number, length: number) => void} [fillData]
 *     The same, for a run of one repeated byte, with no buffer to hold the
 *     pattern. Absent in a build whose memory has no such path.
 * @property {(address: number, value: number) => void} [writeU32Data]
 *     A dword stored into data, with no bytes made for it; the region
 *     checks are the caller's, as writeData's are.
 * @property {(address: number, length: number) => Uint8Array} readPhysical
 * @property {(address: number, length: number) => Uint8Array} snapshotPhysical
 *     Owned bytes, even when the range fits in one frame.
 * @property {import('../../../system/port.js').FoldBytes} [foldPhysical]
 * @property {import('../../../system/port.js').FoldRuns} [foldRuns]
 * @property {import('../../../system/port.js').PortMemory['readInto']} [readInto]
 * @property {(address: number, length: number) => Uint8Array | null} [contiguousPhysical]
 * @property {(bytes: Uint8Array, address: number) => boolean} [viewStands]  whether a view
 *     `readPhysical` made still lies where the address does
 * @property {() => number} [layoutEpoch]  another number once a frame lies elsewhere
 * @property {(address: number, length: number) =>
 *     { bytes: Uint8Array, close: () => void } | null} [writablePhysical]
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
 * @property {import('../../../system/port.js').WriteFrom} [writePhysicalFrom]
 * @property {import('../../../system/port.js').WriteInto} [writePhysicalInto]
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
 * A chunk begins and ends on a unit, but a frame may end on its low byte.
 * Carry only whether that byte was zero. Nonnegative answers are byte offsets.
 * @param {number} found @param {number} offset @param {Uint8Array} bytes
 * @param {number} [from] @param {number} [length]
 */
function wideEnd(found, offset, bytes, from = 0, length = bytes.length){
    if (found >= 0)
    {
        return found;
    }
    const odd = offset & 1;
    if (odd && found === LOW_ZERO && bytes[from] === 0)
    {
        return offset - 1;
    }
    const whole = Math.floor((length - odd) / 2) * 2;
    const end = scanUnits(bytes, from + odd, whole, 2);
    if (end < whole)
    {
        return offset + odd + end;
    }
    return ((offset + length) & 1) && bytes[from + length - 1] === 0 ? LOW_ZERO : -1;
}
const LOW_ZERO = -2;

/**
 * @typedef {{ index: number, byte: number }} Match
 * @param {Uint8Array | Match} wanted @param {number} offset @param {Uint8Array} bytes
 * @param {number} [from] @param {number} [length]
 * @returns {Uint8Array | Match}
 */
function findByte(wanted, offset, bytes, from = 0, length = bytes.length){
    if (!(wanted instanceof Uint8Array))
    {
        return wanted;
    }
    for (let i = 0; i < length; i++)
    {
        const byte = bytes[from + i];
        if (byte === 0 || wanted[byte] !== 0)
        {
            return { index: offset + i, byte };
        }
    }
    return wanted;
}

/**
 * @param {number} found @param {number} offset @param {Uint8Array} bytes
 * @param {number} [from] @param {number} [length]
 */
function narrowEnd(found, offset, bytes, from = 0, length = bytes.length){
    const i = found < 0 ? scanUnits(bytes, from, length, 1) : length;
    return i < length ? offset + i : found;
}

// The fast reader declines a word that crosses a physical frame.
/**
 * @param {number} value @param {number} offset @param {Uint8Array} bytes
 * @param {number} [from] @param {number} [length]
 */
function integerPart(value, offset, bytes, from = 0, length = bytes.length){
    for (let i = 0; i < length; i++)
    {
        value |= bytes[from + i] << ((offset + i) * 8);
    }
    return value >>> 0;
}

/**
 * @param {Object} options
 * @param {RawMemory} options.raw            Physical memory, normally the cpu layer.
 * @param {ReturnType<import('./regions.js').createRegionMap>} options.regions
 * @param {((length: number) => void) | null} [options.charge]
 *     Charges a write to whoever is in flight. Absent where nothing publishes
 *     the account, so the write path keeps a branch rather than a call.
 * @param {import('./reader.js').DwordReader | null} [options.reader]
 * @param {{ writing: (address: number, length: number) => void,
 *     borrowed?: (address: number, length: number) => boolean } | null} [options.holds]
 *     pages held while another thread reads them (`page-holds.js`): a write over one
 *     waits for it first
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
        if (length <= 0)
        {
            return { from: address, to: address, version };
        }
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
        // A host joining separate frames already owns the result.
        return raw.snapshotPhysical(address, length);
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

    /** @type {import('../../../system/port.js').FoldBytes} */
    const foldBytes = (address, length, take, seed)=>{
        address = wholeAddress(address);
        readableSpan(address, length);
        if (!length)
        {
            return seed;
        }
        return raw.foldPhysical ? raw.foldPhysical(address, length, take, seed)
            : take(seed, 0, raw.readPhysical(address, length));
    };

    /** @type {import('../../../system/port.js').FoldRuns} */
    const foldRuns = (address, length, take, seed)=>{
        if (!raw.foldRuns)
        {
            return foldBytes(address, length, take, seed);
        }
        address = wholeAddress(address);
        readableSpan(address, length);
        return length ? raw.foldRuns(address, length, take, seed) : seed;
    };

    /**
     * Bytes copied into `into` at `at`: the span checked once, and no view
     * made of a piece where the memory can copy without one.
     *
     * @param {number} address @param {number} length
     * @param {Uint8Array} into @param {number} [at]
     */
    const readInto = (address, length, into, at = 0)=>{
        if (!raw.readInto)
        {
            foldBytes(address, length, copyAt, into.subarray(at, at + length));
            return length;
        }
        address = wholeAddress(address);
        readableSpan(address, length);
        return length ? raw.readInto(address, length, into, at) : 0;
    };

    /** Where in its string the chunk began that a `scan` answered from. */
    let scannedFrom = 0;
    /**
     * Folds a string a chunk at a time until `look` finds its end, and answers what it found.
     *
     * The limit is how far the caller is willing to look, not a claim that all of it is there:
     * the memory is asked for as the scan comes to it, up to where what is readable ends.
     *
     * @template T
     * @param {string} what  What is looked for. @param {number} unit  The bytes it takes.
     * @param {number} address @param {number} limit
     * @param {(found: T, offset: number, bytes: Uint8Array, from?: number, length?: number) => T}
     *     look  no view is made of a chunk, as a string is read by most calls into the host
     * @param {T} seed  A negative number or the answer that nothing was found.
     * @returns {T}
     */
    const scan = (what, unit, address, limit, look, seed)=>{
        address = wholeAddress(address);
        let at = 0;
        // How much of the string is known to be there: to a frame's end at least.
        let there = 0;
        while (at < limit)
        {
            const wanted = Math.min(SCAN_CHUNK, limit - at);
            if (at + wanted > there)
            {
                there = regions.extent(address + at, 'read', address + at + wanted) - address;
            }
            if (there <= 0)
            {
                throw guestFault(`Unmapped read at 0x${address.toString(16)}`, address, limit,
                    'read');
            }
            const size = Math.floor(Math.min(wanted, there - at) / unit) * unit;
            if (size <= 0)
            {
                break;
            }
            const found = foldRuns(address + at, size, look, seed);
            if (typeof found === 'number' ? found >= 0 : found !== seed)
            {
                scannedFrom = at;
                return found;
            }
            at += size;
        }
        throw unended(what, address, limit, at, unit);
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
        // The byte limit can be twice INT_MAX: floored, never cut to 32 bits.
        const end = scan('wide NUL', 2, address, Math.floor(limit / 2) * 2, wideEnd, -1);
        return (scannedFrom + end) / 2;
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
     * A reader can finish a pending write while handing back a page.
     * Recheck only if that changed the mapping.
     * @param {number} address @param {number} length
     */
    const claim = (address, length)=>{
        const version = regions.version;
        const code = regions.assertWrite(address, length);
        holds?.writing(address, length);
        return version === regions.version ? code : regions.assertWrite(address, length);
    };

    // The byte path reads a whole view. Only these three widths reach it.
    const dword = new Uint8Array(4);
    const half = dword.subarray(0, 2);
    const byte = dword.subarray(0, 1);

    /**
     * A data word goes straight to the processor. A store touching code
     * goes through the path that invalidates translated instructions.
     * @param {number} address @param {number} length
     * @param {Uint8Array | null} bytes @param {number} value
     */
    const store = (address, length, bytes, value)=>{
        if (length <= 0)
        {
            return;
        }
        address = wholeAddress(address);
        const code = claim(address, length);
        charge?.(length);
        if (!bytes)
        {
            if (length === 4 && !code && raw.writeU32Data)
            {
                raw.writeU32Data(address, value);
                return;
            }
            bytes = length === 4 ? dword : length === 2 ? half : byte;
            for (let i = 0; i < length; i++)
            {
                bytes[i] = value >>> (i * 8);
            }
        }
        if (raw.writeData && !code)
        {
            raw.writeData(address, bytes);
            return;
        }
        raw.writePhysical(address, bytes);
    };

    /** @param {number} address @param {Uint8Array} bytes */
    const write = (address, bytes)=>store(address, bytes.length, bytes, 0);

    /** @type {import('../../../system/port.js').WriteInto} */
    const writeInto = (address, length, make, preserve)=>{
        address = wholeAddress(address);
        if (preserve)
        {
            readableSpan(address, length);
        }
        regions.assert(address, length, 'write');
        if (!length)
        {
            return;
        }
        if (!raw.writePhysicalInto)
        {
            writeByParts(foldBytes, write, address, length, make, preserve);
            return;
        }
        holds?.writing(address, length);
        charge?.(length);
        raw.writePhysicalInto(address, length, make, preserve);
    };

    /**
     * `fill` through the ordinary stores: apart, since what its closure keeps is made on entry,
     * for every fill the memory does itself too.
     *
     * @param {number} address @param {number} filler @param {number} length
     */
    const fillChunks = (address, filler, length)=>
        writeMade(write, address, length, chunk=>void chunk.fill(filler));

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
        // Check the whole range first. A memset through a stray pointer
        // could otherwise have writeMade prepare gigabytes before it fails.
        const code = claim(address, length);
        // A fill of code must tell the translator, even on a machine that
        // can only do so through its ordinary stores.
        if (!raw.fillData || (code && !raw.wrote))
        {
            fillChunks(address, value & 0xff, length);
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
        return foldRuns(address, length, integerPart, 0);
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
     * The float form of the same read, for numbers to compute with: one span check,
     * `raw.readF32` per word, nothing allocated.
     *
     * @param {number} address
     * @param {number} count
     * @param {number[]} into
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
     * A stretch of a copy, its bytes in one frame: checked, charged and told as a
     * write is, and moved by the memory itself, which knows what overlaps.
     *
     * @param {number} to @param {number} from @param {number} length
     */
    const move = (to, from, length)=>{
        if (!raw.moveData)
        {
            write(to, view(from, length));
            return;
        }
        from = wholeAddress(from);
        to = wholeAddress(to);
        readableSpan(from, length);
        claim(to, length);
        charge?.(length);
        raw.moveData(to, from, length);
    };

    /**
     * Guest memmove goes a frame at a time and by the normal write path
     * for accounting, watches and translation. Overlaps copy in the safe
     * direction. Even a self-copy must check read and write access.
     *
     * @param {number} to @param {number} from @param {number} length
     * @param {boolean} [checked] Validate both spans before the first write.
     */
    const copy = (to, from, length, checked = false)=>{
        if (length <= 0)
        {
            return;
        }
        if (checked)
        {
            readableSpan(from, length);
            regions.assert(wholeAddress(to), length, 'write');
        }
        // Piece by piece as it goes, no list of them first: a length the guest made up
        // faults at its first piece not there, as memmove does.
        if (to > from && to < from + length)
        {
            // A destination past the source within it would be overwritten before it is read.
            // The far end is there first: past 2^53 a made-up length's last piece counts none.
            readableSpan(from + length - 1, 1);
            for (let end = length; end > 0;)
            {
                const last = end - 1;
                const start = Math.max(0, last - (from + last) % 0x10000);
                // The raw writer splits at destination frames in ascending order.
                // With a live source the lower write can destroy the upper input.
                // Keep the original piece's fault boundary, then write high first.
                const split = last - (to + last) % 0x10000;
                if (split > start)
                {
                    if (!checked)
                    {
                        readableSpan(from + start, end - start);
                        regions.assert(wholeAddress(to + start), end - start, 'write');
                    }
                    move(to + split, from + split, end - split);
                    move(to + start, from + start, split - start);
                }
                else
                {
                    move(to + start, from + start, end - start);
                }
                end = start;
            }
            return;
        }
        for (let done = 0; done < length;)
        {
            const piece = Math.min(length - done, 0x10000 - (from + done) % 0x10000);
            move(to + done, from + done, piece);
            done += piece;
        }
    };

    /**
     * A direct host write counts just like writePhysical or writeData.
     * A worker's write needs only a watch mark outside executable regions.
     * @param {number} address @param {number} length @param {boolean} [direct]
     */
    const adopt = (address, length, direct = false)=>{
        address = wholeAddress(address);
        if (length <= 0)
        {
            return;
        }
        const code = regions.assertWrite(address, length);
        charge?.(length);
        if (raw.wrote && (direct || code))
        {
            raw.wrote(address, length);
        }
        else if (!raw.writeData || code)
        {
            // Engines without a notification path must see a store.
            raw.writePhysical(address, raw.readPhysical(address, length));
        }
        else
        {
            raw.markWritten?.(address, length);
        }
    };

    return {
        adopt,
        readBytes: read,
        foldBytes,
        foldRuns,
        /** @param {number} address @param {number} length */
        contiguous(address, length){
            address = wholeAddress(address);
            readableSpan(address, length);
            return raw.contiguousPhysical?.(address, length) ?? null;
        },
        /**
         * A synchronous writer must finish before the frames can move.
         * Refuse a loan without faulting or disturbing an existing reader.
         * @param {number} address @param {number} length
         */
        writable(address, length){
            address = wholeAddress(address);
            if (!raw.wrote || length <= 0
                || regions.extent(address, 'write', address + length) < address + length
                || holds?.borrowed?.(address, length))
            {
                return null;
            }
            const loan = raw.writablePhysical?.(address, length);
            if (!loan)
            {
                return null;
            }
            return { bytes: loan.bytes,
                /** @param {boolean} written */
                close: written=>{
                    try
                    {
                        if (written)
                        {
                            adopt(address, length, true);
                        }
                    }
                    finally
                    {
                        loan.close();
                    }
                } };
        },
        writeBytes: write,
        /** @type {import('../../../system/port.js').WriteFrom} */
        writeFrom(address, bytes, from, length){
            if (!raw.writePhysicalFrom)
            {
                write(address, bytes.subarray(from, from + length));
                return;
            }
            address = wholeAddress(address);
            claim(address, length);
            charge?.(length);
            raw.writePhysicalFrom(address, bytes, from, length);
        },
        writeInto,
        fillBytes: fill,
        copyBytes: copy,
        /** @param {number} address @param {number} length @param {'read' | 'write'} mode */
        assert: (address, length, mode)=>regions.assert(wholeAddress(address), length, mode),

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
        /**
         * Whether a `window` kept past its call may be used again: false once the memory grew
         * or its frames went out and came back elsewhere, and it is to be taken again.
         *
         * @param {Uint8Array} bytes @param {number} address  where it was taken
         */
        windowStands: (bytes, address)=>(raw.viewStands
            ? raw.viewStands(bytes, wholeAddress(address)) : bytes.length > 0),
        /** Another number once any of the memory lies elsewhere than it did. */
        layoutEpoch: ()=>raw.layoutEpoch?.() ?? 0,

        /** @param {number} address */
        readU8: address=>readInteger(address, 1),
        /** @param {number} address */
        readU16: address=>readInteger(address, 2),
        /** @param {number} address */
        readU32: address=>readInteger(address, 4),

        readU32sInto,
        readF32sInto,
        readInto,

        /** @param {number} address @param {number} value */
        writeU8: (address, value)=>store(address, 1, null, value),
        /** @param {number} address @param {number} value */
        writeU16: (address, value)=>store(address, 2, null, value),
        /** @param {number} address @param {number} value */
        writeU32: (address, value)=>store(address, 4, null, value),

        /**
         * Reads a NUL-terminated byte string, as the guest's own APIs hand them over.
         *
         * @param {number} address
         * @param {number} [limit]  Refuses to scan past this many bytes.
         * @returns {string}
         */
        readCString(address, limit = 4096){
            const end = scan('NUL', 1, address, limit, narrowEnd, -1);
            const length = scannedFrom + end;
            // Decoded where it lies: nothing runs between the scan and the decode.
            return readGuestText(foldRuns, address, length, false, readInto);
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
            if (wanted === NO_BYTES)
            {
                const end = scan('NUL', 1, address, limit, narrowEnd, -1);
                return { index: scannedFrom + end, byte: 0 };
            }
            const found = /** @type {{ index: number, byte: number }} */ (
                scan('NUL', 1, address, limit, findByte, wanted));
            found.index += scannedFrom;
            return found;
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
            return readGuestText(foldRuns, address, units * 2, true);
        },

        scanWideString,
    };
}
