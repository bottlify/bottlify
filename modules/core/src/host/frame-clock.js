/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * frame-clock - when each frame reached the canvas, in memory a page reads
 * without asking the engine.
 *
 * The presenter ticks it at the one place every frame of every API and every
 * path goes through on its way to the canvas (`presenter.js`, the canvas
 * copy); a page given the buffer reads the count and the times on its own
 * animation frames. Nothing crosses a thread and no profiler is involved: an
 * fps meter that asked the engine once a second took the engine's thread for
 * the asking, and one fed by the profiler's per-frame sampler read zero where
 * frames came through the graphics worker.
 *
 * The times are a Cellar journal (`@bottlify/cellar`) of one Float64 a frame
 * (`performance.now()` of the presenting thread, which shares its time origin
 * with nothing - only the gaps between them mean anything): the presenter
 * never waits for a reader, and a reader on the page is never handed a time
 * being written over. The journal lies in the run's memory, a clock a run; what
 * crosses to the page is a view of its range, which a link carries as the range.
 */

import { bufferReaching, createJournalMemory, journalBytes, openJournal } from '@bottlify/cellar';

/** Frames the clock keeps, the one being written next included: a little over 17 s at 60 fps. */
export const SLOTS = 1024;

/** A frame's record: its time. */
const RECORD = 8;

/** The newest SLOTS - 1 times are read: 16 bytes each with a journal's header. */
const SHAPE = { records: SLOTS - 1, bytes: SLOTS * 16 };

/** A clock an isolated page can keep without keeping the run. */
export function meterClock(){
    const memory = new SharedArrayBuffer(journalBytes(SHAPE));
    // cold: once a page.
    createJournalMemory({ ...SHAPE, memory, at: 0 });
    return new Uint8Array(memory);
}

/** @param {DataView} record */
const timeOf = record=>record.getFloat64(0, true);

/**
 * A run's clock to tick, placed in its memory for the run's life.
 *
 * @param {{ memory: WebAssembly.Memory,
 *     place: (bytes: number, options?: { name?: string }) => number }} run
 */
export function createFrameClock(run){
    const length = journalBytes(SHAPE);
    const place = run.place(length, { name: 'clock' });
    const journal = openJournal(createJournalMemory({ ...SHAPE, memory: run.memory,
        at: place }));
    return {
        /** The clock's range of the run's memory, what a reader is handed. */
        memory: new Uint8Array(bufferReaching(run.memory, place + length), place, length),
        /** @param {number} at when the frame was put on the canvas */
        tick(at){
            journal.draft(RECORD).setFloat64(0, at, true);
            journal.commit();
        },
        /** Frames shown so far. */
        count: ()=>journal.written(),
    };
}

/**
 * The clock at `at` of a run's memory, ticked by the thread that shows its frames there.
 *
 * @param {ArrayBufferLike} buffer @param {number} at @param {number} length
 */
export function tickFrameClock(buffer, at, length){
    const journal = openJournal({ buffer, at, bytes: length });
    return {
        /** @param {number} now */
        tick(now){
            journal.draft(RECORD).setFloat64(0, now, true);
            journal.commit();
        },
    };
}

/**
 * A page's reader of a clock: the frames shown so far, and the times of the newest
 * of them into a caller's array, oldest first - at most `SLOTS - 1`, and only those
 * after the `since`-th frame. A time the presenter wrote over while it was read is
 * left out.
 *
 * @param {Uint8Array} range  the clock's (`frameClock()`)
 */
export function openFrameClock(range){
    const journal = openJournal({ buffer: range.buffer, at: range.byteOffset,
        bytes: range.byteLength });
    return {
        /**
         * @param {number} since  a count read before, or 0
         * @param {number[]} times  emptied, then filled
         * @returns {number} the frames shown so far
         */
        read(since, times){
            times.length = 0;
            const count = journal.written();
            for (let n = Math.max(since, journal.oldest()); n < count; n++)
            {
                const time = journal.read(n, timeOf);
                if (time !== undefined)
                {
                    times.push(time);
                }
            }
            return count;
        },
    };
}
