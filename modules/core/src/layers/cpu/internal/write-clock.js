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

import { viewsTo } from '@bottlify/cellar/advanced';
import { wholeAddress } from '../../../system/address.js';

const PAGE = 4096;

/** The pages one block of the clock's own marks covers, a power of two: 1 MiB. */
const BLOCK_PAGES = 256;

/** A block's bytes in the run's memory: a tick and a snapshot's place for each page. */
const BLOCK_BYTES = BLOCK_PAGES * (4 + 1);

/** The last tick, then they begin again (`startOver`): a whole number of 31 bits is no object to
 * V8, and a look that finds a write keeps several. */
const LAST_TICK = 2 ** 30 - 1;

/**
 * What the clock keeps of a run of pages, made once one of them is found written: a page not
 * written since the clock began has none, and costs a look nothing. It lies in the run's
 * memory, 1.3 KB for each MiB ever found written, for the clock's life: at most 2.6 MB for a
 * guest of 2 GiB.
 */
class Block {
    /** @param {number} at  zeros, on a multiple of 4 */
    constructor(at){
        /** Where the tick each page was last found written at begins, in words of 4 bytes. */
        this.ticksAt = at / 4;
        /**
         * Where a byte a page begins: for one armed while another executor ran guest code, the
         * place of the counts' snapshot then: found written at every look until each odd one has
         * moved on. -1: settled.
         */
        this.placesAt = at + BLOCK_PAGES * 4;
        /** The latest of the ticks. */
        this.latest = 0;
        /** How many are not settled. */
        this.waiting = 0;
    }
}

/** The snapshots of the executors' counts kept, a ring: a page keeps its snapshot's place. */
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
 * The run's memory, where the clock keeps what it finds: zeros from `place`, -1 where there is
 * no room. Of a block with none every page is answered as written at every look.
 *
 * @typedef {{ memory: { readonly buffer: ArrayBufferLike },
 *     place: (bytes: number, options: { wait: boolean }) => number }} ClockRoom
 */

/**
 * @param {{ take: (first: number, last: number, out: number[]) => number,
 *     epochs: () => ArrayLike<number | undefined> }} engine
 *     take: the engine's marks of a range's pages into `out` from its start, how many
 *     answered, each armed again (`takeWrites`): those
 *     written since they were armed, never armed, or never marked by a store; epochs: each
 *     other executor's count of its runs of guest code, by its index, read at once (it may
 *     be one list filled again)
 * @param {ClockRoom} run @param {number} [lastTick]
 */
export function createWriteClock({ take, epochs }, run, lastTick = LAST_TICK){
    let tick = 0;
    /** Only look reads these marks. Watches keep their own results. @type {number[]} */
    const marks = [];
    /** By the number of its first page over `BLOCK_PAGES`; null where there was no room. @type {Map<number, Block | null>} */
    const blocks = new Map();
    let unsettledCount = 0;
    /** What every block is read through, by its place: read anew of this object each time. */
    const views = viewsTo(run.memory, 0);
    /** @param {Block} block @param {number} index @param {number} place  a snapshot's, or -1: settled */
    const unsettle = (block, index, place)=>{
        const change = (place >= 0 ? 1 : 0) - (views.signed[block.placesAt + index] >= 0 ? 1 : 0);
        views.signed[block.placesAt + index] = place;
        block.waiting += change;
        unsettledCount += change;
    };
    /** How many blocks have no room, and the tick from which it is asked for again. */
    let roomless = 0;
    let askAt = 0;
    /**
     * The block of pages `number`, made if there is none and there is room. One made after
     * there was none has all its pages written now, and unsettled by the runs of guest code
     * going on (`during`): which were written is not known, nor which of those runs tested a
     * page before it was armed at an earlier look.
     *
     * @param {number} number @param {number} during  a snapshot's place, or -1: none runs
     */
    const blockFor = (number, during)=>{
        const found = blocks.get(number);
        if (found || (found === null && tick < askAt))
        {
            return found;
        }
        const at = run.place(BLOCK_BYTES, NO_WAIT);
        if (at < 0)
        {
            askAt = tick + ASK_AGAIN;
            roomless += found === undefined ? 1 : 0;
            blocks.set(number, null);
            return null;
        }
        viewsTo(run.memory, at + BLOCK_BYTES);
        const block = new Block(at);
        views.signed.fill(-1, block.placesAt, block.placesAt + BLOCK_PAGES);
        blocks.set(number, block);
        if (found === null)
        {
            roomless--;
            views.ints.fill(tick, block.ticksAt, block.ticksAt + BLOCK_PAGES);
            block.latest = tick;
            for (let index = 0; index < BLOCK_PAGES; index++)
            {
                unsettle(block, index, during);
            }
        }
        return block;
    };
    /**
     * The counts' snapshots, each list filled again when the ring comes round to it; `newest`
     * is the last one's place.
     */
    const snapshots = Array.from({ length: SNAPSHOTS }, ()=>/** @type {number[]} */ ([]));
    let newest = -1;

    /**
     * The place of the counts' snapshot now, as the pages armed while an executor runs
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
        const last = newest < 0 ? null : snapshots[newest];
        let same = last !== null && last.length === now.length;
        for (let index = 0; same && index < now.length; index++)
        {
            same = /** @type {number[]} */ (last)[index] === (now[index] ?? 0);
        }
        if (!same)
        {
            newest = (newest + 1) % SNAPSHOTS;
            const into = snapshots[newest];
            into.length = now.length;
            for (let index = 0; index < now.length; index++)
            {
                into[index] = now[index] ?? 0;
            }
        }
        return newest;
    };
    /**
     * Whether every executor that ran guest code at the snapshot in `place` has ended that run.
     * A snapshot the ring came round to reads as the later one in its place, which waits
     * for every run that one saw: never settled sooner, at most a look or two later.
     *
     * @param {number} place @param {ArrayLike<number | undefined>} now
     */
    const settled = (place, now)=>{
        const then = snapshots[place];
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
        tick === lastTick && startOver();
        tick++;
        const count = take(first, last, marks);
        // After the arming: an executor running then may have tested a page
        // before it.
        // The counts read once a look: a page's are read at once, and running keeps a copy.
        const now = count > 0 || unsettledCount > 0 || roomless > 0 ? epochs() : null;
        const during = count > 0 || roomless > 0 ? running(/** @type {any} */ (now)) : -1;
        for (let index = 0; index < count; index++)
        {
            const page = marks[index];
            const block = blockFor(Math.floor(page / BLOCK_PAGES), during);
            if (!block)
            {
                continue;
            }
            views.ints[block.ticksAt + page % BLOCK_PAGES] = block.latest = tick;
            unsettle(block, page % BLOCK_PAGES, during);
        }
        // Nothing may be written there any more: a look that meets one asks too.
        const asked = roomless > 0 && tick >= askAt ? Math.floor(last / BLOCK_PAGES) : -1;
        for (let number = Math.floor(first / BLOCK_PAGES); number <= asked; number++)
        {
            if (blocks.get(number) === null)
            {
                blockFor(number, during);
            }
        }
        /** @type {Block | null | undefined} */
        let block;
        for (let page = unsettledCount > 0 ? first : last + 1; page <= last; page++)
        {
            const index = page % BLOCK_PAGES;
            block = page === first || index === 0 ? blocks.get(Math.floor(page / BLOCK_PAGES))
                : block;
            if (!block || block.waiting === 0)
            {
                page += BLOCK_PAGES - 1 - index;
                continue;
            }
            const then = views.signed[block.placesAt + index];
            if (then >= 0 && views.ints[block.ticksAt + index] !== tick)
            {
                views.ints[block.ticksAt + index] = block.latest = tick;
                if (settled(then, /** @type {any} */ (now)))
                {
                    unsettle(block, index, -1);
                }
            }
        }
        return tick;
    };

    const clock = { look, blocks, views, pages: /** @type {number[]} */ ([]),
        /** What `take` answers, by its length (`listOf`). @type {(number[] | null)[]} */
        lists: new Array(LISTED + 1).fill(null),
        /** How often the ticks began again. */
        round: 0 };
    /** The ticks begin again: every page ever found written counts as written now, to each watch
     * anew, as none can say of a tick of before whether it is older. */
    const startOver = ()=>{
        clock.round++;
        tick = 1;
        askAt = 0;
        for (const block of blocks.values())
        {
            if (block !== null)
            {
                views.ints.fill(tick, block.ticksAt, block.ticksAt + BLOCK_PAGES);
                block.latest = tick;
            }
        }
    };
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
         * What it answers increases across all pages, including those another watch armed.
         * @param {number} address @param {number} length
         */
        lastWrite(address, length){
            const start = wholeAddress(address);
            const first = Math.floor(start / PAGE);
            const last = Math.floor((start + Math.max(length, 1) - 1) / PAGE);
            const now = look(first, last);
            let latest = 0;
            /** @type {Block | null | undefined} */
            let block;
            for (let page = first; page <= last; page++)
            {
                const index = page % BLOCK_PAGES;
                block = page === first || index === 0
                    ? blocks.get(Math.floor(page / BLOCK_PAGES)) : block;
                if (block === null)
                {
                    latest = now;
                    break;
                }
                if (block === undefined || block.latest <= latest)
                {
                    page += BLOCK_PAGES - 1 - index;
                    continue;
                }
                latest = Math.max(latest, views.ints[block.ticksAt + index]);
            }
            return clock.round * (lastTick + 1) + latest;
        },
        /** Pages whose last arming may still be crossed by a store in flight. */
        unsettled: ()=>unsettledCount,
    };
}

/** How many looks after a refusal room is asked for again. */
const ASK_AGAIN = 32;

/** How the clock asks for room: a look never waits for any. */
const NO_WAIT = Object.freeze({ wait: false, name: 'writes' });

/** What a look that found nothing written answers. @type {number[]} */
const NO_PAGES = /** @type {any} */ (Object.freeze([]));

/** The longest answer with a list of its own length kept: 4 MiB written since the last look. */
const LISTED = 1024;

/**
 * The first `count` of `pages`, in the one list of that length: a list cut shorter gives its
 * room back, and one made longer again takes new, up to kilobytes a look where the lengths vary.
 * @param {(number[] | null)[]} lists @param {number[]} pages @param {number} count
 */
function listOf(lists, pages, count){
    if (count > LISTED)
    {
        pages.length = count;
        return pages;
    }
    const list = lists[count] ??= new Array(count).fill(0);
    for (let i = 0; i < count; i++)
    {
        list[i] = pages[i];
    }
    return list;
}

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
     *     blocks: Map<number, Block | null>, pages: number[], lists: (number[] | null)[],
     *     views: ReturnType<typeof viewsTo>, round: number }} clock
     * @param {number} first @param {number} last  pages
     * @param {number} at  the tick of the look it began with
     */
    constructor(clock, first, last, at){
        this.clock = clock;
        this.first = first;
        this.last = last;
        /** Nothing written up to this tick is still to be answered. */
        this.since = at;
        this.round = clock.round;
        /**
         * The tick each page was last answered as written at, or the watch's first: one not
         * written keeps it, as a write to come is later than both.
         *
         * @type {number | Int32Array}
         */
        this.seen = first === last ? at : new Int32Array(last - first + 1).fill(at);
    }

    /** The clock's ticks began again: all it knew of are before the first of them. */
    startOver(){
        this.round = this.clock.round;
        this.since = 0;
        this.seen = typeof this.seen === 'number' ? 0 : this.seen.fill(0);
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
        this.round === clock.round || this.startOver();
        const seen = this.seen;
        // Most looks find nothing written: those answer the one empty list. Never emptied,
        // the clock's list keeps its room.
        const pages = clock.pages;
        let count = 0;
        /** @type {Block | null | undefined} */
        let block;
        for (let page = low; page <= high; page++)
        {
            const index = page % BLOCK_PAGES;
            block = page === low || index === 0
                ? clock.blocks.get(Math.floor(page / BLOCK_PAGES)) : block;
            if (block === null)
            {
                pages[count++] = page;
                continue;
            }
            if (block === undefined || block.latest <= this.since)
            {
                page += BLOCK_PAGES - 1 - index;
                continue;
            }
            if (typeof seen === 'number')
            {
                if (clock.views.ints[block.ticksAt + index] > seen)
                {
                    pages[count++] = page;
                    this.seen = at;
                }
            }
            else if (clock.views.ints[block.ticksAt + index] > seen[page - first])
            {
                pages[count++] = page;
                seen[page - first] = at;
            }
        }
        if (low === first && high === last)
        {
            this.since = at;
        }
        if (count === 0)
        {
            return NO_PAGES;
        }
        return listOf(clock.lists, pages, count);
    }
}
