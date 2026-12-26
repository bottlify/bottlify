/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * batch-rooms - where a batch's bytes are made: its module, and the functions a
 * translation worker hands over, in ranges of the run's free pages lent for the batch.
 * They are compiled, published and stored from there, and the range goes back once
 * no put reads it. An array of its own is made where no page is to spare.
 */

import { PAGE_BYTES, bufferReaching } from '@bottlify/cellar';
import { atWorkspaceEnd } from '../emit/workspace.js';
import { giveSpare, sharesPages, spareCount, takeSpare } from './spare-pages.js';

/** @typedef {import('../emit/workspace.js').WorkspaceRun} WorkspaceRun */

/** The most a batch is lent ahead, as what it makes is only known after: the rest of one
 * that needs more goes into arrays of its own. */
const LENT_MOST = 4 << 20;
/** The most runs of pages a batch is lent: each is a walk of the page account. */
const RUNS_MOST = 8;

/** @type {boolean | undefined} */
let compiles;

/** Whether this engine compiles a module where it lies in shared memory: an engine
 * may refuse it, and is asked once, with an empty module in a range just lent.
 * @param {Uint8Array} range */
function compilesShared(range){
    if (compiles === undefined)
    {
        const bytes = range.subarray(0, 8);
        bytes.set([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
        try
        {
            compiles = new WebAssembly.Module(
                /** @type {Uint8Array<any>} */ (bytes)) instanceof WebAssembly.Module;
        }
        catch {
            compiles = false;
        }
    }
    return compiles;
}

/** Where this thread makes what its batch's ranges have no room for, until it is lent more, and
 * how much of it the batch under way took. */
let spilt = new Uint8Array(0);
let spiltTo = 0;
/** The most of it kept from one batch for the next. */
const SPILT_KEPT = 1 << 20;
atWorkspaceEnd(()=>{
    spilt = new Uint8Array(0);
});

/** @param {number} length @returns {Uint8Array} */
function spill(length){
    if (spiltTo + length > spilt.length)
    {
        spilt = new Uint8Array(Math.max(length, 2 * spilt.length, 1 << 16));
        spiltTo = 0;
    }
    const at = spiltTo;
    spiltTo = Math.ceil((at + length) / 8) * 8;
    return spilt.subarray(at, at + length);
}

/**
 * Takes pieces of the ranges a worker's batch was lent, each from the smallest rest it fits,
 * so the longest is left for the module, which comes last. `needed` counts all pieces, so
 * the next batch's room holds them; `own`, those that went into arrays of their own. With
 * `asks`, what no rest holds is made in a room of the thread's, and `spilt` lists it: the worker
 * asks for as many bytes more once it knows them (`moreFor`).
 *
 * @param {Uint8Array[] | null | undefined} ranges @param {boolean} [asks]
 */
export function piecesOf(ranges, asks = false){
    spiltTo = asks ? 0 : spiltTo;
    const rests = [...ranges ?? []];
    const room = {
        needed: 0,
        own: 0,
        /** @type {Uint8Array[]} */
        spilt: [],
        /** @param {number} length @returns {Uint8Array} */
        take(length){
            const whole = Math.ceil(length / 8) * 8;
            room.needed += whole;
            let best = -1;
            for (let i = 0; i < rests.length; i++)
            {
                if (rests[i].length >= whole
                    && (best < 0 || rests[i].length < rests[best].length))
                {
                    best = i;
                }
            }
            if (best < 0 && asks)
            {
                const bytes = spill(length);
                room.spilt.push(bytes);
                return bytes;
            }
            if (best < 0)
            {
                room.own += length;
                return new Uint8Array(length);
            }
            const rest = rests[best];
            rests[best] = rest.subarray(whole);
            return rest.subarray(0, length);
        },
    };
    return room;
}

/**
 * What of a batch goes back and lies in the thread's room, and how many bytes it is.
 * @param {ReturnType<typeof piecesOf>} room
 * @param {{ module: Uint8Array, framed?: Uint8Array }} batch
 */
export function moreFor({ spilt: made }, { module, framed }){
    return (made.includes(module) ? Math.ceil(module.length / 8) * 8 : 0)
        + (framed !== undefined && made.includes(framed) ? framed.length : 0);
}

/**
 * Those pieces moved to the room lent for them, or to arrays where none was free. The record made
 * in the module's place stays behind: it goes back framed (`framed`), or there is none.
 * @param {ReturnType<typeof piecesOf>} room
 * @param {{ module: Uint8Array, packed?: Uint8Array, framed?: Uint8Array }} batch
 * @param {Uint8Array | null} more
 */
export function moveSpilt(room, batch, more){
    let at = 0;
    /** @param {Uint8Array} bytes */
    const moved = bytes=>{
        if (!room.spilt.includes(bytes))
        {
            return bytes;
        }
        room.own += more === null ? bytes.length : 0;
        const to = more === null ? new Uint8Array(bytes.length)
            : more.subarray(at, at + bytes.length);
        at += Math.ceil(bytes.length / 8) * 8;
        to.set(bytes);
        return to;
    };
    const { module, framed } = batch;
    batch.module = moved(module);
    batch.packed = batch.module === module ? batch.packed : undefined;
    batch.framed = framed && moved(framed);
    room.spilt.length = 0;
    spilt = spilt.length > SPILT_KEPT ? new Uint8Array(0) : spilt;
}

/**
 * The ranges one runtime lends its batches: pages of the run's memory free now, never
 * asked of the program's frames or the cache's bodies, and never waited for.
 *
 * @param {WorkspaceRun | null} run
 * @param {(reason: string) => void} refused  told why this run lends none
 * @param {() => number} [clock]  times the takes, for a run under `timings`
 */
export function createBatchRooms(run, refused, clock = ()=>0){
    /** By where each begins: its end, and the puts still reading it.
     * @type {Map<number, { end: number, reads: Promise<unknown>[] }>} */
    const lent = new Map();
    /** The bytes the last batches needed and their jobs, each batch weighing less than the
     * next. Begun as eight jobs of 32 KiB: the first batch of a run can be its largest. */
    let made = 8 * (32 << 10), making = 8;
    /** The pages in a row the last take began with: twice that is where the next begins, as
     * each longer run looked for in vain is a walk of the whole account. */
    let longest = Infinity;
    const counts = { batches: 0, none: 0, ranges: 0, bytes: 0, ownBytes: 0, takeMs: 0,
        longestMs: 0 };

    /**
     * Up to `bytes` in runs of free pages, the longest first: at most `most` runs.
     * @param {number} bytes @param {number} most @returns {Uint8Array[]}
     */
    const lend = (bytes, most)=>{
        /** @type {Uint8Array[]} */
        const ranges = [];
        if (!sharesPages(run) || compiles === false)
        {
            return ranges;
        }
        const began = clock();
        try
        {
            const wanted = Math.ceil(bytes / PAGE_BYTES);
            const share = spareCount(run.pages);
            // One range is whole or none; several are what there is.
            let left = most === 1 && share < wanted ? 0 : Math.min(wanted, share);
            let length = most === 1 ? left : Math.min(left, 2 * longest);
            let first = 0;
            while (length > 0 && ranges.length < most)
            {
                const at = takeSpare(run, length);
                if (at === null)
                {
                    length = most === 1 ? 0 : length >>> 1;
                    continue;
                }
                lent.set(at, { end: at + length * PAGE_BYTES, reads: [] });
                const size = length * PAGE_BYTES;
                ranges.push(new Uint8Array(bufferReaching(run.memory, at + size), at, size));
                counts.ranges++;
                counts.bytes += length * PAGE_BYTES;
                first ||= length;
                left -= length;
                length = Math.min(length, left);
            }
            if (most > 1)
            {
                // At least one: a run with none free now may have some later.
                longest = Math.max(1, first);
            }
            if (ranges.length > 0 && !compilesShared(ranges[0]))
            {
                refused('the engine does not compile from shared memory');
                ranges.splice(0).forEach(giveNow);
            }
        }
        catch (e){
            refused(String(e));
        }
        const took = clock() - began;
        counts.takeMs += took;
        counts.longestMs = Math.max(counts.longestMs, took);
        return ranges;
    };
    /** @param {Uint8Array} range */
    const giveNow = ({ byteOffset: at })=>{
        const { end } = /** @type {{ end: number }} */ (lent.get(at));
        lent.delete(at);
        giveSpare(/** @type {WorkspaceRun} */ (run), at, end - at);
    };
    /**
     * Gives a range back after this turn, in which its batch is published, and after the
     * puts of what lies in it. Not sooner: a batch published can have another emitted
     * before its own module is read.
     * @param {Uint8Array} range
     */
    const giveBack = range=>{
        queueMicrotask(async()=>{
            await Promise.all(lent.get(range.byteOffset)?.reads ?? []);
            try
            {
                giveNow(range);
            }
            catch (e){
                // A run closed meanwhile took its ranges with it.
                refused(String(e));
            }
        });
    };
    return {
        /** Room for a module made on this thread and published in this turn.
         * @param {number} length @returns {Uint8Array} */
        here(length){
            const [range] = lend(length, 1);
            if (range === undefined)
            {
                counts.ownBytes += length;
                return new Uint8Array(length);
            }
            giveBack(range);
            return range.subarray(0, length);
        },
        /** Ranges for a worker's batch: twice what the last ones needed a job, as one
         * region can make ten times another's bytes. Null where nothing is free.
         * @param {number} jobs */
        forBatch(jobs){
            const ranges = lend(Math.min(LENT_MOST, Math.ceil(2 * jobs * made / making)),
                RUNS_MOST);
            counts.batches++;
            counts.none += ranges.length === 0 ? 1 : 0;
            return ranges.length === 0 ? null : ranges;
        },
        /** One more range for a batch whose own were too short; null where none is free.
         * @param {number} bytes */
        more: bytes=>lend(bytes, 1)[0] ?? null,
        /** Ranges lent for no batch come back: they say nothing of what the next needs.
         * @param {Uint8Array[] | null} ranges */
        back(ranges){
            ranges?.forEach(giveBack);
        },
        /** The worker's answer is here: what its batch needed in all, and how much of it
         * went into arrays of its own.
         * @param {Uint8Array[] | null | undefined} ranges @param {number} jobs
         * @param {{ needed: number, own: number } | undefined} used */
        answered(ranges, jobs, used){
            if (used?.needed)
            {
                made = made * 0.75 + used.needed;
                making = making * 0.75 + jobs;
                counts.ownBytes += used.own;
            }
            ranges?.forEach(giveBack);
        },
        /** A put reads `bytes` until `done` settles. @param {Uint8Array} bytes
         * @param {Promise<unknown>} done */
        readUntil(bytes, done){
            if (typeof SharedArrayBuffer !== 'function'
                || !(bytes.buffer instanceof SharedArrayBuffer))
            {
                return;
            }
            for (const [at, { end, reads }] of lent)
            {
                if (bytes.byteOffset >= at && bytes.byteOffset < end)
                {
                    reads.push(done);
                }
            }
        },
        /** Ranges out now. */
        lent: ()=>lent.size,
        /** Workers' batches and those lent nothing; ranges taken and their bytes; bytes made
         * in arrays of their own; the time the takes held this thread, under `timings`. */
        figures: ()=>({ ...counts }),
    };
}
