/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The graphics worker's transport: a root's calls go to the worker through a
 * Cellar ring (`@bottlify/cellar`) and what the played side says comes back
 * through another, every record built and read where it lies.
 *
 * A record is a body - a batch of calls as `wire.js` writes them, a value the
 * played side says, or where the program's memory lies now - and a tail after it: what it is
 * (`KIND`), a number it carries and the time it was sent at on the clock both
 * threads read. The tail is written as the record ends, so it is the writer's
 * however long the record grew.
 *
 * The writing side builds each record in the ring as Cellar's record held
 * (`hold`); one longer than the ring's longest record goes in parts, which the
 * reader gathers whole in a place of the run's memory (`gatherInto`). A writer
 * of replies never parks the shared graphics thread. A congested root keeps
 * the as-yet unwritten suffix in the run and drains it asynchronously.
 *
 * The reading side gives each record back once done with it: at once for a
 * batch played, or when an answer that views its bytes has settled (`resume`),
 * reading nothing after it meanwhile, as a ring frees only from its head.
 */

import { bufferReaching, GatherRefused, RingClosed, createRingMemory, openRing, ringBytes,
    ringMemoryAt } from '@bottlify/cellar';
import { ByteRange, roomDenied } from '../../../system/byte-range.js';
import { writeRange } from '../../../system/port.js';
import { createWriter } from './wire.js';
import { WRITE_BYTES } from './read-back.js';

export { createRingMemory };

/** When this thread's clock started: read once, each reading is a number on the heap. */
const ORIGIN = typeof performance === 'undefined' ? 0 : performance.timeOrigin;
/**
 * Milliseconds on a clock both threads read alike: each thread's own clock
 * starts when that thread did.
 */
export const sharedNow = ()=>(typeof performance === 'undefined' ? Date.now()
    : ORIGIN + performance.now());

/** Every record's body, and so a batch's bytes, lies at a multiple of this in the ring. */
export const RING_ALIGN = 8;

/**
 * The last frame a device presented. A clear colour of -1 means no clear.
 * @typedef {{ index: number, draws: number, offscreenDraws: number,
 *     offscreenTargets: number, clears: number, clearColor: number,
 *     viewportX: number, viewportY: number, viewportWidth: number,
 *     viewportHeight: number, targetWidth: number, targetHeight: number }} LastFrame
 */

/** @type {(keyof LastFrame)[]} */
export const LAST_FRAME_COLUMNS = [
    'index', 'draws', 'offscreenDraws', 'offscreenTargets', 'clears', 'clearColor',
    'viewportX', 'viewportY', 'viewportWidth', 'viewportHeight', 'targetWidth', 'targetHeight',
];

/**
 * The sender owns a row for each root. A present goes away on the
 * next take, but the counters and the start of the open frame remain here.
 * Counts of -1 distinguish an absent measurement from a measured zero.
 */
export const FRAME = Object.freeze({
    BATCHES: 0, READ: 1, SELF: 2, SWEEPS: 3, SWEEP: 4,
    FRAMES: 5, QUEUE: 6, GPU: 7, REPLAY: 8,
    START_FRAMES: 9, START_QUEUE: 10, START_GPU: 11, START_REPLAY: 12,
    BUFFER_BYTES: 13, TEXTURE_BYTES: 14, BYTES_AT: 15,
    DRAWS: 16, GPU_FRAMES: 17, DEVICE: 18, HAS_LAST: 19, LAST: 20,
});
export const SAMPLE_WORDS = FRAME.LAST + LAST_FRAME_COLUMNS.length;

/**
 * A single doorbell wakes the sender for space in the call ring or a new reply.
 * The worker gives back both rings and the optional write grant when the root ends.
 * @param {{ memory: WebAssembly.Memory,
 *     place: (bytes: number, options?: { name?: string }) => number,
 *     give: (at: number) => void }} run
 * @param {{ calls?: number, replies?: number, write?: boolean }} [capacity]
 */
export function placeRings(run, { calls = CALLS_BYTES, replies = REPLIES_BYTES,
    write = false } = {})
{
    const callsAt = run.place(ringBytes({ capacity: calls }), { name: 'calls' });
    let repliesAt = -1;
    let writeAt = -1;
    try
    {
        repliesAt = run.place(ringBytes({ capacity: replies }), { name: 'calls' });
        if (write)
        {
            writeAt = run.place(WRITE_BYTES, { name: 'calls' });
            new Uint8Array(bufferReaching(run.memory, writeAt + WRITE_BYTES), writeAt, WRITE_BYTES)
                .fill(0);
        }
        // Placement can grow memory. Use the same view for both headers so
        // Cellar can locate the reply ring's own bell from either offset.
        const memory = bufferReaching(run.memory, Math.max(callsAt
            + ringBytes({ capacity: calls }), repliesAt + ringBytes({ capacity: replies })));
        if (typeof SharedArrayBuffer === 'undefined' || !(memory instanceof SharedArrayBuffer))
        {
            throw new TypeError('remote: graphics rings need shared memory');
        }
        const back = createRingMemory({ capacity: replies, align: RING_ALIGN, memory,
            at: repliesAt });
        const out = createRingMemory({ capacity: calls, align: RING_ALIGN, memory,
            at: callsAt, roomBell: back.bell });
        const places = [callsAt, repliesAt];
        if (writeAt >= 0)
        {
            places.push(writeAt);
        }
        return { calls: out, replies: back, places,
            write: writeAt < 0 ? undefined : { at: writeAt, memory: run.memory } };
    }
    catch (e){
        if (writeAt >= 0)
        {
            run.give(writeAt);
        }
        if (repliesAt >= 0)
        {
            run.give(repliesAt);
        }
        run.give(callsAt);
        throw e;
    }
}

/**
 * Each header names its own bell and the bell to ring for room.
 *
 * @param {WebAssembly.Memory | SharedArrayBuffer} memory @param {number[]} places
 * @returns {RootRings}
 */
export function ringsAt(memory, [calls, replies, at]){
    return { calls: ringMemoryAt(memory, calls), replies: ringMemoryAt(memory, replies),
        write: at === undefined ? undefined : { at, memory } };
}

/**
 * @typedef {{ calls: import('@bottlify/cellar').RingMemory,
 *     replies: import('@bottlify/cellar').RingMemory,
 *     write?: import('./read-back.js').Place | undefined }} RootRings
 */

/** What a record is. */
export const KIND = Object.freeze({
    /** a batch of calls (`wire.js`) */
    BATCH: 1,
    /** the program's memory grew: where it lies in the run's from here on, and its length */
    GREW: 3,
    /** a value the played side says (`createWriter`'s `value`) */
    VALUE: 4,
    /** A guest destination and the bytes to write there, borrowed while consumed. */
    WRITE_BACK: 5,
    /** A played frame's number, clock words and optional device figures. */
    PRESENT: 6,
    /** What another root's calls after this follow, and what this one's do (`order.js`). */
    PASSED: 7,
    FOLLOWS: 8,
});

/**
 * The bytes of a root's ring of calls: a record is held whole in up to half of
 * it (Cellar's `maxRecord`), so 2 MiB holds the batches of a frame -- tens of
 * kilobytes each, two or three a frame in a steady run. A longer one, a
 * texture's upload, goes as parts.
 */
export const CALLS_BYTES = 2 << 20;

/** The bytes of a root's ring back: answers, presents and diagnostics, a few a frame. */
export const REPLIES_BYTES = 256 << 10;

const NO_BYTES = new Uint8Array(0);

/** A wait for room in a ring this long is counted apart: the other side stood. */
const LONG_WAIT_MS = 1000;

/** A record's tail: its kind, its number, its time. */
const TAIL = 16;

/** The bytes a side that defers its replies holds from the start for why it failed, and how much
 * of that text goes: a character is three bytes at most. */
const LAST_WORDS_BYTES = 8192;
const LAST_WORDS = 2500;

/** @param {import('@bottlify/cellar').Ring} ring */
const checkAlign = ring=>{
    if (ring.align !== RING_ALIGN)
    {
        throw new Error(`remote: a root's ring lays its records at multiples of ${RING_ALIGN}`
            + ` (createRingMemory's align), this one at ${ring.align}`);
    }
};

/** @param {GatherRun | null} run @returns {ByteRange | null}  none where it is short already */
const lastWordsOf = run=>{
    const range = run && new ByteRange(run);
    try
    {
        range?.reserve(LAST_WORDS_BYTES);
        return range;
    }
    catch (e){
        if (!roomDenied(e))
        {
            throw e;
        }
        return null;
    }
};

/**
 * What closes a ring once its queued writes are done.
 * @param {{ close(after?: () => void): void }} side @param {(() => void) | undefined} after
 */
const closingOf = (side, after)=>()=>side.close(after);

/**
 * Only worker replies can defer an unfinished record in the run.
 * @param {import('@bottlify/cellar').RingMemory} memory
 * @param {{ strings?: number, whileFull?: (() => void) | null, now?: () => number,
 *     identity?: import('@bottlify/cellar').Identity, replies?: GatherRun | null,
 *     outside?: import('./read-back.js').Outside }} [options]
 *     `whileFull` services calls during a wait and requires a room bell. `outside`: how a wait
 *     for room is made. What is written then is never a view of the program's memory: that goes
 *     by its address (`GuestSpan`), read once there is room.
 */
export function openRingOut(memory, { strings = Infinity, whileFull = null, identity,
    now = ()=>performance.now(), replies = null, outside = wait=>wait() } = {})
{
    const ring = openRing(memory, identity && { side: 'writer', identity });
    checkAlign(ring);
    const { record } = ring;
    const words = new DataView(ring.bytes.buffer, ring.bytes.byteOffset, ring.bytes.byteLength);
    /** What a wait for room serves, made once. */
    const serving = whileFull ? { serve: whileFull } : undefined;
    let closed = false;
    /** What a wait for room is of, which makes no closure of a write. */
    let wanted = 0;
    /** @type {Uint8Array} */
    let left = NO_BYTES;
    const reserving = ()=>record.reserveWaiting(wanted, Infinity, record.maxField, serving);
    const writing = ()=>record.writeWaiting(left, Infinity, serving);
    /**
     * Records published and those that went in more than one part, the waits for room, their
     * milliseconds in all and of the longest, and those past `LONG_WAIT_MS`.
     */
    const figures = { records: 0, parts: 0, waited: 0, waitedMs: 0, waitedMost: 0,
        waitedLong: 0 };

    /**
     * The ring found closed - by the played side, or by the run for a played side that
     * ended: the record held is given up, and the write that met it thrown, as a call
     * after the played side ended has nowhere to go.
     *
     * @param {unknown} e @returns {never}
     */
    const ended = e=>{
        if (!(e instanceof RingClosed) && !closed)
        {
            // The ring stays open: a reply refused room may go later, and why this side fails
            // has to be read.
            if (replies)
            {
                writer.drop();
                abandon();
            }
            throw e;
        }
        if (!closed)
        {
            closed = true;
            writer.drop();
            ring.close();
        }
        throw new Error('remote: the ring to the played side is closed');
    };
    /** @param {number} started */
    const waited = started=>{
        const ms = now() - started;
        figures.waited++;
        figures.waitedMs += ms;
        figures.waitedMost = Math.max(figures.waitedMost, ms);
        figures.waitedLong += ms > LONG_WAIT_MS ? 1 : 0;
    };
    // A reply may have already published several parts. Continue that very
    // record before starting the next one, preserving the writer's dictionary.
    /** @type {ByteRange | null} */
    let pending = null;
    let prefix = 0;
    /** The bytes the reply that last asked the run for memory had come to. */
    let refused = 0;
    /** @type {ByteRange[]} */
    const queue = [];
    /** @type {Promise<void> | null} */
    let flushing = null;
    /** Held for the last message, which has to go where the run has no memory left. */
    let spare = lastWordsOf(replies);
    /** Whether the last message is being written, or was. */
    let last = false;
    /** @param {number} length */
    const defer = length=>{
        if (!pending)
        {
            prefix = queue.length ? 0 : record.length();
            pending = last && spare ? spare : new ByteRange(/** @type {GatherRun} */ (replies));
            spare = pending === spare ? null : spare;
        }
        const needed = pending.used + length;
        if (needed > pending.bytes.length)
        {
            refused = prefix + needed + TAIL;
            pending.reserve(Math.max(128, needed + TAIL, pending.used * 2));
        }
        sink.bytes = pending.bytes;
        return pending.used;
    };
    const abandon = ()=>{
        if (pending)
        {
            pending.dispose();
            pending = null;
            sink.bytes = ring.bytes;
        }
        // A queued record owns the ring until its suffix drains.
        if (!queue.length)
        {
            record.abandon();
        }
    };
    /** @type {import('./wire.js').WriterSink} */
    const sink = {
        bytes: ring.bytes,
        record: !replies ? record : {
            maxField: record.maxField,
            hold(){
                if (!queue.length)
                {
                    record.hold();
                }
            },
            granted: ()=>pending ? pending.bytes.length - pending.used : record.granted(),
            length: ()=>pending ? prefix + pending.used : queue.length ? 0 : record.length(),
            wrote(n){
                if (pending)
                {
                    pending.used += n;
                    return;
                }
                record.wrote(n);
            },
            abandon,
        },
        room(length){
            if (closed)
            {
                ended(null);
            }
            try
            {
                if (pending || queue.length)
                {
                    return defer(length);
                }
                let at = record.reserve(length, record.maxField);
                if (at < 0)
                {
                    if (replies)
                    {
                        return defer(length);
                    }
                    const started = now();
                    wanted = length;
                    at = outside(reserving);
                    waited(started);
                    if (at < 0)
                    {
                        throw new RingClosed();
                    }
                }
                return at;
            }
            catch (e){
                return ended(e);
            }
        },
        run(bytes){
            if (closed)
            {
                ended(null);
            }
            try
            {
                const went = pending || queue.length ? 0 : record.write(bytes);
                if (went < bytes.length)
                {
                    const rest = bytes.subarray(went);
                    if (replies)
                    {
                        const at = defer(rest.length);
                        writeRange(sink.bytes, at, rest);
                        sink.record.wrote(rest.length);
                        return;
                    }
                    const started = now();
                    left = rest;
                    const sent = outside(writing);
                    left = NO_BYTES;
                    waited(started);
                    if (!sent)
                    {
                        throw new RingClosed();
                    }
                }
            }
            catch (e){
                ended(e);
            }
        },
    };
    const writer = createWriter(sink, { strings });

    const flush = async()=>{
        const started = now();
        try
        {
            while (queue.length)
            {
                const next = queue[0];
                if (!await record.writeWaitingAsync(next.result()) || closed)
                {
                    break;
                }
                record.end();
                figures.records++;
                if (record.parts() > 1)
                {
                    figures.parts++;
                }
                next.dispose();
                queue.shift();
            }
        }
        catch (e){
            // A closed reply ring also wakes the sender and settles its calls.
            if (!(e instanceof RingClosed))
            {
                console.error(e);
            }
            closed = true;
            ring.close();
        }
        finally
        {
            waited(started);
            for (const range of queue)
            {
                range.dispose();
            }
            queue.length = 0;
            flushing = null;
        }
    };

    /**
     * Ends the record the writer began with its tail, published.
     *
     * @param {number} kind @param {number} number
     * @param {number} [time]  now, read here: a time handed on is an object of V8's at each call
     */
    const end = (kind, number, time)=>{
        const at = sink.room(TAIL);
        const tail = pending ? new DataView(sink.bytes.buffer, sink.bytes.byteOffset) : words;
        tail.setUint32(at, kind, true);
        tail.setUint32(at + 4, number, true);
        tail.setFloat64(at + 8, time === undefined ? sharedNow() : time, true);
        sink.record.wrote(TAIL);
        if (pending)
        {
            queue.push(pending);
            writer.sent();
            pending = null;
            sink.bytes = ring.bytes;
            flushing ??= flush();
            return;
        }
        try
        {
            record.end();
        }
        catch (e){
            ended(e);
        }
        writer.sent();
        figures.records++;
        if (record.parts() > 1)
        {
            figures.parts++;
        }
    };
    /** A record of its own begun: the writer holds nothing. @param {string} what */
    const begin = what=>{
        if (!writer.empty())
        {
            throw new Error(`remote: ${what} in the middle of a batch`);
        }
        writer.drop();
        sink.record.hold();
    };

    return {
        /** The writer a batch or a value is written with, in place in the ring. */
        writer,
        /**
         * Whether a reply refused room may be written again: one the ring holds whole once the
         * reader made room, a longer one only where the run has memory for it, asked for here,
         * as each try leaves a cut record behind.
         */
        roomAgain(){
            if (refused <= ring.maxRecord || !replies)
            {
                return true;
            }
            const probe = new ByteRange(replies);
            try
            {
                probe.reserve(refused);
                return true;
            }
            catch (e){
                if (!roomDenied(e))
                {
                    throw e;
                }
                return false;
            }
            finally
            {
                probe.dispose();
            }
        },
        /** Whether the reply refused last is longer than the ring holds whole. */
        refusedLong: ()=>refused > ring.maxRecord,
        /** Whether the last reply is still awaiting publication. */
        deferred: ()=>queue.length > 0,

        /**
         * Publishes what the writer holds as one record of `kind`, sent now or at
         * `time`. Answers its bytes; nothing written, nothing sent.
         *
         * @param {number} kind @param {number} [time]
         * @returns {number}
         */
        publish(kind, time){
            if (writer.empty())
            {
                writer.drop();
                return 0;
            }
            const length = writer.finish();
            end(kind, 0, time);
            return length;
        },

        /**
         * The last message after a failure must stand alone. The discarded record
         * may have numbered strings and shapes the reader will never see.
         * @param {{ type: string, message: string }} message @param {number} time
         */
        fail(message, time){
            writer.drop();
            last = true;
            const alone = createWriter(sink, { strings: 0 });
            alone.value({ ...message, message: message.message.slice(0, LAST_WORDS) },
                ()=>undefined);
            alone.finish();
            end(KIND.VALUE, 0, time);
        },

        /**
         * Puts `bytes` in as one record of `kind`, sent at `time`, waiting for
         * room as a batch does. The writer must hold nothing unpublished. For
         * records made elsewhere -- a capture's, played again.
         *
         * @param {number} kind @param {Uint8Array} bytes @param {number} time
         */
        put(kind, bytes, time){
            if (closed)
            {
                return;
            }
            begin('a record put');
            if (!queue.length)
            {
                record.expect(bytes.length + TAIL);
            }
            if (bytes.length > 0)
            {
                sink.run(bytes);
            }
            end(kind, 0, time);
        },

        /**
         * A mark among the records, after every one published so far: what
         * the reader is told in order with them. The writer must hold
         * nothing unpublished.
         *
         * @param {number} number @param {number} kind
         */
        mark(number, kind){
            if (closed)
            {
                return;
            }
            begin('a mark');
            end(kind, number, 0);
        },

        /**
         * The program's memory grown to `length` bytes at `at` of the run's, among the records
         * in its order (`KIND.GREW`). The writer must hold nothing unpublished.
         *
         * @param {number} at @param {number} length
         */
        grew(at, length){
            if (closed)
            {
                return;
            }
            if (!writer.empty())
            {
                throw new Error('remote: a growth in the middle of a batch');
            }
            writer.f64(at);
            writer.f64(length);
            writer.finish();
            end(KIND.GREW, 0, 0);
        },

        /** What `figures` above counts, as it stands. */
        figures: ()=>({ ...figures }),

        /** Whether either side closed the ring. */
        closed: ()=>closed || ring.closed() || ring.otherGone(),

        /**
         * Closed at once, but for why this side failed where it still waits for room.
         * @param {() => void} [after]  once no queued write can touch the ring
         */
        close(after){
            if (last && flushing && !closed)
            {
                flushing.then(closingOf(this, after));
                return;
            }
            spare?.dispose();
            spare = null;
            if (!closed)
            {
                closed = true;
                writer.drop();
                pending?.dispose();
                pending = null;
                ring.close();
            }
            if (after && flushing)
            {
                flushing.then(after);
            }
            else
            {
                after?.();
            }
        },
    };
}

/**
 * The place of the run's memory a reader gathers a record that came in parts in:
 * `run.place`, `run.give` and the memory they place in.
 *
 * @typedef {{ memory: WebAssembly.Memory, place: import('@bottlify/cellar').MemoryHandle['place'],
 *     give: (at: number) => void, identity?: import('@bottlify/cellar').Identity }} GatherRun
 */

/** What a wait is that a kept function is called after (`readOn`). */
const GOES_ON = Symbol('goes on');

/** How long a record waits for a place to be gathered in, and how often it is asked for. */
export const GATHER_ROOM_MS = 10_000;
export const GATHER_LOOK_MS = 10;

/**
 * The reading side of a ring. `take` is handed each record's kind, buffer, place,
 * length, number and time; a record in parts whole, gathered in a place of `run`'s
 * memory placed at the first, anew when one outgrows it, given back at `close`. `take`
 * answers false to keep the record past its call, until `resume`. One whose handling may wait for
 * what comes after it lets the record go first (`letGo`).
 *
 * @param {import('@bottlify/cellar').RingMemory} memory
 * @param {(kind: number, buffer: ArrayBufferLike, start: number, length: number,
 *     number: number, timeAt: number, words: DataView) => boolean | void} take  the record's time
 *     is the 64-bit float at `timeAt` of `words`, for who asks
 * @param {GatherRun | null} [run]  where a record in parts is gathered; none refuses one
 * @param {import('@bottlify/cellar').Identity} [identity]  also for a loopback without gathering
 */
export function openRingIn(memory, take, run = null, identity = run?.identity){
    const ring = openRing(memory, identity && { side: 'reader', identity });
    checkAlign(ring);
    const words = new DataView(ring.bytes.buffer, ring.bytes.byteOffset, ring.bytes.byteLength);
    /** The tail of a record gathered from parts is read through a view of its place, made once for it. */
    let gathered = ring.bytes;
    let gatheredWords = words;
    /** Where a record in parts is gathered, and its bytes: none until one comes. */
    let gatherAt = -1;
    let gatherBytes = 0;
    /** Since when there was no memory to gather the next record in; -1 while there is. */
    let refusedAt = -1;
    /** Whether a record taken is kept past its call. */
    let held = false;
    /** Whether `take` has a record: a drain made from inside it would be given the same one. */
    let taking = false;
    /** What the serving loop waits on while a record is held. @type {(() => void) | null} */
    let resumed = null;
    /** @type {Promise<void> | null} */
    let pending = null;
    // A replay driving the ring itself has to await the same release as serve().
    const released = ()=>{
        if (!held || gone)
        {
            return null;
        }
        pending ??= new Promise(resolve=>{
            resumed = ()=>{
                pending = null;
                resolve(undefined);
            };
        });
        return pending;
    };
    let serving = false;
    let gone = false;
    let heldBatch = false;
    /** @type {(() => void) | undefined} */
    let returned;
    const giveBack = ()=>{
        if (gatherAt >= 0 && run)
        {
            run.give(gatherAt);
            gatherAt = -1;
        }
        returned?.();
        returned = undefined;
    };

    /**
     * The next record, gathered whole where it came in parts: the place to gather it in
     * sized from a known length, growing geometrically as a streamed record outgrows
     * it, what was gathered taken along (Cellar refuses such a record with the part not
     * taken, so it is read again).
     */
    const peek = ()=>{
        for (;;)
        {
            try
            {
                return ring.peekAt();
            }
            catch (e){
                if (!run || !(e instanceof GatherRefused))
                {
                    throw e;
                }
                const bytes = e.exact ? e.need : Math.max(e.need, gatherBytes * 2, ring.capacity);
                const at = run.place(bytes, { name: 'calls' });
                try
                {
                    ring.gatherInto({ memory: run.memory, at, bytes });
                }
                catch (_e){
                    run.give(at);
                    throw _e;
                }
                if (gatherAt >= 0)
                {
                    run.give(gatherAt);
                }
                gatherAt = at;
                gatherBytes = bytes;
            }
        }
    };

    /**
     * `peek`, and null while there is no memory to gather the record in: it lies in the ring
     * and is read by a later look, as a root ended for it is every picture of the program's
     * lost. Past `GATHER_ROOM_MS` the refusal is the reader's end, thrown.
     */
    const peekInRoom = ()=>{
        try
        {
            const next = peek();
            refusedAt = -1;
            return next;
        }
        catch (e){
            const at = performance.now();
            if (!roomDenied(e) || (refusedAt >= 0 && at - refusedAt >= GATHER_ROOM_MS))
            {
                throw e;
            }
            refusedAt = refusedAt < 0 ? at : refusedAt;
            return null;
        }
    };

    /**
     * Takes the records there are, `most` at the most, until one is held:
     * how many. None from inside `take`, whose record is the ring's next still.
     *
     * @param {number} [most]
     * @returns {number}
     */
    const drain = (most = Infinity)=>{
        let count = 0;
        while (!held && !taking && count < most)
        {
            if (gone)
            {
                break;
            }
            const next = peekInRoom();
            if (!next)
            {
                break;
            }
            count++;
            const { bytes, at, length } = next;
            if (bytes !== ring.bytes && bytes !== gathered)
            {
                gathered = bytes;
                gatheredWords = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
            }
            const tail = at + length - TAIL;
            const read = bytes === ring.bytes ? words : gatheredWords;
            const kind = read.getUint32(tail, true);
            let taken;
            let mine;
            taking = true;
            try
            {
                taken = take(kind, bytes.buffer, bytes.byteOffset + at, length - TAIL,
                    read.getUint32(tail + 4, true), tail + 8, read);
            }
            finally
            {
                mine = taking;
                taking = false;
            }
            if (gone)
            {
                break;
            }
            if (taken === false)
            {
                held = true;
                heldBatch = kind === KIND.BATCH;
                break;
            }
            if (mine)
            {
                ring.release();
            }
        }
        return count;
    };
    /** `take` has all it needs of its record: it leaves the ring now, and those after it may come. */
    const letGo = ()=>{
        if (taking && !gone)
        {
            taking = false;
            ring.release();
        }
    };

    /**
     * Reads as `serve` does until there is something to wait for: a promise of it, or
     * `GOES_ON` where `goOn` is called after it, as at nearly every wait; null once the ring is
     * closed and read to its end.
     *
     * @param {() => void} goOn @param {(error: unknown) => void} failed
     * @returns {Promise<unknown> | typeof GOES_ON | null}
     */
    const readOn = (goOn, failed)=>{
        for (;;)
        {
            if (gone)
            {
                return null;
            }
            if (held)
            {
                return released();
            }
            const seen = ring.bell.seen();
            // A record a task, as a batch a message was: the thread's other tasks run between
            // two - the GPU's count of an occlusion query the program spins on, a present's
            // end - rather than once a whole run of batches is played. Played back to back, a
            // worker-bound program's frames came unevenly (a frame's present gaps p90 13-14 ms
            // against 9.5-10).
            if (drain(1) > 0)
            {
                if (!gone && !held && ring.held() > 0)
                {
                    ring.bell.turnThen(goOn);
                    return GOES_ON;
                }
            }
            else if (refusedAt >= 0)
            {
                // Memory given back rings no bell of this ring's.
                return new Promise(resolve=>setTimeout(resolve, GATHER_LOOK_MS));
            }
            else if (ring.closed() || ring.otherGone())
            {
                // Records written before the close are still read.
                drain();
                if (!held && refusedAt < 0)
                {
                    return null;
                }
            }
            // Null as it sleeps, and how it ended where it need not.
            else if (ring.waitBellThen(seen, undefined, goOn, failed) === null)
            {
                return GOES_ON;
            }
        }
    };

    return {
        drain,
        letGo,
        released,
        /** Whether a record is being taken now: no other can be until it was. */
        taking: ()=>taking,

        /** Gives back the record `take` kept, and goes on reading. */
        resume(){
            if (!held)
            {
                return;
            }
            held = false;
            heldBatch = false;
            if (gone)
            {
                giveBack();
                return;
            }
            ring.release();
            if (resumed)
            {
                const wake = resumed;
                resumed = null;
                wake();
            }
            else if (!serving)
            {
                drain();
            }
        },

        /**
         * Takes the records as they come, on the event loop, until the ring
         * is closed and every record written before is taken.
         *
         * @returns {Promise<void>}
         */
        serve(){
            serving = true;
            return new Promise((resolve, reject)=>{
                // One function kept for every wait, called by the doorbell itself: a promise a
                // wait, and one more over it, was a megabyte a minute of a game standing still.
                const goOn = ()=>{
                    try
                    {
                        const wait = readOn(goOn, reject);
                        if (wait === GOES_ON)
                        {
                            return;
                        }
                        if (wait !== null)
                        {
                            wait.then(goOn, reject);
                            return;
                        }
                    }
                    catch (e){
                        reject(e);
                        return;
                    }
                    serving = false;
                    resolve(undefined);
                };
                goOn();
            });
        },

        /** The doorbell's count, read before a `drain` that `wait` follows. */
        seen: ()=>ring.bell.seen(),

        /**
         * Blocks until a record may have come since `seen`, `timeoutMs` at most, serving
         * what the thread serves meanwhile (Cellar's `serveWhileWaiting`): for a thread that
         * may block. A look apart at most while a record waits for memory, whose coming back
         * rings no bell.
         *
         * @param {number} seen @param {number} timeoutMs
         */
        wait: (seen, timeoutMs)=>ring.waitBell(seen,
            refusedAt < 0 ? timeoutMs : Math.min(timeoutMs, GATHER_LOOK_MS)),

        /** Whether the other side's thread was said gone, not only its end closed. */
        otherGone: ()=>ring.otherGone(),

        /** Whether a record is kept past its taking, or written and not taken yet. */
        unread: ()=>held || ring.held() > 0,

        /** Whether either side closed the ring. */
        closed: ()=>gone || ring.closed() || ring.otherGone(),

        /**
         * Release the ranges once the last batch has no readers. A mark
         * waits only for a memory update and holds no views.
         * @param {() => void} [after]
         */
        close(after){
            if (gone)
            {
                return;
            }
            gone = true;
            resumed?.();
            resumed = null;
            ring.close();
            returned = after;
            if (!heldBatch)
            {
                held = false;
                giveBack();
            }
        },
    };
}
