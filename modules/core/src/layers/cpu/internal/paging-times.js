/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The part of a run each count is of: a load is told apart from the play after it. */
export const PART_MS = 30_000;

/** The numbers a half minute has: three each of `ROOM`, `READ`, `WRITTEN`. */
const EACH = 9;
const ROOM = 0;
const READ = 3;
const WRITTEN = 6;
/** How many of the frames put out last are known, and how soon one is straight back. */
const WENT_KEPT = 64;
const STRAIGHT_MS = 1000;

/**
 * How long this thread stood for pages of its space, by the half minute of its life it did: for
 * room, for one read back from the page file, for one written there.
 */
export class PagingTimes
{
    #began = performance.now();
    /** Of each half minute and kind: how many, their milliseconds, the longest.
     * @type {number[]} */
    #times = [];
    #went = new Int32Array(WENT_KEPT).fill(-1);
    #wentAt = new Float64Array(WENT_KEPT);
    #last = 0;
    #back = 0;

    /** @param {number} kind @param {number} from  when it began */
    note(kind, from){
        const times = this.#times;
        const now = performance.now();
        const part = Math.floor((now - this.#began) / PART_MS) * EACH;
        while (times.length < part + EACH)
        {
            times.push(0);
        }
        times[part + kind]++;
        times[part + kind + 1] += now - from;
        times[part + kind + 2] = Math.max(times[part + kind + 2], now - from);
    }

    /** A frame was put out. @param {number} frame */
    went(frame){
        this.#last = (this.#last + 1) % WENT_KEPT;
        this.#went[this.#last] = frame;
        this.#wentAt[this.#last] = performance.now();
    }

    /** One was read back: counted where it had just gone. @param {number} frame */
    came(frame){
        const where = this.#went.indexOf(frame);
        if (where >= 0 && performance.now() - this.#wentAt[where] < STRAIGHT_MS)
        {
            this.#went[where] = -1;
            this.#back++;
        }
    }

    /** How many frames this thread put out and had straight back since this was last asked: many,
     * and its process has not the pages its steps need, and goes round for them. */
    takeBack(){
        const back = this.#back;
        this.#back = 0;
        return back;
    }

    /** A wait for room that began then is over. @param {number} from */
    room(from){
        this.note(ROOM, from);
    }

    /** The half minutes in turn, each its nine numbers. */
    figures(){
        // cold: for a report
        return [...this.#times];
    }
}

/** @typedef {import('@bottlify/cellar').PageFile} PageFile */

/**
 * A page file whose reads and writes are noted in `times`.
 *
 * @implements {PageFile}
 */
export class TimedPageFile
{
    /** @param {PageFile} file @param {PagingTimes} times */
    constructor(file, times){
        this.file = file;
        this.times = times;
        this.byFrame = file.byFrame && new TimedByFrame(file.byFrame, times);
    }

    /** @param {string} name @param {Uint8Array} bytes */
    evict(name, bytes){
        const from = performance.now();
        const took = this.file.evict(name, bytes);
        this.times.note(WRITTEN, from);
        return took;
    }

    /** @param {string} name @param {Uint8Array} into */
    restore(name, into){
        const from = performance.now();
        const came = this.file.restore(name, into);
        this.times.note(READ, from);
        return came;
    }

    /** @param {string} name */
    drop(name){
        return this.file.drop(name);
    }
}

/** `TimedPageFile`, its frames told by numbers. */
class TimedByFrame
{
    /** @param {NonNullable<PageFile['byFrame']>} file @param {PagingTimes} times */
    constructor(file, times){
        this.file = file;
        this.times = times;
    }

    /** @param {string} prefix @param {number} frame @param {number} generation
     * @param {number} at @param {number} bytes */
    evict(prefix, frame, generation, at, bytes){
        const from = performance.now();
        const took = this.file.evict(prefix, frame, generation, at, bytes);
        this.times.note(WRITTEN, from);
        this.times.went(frame);
        return took;
    }

    /** @param {string} prefix @param {number} frame @param {number} generation
     * @param {number} at @param {number} bytes */
    restore(prefix, frame, generation, at, bytes){
        const from = performance.now();
        const came = this.file.restore(prefix, frame, generation, at, bytes);
        this.times.note(READ, from);
        this.times.came(frame);
        return came;
    }

    /** @param {string} prefix @param {number} frame @param {number} generation */
    drop(prefix, frame, generation){
        return this.file.drop(prefix, frame, generation);
    }
}
