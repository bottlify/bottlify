/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Dynamic buffers and the lock contract.
 *
 * A draw keeps its backing through submission. DISCARD gives the guest
 * another backing. A plain lock does too if a pending draw reads this
 * one. With NOOVERWRITE only an overlap with such a read needs a rename.
 *
 * A draw after DISCARD can still read bytes written before it. The guest
 * keeps those bytes and drivers can return the same memory. Preserve
 * them unless the owner supplies all the bytes its draws will read.
 *
 * Each upload rounds outwards to whole words. Copy the gaps between
 * uploads from the old backing on the GPU, or resend everything when
 * the caller provides no way to copy.
 */

import { verifyGuestRange } from '../../../../system/port.js';
import { GuestSpan, byteOf } from '../../../../system/byte-source.js';
import { refusedRoom } from '../../internal/lost-rooms.js';
import { visitRecordRanges } from '../../internal/guest-records.js';

/** What the guest promised when it took the lock. */
export const LockFlags = {
    NONE: 0,
    DISCARD: 1,
    NOOVERWRITE: 2,
    /**
     * A caller that knows a recorded draw reads the bytes it is about to
     * overwrite and wants the backing renamed. Not a guest flag: a guest with
     * neither flag leaves the decision to `markRead`, while a caller
     * that tracks the range itself says so here.
     */
    RENAME: 4,
};

/** GPUBufferUsage.COPY_SRC. */
const COPY_SRC = 0x0004;

/** `writeBuffer` wants both the destination offset and the size in whole words. */
const UPLOAD_ALIGNMENT = 4;

// writeBuffer consumes its bytes synchronously and requires a complete
// word. All buffers can share this last padded word.
let tail = new Uint8Array(UPLOAD_ALIGNMENT);

/** @param {import('../../internal/guest-span.js').ByteSource} source
 * @param {number} offset @param {number} alignment @param {number} [end]  where it stops */
function paddedTail(source, offset, alignment, end = source.length){
    if (alignment > tail.length)
    {
        tail = new Uint8Array(alignment);
    }
    const length = end - offset;
    for (let i = 0; i < length; i++)
    {
        tail[i] = byteOf(source, offset + i);
    }
    tail.fill(0, length, alignment);
    return tail;
}

/**
 * Frames submitted with no rename after which a buffer's spare backings go
 * back to the GPU. A buffer renamed now and then -- its contents replaced
 * while a draw still read them, once in a level's load -- kept a spare as
 * large as itself for the rest of the run; one renamed every frame, a ring,
 * reuses its spares long before this.
 */
export const SPARE_FRAMES = 30;

/**
 * Grows a range to the alignment on both sides. Never inward: a byte the guest
 * wrote that falls outside the aligned range is a byte the GPU never sees.
 *
 * @param {number} start
 * @param {number} end
 * @param {number} alignment
 * @param {{ start: number, end: number }} [into]  filled and answered: a flush's own
 * @returns {{ start: number, end: number }}
 */
export function alignOutward(start, end, alignment, into = { start: 0, end: 0 }){
    into.start = start - (start % alignment);
    into.end = Math.ceil(end / alignment) * alignment;
    return into;
}

/**
 * Until submission the new backing owes the old one's bytes except
 * where the queue wrote. The first write is usually the only one.
 * @typedef {{ start: number, end: number, more: Written | null }} Written
 * @typedef {Written & { gpu: any, at: number, size: number, from: any,
 *     next: Backing | null }} Backing
 */

/**
 * Flushes can arrive out of order. Join touching writes so each gap
 * where the previous contents must survive gets one copy.
 * @param {Written} run @param {number} start @param {number} end
 */
function wrote(run, start, end){
    if (run.end === 0)
    {
        run.start = start;
        run.end = end;
        return;
    }
    while (run.end < start)
    {
        if (!run.more)
        {
            run.more = { start, end, more: null };
            return;
        }
        run = run.more;
    }
    if (end < run.start)
    {
        run.more = { start: run.start, end: run.end, more: run.more };
        run.start = start;
        run.end = end;
        return;
    }
    run.start = Math.min(run.start, start);
    run.end = Math.max(run.end, end);
    while (run.more && run.end >= run.more.start)
    {
        run.end = Math.max(run.end, run.more.end);
        run.more = run.more.more;
    }
}

/**
 * Copies precede the draws and follow all uploads. A backing can itself
 * feed another rename in the same frame, so keep them in rename order.
 * @param {import('../contract.js').GpuDeviceLike} device
 */
export function createCarries(device){
    /** @type {Backing | null} */
    let first = null;
    /** @type {Backing | null} */
    let last = null;
    const label = { label: 'carries' };
    return {
        /** @param {Backing} backing */
        add(backing){
            if (last)
            {
                last.next = backing;
            }
            else
            {
                first = backing;
            }
            last = backing;
        },

        /**
         * A buffer about to be destroyed: no frame reads what is copied from or into it, and
         * a submit that names it would be refused whole, another owner's frame with it.
         * @param {any} gpu
         */
        forget(gpu){
            let backing = first;
            first = last = null;
            while (backing)
            {
                const next = backing.next;
                backing.next = null;
                if (backing.gpu === gpu || backing.from === gpu)
                {
                    backing.more = backing.from = null;
                }
                else
                {
                    this.add(backing);
                }
                backing = next;
            }
        },

        finish(){
            let backing = first;
            first = last = null;
            let copier;
            while (backing)
            {
                let at = 0;
                /** @type {Written | null} */
                let run = backing;
                for (;;)
                {
                    const end = run ? run.start : backing.size;
                    if (at < end)
                    {
                        copier ??= device.createCommandEncoder(label);
                        copier.copyBufferToBuffer(backing.from, at, backing.gpu, at, end - at);
                    }
                    if (!run)
                    {
                        break;
                    }
                    at = run.end;
                    run = run.more;
                }
                /** @type {Backing} */
                const done = backing;
                backing = done.next;
                done.next = done.more = done.from = null;
            }
            return copier?.finish();
        },
    };
}

/** The most bytes a lease is written, or a buffer read, one by one. */
const MOVED_BY_ONE = 256;

/**
 * A lock's lease: its view made only when asked for (`data`), a writer that takes `bytes` at
 * `offset` making none (`BufferLock`).
 */
class Lease {
    constructor(){
        /** @type {Uint8Array} */
        this.bytes = new Uint8Array(0);
        this.offset = 0;
        this.length = 0;
        this.flags = 0;
        this.renamed = false;
        /** @type {Uint8Array | null} */
        this.view = null;
    }

    /**
     * @param {Uint8Array} bytes @param {number} offset @param {number} length
     * @param {number} flags @param {boolean} renamed
     */
    fill(bytes, offset, length, flags, renamed){
        this.bytes = bytes;
        this.offset = offset;
        this.length = length;
        this.flags = flags;
        this.renamed = renamed;
        this.view = null;
    }

    /**
     * The whole of the lock written, from `source`'s bytes `from` to `to`. A few are moved one by
     * one: a view of each side for sixty bytes of constants is more made than moved.
     *
     * @param {Uint8Array} source @param {number} from @param {number} to
     */
    put(source, from, to){
        const { bytes, offset } = this;
        if (to - from > MOVED_BY_ONE)
        {
            bytes.set(source.subarray(from, to), offset);
            return;
        }
        for (let at = from; at < to; at++)
        {
            bytes[offset + at - from] = source[at];
        }
    }

    get data(){
        return this.view ??= this.bytes.subarray(this.offset, this.offset + this.length);
    }
}

/** Each dynamic buffer's number, which its diagnostics name it by beside a label others share. */
let nextDynamicId = 1;

/**
 * @param {Object} options
 * @param {import('../contract.js').GpuDeviceLike} options.device
 * @param {import('../contract.js').GpuQueueLike} options.queue
 * @param {number} options.size
 * @param {number} options.usage
 * @param {string} [options.label]
 * @param {number} [options.alignment]
 * @param {(label: string, bytes: number)=>void} [options.onUpload]
 * @param {(backing: Backing)=>void} [options.carry]  Takes the GPU copy a rename
 *     that keeps the contents needs; without it, the whole buffer is resent.
 * @param {boolean} [options.keep]  False for a buffer whose draws read only
 *     what was written since its last DISCARD -- a renderer's own scratch
 *     ring: a rename then carries nothing over and resends nothing.
 * @param {import('../../../cache/scratch.js').Scratch} [options.room]  Where its
 *     copy on the processor lies, in the run's cache: held at the first lock,
 *     zero; `NoRoom` thrown there where the cache has none. Not needed by a
 *     buffer with a `source` or `gpuOnly`.
 * @param {boolean} [options.gpuOnly]  A buffer with no shadow on the
 *     processor. The GPU writes it, or a full upload replaces its bytes.
 * @param {()=>Uint8Array} [options.source]  The caller's own whole copy of the
 *     contents (an OpenGL buffer object's store), read where it lies: no
 *     shadow is kept, a lock's `data` is a view on it, and what an unlock names
 *     goes to the queue at once - the caller may change its copy after, and
 *     the queue keeps the bytes as they were at the unlock.
 * @param {() => number} [options.sourceSize]  The store's length when its room can be
 *     larger. A rename sends only the store, padded through its last word.
 * @param {{ frame: number, sameOver: number, sameOverBytes: number }} [options.copied]
 *     what a backend counts over its buffers that keep a copy: the bytes written into the
 *     copies this frame, and the writes, with their bytes, over what a draw not submitted
 *     reads that changed none of it
 * @param {{ presents: number, submits: number, aside: number }} [options.frames]  The frames
 *     presented and submitted, counted once for every buffer of a backend; without
 *     it the buffer counts its own `markPresent` and `endFrame` calls.
 * @param {(buffer: any)=>void} [options.touched]  Told each time the buffer comes
 *     to have work at the frame's end -- bytes to flush, a draw that read it, a
 *     backing retired: the frame's end then visits it, and not every buffer the
 *     run ever made.
 * @returns {any}
 */
export function createDynamicBuffer(options){
    const id = nextDynamicId++;
    const alignment = options.alignment === undefined ? UPLOAD_ALIGNMENT : options.alignment;
    const label = options.label === undefined ? 'buffer' : options.label;
    // The shadow copy is padded so an outward-aligned upload of the tail cannot
    // run past the allocation.
    const capacity = Math.ceil(options.size / alignment) * alignment;
    const source = options.source;
    /** @type {Uint8Array} the copy on the processor, held from the first lock to the release */
    let shadow = new Uint8Array(0);
    const shadowed = ()=>{
        if (shadow.length === 0 && capacity > 0)
        {
            if (!options.room)
            {
                throw new TypeError(`"${label}" is handed no room in the run cache for its bytes`);
            }
            shadow = options.room.bytes(capacity).fill(0);
        }
        return shadow;
    };
    const content = source ?? shadowed;

    // The device owns one backing per outstanding version. Renames
    // retire them in frame order, so only the oldest need be checked.
    /** @type {Backing[]} */
    const retired = [];
    // A backend's frames when it counts them for all its buffers, else this
    // buffer's own.
    const frames = options.frames ?? { presents: 0, submits: 0, aside: 0 };
    const own = options.frames === undefined;
    /** @type {any} */
    let self = null;
    const touch = ()=>options.touched?.(self);
    const copied = options.room ? options.copied : undefined;
    let generation = 0;
    let renames = 0;
    /** Its writes, counted round 32 bits (`changes`). */
    let changes = 0;
    // The submits counted at the last rename, and the spares given back.
    let renamedAt = 0;
    let sparesFreed = 0;
    // Count trips to the GPU process separately from the bytes sent.
    let writes = 0;
    let written = 0;
    let discards = 0;
    let hazards = 0;
    // NOOVERWRITE locks over bytes a draw not yet submitted reads.
    let overwrites = 0;
    let lockedBytes = 0;
    // The bytes unlocks and rewrites named, each counted where it fell: against
    // `written`, how much the one span a flush sends adds between them.
    let marked = 0;
    let locks = 0;
    let wholeLocks = 0;
    let dirtyStart = -1;
    let dirtyEnd = -1;
    // The frame (counted in presents) of the last draw recorded to read the
    // live backing. Until that frame is submitted, a lock that would overwrite
    // bytes such a draw still reads has to rename; otherwise the write can go
    // into the backing in place. A frame number and not a flag: the frame a
    // submit ends is not always the one being recorded, which may have read
    // the backing already.
    let readIn = -1;
    // The byte ranges of the live backing that draws not yet submitted read,
    // each with the frame of its last reader: sorted, and merged where they
    // touch. NOOVERWRITE promises only that the bytes the GPU still reads are
    // left alone, and the GPU reads a frame's draws at its submit -- after
    // every write the frame made, where a driver has usually drawn them long
    // before. A program that wraps its ring with DISCARD, draws bytes it wrote
    // before the wrap and then reaches them again in the same frame relies on
    // that; a lock over such a range renames instead.
    // The first `readCount` records are the ranges; the rest wait to be filled again.
    /** @type {{ start: number, end: number, frame: number }[]} */
    const reads = [];
    let readCount = 0;
    /** @type {any} */
    let held = null;
    /** The buffer's one lease (`BufferLock`), filled again by each lock. */
    const lease = new Lease();

    /** The record at `from` moved to `to`, those between a place back. @param {number} from @param {number} to */
    const moveRead = (from, to)=>{
        const moved = reads[from];
        const step = from < to ? 1 : -1;
        for (let at = from; at !== to; at += step)
        {
            reads[at] = reads[at + step];
        }
        reads[to] = moved;
    };

    /** @param {number} start @param {number} end */
    const noteRead = (start, end)=>{
        const frame = frames.presents;
        // Draws mostly read ranges at or past the last one, so the search
        // starts from the end.
        let at = readCount;
        while (at > 0 && reads[at - 1].start > start)
        {
            at--;
        }
        if (at > 0 && reads[at - 1].end >= start)
        {
            at--;
        }
        else if (at === readCount || reads[at].start > end)
        {
            // It touches no range: a record of its own, one let go before where there is one.
            if (readCount === reads.length)
            {
                reads.push({ start: 0, end: 0, frame: 0 });
            }
            moveRead(readCount++, at);
            reads[at].start = start;
            reads[at].end = end;
        }
        // Into the first range it touches, in place, the others it reaches with it.
        const merged = reads[at];
        merged.start = Math.min(merged.start, start);
        merged.end = Math.max(merged.end, end);
        merged.frame = frame;
        while (at + 1 < readCount && reads[at + 1].start <= merged.end)
        {
            merged.end = Math.max(merged.end, reads[at + 1].end);
            moveRead(at + 1, --readCount);
        }
    };

    /** @param {number} start @param {number} end */
    const readUnsubmitted = (start, end)=>{
        for (let at = 0; at < readCount && reads[at].start < end; at++)
        {
            if (reads[at].end > start && reads[at].frame >= frames.submits)
            {
                return true;
            }
        }
        return false;
    };

    /**
     * Whether `bytes` at `offset` are others than a draw not submitted yet reads there.
     *
     * @param {number} offset @param {Uint8Array} bytes
     */
    const changesRead = (offset, bytes)=>{
        const end = offset + bytes.length;
        for (let at = 0; at < readCount && reads[at].start < end; at++)
        {
            if (reads[at].frame < frames.submits)
            {
                continue;
            }
            const now = content();
            const to = Math.min(reads[at].end, end);
            for (let k = Math.max(reads[at].start, offset); k < to; k++)
            {
                if (now[k] !== bytes[k - offset])
                {
                    return true;
                }
            }
        }
        return false;
    };

    /** The live backing was written there: the next flush sends it. */
    const rewritten = (/** @type {number} */ offset, /** @type {number} */ length)=>{
        changes = (changes + 1) | 0;
        marked += length;
        if (copied)
        {
            copied.frame += length;
        }
        dirtyStart = dirtyStart < 0 ? offset : Math.min(dirtyStart, offset);
        dirtyEnd = Math.max(dirtyEnd, offset + length);
        touch();
    };

    /** @returns {Backing} */
    const allocate = ()=>({
        gpu: options.device.createBuffer({
            label: `${label}#${generation++}`,
            size: capacity,
            usage: options.carry ? options.usage | COPY_SRC : options.usage,
        }),
        at: -1, size: capacity, from: null, next: null, start: 0, end: 0, more: null,
    });
    let live = allocate();
    let exposed = false;

    /** Where in the buffer what `replace` puts there begins. */
    let placed = 0;
    /** @param {Uint8Array} part @param {number} at @param {number} run @param {number} first */
    const upload = (part, at, run, first)=>{
        options.queue.writeBuffer(live.gpu, placed + first * alignment, part, at, run);
        writes++;
    };

    /** The range a flush writes, filled again by each. */
    const flushed = { start: 0, end: 0 };
    const flush = ()=>{
        if (dirtyStart < 0)
        {
            return 0;
        }
        const range = alignOutward(dirtyStart, dirtyEnd, alignment, flushed);
        let bytes = Math.min(range.end, capacity) - range.start;
        const data = content();
        // Past a source's last whole word: its partial word from the padded
        // tail, and nothing beyond it, which no draw of the caller's reads.
        // A shadow still holds the previous draw's bytes when the caller has resized its store.
        const length = source && options.sourceSize ? options.sourceSize() : data.length;
        const whole = Math.min(range.start + bytes, length - length % alignment);
        if (whole > range.start)
        {
            options.queue.writeBuffer(live.gpu, range.start, data, range.start,
                whole - range.start);
        }
        if (whole < range.start + bytes)
        {
            bytes = whole - range.start;
            if (length > whole)
            {
                const padded = paddedTail(data, whole, alignment, length);
                options.queue.writeBuffer(live.gpu, whole, padded, 0, alignment);
                bytes += alignment;
            }
        }
        writes++;
        written += bytes;
        if (live.from && bytes > 0)
        {
            wrote(live, range.start, range.start + bytes);
        }
        dirtyStart = -1;
        dirtyEnd = -1;
        if (options.onUpload)
        {
            options.onUpload(label, bytes);
        }
        return bytes;
    };

    const rename = ()=>{
        // Whatever is still dirty belongs to the generation being retired: draws
        // already recorded read that buffer object, not the new one.
        flush();
        const old = live;
        old.at = frames.presents;
        retired.push(old);
        frames.aside += options.size;
        touch();
        // A draw recorded before a rename must still see its original
        // backing until its frame has reached the queue.
        const ready = retired[0].at < frames.submits ? retired.shift() : null;
        live = ready ?? allocate();
        renames++;
        renamedAt = frames.submits;
        // Nothing has read the replacement yet.
        readIn = -1;
        readCount = 0;
        if (options.keep === false)
        {
            return;
        }
        if (options.carry)
        {
            // Before the first upload both backings read as zero.
            // Once the device has seen one it may have written it itself.
            if (written === 0 && !exposed)
            {
                return;
            }
            live.from = old.gpu;
            live.start = live.end = 0;
            live.more = live.next = null;
            options.carry(live);
            return;
        }
        dirtyStart = 0;
        dirtyEnd = capacity;
    };

    /** @param {number} offset @param {number} length @param {number} flags */
    const begin = (offset, length, flags)=>{
        const renamesBefore = renames;
        if (held)
        {
            throw new Error(`Buffer "${label}" is already locked`);
        }
        if (!(length > 0) || offset < 0 || offset + length > options.size)
        {
            throw new Error(
                `Lock of ${length} bytes at ${offset} is out of range for "${label}"`
                + ` (${options.size} bytes)`);
        }
        if (flags & LockFlags.DISCARD)
        {
            discards++;
            rename();
        }
        else if (flags & LockFlags.RENAME)
        {
            rename();
        }
        else if (!(flags & LockFlags.NOOVERWRITE) && readIn >= frames.submits)
        {
            // The guest may overwrite bytes an unsubmitted draw still reads.
            hazards++;
            rename();
        }
        else if (readCount > 0 && readUnsubmitted(offset, offset + length))
        {
            overwrites++;
            rename();
        }
        locks++;
        if (offset === 0 && length === options.size)
        {
            wholeLocks++;
        }
        return renames !== renamesBefore;
    };

    self = {
        /** Whether its backend's list of buffers touched this frame holds it (`touched`). */
        touched: false,
        get gpu(){
            exposed = true;
            return live.gpu;
        },
        /**
         * Whether the frame's end has work for it: a retired backing waiting
         * for its frame's submit to come back to the pool, or spares waiting
         * to go back to the GPU.
         */
        get retiring(){
            return retired.length > 0;
        },
        /** Another number after every write: whether what was read of its bytes still stands. */
        get changes(){
            return changes;
        },
        get renames(){
            return renames;
        },
        /** What it holds: the live backing's bytes, its copy on the processor, its spares. */
        get held(){
            return { capacity, shadow: shadow.length, spares: retired.length,
                sparesFreed };
        },
        size: options.size,
        label,

        /**
         * @param {number} offset
         * @param {number} length
         * @param {number} flags
         * @returns {import('../contract.js').BufferLock}
         */
        lock(offset, length, flags){
            const renamed = begin(offset, length, flags);
            lease.fill(content(), offset, length, flags, renamed);
            held = lease;
            return held;
        },

        /** Whether its copy on the processor has its room, asked for where it has none yet. */
        roomed(){
            try
            {
                return shadowed().length === capacity;
            }
            catch (e){
                if (!refusedRoom(e))
                {
                    throw e;
                }
                return false;
            }
        },

        /** What it holds is no draw's to come: those recorded keep what they read. */
        discard(){
            begin(0, options.size, LockFlags.DISCARD);
            touch();
        },

        /**
         * Before the bytes of a lock held are written: a draw made inside it keeps what it
         * read, the backing renamed under it as for a lock taken now.
         *
         * @param {import('../contract.js').BufferLock} lock
         */
        writeOver(lock){
            if (lock === held && readCount > 0
                && readUnsubmitted(lock.offset, lock.offset + lock.length))
            {
                overwrites++;
                rename();
            }
        },

        /**
         * Bytes put into a buffer with no shadow: `length` of `bytes` from `from`, at the word
         * `at`. Of one that keeps its contents (`keep`) the last word is whole, or the buffer's
         * own last; else nothing is said of what it holds past them. Each write reaches the queue
         * before the frame is released, and an unsubmitted draw keeps its old backing.
         *
         * @param {import('../../internal/guest-span.js').ByteSource} bytes
         * @param {number} [from] @param {number} [length] @param {number} [at]
         * @param {number} [flags]  a lock's: by NOOVERWRITE only draws that read these bytes do
         */
        replace(bytes, from = 0, length = bytes.length - from, at = 0, flags = LockFlags.NONE){
            if (!options.gpuOnly)
            {
                throw new Error('Only a GPU-only buffer is replaced');
            }
            const end = at + length;
            if (at % alignment !== 0 || (options.keep === false ? at !== 0
                : end % alignment !== 0 && end !== options.size))
            {
                throw new RangeError(`"${label}" is written from ${at} to ${end}, not whole words`);
            }
            if (end > options.size || from + length > bytes.length)
            {
                throw new RangeError(`"${label}" is replaced by ${length} bytes from ${from} of`
                    + ` ${bytes.length}, more than the ${options.size} it has or the source`);
            }
            if (bytes instanceof GuestSpan)
            {
                verifyGuestRange(bytes.guest, bytes.address + from, length);
            }
            begin(at, length, flags);
            lockedBytes += length;
            marked += length;
            const whole = length - length % alignment;
            if (whole && bytes instanceof GuestSpan)
            {
                placed = at;
                visitRecordRanges(bytes.guest.foldRuns, bytes.address + from,
                    whole / alignment, alignment, upload);
            }
            else if (whole && bytes instanceof Uint8Array)
            {
                options.queue.writeBuffer(live.gpu, at, bytes, from, whole);
                writes++;
            }
            if (whole < length)
            {
                const padded = paddedTail(bytes, from + whole, alignment, from + length);
                options.queue.writeBuffer(live.gpu, at + whole, padded, 0, alignment);
                writes++;
            }
            const sent = Math.ceil(length / alignment) * alignment;
            written += sent;
            if (live.from)
            {
                wrote(live, at, at + sent);
            }
            touch();
            options.onUpload?.(label, sent);
        },

        /**
         * Whole words into the backing the draws recorded by now read, where they are to read
         * them: what a frame that is done has brought, before the next is begun.
         *
         * @param {number} at @param {Uint8Array} bytes @param {number} length
         */
        land(at, bytes, length){
            flush();
            options.queue.writeBuffer(live.gpu, at, bytes, 0, length);
            writes++;
            written += length;
            if (live.from)
            {
                wrote(live, at, at + length);
            }
            if (shadow.length > 0)
            {
                shadow.set(bytes.subarray(0, Math.min(length, shadow.length - at)), at);
            }
        },

        /**
         * The lock's bytes travel at the next flush: all of them, or only
         * [from, to) of them where the caller knows the rest is what the
         * buffer already holds -- unless the lock renamed a backing nothing
         * is carried into, whose other bytes are new and unwritten.
         *
         * @param {import('../contract.js').BufferLock} lock
         * @param {number} [from] @param {number} [to]  within the lock
         */
        unlock(lock, from = 0, to = lock.length){
            if (!held || lock !== held)
            {
                throw new Error(`Unlock of "${label}" without a matching lock`);
            }
            const narrowed = !(/** @type {any} */ (lock).renamed && options.keep === false);
            const start = lock.offset + (narrowed ? from : 0);
            const end = lock.offset + (narrowed ? to : lock.length);
            lockedBytes += lock.length;
            if (end > start)
            {
                rewritten(start, end - start);
            }
            held = null;
            touch();
            if (source)
            {
                flush();
            }
        },

        flush,

        /**
         * Bytes a draw about to be recorded reads, put into the live backing: what the
         * program stored in a lock it still holds, or after one. A draw not submitted yet
         * that read other bytes there keeps its own, the backing renamed under it.
         *
         * @param {number} offset @param {Uint8Array} bytes
         */
        rewrite(offset, bytes){
            if (source)
            {
                throw new Error(`"${label}" reads its bytes from its source`);
            }
            if (readCount > 0 && changesRead(offset, bytes))
            {
                overwrites++;
                rename();
            }
            else if (copied && readUnsubmitted(offset, offset + bytes.length))
            {
                copied.sameOver++;
                copied.sameOverBytes += bytes.length;
            }
            shadowed().set(bytes, offset);
            rewritten(offset, bytes.length);
        },

        /**
         * `rewrite` of bytes that lie in memory, copied from there with no view of them made:
         * where no draw not submitted yet reads there, so that nothing is compared.
         *
         * @param {number} offset @param {number} length
         * @param {Pick<import('../../../../system/port.js').Port, 'snapshot'>} memory
         * @param {number} address
         * @returns {boolean}  whether they were taken
         */
        takeIn(offset, length, memory, address){
            if (source || (readCount > 0 && readUnsubmitted(offset, offset + length)))
            {
                return false;
            }
            memory.snapshot(address, length, shadowed(), offset);
            rewritten(offset, length);
            return true;
        },

        /**
         * The bytes as the buffer's draws read them: what the unlocks put
         * in, not whatever the program wrote since. A draw the GPU cannot
         * take as it is, rewritten on the CPU, reads them here.
         *
         * @param {number} offset @param {number} length
         * @returns {Uint8Array}
         */
        bytes(offset, length){
            return content().subarray(offset, offset + length);
        },

        /**
         * The same into `into` at `at`, bit for bit: byte by byte for the few of a constant
         * buffer, as a view of each side is more made than moved.
         *
         * @param {number} length @param {Uint8Array} into @param {number} at
         * @param {number} [from]  the first of its bytes
         */
        copyInto(length, into, at, from = 0){
            const bytes = content();
            if (length > MOVED_BY_ONE)
            {
                into.set(bytes.subarray(from, from + length), at);
                return;
            }
            for (let index = 0; index < length; index++)
            {
                into[at + index] = bytes[from + index];
            }
        },

        /**
         * A draw of the frame being recorded reads the live backing. A later
         * lock with neither flag then has to rename instead of writing in
         * place, because the bytes it overwrites are still observed by that
         * draw at replay; given the bytes it reads, so does a NOOVERWRITE
         * lock over them.
         *
         * @param {number} [start]
         * @param {number} [end]
         */
        markRead(start, end){
            if (readIn !== frames.presents)
            {
                readIn = frames.presents;
                touch();
            }
            if (start !== undefined && end !== undefined && end > start)
            {
                noteRead(start, end);
            }
        },

        /** A rename from here on belongs to the next frame. */
        markPresent(){
            if (own)
            {
                frames.presents++;
            }
        },

        /**
         * A recorded draw may still need each backing through its last frame.
         * @returns {{ gpu: any, at: number }[]}
         */
        release(){
            flush();
            options.room?.release();
            shadow = new Uint8Array(0);
            live.at = frames.presents;
            const backings = [live, ...retired];
            retired.length = 0;
            return backings;
        },

        /** A frame was submitted; the backings its draws read are free now. */
        endFrame(){
            if (own)
            {
                frames.submits++;
                // A frame ended with no present marked was a cut all the same.
                frames.presents = Math.max(frames.presents, frames.submits);
            }
            const submits = frames.submits;
            // Kept in place: a list made again at each buffer's every frame was garbage.
            let kept = 0;
            for (let index = 0; index < readCount; index++)
            {
                if (reads[index].frame >= submits)
                {
                    const one = reads[index];
                    reads[index] = reads[kept];
                    reads[kept++] = one;
                }
            }
            readCount = kept;
            if (submits - renamedAt >= SPARE_FRAMES)
            {
                while (retired.length && retired[0].at < submits)
                {
                    retired.shift()?.gpu.destroy?.();
                    sparesFreed++;
                }
            }
        },

        diagnostics(){
            return {
                id,
                label,
                size: options.size,
                renames,
                writes,
                written,
                discards,
                hazards,
                overwrites,
                locked: lockedBytes,
                marked,
                locks,
                wholeLocks,
                pooled: retired.length,
                capacity,
                sparesFreed,
                dirty: dirtyStart < 0 ? 0 : dirtyEnd - dirtyStart,
            };
        },
    };
    return self;
}
