/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { copyWithinRun } from '@bottlify/cellar';
import { guestFields, verifyGuestRange, writeRange } from './port.js';

/**
 * A source used synchronously by a guest API. Resource creation can
 * allocate guest storage before consuming it, so carry the address until
 * the destination is ready. Deferred calls must own the bytes they record.
 */
export class GuestSpan {
    /**
     * @param {import('./port.js').Port} guest @param {number} address @param {number} length
     * @param {Uint8Array | null} [within]  a view its bytes lie in for as long as it is read,
     *     which is then read by place: an address past 2^30 is a number made at each use
     * @param {number} [place]  where in it they begin
     */
    constructor(guest, address, length, within = null, place = 0){
        this.guest = guest;
        this.address = address;
        this.length = length;
        this.within = within;
        this.place = place;
    }

    /**
     * What a source's end is asked by, this or a view: V8 13.6 can take the `length` of a view
     * of the whole memory for a negative number from 2 GiB on (`tools/lib/view-lengths.mjs`).
     */
    get byteLength(){
        return this.length;
    }

    /** @param {number} [from] @param {number} [end] */
    subarray(from = 0, end = this.length){
        const low = from < 0 ? Math.max(this.length + from, 0) : Math.min(from, this.length);
        const high = end < 0 ? this.length + end : Math.min(end, this.length);
        return new GuestSpan(this.guest, this.address + low, Math.max(0, high - low),
            this.within, this.place + low);
    }
}

/** @typedef {GuestSpan | Uint8Array} ByteSource */
/** What a call hands on as bytes: whole, or a part. @typedef {ByteSource | ByteWindow} ByteData */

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

/** A view of a part, for one who keeps it or reads it whole. @param {ByteData} data */
export const viewOf = data=>(data instanceof ByteWindow
    ? data.source.subarray(data.from, data.from + data.length) : data);

/**
 * One source cut into pieces, each marked: piece `k` is `records`' bytes from
 * `base + cuts[cutsAt + 2k]` to `base + cuts[cutsAt + 2k + 1]`, its mark `marks[marksAt + k]`.
 * A run of hundreds of pieces is one source and two lists rather than a view a piece; the
 * played side reads all three where they lie in the batch's own views, made once a batch.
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
        this.base = 0;
        this.cutsAt = 0;
        this.marksAt = 0;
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
export function putBytes(into, at, source, from = 0, length = source.byteLength - from){
    if (source instanceof GuestSpan && source.within !== null)
    {
        // By its place: the part of the view it lies in.
        length = Math.max(0, Math.min(length, source.byteLength - from));
        from += source.place;
        source = source.within;
    }
    if (source instanceof GuestSpan)
    {
        const size = Math.min(length, source.byteLength - from);
        if (size > 0)
        {
            source.guest.snapshot(source.address + from, size, into, at);
        }
    }
    else if (from === 0 && length >= source.byteLength)
    {
        writeRange(into, at, source);
    }
    else
    {
        const size = Math.min(length, source.byteLength - from);
        // A short part byte by byte: a view of it made to copy it was most of the cost.
        if (size <= SHORT_COPY)
        {
            for (let k = 0; k < size; k++)
            {
                into[at + k] = source[from + k];
            }
        }
        else if (copyWithinRun(into, at, source, from, size))
        {
            // The run's memory both lie in (a ring's records into a cache's room), whichever
            // of its buffers each view was made over.
            copies.within++;
        }
        else if (into.buffer instanceof ArrayBuffer && typeof SharedArrayBuffer === 'function'
            && source.buffer instanceof SharedArrayBuffer && from >= 0 && at >= 0
            && at + size <= into.byteLength && Number.isInteger(from) && Number.isInteger(at)
            && Number.isInteger(size))
        {
            // The graphics mirror has its own memory. These buffers cannot overlap.
            copySharedPart(into, at, source, from, size);
            copies.direct++;
        }
        else
        {
            writeRange(into, at, source.subarray(from, from + size));
            copies.viewed++;
        }
    }
}

/** One word view per backing buffer, including a new one after a memory grow.
 * @type {WeakMap<ArrayBufferLike, Uint32Array>} */
const words = new WeakMap();

/** @param {ArrayBufferLike} buffer */
function wordsOf(buffer){
    let view = words.get(buffer);
    const length = Math.floor(buffer.byteLength / 4);
    if (!view || view.length !== length)
    {
        view = new Uint32Array(buffer, 0, length);
        words.set(buffer, view);
    }
    return view;
}

/**
 * Copy between disjoint buffers. Both views use native byte order, including for
 * float bit patterns. Keep offsets above 4 GiB intact in a memory64 run.
 * @param {Uint8Array} into @param {number} at @param {Uint8Array} source
 * @param {number} from @param {number} size
 */
function copySharedPart(into, at, source, from, size){
    const to = into.byteOffset + at;
    const start = source.byteOffset + from;
    let done = 0;
    if (((to | start) & 3) === 0)
    {
        const input = wordsOf(source.buffer);
        const output = wordsOf(into.buffer);
        let x = to / 4;
        let y = start / 4;
        for (; done + 32 <= size; done += 32, x += 8, y += 8)
        {
            output[x] = input[y];
            output[x + 1] = input[y + 1];
            output[x + 2] = input[y + 2];
            output[x + 3] = input[y + 3];
            output[x + 4] = input[y + 4];
            output[x + 5] = input[y + 5];
            output[x + 6] = input[y + 6];
            output[x + 7] = input[y + 7];
        }
    }
    for (; done < size; done++)
    {
        into[at + done] = source[from + done];
    }
}

/** The most bytes copied directly before checking whether the buffers share a run. */
const SHORT_COPY = 64;

/**
 * The parts `putBytes` copied past `SHORT_COPY`: within the run's memory both lie in, or
 * directly into private storage, or through a new view of the part.
 */
const copies = { within: 0, direct: 0, viewed: 0 };

/** What `putBytes` copied each way on this thread, so far. */
export const copyFigures = ()=>({ ...copies });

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
    visitRecordRanges(fold, address, count, size, (bytes, from, length, first)=>
        take(from === 0 && length === bytes.length ? bytes : bytes.subarray(from, from + length),
            first), scratch);
}

/**
 * `visitRecords` with each run handed as a place in the bytes it lies in, `length` bytes
 * from `from`: a caller that hands it on by offsets (a queue's write) makes no view a run.
 *
 * @param {import('./port.js').FoldRuns} fold  `foldBytes` where the runs come as views
 * @param {number} address @param {number} count @param {number} size
 * @param {(bytes: Uint8Array, from: number, length: number, first: number) => void} take
 * @param {Uint8Array} [scratch] One reusable record for split frames.
 */
export function visitRecordRanges(fold, address, count, size, take, scratch){
    if (scratch && scratch.length !== size)
    {
        throw new RangeError('a split record needs exactly one record of scratch');
    }
    // The visit's size and taker where the one fold callback reads them, put back after: a
    // closure made at each visit was a draw's garbage.
    const outerSize = visitSize;
    const outerTake = visitTake;
    visitSize = size;
    visitTake = take;
    try
    {
        fold(address, count * size, visitPart, scratch);
    }
    finally
    {
        visitSize = outerSize;
        visitTake = outerTake;
    }
}

let visitSize = 0;
/** @type {(bytes: Uint8Array, from: number, length: number, first: number) => void} */
let visitTake = ()=>{};

/**
 * One piece of a `visitRecordRanges` fold: whole records taken where they lie, one split
 * across the piece's end carried to the next.
 *
 * @param {Uint8Array | undefined} pending @param {number} offset @param {Uint8Array} bytes
 * @param {number} [from] @param {number} [length]
 * @returns {Uint8Array | undefined}
 */
const visitPart = (pending, offset, bytes, from = 0, length = bytes.length)=>{
    const size = visitSize;
    const take = visitTake;
    let at = 0;
    const held = offset % size;
    if (held)
    {
        const carry = /** @type {Uint8Array} */ (pending);
        at = Math.min(size - held, length);
        // A record's few bytes, copied one by one: no view of them made.
        for (let k = 0; k < at; k++)
        {
            carry[held + k] = bytes[from + k];
        }
        if (held + at < size)
        {
            return carry;
        }
        take(carry, 0, size, (offset - held) / size);
    }
    const end = length - (length - at) % size;
    if (end > at)
    {
        take(bytes, from + at, end - at, (offset + at) / size);
    }
    if (end < length)
    {
        pending ??= new Uint8Array(size);
        for (let k = end; k < length; k++)
        {
            pending[k - end] = bytes[from + k];
        }
    }
    return pending;
};
