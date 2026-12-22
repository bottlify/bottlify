/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Dynamic buffers and the lock contract.
 *
 * A dynamic vertex or index buffer is locked dozens of times per frame, and the
 * flags on the lock are a promise about what the guest is going to do with the
 * bytes. Honouring them is the difference between uploading the ranges that
 * changed and uploading the whole buffer every time:
 *
 * - `DISCARD` -- the guest gives the old contents up, yet its memory still
 *   holds them, and a draw after the discard may read bytes written before it:
 *   a driver hands back the same memory once the GPU is done with it. The
 *   buffer is renamed with its contents carried over, and only the bytes
 *   written since the rename have to travel.
 * - `NOOVERWRITE` -- the guest promises not to touch bytes that recorded draws
 *   still read. Nothing is renamed and the newly written ranges are enough.
 * - neither -- the guest may write anywhere. Only if a draw of a frame not yet
 *   submitted reads this buffer is that a hazard; the buffer is then renamed,
 *   and because the old contents stay observable through the new one the whole
 *   buffer has to be resent. When no such draw has read it, the write goes into
 *   the live backing and only the locked range travels, which is the ordinary
 *   case of a program that fills a buffer and then draws from it. `markRead` is
 *   how a recorder says a draw has read the current backing, and the frame
 *   it was recorded in is what has to be submitted before a write goes in
 *   place again.
 *
 * A rename that keeps the old contents need not send them again: with a
 * `carry` the old backing is copied into the new one on the GPU, all but the
 * ranges written through the new one since, and only those travel -- what a
 * driver does for a lock with neither flag on a buffer the GPU still reads.
 *
 * Two consequences that are easy to get subtly wrong and are asserted in the
 * tests: the uploaded range is aligned *outward*, because trimming it inward
 * loses written bytes; and it is uploaded from its own offset, not from zero.
 */

import { verifyGuestRange } from '../../../../system/port.js';
import { GuestSpan, byteOf } from '../../../../system/byte-source.js';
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
 * The old backing's bytes owed to the new one: all of it but the ranges
 * `written` through the new one, which the queue writes and the copy must not
 * overwrite. Complete once the frame's uploads are flushed.
 *
 * @typedef {{ from: any, to: any, size: number,
 *     written: { start: number, end: number }[] }} Carry
 */

/**
 * The ranges of `[0, size)` a carry copies: the complement of what was
 * written, in whole words.
 *
 * @param {Carry} carry
 * @returns {{ start: number, end: number }[]}
 */
export function carriedRanges(carry){
    const written = carry.written.slice().sort((a, b)=>a.start - b.start);
    /** @type {{ start: number, end: number }[]} */
    const ranges = [];
    let at = 0;
    for (const range of written)
    {
        if (range.start > at)
        {
            ranges.push({ start: at, end: range.start });
        }
        at = Math.max(at, range.end);
    }
    if (at < carry.size)
    {
        ranges.push({ start: at, end: carry.size });
    }
    return ranges;
}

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
 * @param {(carry: Carry)=>void} [options.carry]  Takes the GPU copy a rename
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

    /** @type {any[]} */
    const available = [];
    // A backing retired by a rename is still read by the draws recorded before
    // it, which submit when their frame does. So it is tagged with the number
    // of frames presented before it was retired, and returns to the pool only
    // once that many frames have been submitted -- not at the next submit,
    // which with several frames in flight is one belonging to a later frame
    // that has not been drawn yet. Reusing it then is what made a textured
    // model flicker: the draw that still pointed at it read the next frame's
    // vertices instead.
    /** @type {{ gpu: any, at: number }[]} */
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
    // The submits counted at the last rename, and the spares given back.
    let renamedAt = 0;
    let sparesFreed = 0;
    // What the uploads cost, for a report: each write is a trip to the GPU
    // process, and a rename without DISCARD resends the whole buffer.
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
    /** The carry whose copy fills the live backing, while it can still be written. @type {Carry | null} */
    let carryInto = null;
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

    const allocate = ()=>options.device.createBuffer({
        label: `${label}#${generation++}`,
        size: capacity,
        // The source of a carry is read by a copy.
        usage: options.carry ? options.usage | COPY_SRC : options.usage,
    });

    let gpu = allocate();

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
        const whole = Math.min(range.start + bytes, data.length - data.length % alignment);
        if (whole > range.start)
        {
            options.queue.writeBuffer(gpu, range.start, data, range.start, whole - range.start);
        }
        if (whole < range.start + bytes)
        {
            bytes = whole - range.start;
            if (data.length > whole)
            {
                const padded = paddedTail(data, whole, alignment);
                options.queue.writeBuffer(gpu, whole, padded, 0, alignment);
                bytes += alignment;
            }
        }
        writes++;
        written += bytes;
        carryInto?.written.push({ start: range.start, end: range.start + bytes });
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
        const old = gpu;
        retired.push({ gpu, at: frames.presents });
        frames.aside += options.size;
        touch();
        gpu = available.length > 0 ? available.shift() : allocate();
        renames++;
        renamedAt = frames.submits;
        // Nothing has read the replacement yet.
        readIn = -1;
        readCount = 0;
        carryInto = null;
        if (options.keep === false)
        {
            return;
        }
        if (options.carry)
        {
            carryInto = { from: old, to: gpu, size: capacity, written: [] };
            options.carry(carryInto);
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
            // A draw not yet submitted read the bytes this lock may
            // overwrite, and the old contents stay observable, so the
            // backing is renamed and all of it is resent through the new
            // one.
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
            return gpu;
        },
        /**
         * Whether the frame's end has work for it: a retired backing waiting
         * for its frame's submit to come back to the pool, or spares waiting
         * to go back to the GPU.
         */
        get retiring(){
            return retired.length > 0 || available.length > 0;
        },
        get renames(){
            return renames;
        },
        /** What it holds: the live backing's bytes, its copy on the processor, its spares. */
        get held(){
            return { capacity, shadow: shadow.length, spares: available.length + retired.length,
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
         * A full replacement with no shadow: `length` bytes of `bytes` from `from`. Each
         * write reaches the queue before the frame is released. Only a split or final
         * partial word needs scratch, and an unsubmitted draw keeps its old backing.
         * @param {import('../../internal/guest-span.js').ByteSource} bytes
         * @param {number} [from] @param {number} [length]
         */
        replace(bytes, from = 0, length = bytes.length - from){
            if (!options.gpuOnly || options.keep !== false || length !== options.size
                || from + length > bytes.length)
            {
                throw new Error('Expected a complete replacement of a GPU-only buffer');
            }
            if (bytes instanceof GuestSpan)
            {
                verifyGuestRange(bytes.guest, bytes.address + from, length);
            }
            begin(0, length, LockFlags.NONE);
            lockedBytes += length;
            marked += length;
            const whole = length - length % alignment;
            if (whole && bytes instanceof GuestSpan)
            {
                visitRecordRanges(bytes.guest.foldRuns, bytes.address + from,
                    whole / alignment, alignment, (part, at, run, first)=>{
                        options.queue.writeBuffer(gpu, first * alignment, part, at, run);
                        writes++;
                    });
            }
            else if (whole && bytes instanceof Uint8Array)
            {
                options.queue.writeBuffer(gpu, 0, bytes, from, whole);
                writes++;
            }
            if (whole < length)
            {
                const padded = paddedTail(bytes, from + whole, alignment, from + length);
                options.queue.writeBuffer(gpu, whole, padded, 0, alignment);
                writes++;
            }
            written += capacity;
            touch();
            options.onUpload?.(label, capacity);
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
                marked += end - start;
                if (copied)
                {
                    copied.frame += end - start;
                }
                dirtyStart = dirtyStart < 0 ? start : Math.min(dirtyStart, start);
                dirtyEnd = Math.max(dirtyEnd, end);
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
            marked += bytes.length;
            if (copied)
            {
                copied.frame += bytes.length;
            }
            dirtyStart = dirtyStart < 0 ? offset : Math.min(dirtyStart, offset);
            dirtyEnd = Math.max(dirtyEnd, offset + bytes.length);
            touch();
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

        /**
         * Buffers retired during a frame may still be read by draws recorded in
         * it, so they only become reusable once that frame has been submitted.
         */
        /**
         * A frame was recorded and handed to the chain. What renames retire
         * from here on belongs to it, not to the frames already in flight.
         */
        markPresent(){
            if (own)
            {
                frames.presents++;
            }
        },

        /**
         * The buffer is done with: what is still dirty goes to the queue --
         * draws recorded before this read it at the frame's submit -- and
         * every backing it holds is handed back, each with the presents
         * counted when it was last read, to be destroyed once that many
         * frames are submitted. The buffer is not used again.
         *
         * @returns {{ gpu: any, at: number }[]}
         */
        release(){
            flush();
            options.room?.release();
            shadow = new Uint8Array(0);
            const backings = [{ gpu, at: frames.presents }, ...retired,
                ...available.map(one=>({ gpu: one, at: -1 }))];
            retired.length = 0;
            available.length = 0;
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
            // Its carry was copied with the frame; later writes go in place.
            carryInto = null;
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
            for (let index = retired.length - 1; index >= 0; index--)
            {
                if (retired[index].at < submits)
                {
                    available.push(retired[index].gpu);
                    retired.splice(index, 1);
                }
            }
            if (available.length > 0 && submits - renamedAt >= SPARE_FRAMES)
            {
                for (const spare of available)
                {
                    spare.destroy?.();
                }
                sparesFreed += available.length;
                available.length = 0;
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
                pooled: available.length + retired.length,
                capacity,
                sparesFreed,
                dirty: dirtyStart < 0 ? 0 : dirtyEnd - dirtyStart,
            };
        },
    };
    return self;
}
