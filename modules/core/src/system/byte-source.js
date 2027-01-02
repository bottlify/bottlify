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
        /** What tells another thread where it lies, for a run of a ring that one reads too.
         * @type {{ lies: () => number, recorded: (write: (at: number, marks: number, from: number,
         *     to: number) => void, by: any) => void } | null} */
        this.hand = null;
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

    /** As the source's, for a run of a ring that another thread reads too. */
    get hand(){
        return this.records instanceof GuestSpan ? this.records.hand : null;
    }

    get length(){
        return this.records.byteLength;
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
        else if (size <= WORD_COPY && copyByWords(into, at, source, from, size))
        {
            copies.worded++;
        }
        else
        {
            writeRange(into, at, source.subarray(from, from + size));
            copies.viewed++;
            copies.long += size > WORD_COPY ? 1 : 0;
            copies.longKb += size > WORD_COPY ? size >>> 10 : 0;
        }
    }
}

/** The most bytes `putBytes` copies one at a time rather than through a view. */
const SHORT_COPY = 64;
/** And the most it copies by words into another memory: a few microseconds more than through two
 * views, which are what such a copy leaves for the collector. */
const WORD_COPY = 32768;

/** The least a buffer is to be a memory's, which lives for the run, and what a less has. */
const MEMORY = 1 << 20;
const NO_WORDS = new Int32Array(0);
/** Each buffer's words, made once for it. @type {WeakMap<ArrayBufferLike, Int32Array>} */
const wordsSeen = new WeakMap();
/** @param {ArrayBufferLike} buffer */
const wordsIn = buffer=>{
    const seen = wordsSeen.get(buffer);
    if (seen !== undefined)
    {
        return seen;
    }
    // cold: once a buffer, and a memory has another only as it grows
    const { byteLength } = buffer;
    const words = byteLength < MEMORY ? NO_WORDS
        : new Int32Array(buffer, 0, Math.floor(byteLength / 4));
    wordsSeen.set(buffer, words);
    return words;
};

/**
 * Whole words from one memory to another with no view made. False, nothing copied, where a place is
 * not a word's or a buffer is small: one's own bytes are as often made for the copy, and a view of
 * it is made then once for one use.
 *
 * @param {Uint8Array} into @param {number} at @param {Uint8Array} source
 * @param {number} from @param {number} size
 */
function copyByWords(into, at, source, from, size){
    if (((into.byteOffset | at | source.byteOffset | from | size) & 3) !== 0
        || at + size > into.byteLength)
    {
        return false;
    }
    const to = wordsIn(into.buffer);
    const words = wordsIn(source.buffer);
    if (to === NO_WORDS || words === NO_WORDS)
    {
        return false;
    }
    // By words throughout: a byte's place past 2^30 is a number made on the heap.
    const first = (into.byteOffset >>> 2) + (at >>> 2);
    const start = (source.byteOffset >>> 2) + (from >>> 2);
    const count = size >>> 2;
    for (let k = 0; k < count; k++)
    {
        to[first + k] = words[start + k];
    }
    return true;
}

/**
 * The parts `putBytes` copied past `SHORT_COPY`: within the run's memory both lie in, by words into
 * another memory, or through a view of the part made for the copy (own bytes, another memory): how
 * many of those were too long for words, and the KB of them.
 */
const copies = { within: 0, worded: 0, viewed: 0, long: 0, longKb: 0 };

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
