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
import { RECORD_ROOM } from './cache.js';
import { giveSpare, newAsk, placeNow, placeOrAsk, sharesPages, spareCount, takeSpare }
    from './spare-pages.js';

/** @typedef {import('../emit/workspace.js').WorkspaceRun} WorkspaceRun */

/** The most a batch is lent ahead, as what it makes is only known after: the rest of one
 * that needs more goes into arrays of its own. */
const LENT_MOST = 4 << 20;
/** The most runs of pages a batch is lent: each is a walk of the page account. */
const RUNS_MOST = 8;

/** A translator's own stretch for its batch's module: most are a tenth of it, and what does not
 * fit is a batch of its own, the next. */
const STRETCH_BYTES = 512 << 10;

/** The stretch a translator's batches have with none of the run's free, placed as it is first
 * wanted: where it lies, -1 for not yet, whether a batch has it, and whether its translator went.
 * @typedef {{ at: number, out: boolean, gone: boolean }} Stretch */
/** @returns {Stretch} */
export const noStretch = ()=>({ at: -1, out: false, gone: false });

/** @type {boolean | undefined} */
let compiles;

/** @param {Uint8Array[]} ranges */
const longestOf = ranges=>ranges.reduce((most, { length })=>Math.max(most, length), 0);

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

/** Lends a batch under way one range more, of so many bytes at least, or null.
 * @typedef {(bytes: number) => Uint8Array | null} Lend */

/** Of a range no put reads. @type {never[]} */
const NO_READS = [];
/** The stretch a module is made in where it is to lie (`RustModule`), out of a batch's pieces.
 * @implements {Required<import('../emit-rust-module.js').ModuleRoom>} */
class ModulePlace {
    /** @param {Uint8Array} range @param {{ needed: number, own: number, short: boolean }} room
     * @param {Uint8Array[]} rests  where what the module leaves goes
     * @param {boolean} shares  whether the module is read there, or copied
     * @param {Lend} lend */
    constructor(range, room, rests, shares, lend){
        this.lend = lend;
        this.at = range.byteOffset;
        this.bytes = range.length;
        this.range = range;
        this.room = room;
        this.rests = rests;
        this.shares = shares;
        this.lacked = 0;
    }

    /** In a range twice as long, where there is one. @param {number} bytes */
    grow(bytes){
        const range = bytes === 0 ? null : this.lend(Math.max(2 * this.bytes, this.bytes + bytes));
        if (range !== null)
        {
            // Nothing is taken of the old one: the module is yet to be read out of it.
            this.at = range.byteOffset;
            this.range = range;
            return range.length;
        }
        this.room.short = true;
        this.lacked += bytes;
        return 0;
    }

    /** @param {Uint8Array} module */
    ended(module){
        const { range, room, lacked } = this;
        const used = Math.ceil((module.byteOffset + module.length - this.at) / 8) * 8;
        room.needed += lacked === 0 ? used : range.length + lacked;
        if (this.shares)
        {
            this.rests.push(range.subarray(used));
            return module;
        }
        const copy = new Uint8Array(RECORD_ROOM + module.length);
        copy.set(module, RECORD_ROOM);
        room.own += copy.length;
        return copy.subarray(RECORD_ROOM);
    }
}

/**
 * Takes pieces of the ranges a worker's batch was lent, each from the smallest rest it fits,
 * so the longest is left for the module, which comes last. `needed` counts all pieces, so
 * the next batch's room holds them; `own`, those that went into arrays of their own.
 *
 * @param {Uint8Array[] | null | undefined} ranges
 * @param {boolean} [keeps]  the store keeps what it is put: they are read here alone, and what is
 *     made goes into arrays of its own
 * @param {Lend} [lend]
 */
export const piecesOf = (ranges, keeps = false, lend = ()=>null)=>
    new Pieces([...ranges ?? []], keeps, lend);

/**
 * Ranges of the run's memory as a message names them: where each begins and how long it is. A
 * message never carries them: JavaScriptCore counts a view over shared memory it hands a thread
 * as the whole memory allocated there, so each such message had the heap collected.
 * @param {Uint8Array[] | null} ranges
 */
export const namedRanges = ranges=>ranges?.flatMap(({ byteOffset, length })=>[byteOffset, length])
    ?? null;

/** The ranges a message named. @param {number[] | null} named @param {WebAssembly.Memory} memory
 * @returns {Uint8Array[]} */
export function rangesNamed(named, memory){
    const ranges = [];
    for (let i = 0; i < (named?.length ?? 0); i += 2)
    {
        const [at, length] = /** @type {number[]} */ (named).slice(i, i + 2);
        ranges.push(new Uint8Array(bufferReaching(memory, at + length), at, length));
    }
    return ranges;
}

class Pieces {
    needed = 0;
    own = 0;
    /** A region was left for want of room: the next batch has `needed` at least. */
    short = false;

    /** @param {Uint8Array[]} rests @param {boolean} keeps @param {Lend} lend */
    constructor(rests, keeps, lend){
        this.rests = rests;
        this.keeps = keeps;
        this.lend = lend;
    }

    /** The longest stretch, for a module made where it is to lie (`RustModule`), or null.
     * @returns {import('../emit-rust-module.js').ModuleRoom | null} */
    whole(){
        const { rests } = this;
        const last = rests.length - 1;
        if (last < 0)
        {
            this.short = true;
            this.needed += PAGE_BYTES;
            return null;
        }
        let longest = 0;
        for (let i = 1; i <= last; i++)
        {
            longest = rests[i].length > rests[longest].length ? i : longest;
        }
        const range = rests[longest];
        for (let i = longest; i < last; i++)
        {
            rests[i] = rests[i + 1];
        }
        rests.pop();
        return new ModulePlace(range, this, rests, !this.keeps && compilesShared(range),
            this.lend);
    }

    /** @param {number} length @returns {Uint8Array} */
    take(length){
        const { rests, keeps } = this;
        const whole = Math.ceil(length / 8) * 8;
        this.needed += whole;
        let best = -1;
        for (let i = 0; i < rests.length; i++)
        {
            if (rests[i].length >= whole
                && (best < 0 || rests[i].length < rests[best].length))
            {
                best = i;
            }
        }
        if (best < 0 || keeps)
        {
            this.own += length;
            return new Uint8Array(length);
        }
        const rest = rests[best];
        rests[best] = rest.subarray(whole);
        return rest.subarray(0, length);
    }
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
     * `placed`: given back as a place of the run's; `own`: a translator's, which keeps it.
     * @type {Map<number, { end: number, reads: Promise<unknown>[] | null, placed?: boolean,
     *     own?: Stretch }>} */
    const lent = new Map();
    /** The stretch wanted and not found, how long and its ask, and the one that came for it:
     * the next batch has it. */
    let wants = 0, asked = newAsk();
    /** @type {Uint8Array | null} */
    let kept = null;
    /** The bytes the last batches needed and their jobs, each batch weighing less than the
     * next. Begun as eight jobs of 32 KiB: the first batch of a run can be its largest. */
    let made = 8 * (32 << 10), making = 8;
    /** What a short batch would have had to have, until one that was not had as much. */
    let least = 0;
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
                lent.set(at, { end: at + length * PAGE_BYTES, reads: null });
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
    /** Adds a range of `bytes` where none lent is as long: a stretch free now, or the
     * translator's own; the run is asked for one where neither is as long as a region needs.
     * @param {Uint8Array[]} ranges @param {number} bytes @param {Stretch} own */
    const lendWhole = (ranges, bytes, own)=>{
        const placed = longestOf(ranges) >= bytes ? null : place(bytes);
        placed !== null && ranges.push(placed);
        const its = longestOf(ranges) >= Math.min(bytes, STRETCH_BYTES) ? null : ownOf(own);
        its !== null && ranges.push(its);
        longestOf(ranges) < Math.max(least, PAGE_BYTES) && lacks(Math.max(least, PAGE_BYTES));
    };
    /** @param {Uint8Array} range */
    const giveNow = ({ byteOffset: at })=>{
        const { end, placed, own } = /** @type {NonNullable<ReturnType<typeof lent.get>>} */ (
            lent.get(at));
        lent.delete(at);
        if (own !== undefined)
        {
            own.out = false;
            own.gone && giveOwn(own);
            return;
        }
        placed === true ? /** @type {WorkspaceRun} */ (run).give(at)
            : giveSpare(/** @type {WorkspaceRun} */ (run), at, end - at);
    };
    /** @param {number} at @param {number} size @param {Stretch} [own] */
    const lentAt = (at, size, own = undefined)=>{
        lent.set(at, { end: at + size, reads: null, placed: true, own });
        counts.ranges++;
        counts.bytes += size;
        return new Uint8Array(bufferReaching(/** @type {WorkspaceRun} */ (run).memory, at + size),
            at, size);
    };
    /** A stretch free now where none lent is so long: half as much until there is one, or none
     * where `whole`. The run is asked for what is lacked (`came`), and nobody stands for it.
     * @param {number} bytes @param {boolean} [whole] @returns {Uint8Array | null} */
    const place = (bytes, whole = false)=>{
        const came = kept;
        if (came !== null && came.length >= bytes)
        {
            kept = null;
            return came;
        }
        for (let size = Math.ceil(bytes / PAGE_BYTES) * PAGE_BYTES; sharesPages(run);
            size = Math.ceil(size / 2 / PAGE_BYTES) * PAGE_BYTES)
        {
            const at = placeNow(run, size);
            if (at !== null)
            {
                return lentAt(at, size);
            }
            if (whole || size === PAGE_BYTES)
            {
                break;
            }
        }
        return null;
    };
    /** Of a stretch lacked, that long, the run is asked. @param {number} bytes */
    const lacks = bytes=>{
        asked = wants === 0 ? newAsk() : asked;
        wants = Math.max(wants, bytes);
    };
    /** @param {Stretch} own */
    const giveOwn = own=>{
        own.gone = true;
        if (own.at >= 0 && !own.out)
        {
            /** @type {WorkspaceRun} */ (run).give(own.at);
            own.at = -1;
        }
    };
    /** A translator's own stretch, where no batch has it. @param {Stretch} own */
    const ownOf = own=>{
        if (own.out || !sharesPages(run))
        {
            return null;
        }
        own.at = own.at < 0 ? placeNow(run, STRETCH_BYTES) ?? -1 : own.at;
        if (own.at < 0)
        {
            return null;
        }
        own.out = true;
        return lentAt(own.at, STRETCH_BYTES, own);
    };
    /**
     * Gives a range back after this turn, in which its batch is published, and after the
     * puts of what lies in it. Not sooner: a batch published can have another emitted
     * before its own module is read.
     * @param {Uint8Array} range
     */
    const giveBack = range=>{
        // One turn's go back together: a batch has several.
        going.push(range) === 1 && queueMicrotask(giveGoing);
    };
    /** @type {Uint8Array[]} */
    const going = [];
    const giveGoing = ()=>{
        while (going.length > 0)
        {
            const range = /** @type {Uint8Array} */ (going.pop());
            const reads = lent.get(range.byteOffset)?.reads ?? NO_READS;
            reads.length === 0 ? giveOrSay(range) : giveOnceRead(range, reads);
        }
    };
    /** @param {Uint8Array} range @param {Promise<unknown>[]} reads */
    const giveOnceRead = async(range, reads)=>{
        await Promise.all(reads);
        giveOrSay(range);
    };
    /** @param {Uint8Array} range */
    const giveOrSay = range=>{
        try
        {
            giveNow(range);
        }
        catch (e){
            // A run closed meanwhile took its ranges with it.
            refused(String(e));
        }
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
         * @param {number} jobs @param {boolean} [whole]  its module lies nowhere else: half of
         *     that at least is to be in one range
         * @param {Stretch} [own]  the translator's */
        forBatch(jobs, whole = false, own = noStretch()){
            const wanted = Math.min(LENT_MOST, Math.max(least,
                Math.ceil(2 * jobs * made / making)));
            const ranges = lend(wanted, RUNS_MOST);
            whole && lendWhole(ranges, Math.max(least, wanted / 2), own);
            counts.batches++;
            counts.none += ranges.length === 0 ? 1 : 0;
            return ranges.length === 0 ? null : ranges;
        },
        /** Ranges lent for no batch come back: they say nothing of what the next needs.
         * @param {Uint8Array[] | null} ranges */
        back(ranges){
            ranges?.forEach(giveBack);
        },
        /** One range more for a batch under way, of `bytes` at least, or null.
         * @param {number} bytes */
        more(bytes){
            const range = place(bytes, true);
            range === null && lacks(bytes);
            return range;
        },
        /** Whether a batch that lacked a stretch may be asked for again: one is here now, or none
         * was lacked. */
        came(){
            if (wants === 0 || kept !== null || run === null)
            {
                return true;
            }
            const size = Math.ceil(wants / PAGE_BYTES) * PAGE_BYTES;
            const at = placeOrAsk(run, size, asked);
            if (at !== null)
            {
                kept = lentAt(at, size);
                wants = 0;
                return true;
            }
            return false;
        },
        /** A translator goes: its stretch is the run's again, once its last batch is published. */
        giveOwn,
        /** Nothing is asked for any more. */
        close(){
            kept !== null && giveBack(kept);
            kept = null;
            wants = 0;
        },
        /** The worker's answer is here: what its batch needed in all, and how much of it
         * went into arrays of its own.
         * @param {Uint8Array[] | null | undefined} ranges @param {number} jobs
         * @param {{ needed: number, own: number, short?: boolean } | undefined} used */
        answered(ranges, jobs, used){
            if (used?.short === true)
            {
                least = Math.max(least, Math.min(LENT_MOST, used.needed));
            }
            else if (longestOf(ranges ?? []) >= least)
            {
                least = 0;
            }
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
            for (const [at, range] of lent)
            {
                if (bytes.byteOffset >= at && bytes.byteOffset < range.end)
                {
                    (range.reads ??= []).push(done);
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
