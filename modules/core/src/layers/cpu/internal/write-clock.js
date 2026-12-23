/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The write watch over the engine's page marks, for a caller that keeps a copy
 * of guest bytes -- what the graphics recorder last sent of a dynamic buffer --
 * and asks which of its pages may differ from it.
 *
 * The engine marks a page at the first store after the page was armed, and
 * the host reads the marks and arms the pages again (`takeWrites`). Two things
 * the marks alone do not give are made here:
 *
 * - Several watches over one page: a look by one arms the page again for
 *   all. Each page keeps the tick of the clock it was last found written at,
 *   and each watch the tick it last looked at the page at.
 * - Another executor's store in flight: a store tested its page while the
 *   page was marked written -- or a group's window or a loop's stream tested
 *   its pages once for many stores -- and lands after a look armed the page
 *   again, unmarked. A test and the stores it covers lie in one run of
 *   translated code, never across a call into the host (a window ends at a
 *   trap), so each executor counts its runs of guest code, odd while one is
 *   on (`Word.EPOCH`). A page armed while an executor's count was odd is
 *   found written at every look until that count has moved on: every store
 *   tested before the arming has landed by then, and that look is its last.
 *   The process's own executor needs no count: a look is made on its thread,
 *   between its slices or in a call into the host.
 */

import { wholeAddress } from '../../../system/address.js';

const PAGE = 4096;

/** The snapshots of the executors' counts kept, a ring: a page keeps its snapshot's number. */
const SNAPSHOTS = 64;

/**
 * A watch over a range: the pages of it that may differ from what the caller
 * last looked at.
 *
 * @typedef {Object} WriteWatch
 * @property {(address: number, length: number) => number[]} take  the pages of
 *     `[address, address + length)` (clipped to the watched range) written since
 *     this watch last took them, or since it began; looked at from now. The list is
 *     the clock's, filled again by the next take of any of its watches: read it first.
 */

/**
 * @param {{ take: (address: number, length: number, out: number[]) => number,
 *     epochs: () => ArrayLike<number | undefined> }} engine
 *     take: the engine's marks of a range's pages into `out` from its start, how many
 *     answered, each armed again (`takeWrites`): those
 *     written since they were armed, never armed, or never marked by a store; epochs: each
 *     other executor's count of its runs of guest code, by its index, read at once (it may
 *     be one list filled again)
 */
export function createWriteClock({ take, epochs }){
    let tick = 0;
    /** Only look reads these marks. Watches keep their own results. @type {number[]} */
    const marks = [];
    /** The tick each page was last found written at. @type {Map<number, number>} */
    const writtenAt = new Map();
    /**
     * The pages armed while another executor ran guest code, with the number of the
     * counts' snapshot then: found written at every look until each odd one has moved on.
     * A page settled keeps its entry, at -1: let go of and taken again at every look, the
     * map's entries were made anew. `unsettledCount` is how many are not -1.
     *
     * @type {Map<number, number>}
     */
    const unsettled = new Map();
    let unsettledCount = 0;
    /** @param {number} page @param {number} number  a snapshot's, or -1: settled */
    const unsettle = (page, number)=>{
        const was = unsettled.get(page);
        if (was === undefined ? number >= 0 : (was >= 0) !== (number >= 0))
        {
            unsettledCount += number >= 0 ? 1 : -1;
        }
        if (was !== undefined || number >= 0)
        {
            unsettled.set(page, number);
        }
    };
    /**
     * The counts' snapshots, snapshot `n` in `snapshots[n % SNAPSHOTS]`, each list filled
     * again when the ring comes round to it; `newest` is the last one's number.
     */
    const snapshots = Array.from({ length: SNAPSHOTS }, ()=>/** @type {number[]} */ ([]));
    let newest = -1;

    /**
     * The number of the counts' snapshot now, as the pages armed while an executor runs
     * keep it, if any executor runs guest code; -1 if none does.
     * @param {ArrayLike<number | undefined>} now
     */
    const running = now=>{
        for (let index = 0; index < now.length; index++)
        {
            if (((now[index] ?? 0) & 1) !== 0)
            {
                return snapshotOf(now);
            }
        }
        return -1;
    };
    /**
     * The newest snapshot again while the counts are the same, as they are at every look
     * within one run of guest code; else a new one. @param {ArrayLike<number | undefined>} now
     */
    const snapshotOf = now=>{
        const last = newest < 0 ? null : snapshots[newest % SNAPSHOTS];
        let same = last !== null && last.length === now.length;
        for (let index = 0; same && index < now.length; index++)
        {
            same = /** @type {number[]} */ (last)[index] === (now[index] ?? 0);
        }
        if (!same)
        {
            newest++;
            const into = snapshots[newest % SNAPSHOTS];
            into.length = now.length;
            for (let index = 0; index < now.length; index++)
            {
                into[index] = now[index] ?? 0;
            }
        }
        return newest;
    };
    /**
     * Whether every executor that ran guest code at snapshot `number` has ended that run.
     * A snapshot the ring came round to reads as the later one in its place, which waits
     * for every run that one saw: never settled sooner, at most a look or two later.
     *
     * @param {number} number @param {ArrayLike<number | undefined>} now
     */
    const settled = (number, now)=>{
        const then = snapshots[number % SNAPSHOTS];
        for (let index = 0; index < then.length; index++)
        {
            if ((then[index] & 1) !== 0 && now[index] === then[index])
            {
                return false;
            }
        }
        return true;
    };

    /**
     * A look at the pages of a range: those the engine found written, and
     * those still unsettled, are made written at a new tick.
     *
     * @param {number} first @param {number} last  pages
     * @returns {number} the tick
     */
    const look = (first, last)=>{
        tick++;
        const count = take(first * PAGE, (last - first + 1) * PAGE, marks);
        // After the arming: an executor running then may have tested a page
        // before it.
        // The counts read once a look: a page's are read at once, and running keeps a copy.
        const now = count > 0 || unsettledCount > 0 ? epochs() : null;
        const during = count > 0 ? running(/** @type {any} */ (now)) : -1;
        for (let index = 0; index < count; index++)
        {
            const page = marks[index];
            writtenAt.set(page, tick);
            unsettle(page, during);
        }
        if (unsettledCount > 0)
        {
            for (let page = first; page <= last; page++)
            {
                const then = unsettled.get(page);
                if (then !== undefined && then >= 0 && writtenAt.get(page) !== tick)
                {
                    writtenAt.set(page, tick);
                    if (settled(then, /** @type {any} */ (now)))
                    {
                        unsettle(page, -1);
                    }
                }
            }
        }
        return tick;
    };

    const clock = { look, writtenAt, pages: /** @type {number[]} */ ([]) };
    return {
        /**
         * Watches `[address, address + length)`: the caller reads the bytes
         * after this, and `take` answers what may have changed since.
         *
         * @param {number} address @param {number} length
         * @returns {WriteWatch}
         */
        watch(address, length){
            const start = wholeAddress(address);
            const first = Math.floor(start / PAGE);
            const last = Math.floor((start + Math.max(length, 1) - 1) / PAGE);
            // A look, not an arming of its own: that would wipe a mark another
            // watch of the page has not taken yet.
            return new Watch(clock, first, last, look(first, last));
        },
        /**
         * A reader of the whole range only needs the latest write across its pages.
         * Ticks increase across all pages, including those another watch armed.
         * @param {number} address @param {number} length
         */
        lastWrite(address, length){
            const start = wholeAddress(address);
            const first = Math.floor(start / PAGE);
            const last = Math.floor((start + Math.max(length, 1) - 1) / PAGE);
            look(first, last);
            let latest = 0;
            for (let page = first; page <= last; page++)
            {
                latest = Math.max(latest, writtenAt.get(page) ?? 0);
            }
            return latest;
        },
        /** Pages whose last arming may still be crossed by a store in flight. */
        unsettled: ()=>unsettledCount,
    };
}

/** What a look that found nothing written answers. @type {number[]} */
const NO_PAGES = /** @type {any} */ (Object.freeze([]));

/** @param {number[]} pages @param {number} page */
const onePage = (pages, page)=>{
    pages[0] = page;
    pages.length = 1;
    return pages;
};

/**
 * A watch's own state, its `take` shared by all: a caller may hold tens of thousands
 * (the GL ranges a draw reads), and a closure, its context and a page array each was
 * most of the bytes they cost. A watch of one page keeps its tick as a number.
 *
 * @implements {WriteWatch}
 */
class Watch {
    /**
     * @param {{ look: (first: number, last: number) => number,
     *     writtenAt: Map<number, number>, pages: number[] }} clock
     * @param {number} first @param {number} last  pages
     * @param {number} at  the tick of the look it began with
     */
    constructor(clock, first, last, at){
        this.clock = clock;
        this.first = first;
        this.last = last;
        /** The tick each page was last looked at. @type {number | Float64Array} */
        this.seen = first === last ? at : new Float64Array(last - first + 1).fill(at);
    }

    /** @param {number} from @param {number} bytes @returns {number[]} */
    take(from, bytes){
        const { clock, first, last } = this;
        const atByte = wholeAddress(from);
        const low = Math.max(first, Math.floor(atByte / PAGE));
        const high = Math.min(last, Math.floor((atByte + Math.max(bytes, 1) - 1) / PAGE));
        if (high < low)
        {
            return NO_PAGES;
        }
        const at = clock.look(low, high);
        const seen = this.seen;
        if (typeof seen === 'number')
        {
            this.seen = at;
            return (clock.writtenAt.get(first) ?? 0) > seen ? onePage(clock.pages, first)
                : NO_PAGES;
        }
        // Most looks find nothing written: those answer the one empty list. Never emptied,
        // the clock's list keeps its room.
        const pages = clock.pages;
        let count = 0;
        for (let page = low; page <= high; page++)
        {
            if ((clock.writtenAt.get(page) ?? 0) > seen[page - first])
            {
                pages[count++] = page;
            }
            seen[page - first] = at;
        }
        if (count === 0)
        {
            return NO_PAGES;
        }
        pages.length = count;
        return pages;
    }
}
