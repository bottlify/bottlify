/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { guestFields, verifyGuestRange, writeRange } from './port.js';

/**
 * A source used synchronously by a guest API. Resource creation can
 * allocate guest storage before consuming it, so carry the address until
 * the destination is ready. Deferred calls must own the bytes they record.
 */
export class GuestSpan {
    /** @param {import('./port.js').Port} guest @param {number} address @param {number} length */
    constructor(guest, address, length){
        this.guest = guest;
        this.address = address;
        this.length = length;
    }

    /** @param {number} [from] @param {number} [end] */
    subarray(from = 0, end = this.length){
        const low = from < 0 ? Math.max(this.length + from, 0) : Math.min(from, this.length);
        const high = end < 0 ? this.length + end : Math.min(end, this.length);
        return new GuestSpan(this.guest, this.address + low, Math.max(0, high - low));
    }
}

/** @typedef {GuestSpan | Uint8Array} ByteSource */

/**
 * A part of a source: `length` bytes from `from`. A call that hands a part of what it holds
 * fills one of these again for each call rather than making a view of the part; a callee
 * reads it before it returns and keeps neither it nor a view of it.
 */
export class ByteWindow {
    /** @param {ByteSource} source @param {number} from @param {number} length */
    constructor(source, from, length){
        this.source = source;
        this.from = from;
        this.length = length;
    }
}

/**
 * One source cut into pieces, each marked: piece `k` is `records`' bytes from `cuts[2k]` to
 * `cuts[2k + 1]`, its mark `marks[k]`. A run of hundreds of pieces is one source and two
 * lists rather than a view a piece, on either side of the wire.
 */
export class BytePieces {
    /**
     * @param {ByteSource} records @param {Uint32Array} cuts @param {Uint8Array} marks
     * @param {number} count
     */
    constructor(records, cuts, marks, count){
        this.records = records;
        this.cuts = cuts;
        this.marks = marks;
        this.count = count;
    }
}

/**
 * Validate the entire input but keep only its address across an allocation.
 * @param {import('./port.js').Port} guest @param {number} address @param {number} length
 */
export function checkedSpan(guest, address, length){
    verifyGuestRange(guest, address, length);
    return new GuestSpan(guest, address, length);
}

/**
 * Borrow a range only for synchronous use. A fragmented range stays
 * addressable by the consumer without an intermediate byte array.
 *
 * @param {import('./port.js').Port} guest
 * @param {number} address @param {number} length @returns {ByteSource}
 */
export const sourceAt = (guest, address, length)=>guest.contiguous(address, length)
    ?? new GuestSpan(guest, address, length);

/** @param {ByteSource} source @returns {import('./port.js').GuestFields} */
export function sourceFields(source){
    return source instanceof GuestSpan
        ? guestFields(source.guest, source.address, source.length)
        : new DataView(source.buffer, source.byteOffset, source.byteLength);
}

/**
 * Copy the requested part into the destination, truncating a short source
 * as a typed array's subarray would.
 *
 * @param {Uint8Array} into @param {number} at @param {ByteSource} source
 * @param {number} [from] @param {number} [length]
 */
export function putBytes(into, at, source, from = 0, length = source.length - from){
    if (source instanceof GuestSpan)
    {
        const size = Math.min(length, source.length - from);
        if (size > 0)
        {
            source.guest.snapshot(source.address + from, size, into, at);
        }
    }
    else if (from === 0 && length >= source.length)
    {
        writeRange(into, at, source);
    }
    else
    {
        const size = Math.min(length, source.length - from);
        // A short part byte by byte: a view of it made to copy it was most of the cost.
        if (size <= SHORT_COPY)
        {
            for (let k = 0; k < size; k++)
            {
                into[at + k] = source[from + k];
            }
        }
        else if (into.buffer === source.buffer && at >= 0 && at + size <= into.length)
        {
            // One memory both lie in (a ring's records into a cache's room): copied within
            // it, where a view of the part was made for each copy.
            if (whole.buffer !== into.buffer)
            {
                whole = new Uint8Array(into.buffer);
            }
            const start = source.byteOffset + from;
            whole.copyWithin(into.byteOffset + at, start, start + size);
            copies.within++;
        }
        else
        {
            writeRange(into, at, source.subarray(from, from + size));
            copies.viewed++;
        }
    }
}

/** The most bytes `putBytes` copies one at a time rather than through a view. */
const SHORT_COPY = 64;

/**
 * The parts `putBytes` copied past `SHORT_COPY`: within the one buffer both lie in, or
 * through a view of the part made for the copy. Views of the run's memory made before and
 * after it grew lie in two buffers; one buffer that grows in place (Cellar's `bytes`) would
 * join them, but a WebGPU queue refuses its views and every upload would be staged (A299).
 */
const copies = { within: 0, viewed: 0 };

/** What `putBytes` copied each way on this thread, so far. */
export const copyFigures = ()=>({ ...copies });

/** The whole of the buffer `putBytes` last copied within, made again for another. */
let whole = /** @type {Uint8Array<ArrayBufferLike>} */ (new Uint8Array(0));

/** Read a single byte within a validated source.
 * @param {ByteSource} source @param {number} at
 */
export function byteOf(source, at){
    if (source instanceof GuestSpan)
    {
        if (at < 0 || at >= source.length)
        {
            throw new RangeError('Outside the guest span');
        }
        return source.guest.u8(source.address + at);
    }
    return source[at];
}

/**
 * Read an integral number of fixed-size pixels, blocks or indices. A complete
 * run is passed in place, the single record crossing a page is carried over.
 * `take` must consume it synchronously without entering the guest.
 *
 * @param {import('./port.js').FoldBytes} fold
 * @param {number} address @param {number} count @param {number} size
 * @param {(bytes: Uint8Array, first: number) => void} take
 * @param {Uint8Array} [scratch] One reusable record for split frames.
 */
export function visitRecords(fold, address, count, size, take, scratch){
    if (scratch && scratch.length !== size)
    {
        throw new RangeError('a split record needs exactly one record of scratch');
    }
    fold(address, count * size, (pending, offset, bytes)=>{
        let at = 0;
        const held = offset % size;
        if (held)
        {
            const carry = /** @type {Uint8Array} */ (pending);
            at = Math.min(size - held, bytes.length);
            writeRange(carry, held, bytes.subarray(0, at));
            if (held + at < size)
            {
                return carry;
            }
            take(carry, (offset - held) / size);
        }
        const end = bytes.length - (bytes.length - at) % size;
        if (end > at)
        {
            const run = at || end !== bytes.length ? bytes.subarray(at, end) : bytes;
            take(run, (offset + at) / size);
        }
        if (end < bytes.length)
        {
            pending ??= new Uint8Array(size);
            writeRange(pending, 0, bytes.subarray(end));
        }
        return pending;
    }, scratch);
}
