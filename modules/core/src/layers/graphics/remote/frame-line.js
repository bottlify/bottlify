/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The frames a producer - the graphics worker, a process's own surfaces
 * (`host/process.worker.js`) - hands the thread that shows them, and that
 * thread's answer that it showed one, in memory the two share: a Cellar ring
 * (`@bottlify/cellar`) of fixed records the producer writes in place and the
 * showing thread reads in place, and a word the showing thread publishes the
 * serial of each frame it showed in, which the producer waits on.
 *
 * Each frame and each answer was a message: an object built, cloned across,
 * and a task in the other thread's queue behind whatever it was doing - a
 * keeper request through JSON measured 26-27 us against 1.8-2.6 us binary in
 * shared memory, and the answer, a message, waited behind every batch a busy
 * worker had yet to play. Here neither side makes anything per frame.
 *
 * What still crosses as a message, once: the line itself (the showing thread
 * makes it, `createFrameLine`), and each memory a frame's bytes lie in, the
 * first time a frame uses it (`openFrameLineOut`'s `announce`): a record names
 * its bytes by that memory's number and their place in it. A picture
 * (ImageBitmap) is not bytes in shared memory and only a message carries one;
 * its answer comes back here all the same.
 */

import {
    RingClosed, createRingMemory, openRing, publish, waitForAsync, wake,
} from '@bottlify/cellar';
import { sharedNow } from './channel.js';

/** What a record is. */
export const FRAME = Object.freeze({
    /** a frame presented, counted, without its picture */
    COUNT: 1,
    /** a frame's bytes, in a memory the producer announced */
    PIXELS: 2,
});

/** The formats a frame is written in, by their number in a record. */
const FORMATS = Object.freeze(['bgra8unorm', 'rgba8unorm', 'bgra8unorm-srgb', 'rgba8unorm-srgb',
    'rgba16float', 'rgb10a2unorm']);

/** A record's bytes: the fields below, a multiple of eight. */
const RECORD = 88;
/** Room for some 700 records: one frame in flight, or a run of counted ones the reader is behind on. */
export const FRAME_LINE_BYTES = 64 << 10;

/** The words: the serial shown last, the waits asleep on it, whether the line is closed. */
const SHOWN = 0;
const SLEEPS = 1;
const CLOSED = 2;
/** The float after the words: when the frame shown last was, on the clock both read. */
const AT = 2;
const WORDS_BYTES = 24;

/**
 * @typedef {{ ring: import('@bottlify/cellar').RingMemory, words: Int32Array }} FrameLine
 *     what the two threads share: the ring of frames and the shown word
 */

/**
 * A frame as a record holds it; one object, refilled for every record.
 *
 * @typedef {Object} FrameRecord
 * @property {number} kind  `FRAME`
 * @property {number} serial  the number its answer names; 0 for a counted one
 * @property {number} frameIndex
 * @property {number | undefined} source  the process it was drawn for
 * @property {number} dropped  frames presented and replaced before one was sent
 * @property {number} width @property {number} height @property {number} bytesPerRow
 * @property {string} format
 * @property {Uint8Array | undefined} pixels  the whole memory the bytes lie in
 * @property {number} pixelsOffset  where in it they begin
 * @property {number | undefined} sentAt  when it went, on the clock both read
 * @property {number | undefined} waitedMs  how long it waited there, presented, to go
 * @property {{ count: number, ms: number, maxMs: number, early: number } | undefined} back
 *     the answers' way back, as the producer timed them
 */

/** The line a producer and a showing thread share, made by the showing thread. @returns {FrameLine} */
export function createFrameLine(){
    return { ring: createRingMemory(FRAME_LINE_BYTES),
        words: new Int32Array(new SharedArrayBuffer(WORDS_BYTES)) };
}

/**
 * Whether `value` is a line `createFrameLine` made, as it crosses: refused
 * loudly otherwise by the side opening it.
 *
 * @param {any} value
 * @returns {value is FrameLine}
 */
const isLine = value=>value?.words instanceof Int32Array
    && typeof SharedArrayBuffer === 'function'
    && value.words.buffer instanceof SharedArrayBuffer && value.words.byteLength === WORDS_BYTES
    && typeof value.ring === 'object' && value.ring !== null;

/**
 * The showing thread's side: the records as they come, each handed to
 * `take`, and the answer that one was shown.
 *
 * @param {FrameLine} line
 * @param {(frame: FrameRecord) => void} take
 */
export function openFrameLineIn(line, take){
    if (!isLine(line))
    {
        throw new TypeError('not a frame line (createFrameLine)');
    }
    const ring = openRing(line.ring);
    const view = new DataView(ring.bytes.buffer, ring.bytes.byteOffset, ring.bytes.byteLength);
    const { words } = line;
    const times = new Float64Array(words.buffer);
    /** The memories the producer announced, by their number. @type {Map<number, Uint8Array>} */
    const memories = new Map();
    /** What a record is read into. @type {FrameRecord} */
    const frame = { kind: 0, serial: 0, frameIndex: 0, source: undefined, dropped: 0, width: 0,
        height: 0, bytesPerRow: 0, format: '', pixels: undefined, pixelsOffset: 0,
        sentAt: undefined, waitedMs: undefined, back: undefined };
    const back = { count: 0, ms: 0, maxMs: 0, early: 0 };
    /** What a record waiting for its memory's announcement wakes. @type {(() => void) | null} */
    let announced = null;
    let closed = false;

    /**
     * Reads the record at `at` into `frame` and hands it on; false where its
     * memory has not been announced yet, which leaves it in the ring.
     *
     * @param {number} at
     */
    const read = at=>{
        const kind = view.getUint32(at, true);
        frame.kind = kind;
        frame.frameIndex = view.getUint32(at + 8, true);
        const source = view.getInt32(at + 12, true);
        frame.source = source < 0 ? undefined : source;
        if (kind === FRAME.COUNT)
        {
            frame.serial = 0;
            frame.pixels = undefined;
            frame.sentAt = undefined;
            frame.waitedMs = undefined;
            frame.back = undefined;
            take(frame);
            return true;
        }
        if (kind !== FRAME.PIXELS)
        {
            throw new Error(`a frame line's record of kind ${kind}, which no producer writes`);
        }
        const memory = memories.get(view.getUint32(at + 36, true));
        if (!memory)
        {
            return false;
        }
        frame.serial = view.getUint32(at + 4, true);
        frame.dropped = view.getUint32(at + 16, true);
        frame.width = view.getUint32(at + 20, true);
        frame.height = view.getUint32(at + 24, true);
        frame.bytesPerRow = view.getUint32(at + 28, true);
        frame.format = FORMATS[view.getUint32(at + 32, true)];
        frame.pixels = memory;
        frame.pixelsOffset = view.getUint32(at + 40, true);
        frame.sentAt = view.getFloat64(at + 48, true);
        frame.waitedMs = view.getFloat64(at + 56, true);
        back.count = view.getUint32(at + 64, true);
        back.early = view.getUint32(at + 68, true);
        back.ms = view.getFloat64(at + 72, true);
        back.maxMs = view.getFloat64(at + 80, true);
        frame.back = back;
        take(frame);
        return true;
    };

    /** Takes what there is; false where a record waits for its memory. */
    const drain = ()=>{
        for (let record = ring.peek(); record; record = ring.peek())
        {
            if (!read(record.byteOffset - ring.bytes.byteOffset))
            {
                return false;
            }
            ring.release();
        }
        return true;
    };

    return {
        drain,

        /**
         * Takes the records as they come, on the event loop, until the line
         * is closed and every record written before is taken.
         *
         * @returns {Promise<void>}
         */
        async serve(){
            for (;;)
            {
                const seen = ring.bell.seen();
                const ended = ring.closed();
                if (!drain())
                {
                    if (closed)
                    {
                        return;
                    }
                    await new Promise(resolve=>{
                        announced = ()=>resolve(undefined);
                    });
                    continue;
                }
                if (ended)
                {
                    return;
                }
                await ring.bell.waitAsync(seen);
            }
        },

        /**
         * A memory frames' bytes lie in, as the producer numbered it
         * (`announce`): a record waiting for it is read.
         *
         * @param {number} number @param {SharedArrayBuffer} memory
         */
        adopt(number, memory){
            if (typeof SharedArrayBuffer !== 'function' || !(memory instanceof SharedArrayBuffer))
            {
                throw new TypeError(`frame memory ${number} is not shared memory`);
            }
            memories.set(number, new Uint8Array(memory));
            const wakeUp = announced;
            announced = null;
            wakeUp?.();
        },

        /**
         * The answer: the frame `serial` was shown, now.
         *
         * @param {number} serial
         */
        shown(serial){
            times[AT] = sharedNow();
            publish(words, SHOWN, serial, SLEEPS);
        },

        /** Ends the line for both sides: the producer's waits end, its records go nowhere. */
        close(){
            closed = true;
            ring.close();
            Atomics.store(words, CLOSED, 1);
            wake(words, SHOWN, SLEEPS);
            const wakeUp = announced;
            announced = null;
            wakeUp?.();
        },
    };
}

/**
 * The producer's side: a record filled in place and written, and the answers
 * as the showing thread publishes them.
 *
 * @param {FrameLine} line
 * @param {Object} options
 * @param {(serial: number, at: number) => void} options.shown  the showing thread
 *     showed every frame up to `serial` (as far as the producer waits on: see
 *     `watch`), at `at` on the clock both read
 * @param {(number: number, memory: SharedArrayBuffer) => void} options.announce
 *     a memory a frame's bytes lie in, met for the first time, by the number
 *     records name it with: to cross once, ahead of the record, as a message
 */
export function openFrameLineOut(line, { shown, announce }){
    if (!isLine(line))
    {
        throw new TypeError('not a frame line (createFrameLine)');
    }
    const ring = openRing(line.ring);
    const view = new DataView(ring.bytes.buffer);
    const { words } = line;
    const times = new Float64Array(words.buffer);
    /** The memories announced, by themselves: their numbers. @type {Map<ArrayBufferLike, number>} */
    const numbers = new Map();
    /**
     * Records that found the ring full, oldest first, copied: a reader behind
     * by a whole ring of counted frames. Written before any newer one.
     *
     * @type {Uint8Array[]}
     */
    const behind = [];
    let flushing = false;
    let ended = false;
    /** The serial the producer waits to see shown, and whether a wait is out. */
    let watched = 0;
    let watching = false;

    /** @param {import('@bottlify/cellar').WaitEnd} end */
    const settled = end=>{
        if (end === 'closed')
        {
            watching = false;
            return;
        }
        look();
    };
    const look = ()=>{
        const seen = Atomics.load(words, SHOWN);
        if (((seen - watched) | 0) >= 0)
        {
            watching = false;
            shown(seen, times[AT]);
            return;
        }
        if (Atomics.load(words, CLOSED) !== 0)
        {
            watching = false;
            return;
        }
        waitForAsync(words, SHOWN, seen, SLEEPS, Infinity, CLOSED).then(settled);
    };

    /** The record the next write sends, filled by the producer. */
    const record = { serial: 0, frameIndex: 0, source: -1, dropped: 0, width: 0, height: 0,
        bytesPerRow: 0, format: '', bytes: /** @type {Uint8Array | null} */ (null), sentAt: 0,
        waitedMs: 0, back: { count: 0, ms: 0, maxMs: 0, early: 0 } };

    /**
     * Writes `record` as `kind` at `at` of `target`.
     *
     * @param {DataView} target @param {number} at @param {number} kind
     */
    const fill = (target, at, kind)=>{
        target.setUint32(at, kind, true);
        target.setUint32(at + 4, record.serial, true);
        target.setUint32(at + 8, record.frameIndex, true);
        target.setInt32(at + 12, record.source, true);
        if (kind === FRAME.COUNT)
        {
            return;
        }
        const bytes = /** @type {Uint8Array} */ (record.bytes);
        const format = FORMATS.indexOf(record.format);
        if (format < 0)
        {
            throw new Error(`a frame in ${record.format}, which a frame line has no number for`);
        }
        target.setUint32(at + 16, record.dropped, true);
        target.setUint32(at + 20, record.width, true);
        target.setUint32(at + 24, record.height, true);
        target.setUint32(at + 28, record.bytesPerRow, true);
        target.setUint32(at + 32, format, true);
        target.setUint32(at + 36, memoryOf(bytes.buffer), true);
        target.setUint32(at + 40, bytes.byteOffset, true);
        target.setUint32(at + 44, bytes.byteLength, true);
        target.setFloat64(at + 48, record.sentAt, true);
        target.setFloat64(at + 56, record.waitedMs, true);
        target.setUint32(at + 64, record.back.count, true);
        target.setUint32(at + 68, record.back.early, true);
        target.setFloat64(at + 72, record.back.ms, true);
        target.setFloat64(at + 80, record.back.maxMs, true);
    };
    /** @param {ArrayBufferLike} memory */
    const memoryOf = memory=>{
        let number = numbers.get(memory);
        if (number === undefined)
        {
            if (typeof SharedArrayBuffer !== 'function' || !(memory instanceof SharedArrayBuffer))
            {
                throw new TypeError('a frame\'s bytes must lie in shared memory to cross a frame'
                    + ' line');
            }
            number = numbers.size + 1;
            numbers.set(memory, number);
            announce(number, memory);
        }
        return number;
    };

    /** Writes what found no room, in order, as room comes. */
    const flush = ()=>{
        // `reserve` ends the line where it finds it closed.
        for (;;)
        {
            if (behind.length === 0 || ended)
            {
                return;
            }
            const at = reserve();
            if (at < 0)
            {
                if (!flushing)
                {
                    flushing = true;
                    ring.roomAsync(ring.room()).then(()=>{
                        flushing = false;
                        flush();
                    });
                }
                return;
            }
            ring.bytes.set(/** @type {Uint8Array} */ (behind.shift()), at);
            commit();
        }
    };
    /** Room for a record, -1 where there is none; the line closed ends the writing. */
    const reserve = ()=>{
        try
        {
            return ring.reserve(RECORD);
        }
        catch (e){
            if (!(e instanceof RingClosed))
            {
                throw e;
            }
            ended = true;
            behind.length = 0;
            return -1;
        }
    };
    const commit = ()=>{
        try
        {
            ring.commit(RECORD);
        }
        catch (e){
            if (!(e instanceof RingClosed))
            {
                throw e;
            }
            ended = true;
        }
    };

    return {
        record,

        /**
         * Writes `record` as a frame of `kind` (`FRAME`): in place, or after
         * those that found no room.
         *
         * @param {number} kind
         */
        write(kind){
            if (ended)
            {
                return;
            }
            const at = behind.length === 0 ? reserve() : -1;
            if (at >= 0)
            {
                try
                {
                    fill(view, at, kind);
                }
                catch (e){
                    // A record refused gives its room back, for the next to be written.
                    ring.abandon();
                    throw e;
                }
                commit();
                return;
            }
            if (ended)
            {
                return;
            }
            const copy = new Uint8Array(RECORD);
            fill(new DataView(copy.buffer), 0, kind);
            behind.push(copy);
            flush();
        },

        /** The serial the showing thread published last. */
        shownSerial: ()=>Atomics.load(words, SHOWN),

        /**
         * Waits for the frame `serial` to be shown, on the event loop: `shown`
         * is told once it is, or at once where it is. A later serial replaces
         * the one waited for.
         *
         * @param {number} serial
         */
        watch(serial){
            watched = serial;
            if (!watching)
            {
                watching = true;
                look();
            }
        },

        /** Whether the showing thread closed the line. */
        closed: ()=>ended || Atomics.load(words, CLOSED) !== 0,
    };
}
