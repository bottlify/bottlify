/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { D3DFILL, D3DFMT_INDEX, D3DPT, D3DRS, D3DRTYPE, D3DSHADE } from './constants.js';
import { inGuestAlone } from '../internal/held-by.js';
import { widenGuestBounds } from '../internal/index-bounds.js';
import { ringTally } from '../seam/ring-tally.js';

/** D3DUSAGE_DYNAMIC: a buffer the program may write while the GPU reads it. */
const DYNAMIC = 0x200;

/**
 * Tells `drawsFrom` which bytes a draw reads of each buffer the program may be
 * writing: a dynamic one's memory stays the buffer's after its unlock, as a driver
 * keeps it, and any other's is written between a lock and its unlock, where a
 * program may draw too. A device that draws elsewhere has to send those bytes
 * with the draw; what an unlock sent before it is there.
 *
 * The vertices are the draw's own (`first`, `count`); a stream read once per
 * instance is read whole from its offset, since its stride does not say how
 * far an instance count reaches.
 *
 * @param {(buffer: any, from: number, to: number) => void} drawsFrom
 * @param {readonly ({ buffer: any, offset?: number, stride: number, whole?: boolean }
 *     | undefined)[]} streams
 * @param {number} first  the first vertex read @param {number} count  how many
 * An indexed draw reads only the vertices its indices name, and a program
 * that appends batches to one buffer often declares the rest of the buffer
 * as the draw's range: with `guest` the indices are read and the range is
 * the lowest to the highest they name, when reading them costs less than
 * comparing the declared range would.
 *
 * @param {any} [indices]  the index buffer of an indexed draw
 * @param {number} [startIndex] @param {number} [indexCount]
 * @param {IndexedRead} [indexed]  a device's own, filled again for each draw
 */
export function reportDynamicReads(drawsFrom, streams, first, count, indices, startIndex = 0,
    indexCount = 0, indexed = undefined)
{
    LAST.drew = true;
    LAST.named = false;
    let fed = false;
    if (indexed && indices && namedRange(streams, count, indices, startIndex, indexCount,
        indexed))
    {
        first = NAMED.first;
        count = NAMED.count;
        LAST.named = true;
        LAST.start = startIndex;
        LAST.count = indexCount;
        LAST.low = first - indexed.base;
        LAST.high = LAST.low + count - 1;
    }
    for (let k = 0; k < streams.length; k++)
    {
        const stream = streams[k];
        const buffer = stream?.buffer;
        if (!stream || !buffer || !mayBeWritten(buffer) || !(stream.stride > 0))
        {
            continue;
        }
        const offset = stream.offset ?? 0;
        const from = stream.whole ? offset : offset + first * stream.stride;
        const to = stream.whole ? buffer.length : from + count * stream.stride;
        fed = reportClamped(drawsFrom, buffer, from, to) || fed;
    }
    if (indices && mayBeWritten(indices))
    {
        const size = indices.format === D3DFMT_INDEX.INDEX32 ? 4 : 2;
        fed = reportClamped(drawsFrom, indices, startIndex * size,
            (startIndex + indexCount) * size) || fed;
    }
    if (ringTally.on)
    {
        const locked = ringTally.wasLocked(indices);
        fed = streams.reduce((any, stream)=>ringTally.wasLocked(stream?.buffer) || any, locked)
            || fed;
        ringTally.drew(whatIsWritten(streams, indices), fed);
    }
}

/**
 * Which of a draw's buffers the program may be writing, in words for a count of draws: one of
 * none needs the engine's device for no byte of them.
 *
 * @param {readonly ({ buffer: any } | undefined)[]} streams @param {any} indices
 */
const whatIsWritten = (streams, indices)=>{
    const vertices = streams.some(stream=>stream?.buffer && mayBeWritten(stream.buffer));
    const order = !!indices && mayBeWritten(indices);
    return vertices ? order ? 'vertices and indices' : 'vertices' : order ? 'indices' : 'none';
};

/** Of the last draw that drew: whether it is not looked at yet, and where its indices were read,
 * which they were and the lowest and the highest vertex they name. */
const LAST = { drew: false, named: false, start: 0, count: 0, low: 0, high: 0 };
/** Goes on where what is known of any buffer or declaration may not be so: one was made, which may
 * have another's address, or one the program writes only under a lock was locked. */
export const TURNED = { times: 0 };

/**
 * A storage the program writes, looked at whole for the run being made: the places of the sets of
 * its bytes written and not sent, and of those the played side's copy has not (0: none), in
 * `buffer`; its length, where in a page it begins, and the number what is told of it is told by.
 *
 * @typedef {{ buffer: ArrayBufferLike, unsent: number, stale: number, length: number,
 *     offset: number, number: number }} Store
 */
/**
 * @typedef {{ afresh: () => void, reads: (index: number) => void,
 *     stream: (index: number, store: Store | null) => void,
 *     indices: (store: Store | null, size: number, strips: boolean) => void,
 *     named: (first: number, count: number, low: number, high: number, lasts: boolean) => void
 *     }} Known
 *     what a draw lets the next be known by: `afresh`, the streams it read are told next;
 *     `null`, nobody writes the buffer without a lock, and none of it waits; `named`, what so many
 *     of the indices name, past the run where it `lasts`
 */

/** Whether the last draw drew, and by states with which the processor reads nothing of a draw: the
 * next is looked at then. Asked once of each. @param {Map<number, number>} states */
const leavesFit = states=>{
    const { drew } = LAST;
    LAST.drew = false;
    return drew && (states.get(D3DRS.FILLMODE) ?? D3DFILL.SOLID) === D3DFILL.SOLID
        && states.get(D3DRS.SHADEMODE) !== D3DSHADE.FLAT;
};

/**
 * What the last draw lets the next ones be known by, told to `of`: each stream it read and the
 * indices. False where the next is to be made whatever it reads: this one drew nothing, so its
 * target is as it was, or a state has the processor read what a draw does.
 *
 * @param {((buffer: any) => Store | null) | undefined} storeOf
 * @param {readonly ({ index?: number, buffer: any, offset?: number, stride: number,
 *     whole?: boolean } | undefined)[]} streams
 * @param {any} indices @param {Map<number, number>} states @param {Known} of
 */
export function tellKnown(storeOf, streams, indices, states, of){
    if (!leavesFit(states))
    {
        return false;
    }
    for (let k = 0; k < streams.length; k++)
    {
        const stream = streams[k];
        if (!stream?.buffer)
        {
            continue;
        }
        if (stream.whole)
        {
            // Of an instance's data how far a draw reads is not known.
            return false;
        }
        const index = stream.index ?? 0;
        const written = mayBeWritten(stream.buffer);
        const store = written ? storeOf?.(stream.buffer) ?? null : null;
        (!written || store !== null) && of.stream(index, store);
    }
    if (indices)
    {
        const written = mayBeWritten(indices);
        const store = written ? storeOf?.(indices) ?? null : null;
        (!written || store !== null) && of.indices(store, indexBytes(indices),
            !inGuestAlone(indices));
        LAST.named && (!written || store !== null)
            && of.named(LAST.start, LAST.count, LAST.low, LAST.high, !written);
    }
    return true;
}

/**
 * What a buffer just moved onto another storage is known by, before any draw of it: nothing where
 * that is looked at draw by draw.
 *
 * @param {((buffer: any) => Store | null) | undefined} storeOf @param {any} buffer
 * @param {(store: Store, kind: number) => void} known  `kind`, of indices what one's size is and
 *     whether strips are drawn by them as they are
 */
export const tellMoved = (storeOf, buffer, known)=>{
    const store = mayBeWritten(buffer) ? storeOf?.(buffer) ?? null : null;
    store !== null && known(store, buffer.type === D3DRTYPE.INDEXBUFFER
        ? indexKind(indexBytes(buffer), !inGuestAlone(buffer)) : 0);
};
/** @param {number} size @param {boolean} strips */
export const indexKind = (size, strips)=>size << 1 | (strips ? 1 : 0);

/** Whether the program may write a buffer now: a dynamic one, or one it holds locked. @param {any} buffer */
const mayBeWritten = buffer=>(buffer.usage & DYNAMIC) !== 0 || buffer.locks?.count > 0;

/** Whether some of it was written since it was last told, as far as is known.
 * @param {(buffer: any, from: number, to: number) => boolean | void} drawsFrom
 * @param {any} buffer @param {number} from @param {number} to */
const reportClamped = (drawsFrom, buffer, from, to)=>{
    const start = Math.max(0, from);
    const end = Math.min(buffer.length, to);
    return end > start && drawsFrom(buffer, start, end) !== false;
};

/**
 * Tells `reads` what the processor reads of buffers whose bytes are guest memory's alone
 * (`inGuestAlone`), to make a draw: the indices of one rewritten, and the vertices of points.
 * @param {((address: number, length: number) => void) | undefined} reads
 * @param {import('../../../system/port.js').Port | undefined} guest @param {number} type  D3DPT
 * @param {Map<number, number>} states  the device's render states
 * @param {{ buffer: any, offset?: number, stride: number }} stream  the first
 * @param {number} first  the first vertex named @param {number} count  how many may be
 * @param {any} indices @param {number} startIndex @param {number} indexCount
 */
export function reportProcessorReads(reads, guest, states, type, stream, first, count, indices,
    startIndex, indexCount)
{
    if (!reads)
    {
        return;
    }
    const triangles = type === D3DPT.TRIANGLELIST || type === D3DPT.TRIANGLESTRIP
        || type === D3DPT.TRIANGLEFAN;
    const fill = triangles ? states.get(D3DRS.FILLMODE) ?? D3DFILL.SOLID : D3DFILL.SOLID;
    const points = type === D3DPT.POINTLIST || fill === D3DFILL.POINT;
    if (!points && fill !== D3DFILL.WIREFRAME && type !== D3DPT.TRIANGLEFAN
        && !(type === D3DPT.TRIANGLESTRIP && states.get(D3DRS.SHADEMODE) === D3DSHADE.FLAT))
    {
        if (inGuestAlone(indices)
            && (type === D3DPT.TRIANGLESTRIP || type === D3DPT.LINESTRIP))
        {
            reportStrip(reads, guest, indices, startIndex, indexCount);
        }
        return;
    }
    if (inGuestAlone(indices))
    {
        const size = indexBytes(indices);
        reportRange(reads, indices, startIndex * size, (startIndex + indexCount) * size);
    }
    // A dynamic one's too: with no room for its copy it is read there (`madeBuffer`).
    if (points && stream.buffer)
    {
        const from = (stream.offset ?? 0) + first * stream.stride;
        reportRange(reads, stream.buffer, from, from + count * stream.stride);
    }
}

/**
 * @param {(address: number, length: number) => void} reads @param {any} buffer
 * @param {number} from @param {number} to
 */
const reportRange = (reads, buffer, from, to)=>{
    const start = Math.max(0, from);
    const end = Math.min(buffer.length, to);
    if (end > start && typeof buffer.base === 'number')
    {
        reads(buffer.base + start, end - start);
    }
};

/** @param {{ format?: number }} indices */
const indexBytes = indices=>(indices.format === D3DFMT_INDEX.INDEX32 ? 4 : 2);

/**
 * A strip the GPU draws as it is, unless WebGPU's restart value is among its indices: then it is
 * rewritten from guest memory where it is played, and is read as any rewritten draw is. The value
 * is looked for once among what the strips drawn since the last writing lock span.
 *
 * @param {(address: number, length: number) => void} reads
 * @param {import('../../../system/port.js').Port | undefined} guest
 * @param {any} indices @param {number} startIndex @param {number} indexCount
 */
const reportStrip = (reads, guest, indices, startIndex, indexCount)=>{
    const size = indexBytes(indices);
    const from = startIndex * size;
    const to = Math.min(from + indexCount * size, indices.length);
    // Under a lock its bytes may change with no lock to come.
    if (indices.locks.count > 0 || !guest || spansRestart(guest, indices, from, to))
    {
        reportRange(reads, indices, from, to);
    }
};

/**
 * Whether the restart value is among the indices the strips drawn from a buffer span, with
 * `[from, to)` now of them: a strip beside one that names it is taken for one too.
 *
 * @param {import('../../../system/port.js').Port} guest
 * @param {any} buffer @param {number} from @param {number} to
 */
const spansRestart = (guest, buffer, from, to)=>{
    const { strips } = buffer;
    if (strips.to === 0)
    {
        strips.from = from;
        strips.to = from;
    }
    if (from < strips.from)
    {
        strips.restarts ||= namesRestart(guest, buffer, from, strips.from);
        strips.from = from;
    }
    if (to > strips.to)
    {
        strips.restarts ||= namesRestart(guest, buffer, strips.to, to);
        strips.to = to;
    }
    return strips.restarts;
};

/** What the strips drawn from an index buffer span, and whether the restart value is there. */
export const noStrips = ()=>({ from: 0, to: 0, restarts: false });

/**
 * A lock that lets the program write what the strips drawn span: it is looked through again.
 *
 * @param {any} buffer @param {number} offset @param {number} size  of the lock, 0 to the end
 */
export function forgetStrips(buffer, offset, size){
    const { strips } = buffer;
    ringTally.on && ringTally.locked(buffer);
    TURNED.times += (buffer.usage & DYNAMIC) === 0 ? 1 : 0;
    if (offset < strips.to && (size === 0 || offset + size > strips.from))
    {
        strips.from = 0;
        strips.to = 0;
        strips.restarts = false;
    }
}

/**
 * @param {import('../../../system/port.js').Port} guest
 * @param {any} buffer @param {number} from @param {number} to
 */
const namesRestart = (guest, buffer, from, to)=>{
    const bytes = indexBytes(buffer);
    return guest.foldRuns(buffer.base + from, Math.floor((to - from) / bytes) * bytes,
        bytes === 2 ? restartIn16 : restartIn32, false);
};

/**
 * @param {boolean} found @param {number} at @param {Uint8Array} bytes  the piece, or what it
 *     lies in from `from`
 * @param {number} [from] @param {number} [length]
 */
const restartIn16 = (found, at, bytes, from = 0, length = bytes.length)=>{
    for (let k = from; !found && k < from + length; k += 2)
    {
        found = bytes[k] === 0xff && bytes[k + 1] === 0xff;
    }
    return found;
};

/** The same of 32-bit indices. @type {typeof restartIn16} */
const restartIn32 = (found, at, bytes, from = 0, length = bytes.length)=>{
    for (let k = from; !found && k < from + length; k += 4)
    {
        found = bytes[k] === 0xff && bytes[k + 1] === 0xff && bytes[k + 2] === 0xff
            && bytes[k + 3] === 0xff;
    }
    return found;
};

/** Index bytes read for each byte of vertices the scan would spare comparing, at most. */
const SCAN_RATIO = 4;

/**
 * What a device hands `reportDynamicReads` of an indexed draw, one object it fills again
 * for each draw: guest memory as a view, the draw's base vertex index, and the vertex
 * ranges of its index buffers named when last read (`createIndexRanges`).
 *
 * @typedef {{ guest: import('../../../system/port.js').Port, base: number,
 *     ranges?: IndexRanges | null }} IndexedRead
 */

/** What `namedRange` reads the indices into, one for every draw. */
const READ = { min: -1, max: 0 };
/** What `namedRange` found, read before the next draw asks again. */
const NAMED = { first: 0, count: 0 };

/**
 * Whether the vertices an indexed draw's indices name were found, into `NAMED`; not
 * when scanning them would cost as much as comparing the declared range.
 *
 * @param {readonly ({ buffer: any, stride: number, whole?: boolean } | undefined)[]} streams
 * @param {number} count @param {any} indices @param {number} startIndex @param {number} indexCount
 * @param {IndexedRead} indexed
 * @returns {boolean}
 */
function namedRange(streams, count, indices, startIndex, indexCount, indexed){
    const size = indices.format === D3DFMT_INDEX.INDEX32 ? 4 : 2;
    let declared = 0;
    for (let k = 0; k < streams.length; k++)
    {
        const stream = streams[k];
        if (stream?.buffer && (stream.buffer.usage & DYNAMIC) !== 0 && !stream.whole)
        {
            declared += count * stream.stride;
        }
    }
    const bytes = indexCount * size;
    const at = (indices.base ?? 0) + startIndex * size;
    if (declared < bytes * SCAN_RATIO || indexCount === 0 || typeof indices.base !== 'number'
        || startIndex * size + bytes > indices.length)
    {
        return false;
    }
    const ranges = indexed.ranges ?? null;
    if (ranges?.named(at, indexCount, size, (indices.usage & DYNAMIC) !== 0))
    {
        NAMED.first = indexed.base + ranges.low;
        NAMED.count = ranges.high - ranges.low + 1;
        return true;
    }
    READ.min = -1;
    READ.max = 0;
    widenGuestBounds(indexed.guest, at, size, indexCount, READ);
    if (READ.min < 0)
    {
        return false;
    }
    ranges?.keep(READ.min, READ.max, count);
    NAMED.first = indexed.base + READ.min;
    NAMED.count = READ.max - READ.min + 1;
    return true;
}

/** The ranges kept, a power of two: a frame of a game names one or two thousand. */
const RANGES_KEPT = 4096;

/**
 * The lowest and highest index a range of an index buffer names, as last read, kept while no
 * page of it is written (`lastWrite`): a buffer's indices are mostly the same frame after frame,
 * or pass after pass where the program writes them anew each frame, and a skinned model's
 * surfaces were read thousands of times a frame. Each range keeps the write it was read after,
 * so a write forgets only the ranges it touched. One table for every buffer, by address: a
 * range has two places, and takes the first where both are taken.
 *
 * @typedef {Object} IndexRanges
 * @property {(at: number, count: number, size: number, dynamic: boolean) => boolean} named
 *     whether `count` indices of `size` bytes at `at` are as they were when last read: what they
 *     name is then in `low` and `high`, and else a read of them goes to `keep`
 * @property {(low: number, high: number, declared?: number) => void} keep  what a read after
 *     `named` found, and how many vertices the program declared for it
 * @property {number} low @property {number} high
 */

/**
 * The draws that asked for a range and those answered from the table, the dynamic buffers' among
 * them, and the indices (not bytes) `read` for the rest. Of the rest, `again` were in the table,
 * a page of theirs written since, and `same` of those named what they did before; the others
 * were not in it, and `pushedOut` took the place of another range. `declared` and `named` are
 * the vertices the program declared for the draws read, and those their indices named.
 *
 * @typedef {{ asked: number, kept: number, dynamic: number, dynamicKept: number, read: number,
 *     again: number, same: number, pushedOut: number, declared: number, named: number }} IndexReads
 */

/** @returns {IndexReads} */
export const noIndexReads = ()=>({ asked: 0, kept: 0, dynamic: 0, dynamicKept: 0, read: 0,
    again: 0, same: 0, pushedOut: 0, declared: 0, named: 0 });

/**
 * @param {((address: number, length: number) => number | null) | undefined} lastWrite  a number
 *     that is another after any write to the pages of a range (the engine's `watchWrites`);
 *     null, or none, keeps nothing
 * @param {IndexReads} [reads]  counted into
 * @returns {IndexRanges | null}
 */
export const createIndexRanges = (lastWrite, reads = noIndexReads())=>(
    typeof lastWrite === 'function' ? new KeptIndexRanges(lastWrite, reads) : null);

/** @implements {IndexRanges} */
class KeptIndexRanges {
    #lastWrite;
    #reads;
    #at = new Float64Array(RANGES_KEPT);
    #writes = new Float64Array(RANGES_KEPT);
    /** The count, twice, and one for 32-bit indices. */
    #counts = new Float64Array(RANGES_KEPT);
    #lows = new Uint32Array(RANGES_KEPT);
    #highs = new Uint32Array(RANGES_KEPT);
    /** The place `named` missed at and the count to keep there, for `keep`; -1 for none. */
    #missed = -1;
    #counted = 0;
    /** Whether the range it missed is there, written since. */
    #again = false;
    low = 0;
    high = 0;

    /**
     * @param {(address: number, length: number) => number | null} lastWrite
     * @param {IndexReads} reads
     */
    constructor(lastWrite, reads){
        this.#lastWrite = lastWrite;
        this.#reads = reads;
    }

    /** @param {number} place @param {number} at @param {number} counted */
    #holds(place, at, counted){
        return this.#at[place] === at && this.#counts[place] === counted;
    }

    /** @type {IndexRanges['named']} */
    named(at, count, size, dynamic){
        const reads = this.#reads;
        reads.asked++;
        reads.dynamic += dynamic ? 1 : 0;
        // Before the read a miss brings: a write in between is found at the next draw.
        const written = this.#lastWrite(at, count * size);
        const counted = count * 2 + (size === 4 ? 1 : 0);
        let place = Math.imul(at / size, 0x9e3779b1) >>> 20;
        if (!this.#holds(place, at, counted)
            && (this.#holds(place ^ 1, at, counted)
                || (this.#counts[place] !== 0 && this.#counts[place ^ 1] === 0)))
        {
            place ^= 1;
        }
        this.#missed = -1;
        if (written !== null && this.#writes[place] === written
            && this.#holds(place, at, counted))
        {
            reads.kept++;
            reads.dynamicKept += dynamic ? 1 : 0;
            this.low = this.#lows[place];
            this.high = this.#highs[place];
            return true;
        }
        reads.read += count;
        if (written !== null)
        {
            // No range is here until it is read: its indices may not be.
            this.#again = this.#holds(place, at, counted);
            reads.again += this.#again ? 1 : 0;
            reads.pushedOut += !this.#again && this.#counts[place] !== 0 ? 1 : 0;
            this.#counts[place] = 0;
            this.#at[place] = at;
            this.#writes[place] = written;
            this.#missed = place;
            this.#counted = counted;
        }
        return false;
    }

    /** @type {IndexRanges['keep']} */
    keep(low, high, declared = 0){
        const place = this.#missed;
        this.#reads.declared += declared;
        this.#reads.named += high - low + 1;
        if (place >= 0)
        {
            if (this.#again && this.#lows[place] === low && this.#highs[place] === high)
            {
                this.#reads.same++;
            }
            this.#counts[place] = this.#counted;
            this.#lows[place] = low;
            this.#highs[place] = high;
            this.#missed = -1;
        }
    }
}
