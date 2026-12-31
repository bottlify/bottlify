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
import { onNow } from '../../../cache/scratch.js';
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
 * reuses its spares long before this. One that renames now and then all the while waits for its
 * own next: twice the longer of its last two gaps, and `SPARES_AWAITED` at the most.
 */
export const SPARE_FRAMES = 30;
/** A minute of frames: a ring that filled every 36 made a megabyte anew each time, its spare just
 * gone. */
export const SPARES_AWAITED = 3600;
/**
 * And the frames after which the spares of one renamed all the while that none of its renames took
 * go: a battle's heaviest frame left Call of Duty 4 more in spares than in buffers. Long enough
 * that a frame somewhat heavier than those about it makes none anew, and as many renames.
 */
export const SPARES_JUDGED = 120;
const RENAMES_JUDGED = 4;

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

/** No bytes: a buffer never locked, a lease not filled. */
const EMPTY = new Uint8Array(0);

/** The most bytes a lease is written, or a buffer read, one by one. */
const MOVED_BY_ONE = 256;

/**
 * A lock's lease: its view made only when asked for (`data`), a writer that takes `bytes` at
 * `offset` making none (`BufferLock`).
 */
class Lease {
    constructor(){
        /** @type {Uint8Array} */
        this.bytes = EMPTY;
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

/**
 * @typedef {Object} DynamicBufferOptions
 * @property {import('../contract.js').GpuDeviceLike} device
 * @property {import('../contract.js').GpuQueueLike} queue
 * @property {number} size
 * @property {number} usage
 * @property {string} [label]
 * @property {number} [alignment]
 * @property {(label: string, bytes: number)=>void} [onUpload]
 * @property {(backing: Backing)=>void} [carry]  Takes the GPU copy a rename
 *     that keeps the contents needs; without it, the whole buffer is resent.
 * @property {boolean} [keep]  False for a buffer whose draws read only
 *     what was written since its last DISCARD -- a renderer's own scratch
 *     ring: a rename then carries nothing over and resends nothing.
 * @property {import('../../../cache/scratch.js').Scratch} [room]  Where its
 *     copy on the processor lies, in the run's cache: held at the first lock,
 *     zero; `NoRoom` thrown there where the cache has none. Not needed by a
 *     buffer with a `store` or `gpuOnly`.
 * @property {boolean} [gpuOnly]  A buffer with no shadow on the
 *     processor. The GPU writes it, or a full upload replaces its bytes.
 * @property {{ data: Uint8Array, size: number }} [store]  The caller's own
 *     whole copy of the contents (an OpenGL buffer object), its bytes read
 *     where they lie at each use: no shadow is kept, a lock's `data` is a view
 *     on them, and what an unlock names goes to the queue at once - the caller
 *     may change its copy after, and the queue keeps the bytes as they were at
 *     the unlock. `size`: how much of a larger room it is; a rename sends that
 *     alone, padded through its last word.
 * @property {{ frame: number, sameOver: number, sameOverBytes: number }} [copied]
 *     what a backend counts over its buffers that keep a copy: the bytes written into the
 *     copies this frame, and the writes, with their bytes, over what a draw not submitted
 *     reads that changed none of it
 * @property {{ presents: number, submits: number, aside: number }} [frames]  The frames
 *     presented and submitted, counted once for every buffer of a backend; without
 *     it the buffer counts its own `markPresent` and `endFrame` calls.
 * @property {(buffer: any)=>void} [touched]  Told each time the buffer comes
 *     to have work at the frame's end -- bytes to flush, a draw that read it, a
 *     backing retired: the frame's end then visits it, and not every buffer the
 *     run ever made.
 */

/** @typedef {Pick<DynamicBufferOptions, 'device' | 'onUpload' | 'carry' | 'copied' | 'touched'>
 *     & { queue: { writeBuffer: (gpu: any, at: number, bytes: any, from: number,
 *         size: number) => void } }} BufferMaker */

/** Each dynamic buffer's number, which its diagnostics name it by beside a label others share. */
let nextDynamicId = 1;

/** The range a flush writes, filled again by each. */
const flushed = { start: 0, end: 0 };

/** The buffer a visit of guest runs puts bytes into, and where in it they begin.
 * @type {DynamicBuffer | null} */
let placing = null;
let placedAt = 0;
/** The one whose bytes a visit of guest runs is compared with, and where in it they begin.
 * @type {DynamicBuffer | null} */
let comparing = null;
let comparedAt = 0;
/** @param {Uint8Array} part @param {number} at @param {number} run @param {number} first */
const place = (part, at, run, first)=>placing?.put(part, at, run, placedAt, first);

/** The most states kept for buffers to come, and the most read ranges one is kept with. */
const SPARE_STATES = 256;
const SPARE_READS = 64;

/**
 * What a dynamic buffer counts, and the ranges and backings it holds, while it is there: out of
 * those of buffers let go of, as a program walked through makes and drops buffers all the time.
 * The buffer itself is never another's, so whoever still names one let go of finds nothing.
 */
class BufferState {
    // The device owns one backing per outstanding version. Renames
    // retire them in frame order, so only the oldest need be checked.
    /** @type {Backing[]} */
    retired = [];
    generation = 0;
    renames = 0;
    changes = 0;
    // The submits counted at the last rename, and the spares given back.
    renamedAt = 0;
    /** The submits between its last two frames with a rename, and between the two before. */
    gap = 0;
    gapBefore = 0;
    /** Its renames since the last submit, and the most of one frame since they were judged. */
    inFrame = 0;
    mostInFrame = 0;
    /** The fewest spares free that a rename left since they were last judged, -1 before one, and
     * when that was. */
    leastFree = -1;
    judgedAt = 0;
    /** How many of them no frame to come reads, as counted at that many submits. */
    freeNow = 0;
    countedAt = -1;
    sparesFreed = 0;
    // Count trips to the GPU process separately from the bytes sent.
    writes = 0;
    written = 0;
    discards = 0;
    hazards = 0;
    // NOOVERWRITE locks over bytes a draw not yet submitted reads.
    overwrites = 0;
    lockedBytes = 0;
    // The bytes unlocks and rewrites named, each counted where it fell: against
    // `written`, how much the one span a flush sends adds between them.
    marked = 0;
    locks = 0;
    wholeLocks = 0;
    dirtyStart = -1;
    dirtyEnd = -1;
    // The frame (counted in presents) of the last draw recorded to read the
    // live backing. Until that frame is submitted, a lock that would overwrite
    // bytes such a draw still reads has to rename; otherwise the write can go
    // into the backing in place. A frame number and not a flag: the frame a
    // submit ends is not always the one being recorded, which may have read
    // the backing already.
    readIn = -1;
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
    reads = [];
    readCount = 0;
    /** The one a draw was noted in last: another may lie there since, so it is looked at. */
    readAt = 0;
    /** @type {any} */
    held = null;
    /** Its one lease (`BufferLock`), filled again by each lock: none before the first.
     * @type {Lease | null} */
    lease = null;
    exposed = false;
    /** Whose copy lies in a room, while it has one: told where it lies now, by one function for
     * every buffer the state serves. @type {DynamicBuffer | null} */
    shadowOf = null;
    renewed = (/** @type {ArrayBufferLike} */ buffer)=>this.shadowOf?.renew(buffer);

    /** As one just made, but for the room of its lists. */
    renew(){
        this.generation = this.renames = this.changes = this.renamedAt = this.sparesFreed = 0;
        this.writes = this.written = this.discards = this.hazards = this.overwrites = 0;
        this.lockedBytes = this.marked = this.locks = this.wholeLocks = 0;
        this.leastFree = this.countedAt = -1;
        this.judgedAt = this.freeNow = this.gap = this.gapBefore = 0;
        this.inFrame = this.mostInFrame = 0;
        this.dirtyStart = this.dirtyEnd = this.readIn = -1;
        this.readCount = this.readAt = 0;
        this.held = this.shadowOf = null;
        this.lease?.fill(EMPTY, 0, 0, 0, false);
        this.exposed = false;
        return this;
    }
}

/** The state of a buffer let go of: whatever would write it is refused. */
const GONE = new BufferState();
GONE.exposed = true;
Object.freeze(GONE);

/** The first `spareCount`: not cut, as a list emptied and filled again is made again.
 * @type {(BufferState | null)[]} */
const spareStates = [];
let spareCount = 0;
const takeState = ()=>{
    if (spareCount === 0)
    {
        return new BufferState();
    }
    const state = /** @type {BufferState} */ (spareStates[--spareCount]);
    spareStates[spareCount] = null;
    return state;
};
/** @param {BufferState} state */
const giveState = state=>{
    if (spareCount < SPARE_STATES && state !== GONE && state.reads.length <= SPARE_READS)
    {
        spareStates[spareCount++] = state.renew();
    }
};

/**
 * A buffer the program writes and draws read. A class, its state in fields: a program has
 * thousands, and as an object of functions each held some thirty of its own.
 */
class DynamicBuffer {
    #usage;
    #store;
    #keep;
    #gpuOnly;
    /** What its backend gives every buffer it makes. */
    #maker;
    #carry;
    #room;
    /** Whether it counts its frames itself. */
    #ownFrames;
    #alignment;
    #capacity;
    // The copy on the processor, held from the first lock to the release.
    /** @type {Uint8Array} */
    #shadow = EMPTY;
    // A backend's frames when it counts them for all its buffers, else this
    // buffer's own.
    #frames;
    #copied;
    /** What it counts and holds while it is there; `GONE` once it is let go of. */
    #state = takeState();
    /** @type {Backing} */
    #live;
    #id = nextDynamicId++;
    /** Whether its backend's list of buffers touched this frame holds it (`touched`). */
    touched = false;
    /**
     * @param {DynamicBufferOptions} options
     * @param {BufferMaker} maker @param {import('../../../cache/scratch.js').Scratch} [room]
     * @param {DynamicBufferOptions['frames']} [frames]
     */
    constructor(options, maker, room, frames){
        this.#usage = options.usage;
        this.#store = options.store;
        this.#keep = options.keep;
        this.#gpuOnly = options.gpuOnly === true;
        this.#maker = maker;
        this.#carry = options.keep === false ? undefined : maker.carry;
        this.#room = room;
        this.#ownFrames = frames === undefined;
        this.size = options.size;
        this.label = options.label ?? 'buffer';
        this.#alignment = options.alignment ?? UPLOAD_ALIGNMENT;
        // The shadow copy is padded so an outward-aligned upload of the tail cannot
        // run past the allocation.
        this.#capacity = Math.ceil(options.size / this.#alignment) * this.#alignment;
        this.#frames = frames ?? { presents: 0, submits: 0, aside: 0 };
        this.#copied = room ? maker.copied : undefined;
        this.#live = this.#allocate();
    }

    get #content(){
        const store = this.#store;
        return store ? store.data : this.#shadowed();
    }

    #touch(){
        this.#maker.touched?.(this);
    }

    /** @returns {Backing} */
    #allocate(){
        const usage = this.#usage;
        return {
            gpu: this.#maker.device.createBuffer({
                label: `${this.label}#${this.#state.generation++}`,
                size: this.#capacity,
                usage: this.#carry ? usage | COPY_SRC : usage,
            }),
            at: -1, size: this.#capacity, from: null, next: null, start: 0, end: 0, more: null,
        };
    }

    #shadowed(){
        if (this.#shadow.length === 0 && this.#capacity > 0)
        {
            if (!this.#room)
            {
                throw new TypeError(`"${this.label}" is handed no room in the run cache for its`
                    + ' bytes');
            }
            this.#shadow = this.#room.bytes(this.#capacity, true);
            this.#state.shadowOf = this;
            this.#room.renewed = this.#state.renewed;
        }
        return this.#shadow;
    }

    /** Its copy lies on another buffer of the same memory. @param {ArrayBufferLike} buffer */
    renew(buffer){
        this.#shadow = onNow(this.#shadow, buffer);
    }

    /**
     * The record at `from` moved to `to`, those between a place back.
     *
     * @param {number} from @param {number} to
     */
    #moveRead(from, to){
        const moved = this.#state.reads[from];
        const step = from < to ? 1 : -1;
        for (let at = from; at !== to; at += step)
        {
            this.#state.reads[at] = this.#state.reads[at + step];
        }
        this.#state.reads[to] = moved;
    }

    /** @param {number} start @param {number} end */
    #noteRead(start, end){
        const frame = this.#frames.presents;
        // A draw mostly reads within the range the draw before it did.
        if (this.#state.readAt < this.#state.readCount)
        {
            const last = this.#state.reads[this.#state.readAt];
            if (last.start <= start && last.end >= end)
            {
                last.frame = frame;
                return;
            }
        }
        // The first range that starts past it. Appended draws read at the last one or past it;
        // a level's draws out of one large buffer read in any order.
        let at = this.#state.readCount;
        if (at > 0 && this.#state.reads[at - 1].start > start)
        {
            let low = 0;
            for (at--; low < at;)
            {
                const middle = (low + at) >>> 1;
                if (this.#state.reads[middle].start > start)
                {
                    at = middle;
                }
                else
                {
                    low = middle + 1;
                }
            }
        }
        if (at > 0 && this.#state.reads[at - 1].end >= start)
        {
            at--;
        }
        else if (at === this.#state.readCount || this.#state.reads[at].start > end)
        {
            // It touches no range: a record of its own, one let go before where there is one.
            if (this.#state.readCount === this.#state.reads.length)
            {
                this.#state.reads.push({ start: 0, end: 0, frame: 0 });
            }
            this.#moveRead(this.#state.readCount++, at);
            this.#state.reads[at].start = start;
            this.#state.reads[at].end = end;
        }
        this.#state.readAt = at;
        // Into the first range it touches, in place, the others it reaches with it.
        const merged = this.#state.reads[at];
        merged.start = Math.min(merged.start, start);
        merged.end = Math.max(merged.end, end);
        merged.frame = frame;
        while (at + 1 < this.#state.readCount && this.#state.reads[at + 1].start <= merged.end)
        {
            merged.end = Math.max(merged.end, this.#state.reads[at + 1].end);
            this.#moveRead(at + 1, --this.#state.readCount);
        }
    }

    /** @param {number} start @param {number} end */
    #readUnsubmitted(start, end){
        const { reads, readCount } = this.#state;
        for (let at = 0; at < readCount && reads[at].start < end; at++)
        {
            if (reads[at].end > start && reads[at].frame >= this.#frames.submits)
            {
                return true;
            }
        }
        return false;
    }

    /**
     * Whether `length` of `bytes` from `from`, at `offset`, are others than a draw not submitted
     * yet reads there.
     *
     * @param {number} offset @param {Uint8Array} bytes @param {number} from
     * @param {number} length
     */
    #changesRead(offset, bytes, from, length){
        const end = offset + length;
        const past = from - offset;
        for (let at = 0; at < this.#state.readCount && this.#state.reads[at].start < end; at++)
        {
            if (this.#state.reads[at].frame < this.#frames.submits)
            {
                continue;
            }
            const now = this.#content;
            const to = Math.min(this.#state.reads[at].end, end);
            for (let k = Math.max(this.#state.reads[at].start, offset); k < to; k++)
            {
                if (now[k] !== bytes[past + k])
                {
                    return true;
                }
            }
        }
        return false;
    }

    /**
     * The live backing was written there: the next flush sends it.
     *
     * @param {number} offset @param {number} length
     */
    #rewritten(offset, length){
        this.#state.changes = (this.#state.changes + 1) | 0;
        this.#state.marked += length;
        if (this.#copied)
        {
            this.#copied.frame += length;
        }
        const state = this.#state;
        state.dirtyStart = state.dirtyStart < 0 ? offset : Math.min(state.dirtyStart, offset);
        state.dirtyEnd = Math.max(state.dirtyEnd, offset + length);
        this.#touch();
    }

    #rename(){
        // Whatever is still dirty belongs to the generation being retired: draws
        // already recorded read that buffer object, not the new one.
        this.flush();
        const old = this.#live;
        old.at = this.#frames.presents;
        this.#state.retired.push(old);
        this.#frames.aside += this.size;
        this.#touch();
        // A draw recorded before a rename must still see its original
        // backing until its frame has reached the queue.
        const { retired } = this.#state;
        const ready = retired[0].at < this.#frames.submits ? retired.shift() : null;
        this.#live = ready ?? this.#allocate();
        const state = this.#state;
        const since = this.#frames.submits - state.renamedAt;
        if (state.renames > 0 && since > 0)
        {
            state.gapBefore = state.gap;
            state.gap = since;
        }
        state.inFrame = since > 0 ? 1 : state.inFrame + 1;
        state.mostInFrame = Math.max(state.mostInFrame, state.inFrame);
        state.renames++;
        state.renamedAt = this.#frames.submits;
        this.#leftFree(ready !== null);
        // Nothing has read the replacement yet.
        this.#state.readIn = -1;
        this.#state.readCount = 0;
        if (this.#keep === false)
        {
            return;
        }
        if (this.#carry)
        {
            // Before the first upload both backings read as zero.
            // Once the device has seen one it may have written it itself.
            if (this.#state.written === 0 && !this.#state.exposed)
            {
                return;
            }
            this.#live.from = old.gpu;
            this.#live.start = this.#live.end = 0;
            this.#live.more = this.#live.next = null;
            this.#carry(this.#live);
            return;
        }
        this.#state.dirtyStart = 0;
        this.#state.dirtyEnd = this.#capacity;
    }

    /**
     * How many of its spares no frame to come reads: the first ones, as they were retired.
     * Counted once a submit, and by one less at each taken since.
     */
    #free(){
        const state = this.#state;
        const { submits } = this.#frames;
        if (state.countedAt !== submits)
        {
            state.countedAt = submits;
            state.freeNow = 0;
            while (state.freeNow < state.retired.length
                && state.retired[state.freeNow].at < submits)
            {
                state.freeNow++;
            }
        }
        return state.freeNow;
    }

    /** A rename took a spare, or found none. @param {boolean} took */
    #leftFree(took){
        const state = this.#state;
        if (took && state.countedAt === this.#frames.submits)
        {
            state.freeNow--;
        }
        const free = this.#free();
        state.leastFree = state.leastFree < 0 ? free : Math.min(state.leastFree, free);
    }

    /** @param {number} count  spares free, the oldest, given back to the GPU */
    #freeSpares(count){
        for (let k = 0; k < count; k++)
        {
            this.#state.retired.shift()?.gpu.destroy?.();
            this.#state.sparesFreed++;
        }
        this.#state.countedAt = -1;
    }

    /** @param {number} offset @param {number} length @param {number} flags */
    #begin(offset, length, flags){
        const renamesBefore = this.#state.renames;
        if (this.#state.held)
        {
            throw new Error(`Buffer "${this.label}" is already locked`);
        }
        if (!(length > 0) || offset < 0 || offset + length > this.size)
        {
            throw new Error(
                `Lock of ${length} bytes at ${offset} is out of range for "${this.label}"`
                + ` (${this.size} bytes)`);
        }
        if (flags & LockFlags.DISCARD)
        {
            this.#state.discards++;
            this.#rename();
        }
        else if (flags & LockFlags.RENAME)
        {
            this.#rename();
        }
        else if (!(flags & LockFlags.NOOVERWRITE) && this.#state.readIn >= this.#frames.submits)
        {
            // The guest may overwrite bytes an unsubmitted draw still reads.
            this.#state.hazards++;
            this.#rename();
        }
        else if (this.#state.readCount > 0 && this.#readUnsubmitted(offset, offset + length))
        {
            this.#state.overwrites++;
            this.#rename();
        }
        this.#state.locks++;
        if (offset === 0 && length === this.size)
        {
            this.#state.wholeLocks++;
        }
        return this.#state.renames !== renamesBefore;
    }

    flush(){
        if (this.#state.dirtyStart < 0)
        {
            return 0;
        }
        const { dirtyStart, dirtyEnd } = this.#state;
        const range = alignOutward(dirtyStart, dirtyEnd, this.#alignment, flushed);
        let bytes = Math.min(range.end, this.#capacity) - range.start;
        const data = this.#content;
        // Past a store's last whole word: its partial word from the padded
        // tail, and nothing beyond it, which no draw of the caller's reads.
        // A shadow still holds the previous draw's bytes when the caller has resized its store.
        const store = this.#store;
        const length = store?.size ?? data.length;
        const whole = Math.min(range.start + bytes, length - length % this.#alignment);
        if (whole > range.start)
        {
            this.#maker.queue.writeBuffer(this.#live.gpu, range.start, data, range.start,
                whole - range.start);
        }
        if (whole < range.start + bytes)
        {
            bytes = whole - range.start;
            if (length > whole)
            {
                const padded = paddedTail(data, whole, this.#alignment, length);
                this.#maker.queue.writeBuffer(this.#live.gpu, whole, padded, 0, this.#alignment);
                bytes += this.#alignment;
            }
        }
        this.#state.writes++;
        this.#state.written += bytes;
        if (this.#live.from && bytes > 0)
        {
            wrote(this.#live, range.start, range.start + bytes);
        }
        this.#state.dirtyStart = -1;
        this.#state.dirtyEnd = -1;
        if (this.#maker.onUpload)
        {
            this.#maker.onUpload(this.label, bytes);
        }
        return bytes;
    }

    /**
     * A run of guest bytes into the live backing, `first` words past `base`: one of `replace`'s.
     *
     * @param {Uint8Array} part @param {number} at @param {number} run
     * @param {number} base @param {number} first
     */
    put(part, at, run, base, first){
        this.#maker.queue.writeBuffer(this.#live.gpu, base + first * this.#alignment, part, at,
            run);
        this.#state.writes++;
    }

    get gpu(){
        if (!this.#state.exposed)
        {
            this.#state.exposed = true;
        }
        return this.#live.gpu;
    }

    /**
     * Whether the frame's end has work for it: a retired backing waiting
     * for its frame's submit to come back to the pool, or spares waiting
     * to go back to the GPU.
     */
    get retiring(){
        return this.#state.retired.length > 0;
    }

    /** Another number after every write: whether what was read of its bytes still stands. */
    get changes(){
        return this.#state.changes;
    }

    get renames(){
        return this.#state.renames;
    }

    /** What it holds: the live backing's bytes, its copy on the processor, its spares. */
    get held(){
        return { capacity: this.#capacity, shadow: this.#shadow.length,
            spares: this.#state.retired.length, sparesFreed: this.#state.sparesFreed };
    }

    /**
     * @param {number} offset
     * @param {number} length
     * @param {number} flags
     * @returns {import('../contract.js').BufferLock}
     */
    lock(offset, length, flags){
        const renamed = this.#begin(offset, length, flags);
        const lease = this.#state.lease ??= new Lease();
        lease.fill(this.#content, offset, length, flags, renamed);
        this.#state.held = lease;
        return lease;
    }

    /**
     * Before the bytes of a lock held are written: a draw made inside it keeps what it
     * read, the backing renamed under it as for a lock taken now.
     *
     * @param {import('../contract.js').BufferLock} lock
     */
    writeOver(lock){
        if (lock === this.#state.held && this.#state.readCount > 0
            && this.#readUnsubmitted(lock.offset, lock.offset + lock.length))
        {
            this.#state.overwrites++;
            this.#rename();
        }
    }

    /** Whether its copy on the processor has its room, asked for where it has none yet. */
    roomed(){
        try
        {
            return this.#shadowed().length === this.#capacity;
        }
        catch (e){
            if (!refusedRoom(e))
            {
                throw e;
            }
            return false;
        }
    }

    /** What it holds is no draw's to come: those recorded keep what they read. */
    discard(){
        this.#begin(0, this.size, LockFlags.DISCARD);
        this.#touch();
    }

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
        if (!this.#gpuOnly)
        {
            throw new Error('Only a GPU-only buffer is replaced');
        }
        const end = at + length;
        if (at % this.#alignment !== 0 || (this.#keep === false ? at !== 0
            : end % this.#alignment !== 0 && end !== this.size))
        {
            throw new RangeError(`"${this.label}" is written from ${at} to ${end},`
                + ' not whole words');
        }
        if (end > this.size || from + length > bytes.length)
        {
            throw new RangeError(`"${this.label}" is replaced by ${length} bytes from ${from} of`
                + ` ${bytes.length}, more than the ${this.size} it has or the source`);
        }
        if (bytes instanceof GuestSpan)
        {
            verifyGuestRange(bytes.guest, bytes.address + from, length);
        }
        this.#begin(at, length, flags);
        this.#state.lockedBytes += length;
        this.#state.marked += length;
        const whole = length - length % this.#alignment;
        if (whole && bytes instanceof GuestSpan)
        {
            placing = this;
            placedAt = at;
            visitRecordRanges(bytes.guest.foldRuns, bytes.address + from,
                whole / this.#alignment, this.#alignment, place);
            placing = null;
        }
        else if (whole && bytes instanceof Uint8Array)
        {
            this.#maker.queue.writeBuffer(this.#live.gpu, at, bytes, from, whole);
            this.#state.writes++;
        }
        if (whole < length)
        {
            const padded = paddedTail(bytes, from + whole, this.#alignment, from + length);
            this.#maker.queue.writeBuffer(this.#live.gpu, at + whole, padded, 0, this.#alignment);
            this.#state.writes++;
        }
        const sent = Math.ceil(length / this.#alignment) * this.#alignment;
        this.#state.written += sent;
        if (this.#live.from)
        {
            wrote(this.#live, at, at + sent);
        }
        this.#touch();
        this.#maker.onUpload?.(this.label, sent);
    }

    /**
     * Whole words into the backing the draws recorded by now read, where they are to read
     * them: what a frame that is done has brought, before the next is begun.
     *
     * @param {number} at @param {Uint8Array} bytes @param {number} length
     */
    land(at, bytes, length){
        this.flush();
        this.#maker.queue.writeBuffer(this.#live.gpu, at, bytes, 0, length);
        this.#state.writes++;
        this.#state.written += length;
        if (this.#live.from)
        {
            wrote(this.#live, at, at + length);
        }
        if (this.#shadow.length > 0)
        {
            this.#shadow.set(bytes.subarray(0, Math.min(length, this.#shadow.length - at)), at);
        }
    }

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
        if (!this.#state.held || lock !== this.#state.held)
        {
            throw new Error(`Unlock of "${this.label}" without a matching lock`);
        }
        const narrowed = !(/** @type {any} */ (lock).renamed && this.#keep === false);
        const start = lock.offset + (narrowed ? from : 0);
        const end = lock.offset + (narrowed ? to : lock.length);
        this.#state.lockedBytes += lock.length;
        if (end > start)
        {
            this.#rewritten(start, end - start);
        }
        this.#state.held = null;
        this.#touch();
        if (this.#store)
        {
            this.flush();
        }
    }

    /**
     * Bytes a draw about to be recorded reads, put into the live backing: what the
     * program stored in a lock it still holds, or after one. A draw not submitted yet
     * that read other bytes there keeps its own, the backing renamed under it.
     *
     * @param {number} offset @param {Uint8Array} bytes
     */
    rewrite(offset, bytes){
        if (this.#store)
        {
            throw new Error(`"${this.label}" reads its bytes from its store`);
        }
        if (this.#state.readCount > 0 && this.#readUnsubmitted(offset, offset + bytes.length))
        {
            this.#overRead(this.#changesRead(offset, bytes, 0, bytes.length), bytes.length);
        }
        this.#shadowed().set(bytes, offset);
        this.#rewritten(offset, bytes.length);
    }

    /**
     * `rewrite` of bytes that lie in memory, compared where they lie and copied once: a page of
     * the heap's to compare them in took a copy more, with a view made for it.
     *
     * @param {number} offset @param {number} length
     * @param {Pick<import('../../../../system/port.js').Port, 'snapshot' | 'foldRuns'>} memory
     * @param {number} address
     */
    takeIn(offset, length, memory, address){
        if (this.#store)
        {
            throw new Error(`"${this.label}" reads its bytes from its store`);
        }
        if (this.#state.readCount > 0 && this.#readUnsubmitted(offset, offset + length))
        {
            comparing = this;
            comparedAt = offset;
            const changed = memory.foldRuns(address, length, DynamicBuffer.#compare, false);
            comparing = null;
            this.#overRead(changed, length);
        }
        memory.snapshot(address, length, this.#shadowed(), offset);
        this.#rewritten(offset, length);
    }

    /**
     * @param {boolean} changed @param {number} done @param {Uint8Array} bytes
     * @param {number} [from] @param {number} [length]
     */
    static #compare = (changed, done, bytes, from = 0, length = bytes.length)=>changed
        || comparing !== null && comparing.#changesRead(comparedAt + done, bytes, from, length);

    /** About to be written over what a draw not submitted yet reads.
     * @param {boolean} changed  by other bytes @param {number} length */
    #overRead(changed, length){
        if (changed)
        {
            this.#state.overwrites++;
            this.#rename();
        }
        else if (this.#copied)
        {
            this.#copied.sameOver++;
            this.#copied.sameOverBytes += length;
        }
    }

    /**
     * The bytes as the buffer's draws read them: what the unlocks put
     * in, not whatever the program wrote since. A draw the GPU cannot
     * take as it is, rewritten on the CPU, reads them here.
     *
     * @param {number} offset @param {number} length
     * @returns {Uint8Array}
     */
    bytes(offset, length){
        return this.#content.subarray(offset, offset + length);
    }

    /**
     * The same into `into` at `at`, bit for bit: byte by byte for the few of a constant
     * buffer, as a view of each side is more made than moved.
     *
     * @param {number} length @param {Uint8Array} into @param {number} at
     * @param {number} [from]  the first of its bytes
     */
    copyInto(length, into, at, from = 0){
        const bytes = this.#content;
        if (length > MOVED_BY_ONE)
        {
            into.set(bytes.subarray(from, from + length), at);
            return;
        }
        for (let index = 0; index < length; index++)
        {
            into[at + index] = bytes[from + index];
        }
    }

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
        if (this.#state.readIn !== this.#frames.presents)
        {
            this.#state.readIn = this.#frames.presents;
            this.#touch();
        }
        if (start !== undefined && end !== undefined && end > start)
        {
            this.#noteRead(start, end);
        }
    }

    /** A rename from here on belongs to the next frame. */
    markPresent(){
        if (this.#ownFrames)
        {
            this.#frames.presents++;
        }
    }

    /**
     * Each backing to `take`: a recorded draw may still need it through its last frame, `at`.
     *
     * @param {(backing: Backing) => void} take
     */
    release(take){
        this.flush();
        this.#room?.release();
        this.#shadow = EMPTY;
        this.#live.at = this.#frames.presents;
        take(this.#live);
        const state = this.#state;
        while (state.retired.length > 0)
        {
            take(/** @type {Backing} */ (state.retired.shift()));
        }
        this.#state = GONE;
        giveState(state);
    }

    /** A frame was submitted; the backings its draws read are free now. */
    endFrame(){
        if (this.#ownFrames)
        {
            this.#frames.submits++;
            // A frame ended with no present marked was a cut all the same.
            this.#frames.presents = Math.max(this.#frames.presents, this.#frames.submits);
        }
        const submits = this.#frames.submits;
        // Kept in place: a list made again at each buffer's every frame was garbage.
        let kept = 0;
        for (let index = 0; index < this.#state.readCount; index++)
        {
            if (this.#state.reads[index].frame >= submits)
            {
                const one = this.#state.reads[index];
                this.#state.reads[index] = this.#state.reads[kept];
                this.#state.reads[kept++] = one;
            }
        }
        this.#state.readCount = kept;
        const state = this.#state;
        const gap = Math.max(state.gap, state.gapBefore);
        if (submits - state.renamedAt >= Math.min(SPARES_AWAITED, Math.max(SPARE_FRAMES, 2 * gap)))
        {
            this.#freeSpares(this.#free());
        }
        else if (submits - state.judgedAt >= Math.max(SPARES_JUDGED, RENAMES_JUDGED * gap))
        {
            // But as many as a frame of its takes: one frame more on its way to the GPU than of
            // late asks for as many again.
            this.#freeSpares(Math.min(Math.max(0, state.leastFree - state.mostInFrame),
                this.#free()));
            state.mostInFrame = 0;
            state.leastFree = -1;
            state.judgedAt = submits;
        }
    }

    diagnostics(){
        return {
            id: this.#id,
            label: this.label,
            size: this.size,
            // Its owner's bytes: a store may be smaller than the room made for it to grow in.
            asked: this.#store?.size ?? this.size,
            renames: this.#state.renames,
            writes: this.#state.writes,
            written: this.#state.written,
            discards: this.#state.discards,
            hazards: this.#state.hazards,
            overwrites: this.#state.overwrites,
            locked: this.#state.lockedBytes,
            marked: this.#state.marked,
            locks: this.#state.locks,
            wholeLocks: this.#state.wholeLocks,
            pooled: this.#state.retired.length,
            capacity: this.#capacity,
            sparesFreed: this.#state.sparesFreed,
            dirty: this.#state.dirtyStart < 0 ? 0 : this.#state.dirtyEnd - this.#state.dirtyStart,
        };
    }
}

/**
 * @param {DynamicBufferOptions} options  read here, and the caller's to fill again
 * @param {BufferMaker} [maker]  its backend's, one for all of its buffers; `options` say it for one
 *     made alone
 * @param {import('../../../cache/scratch.js').Scratch} [room]
 * @param {DynamicBufferOptions['frames']} [frames]
 * @returns {any}
 */
export const createDynamicBuffer = (options, maker = /** @type {any} */ (options),
    room = options.room, frames = options.frames)=>new DynamicBuffer(options, maker, room, frames);
