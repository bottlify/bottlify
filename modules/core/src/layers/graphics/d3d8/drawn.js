/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { D3DFILL, D3DFMT_INDEX, D3DPT, D3DRS, D3DSHADE } from './constants.js';
import { D3DPOOL } from '../d3d9/constants.js';
import { wroteSince } from '../opengl/kept-ranges.js';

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
    if (indexed && indices && namedRange(streams, count, indices, startIndex, indexCount,
        indexed))
    {
        first = NAMED.first;
        count = NAMED.count;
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
        reportClamped(drawsFrom, buffer, from, to);
    }
    if (indices && mayBeWritten(indices))
    {
        const size = indices.format === D3DFMT_INDEX.INDEX32 ? 4 : 2;
        reportClamped(drawsFrom, indices, startIndex * size, (startIndex + indexCount) * size);
    }
}

/** Whether the program may write a buffer now: a dynamic one, or one it holds locked. @param {any} buffer */
const mayBeWritten = buffer=>(buffer.usage & DYNAMIC) !== 0 || buffer.locks?.count > 0;

/** @param {(buffer: any, from: number, to: number) => void} drawsFrom @param {any} buffer @param {number} from @param {number} to */
const reportClamped = (drawsFrom, buffer, from, to)=>{
    const start = Math.max(0, from);
    const end = Math.min(buffer.length, to);
    if (end > start)
    {
        drawsFrom(buffer, start, end);
    }
};

/**
 * Tells `reads` what the processor reads of managed buffers, whose bytes are guest memory's
 * alone (A302), to make a draw: the indices of one rewritten, and the vertices of points.
 *
 * @param {((address: number, length: number) => void) | undefined} reads
 * @param {Map<number, number>} states  the device's render states @param {number} type  D3DPT
 * @param {{ buffer: any, offset?: number, stride: number }} stream  the first
 * @param {number} first  the first vertex named @param {number} count  how many may be
 * @param {any} indices @param {number} startIndex @param {number} indexCount
 */
export function reportProcessorReads(reads, states, type, stream, first, count, indices,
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
        if (indices.pool === D3DPOOL.MANAGED
            && (type === D3DPT.TRIANGLESTRIP || type === D3DPT.LINESTRIP))
        {
            noteStrip(reads, indices, startIndex, indexCount);
        }
        return;
    }
    if (indices.pool === D3DPOOL.MANAGED)
    {
        const size = indexBytes(indices);
        reportRange(reads, indices, startIndex * size, (startIndex + indexCount) * size);
    }
    if (points && stream.buffer?.pool === D3DPOOL.MANAGED)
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
 * A strip the GPU draws as it is, unless WebGPU's restart value is among its indices: whether
 * one is, is looked for when the program next locks the buffer (`namesRestart`), or never.
 *
 * @param {(address: number, length: number) => void} reads
 * @param {any} indices @param {number} startIndex @param {number} indexCount
 */
const noteStrip = (reads, indices, startIndex, indexCount)=>{
    const size = indexBytes(indices);
    const from = startIndex * size;
    const to = from + indexCount * size;
    if (indices.locks.count > 0)
    {
        // Its bytes may change with no lock to come.
        reportRange(reads, indices, from, to);
        return;
    }
    const { strips } = indices;
    strips.from = strips.to > strips.from ? Math.min(strips.from, from) : from;
    strips.to = Math.max(strips.to, Math.min(to, indices.length));
};

/**
 * Whether WebGPU's restart value is among the indices of the strips drawn from a buffer since
 * it was last looked for, asked where a lock lets the program write any of them: a strip that
 * names it is rewritten whole from guest memory where it is played, so the program may write
 * there only after that.
 *
 * @param {import('../../../system/port.js').Port | undefined} guest  none where no strip is
 *     noted: a device that draws elsewhere has one
 * @param {any} buffer @param {number} offset @param {number} size  of the lock, 0 to the end
 */
export function namesRestart(guest, buffer, offset, size){
    const { strips } = buffer;
    const { from, to } = strips;
    if (!guest || offset >= to || (size !== 0 && offset + size <= from))
    {
        return false;
    }
    strips.from = 0;
    strips.to = 0;
    const bytes = indexBytes(buffer);
    return guest.foldRuns(buffer.base + from, Math.floor((to - from) / bytes) * bytes,
        bytes === 2 ? restartIn16 : restartIn32, false);
}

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
 * ranges of a static index buffer named when last read (`createIndexRanges`).
 *
 * @typedef {{ guest: import('../../../system/port.js').Port, base: number,
 *     ranges?: IndexRanges | null }} IndexedRead
 */

/**
 * Folds a piece of the indices into the scan, a byte at a time: an index split between
 * pieces carries the low bytes already seen. Read off the piece as it is, with no view of
 * whole indices made for it.
 *
 * @param {{ size: number, low: number, high: number, pending: number, seen: number }} scan
 * @param {number} offset @param {Uint8Array} part @param {number} [from] @param {number} [length]
 */
function scanIndices(scan, offset, part, from = 0, length = part.length){
    const mask = scan.size - 1;
    let low = scan.low;
    let high = scan.high;
    let value = scan.pending;
    for (let k = 0; k < length; k++)
    {
        const byte = (offset + k) & mask;
        value |= part[from + k] << (8 * byte);
        if (byte === mask)
        {
            low = Math.min(low, value >>> 0);
            high = Math.max(high, value >>> 0);
            value = 0;
        }
    }
    scan.pending = value;
    scan.low = low;
    scan.high = high;
    scan.seen += length;
    return scan;
}

/** The scan `namedRange` folds the indices into, one for every draw. */
const SCAN = { size: 2, low: Infinity, high: 0, pending: 0, seen: 0 };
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
    const ranges = (indices.usage & DYNAMIC) === 0 ? indexed.ranges ?? null : null;
    const kept = ranges === null ? null : ranges.named(indices, at, bytes);
    if (kept !== null)
    {
        NAMED.first = indexed.base + kept.low;
        NAMED.count = kept.high - kept.low + 1;
        return true;
    }
    SCAN.size = size;
    SCAN.low = Infinity;
    SCAN.high = 0;
    SCAN.pending = 0;
    SCAN.seen = 0;
    const { low, high, seen } = indexed.guest.foldRuns(at, bytes, scanIndices, SCAN);
    if (seen !== bytes)
    {
        return false;
    }
    ranges?.keep(indices, at, bytes, low, high);
    NAMED.first = indexed.base + low;
    NAMED.count = high - low + 1;
    return true;
}

/** Ranges of one buffer whose records are kept past a write to it, at most. */
const RANGES_KEPT = 1024;

/**
 * The lowest and highest index each range of a static index buffer names, as
 * last read, kept while no page of the range is written (the engine's write
 * watch, `watchWrites`): a static buffer's indices are the same frame after
 * frame, and an indexed draw from a dynamic vertex buffer read them every
 * time to send only the vertices they name -- a skinned model's surfaces,
 * drawn out of a large buffer of skinned vertices, thousands of times a
 * frame. Every write reaches the watch, the program's through a lock or a
 * pointer kept past one and the host's alike; a page found written
 * forgets every range of the buffer, since another range's look may have
 * taken that page's write first. Nothing is kept where the engine has no
 * watch, nor for a dynamic buffer, which is written every frame.
 *
 * @typedef {Object} IndexRanges
 * @property {(indices: any, at: number, bytes: number) => { low: number, high: number } | null}
 *     named  what the indices at `at` named when last read, if none of their
 *     pages was written since; looked at from now either way, so a read of
 *     them after a miss is what the next look compares against
 * @property {(indices: any, at: number, bytes: number, low: number, high: number) => void} keep
 *     what a read after `named` found
 *
 * @param {((address: number, length: number) =>
 *     (import('../opengl/kept-ranges.js').RangeWatch | null)) | undefined} watchWrites
 * @returns {IndexRanges | null}
 */
export function createIndexRanges(watchWrites){
    if (typeof watchWrites !== 'function')
    {
        return null;
    }
    /**
     * Each buffer's watch, over the storage it had when watched, its ranges by their
     * first index's address, and how often it was found written (`writes`): a range read
     * before the last is forgotten, its record kept for the next read of it.
     *
     * @type {WeakMap<object, { base: number,
     *     watch: import('../opengl/kept-ranges.js').RangeWatch | null, writes: number,
     *     ranges: Map<number, { bytes: number, low: number, high: number, writes: number }> }>}
     */
    const buffers = new WeakMap();
    return {
        named(indices, at, bytes){
            let kept = buffers.get(indices);
            if (kept === undefined || kept.base !== indices.base)
            {
                // The watch looks at every page as it begins: the read after
                // this miss is what it compares against.
                kept = { base: indices.base, watch: watchWrites(indices.base, indices.length),
                    writes: 0, ranges: new Map() };
                buffers.set(indices, kept);
                return null;
            }
            if (kept.watch === null)
            {
                return null;
            }
            if (wroteSince(kept.watch, at, bytes))
            {
                kept.writes++;
                if (kept.ranges.size > RANGES_KEPT)
                {
                    kept.ranges.clear();
                }
                return null;
            }
            const range = kept.ranges.get(at);
            return range !== undefined && range.bytes === bytes && range.writes === kept.writes
                ? range : null;
        },
        keep(indices, at, bytes, low, high){
            const kept = buffers.get(indices);
            if (kept === undefined || kept.watch === null || kept.base !== indices.base)
            {
                return;
            }
            let range = kept.ranges.get(at);
            if (range === undefined)
            {
                range = { bytes, low, high, writes: 0 };
                kept.ranges.set(at, range);
            }
            range.bytes = bytes;
            range.low = low;
            range.high = high;
            range.writes = kept.writes;
        },
    };
}
