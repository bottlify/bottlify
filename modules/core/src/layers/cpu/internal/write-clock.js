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
 *
 * What is kept of each page is kept in Rust (`write-clock-rust/lib.rs`), in the run's memory.
 */

import { viewsTo } from '@bottlify/cellar/advanced';
import { wholeAddress } from '../../../system/address.js';
import { createSpanSets } from '../../../system/byte-spans.js';
import { rustModule } from '../../../system/rust-module.js';
import { WRITE_CLOCK_32, WRITE_CLOCK_64 } from './write-clock.bytes.js';

const PAGE = 4096;

/** The pages one block of the clock's own marks covers, a power of two: 1 MiB. */
const BLOCK_PAGES = 256;

/** A block's bytes in the run's memory, as `lib.rs` lays them out: two words, a tick a page, and
 * a snapshot's place a page. 1.3 KB for each MiB ever found written, for the clock's life. */
const BLOCK_BYTES = 8 + BLOCK_PAGES * (4 + 1);

/** The clock's words there: how many pages are not settled, each executor's count, a look's pages
 * in and out, then the snapshots of the counts. */
const WAITING = 1, COUNTS = 2, EXECUTORS = 32, PAGES = COUNTS + EXECUTORS;
const CLOCK_BYTES = (PAGES + BLOCK_PAGES + 64 * EXECUTORS) * 4;

/** The last tick, then they begin again (`startOver`): a whole number of 31 bits is no object to
 * V8, and a look that finds a write keeps several. */
const LAST_TICK = 2 ** 30 - 1;

/**
 * A watch over a range: its pages that may differ from what the caller last looked at.
 *
 * @typedef {Object} WriteWatch
 * @property {(address: number, length: number) => number[]} take  the pages of
 *     `[address, address + length)` (clipped to the watched range) written since
 *     this watch last took them, or since it began; looked at from now. The list is
 *     the clock's, filled again by the next take of any of its watches: read it first.
 * @property {import('../../../system/byte-spans.js').SpanSets} sets  for what its caller keeps
 */

/**
 * The run's memory, where the clock keeps what it finds: zeros from `place`, -1 where there is
 * no room. Of a block with none every page is answered as written at every look.
 *
 * @typedef {{ memory: { readonly buffer: ArrayBufferLike },
 *     place: (bytes: number, options: { wait: boolean, name: string }) => number }} ClockRoom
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
    /**
     * Where each block begins, in words, by the number of its first page over `BLOCK_PAGES`: made
     * once a page of it is found written, as one not written since the clock began costs a look
     * nothing; `NO_ROOM` where there was none. @type {Map<number, number>}
     */
    const blocks = new Map();
    /** What the words of the run's memory are read through: read anew of this object each time. */
    const views = viewsTo(run.memory, 0);
    /** Where the clock's own words begin, got with the first block; `NO_ROOM` before. */
    let at = NO_ROOM;
    /** @type {any} */
    let kernel = null;
    /** Its `look`, asked at each look. @type {(...words: number[]) => number} */
    let lookIn = ()=>0;
    /** How many counts were read last. */
    let counted = 0;
    /** The latest tick anything was found written at. */
    let latest = 0;
    /** How many blocks have no room, and the tick from which it is asked for again. */
    let roomless = 0;
    let askAt = 0;
    /** @returns {boolean} whether there is room for the clock's own words */
    const begun = ()=>{
        if (at === NO_ROOM && tick >= askAt)
        {
            const place = run.place(CLOCK_BYTES, NO_WAIT);
            if (place >= 0)
            {
                at = place / 4;
                kernel = rustModule(/** @type {WebAssembly.Memory} */ (run.memory), WRITE_CLOCK_32,
                    WRITE_CLOCK_64);
                viewsTo(run.memory, place + CLOCK_BYTES);
                lookIn = kernel.look;
                kernel.begin(at);
            }
        }
        return at !== NO_ROOM;
    };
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
        if (found !== undefined && (found !== NO_ROOM || tick < askAt))
        {
            return found;
        }
        const place = at === NO_ROOM ? -1 : run.place(BLOCK_BYTES, NO_WAIT);
        if (place < 0)
        {
            askAt = tick + ASK_AGAIN;
            roomless += found === undefined ? 1 : 0;
            blocks.set(number, NO_ROOM);
            return NO_ROOM;
        }
        viewsTo(run.memory, place + BLOCK_BYTES);
        blocks.set(number, place / 4);
        kernel.block(at, place / 4, found === undefined ? 0 : tick,
            found === undefined ? -1 : during);
        if (found !== undefined)
        {
            roomless--;
            latest = tick;
        }
        return place / 4;
    };
    /**
     * The executors' counts read, once a look and after the arming: one running then may have
     * tested a page before it. The place of their snapshot, as the pages armed while one runs
     * keep it, where any runs guest code; else -1.
     */
    const running = ()=>{
        const now = epochs();
        const words = views.ints;
        let odd = 0;
        for (let index = 0; index < now.length; index++)
        {
            const count = now[index] ?? 0;
            words[at + COUNTS + index] = count;
            odd |= count;
        }
        // Fewer than before: those gone count none.
        for (; counted > now.length; counted--)
        {
            words[at + COUNTS + counted - 1] = 0;
        }
        counted = now.length;
        return (odd & 1) === 0 ? -1 : kernel.noted(at);
    };

    /**
     * A look, at a new tick (`step`), at the pages of a range: those the engine found written and
     * those still unsettled are made written at it. Into `pages` go those last written after tick
     * `since`, in order, and those of a block with no room: written for all one knows.
     *
     * @param {number} first @param {number} last  pages @param {number} since
     * @param {number} [seen]  the word of page `home`, and of each after it, with the tick it was
     *     last answered at: only one written later is, and the tick is now. 0: none
     * @param {number} [home] @returns {number} how many
     */
    const look = (first, last, since, seen = 0, home = 0)=>{
        const count = take(first, last, marks);
        const waits = at !== NO_ROOM && views.ints[at + WAITING] > 0;
        if (count === 0 && !waits && roomless === 0 && latest <= since)
        {
            return 0;
        }
        const during = (count > 0 || waits || roomless > 0) && begun() ? running() : -1;
        const pages = clock.pages;
        let total = 0;
        let mark = 0;
        const past = Math.floor(last / BLOCK_PAGES);
        for (let number = Math.floor(first / BLOCK_PAGES); number <= past; number++)
        {
            const start = number * BLOCK_PAGES;
            const from = Math.max(first - start, 0);
            const to = Math.min(last - start, BLOCK_PAGES - 1);
            const met = mark < count && marks[mark] <= start + to;
            let block = blocks.get(number);
            // Nothing may be written there any more: a look that meets one with no room asks too.
            if (met && block === undefined || block === NO_ROOM && tick >= askAt)
            {
                block = blockFor(number, during);
            }
            if (block === undefined)
            {
                continue;
            }
            if (block === NO_ROOM)
            {
                for (; mark < count && marks[mark] <= start + to; mark++);
                for (let page = start + from; page <= start + to; page++)
                {
                    pages[total++] = page;
                }
                continue;
            }
            const words = views.ints;
            const list = at + PAGES;
            let its = 0;
            for (; mark < count && marks[mark] <= start + to; mark++)
            {
                words[list + its++] = marks[mark] - start;
            }
            if (its > 0 || waits)
            {
                latest = tick;
            }
            const found = lookIn(at, block, from, to, its, tick, during, since,
                seen === 0 ? 0 : seen + start - home);
            for (let k = 0; k < found; k++)
            {
                pages[total++] = start + words[list + k];
            }
        }
        return total;
    };

    const clock = { look, views, pages: /** @type {number[]} */ ([]),
        /** Where what is known of a watched range is kept (graphics' `changed.js`). */
        sets: createSpanSets(run),
        /** What `take` answers, by its length (`listOf`). @type {(number[] | null)[]} */
        lists: new Array(LISTED + 1).fill(null),
        /** How often the ticks began again. */
        round: 0,
        /** The tick of the look about to be made. The ticks begin again past the last: every page
         * ever found written counts as written then, to each watch anew, as none can say of a
         * tick of before whether it is older. */
        step(){
            if (tick === lastTick)
            {
                clock.round++;
                tick = 1;
                askAt = 0;
                latest = 1;
                for (const block of blocks.values())
                {
                    block === NO_ROOM || kernel.written(block, tick);
                }
            }
            return ++tick;
        } };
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
            const now = clock.step();
            look(first, last, now);
            return new Watch(clock, first, last, now);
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
            const now = clock.step();
            look(first, last, now);
            let most = 0;
            const past = Math.floor(last / BLOCK_PAGES);
            for (let number = Math.floor(first / BLOCK_PAGES); number <= past && most < now;
                number++)
            {
                const block = blocks.get(number);
                const from = number * BLOCK_PAGES;
                most = block === undefined ? most : block === NO_ROOM ? now
                    : kernel.latest(block, Math.max(first - from, 0),
                        Math.min(last - from, BLOCK_PAGES - 1), most);
            }
            return clock.round * (lastTick + 1) + most;
        },
        /** Pages whose last arming may still be crossed by a store in flight. */
        unsettled: ()=>(at === NO_ROOM ? 0 : views.ints[at + WAITING]),
    };
}

/** In place of where words begin: there was no room for them. */
const NO_ROOM = -1;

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
 * most of the bytes they cost.
 *
 * @implements {WriteWatch}
 */
class Watch {
    /**
     * @param {{ look: (first: number, last: number, since: number, seen?: number,
     *     home?: number) => number, step: () => number, pages: number[],
     *     lists: (number[] | null)[], round: number, views: ReturnType<typeof viewsTo>,
     *     sets: import('../../../system/byte-spans.js').SpanSets }} clock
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
         * Where a word a page says the tick it was last answered at, 0 for none: made by the
         * first take of less than all of it, as after one of all `since` says it.
         *
         * @type {import('../../../system/byte-spans.js').Place | null}
         */
        this.seen = null;
        this.askAt = 0;
    }

    get sets(){
        return this.clock.sets;
    }

    /** The clock's ticks began again: all it knew of are before the first of them. */
    startOver(){
        this.round = this.clock.round;
        this.since = 0;
        this.askAt = 0;
        this.seen !== null && this.clearSeen(this.seen.at);
    }

    /** @param {number} at */
    clearSeen(at){
        this.clock.views.ints.fill(0, at, at + this.last - this.first + 1);
    }

    /** Where what each page was answered at lies: 0 where the run has no room for it, and a page
     * written is answered till all of the range is taken. Asked for again some looks later.
     * @param {number} at  the tick now */
    seenAt(at){
        if (this.seen === null && at >= this.askAt)
        {
            this.seen = this.clock.sets.wordsOf(this, this.last - this.first + 1);
            this.askAt = at + ASK_AGAIN;
            this.seen !== null && this.clearSeen(this.seen.at);
        }
        return this.seen === null ? 0 : this.seen.at;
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
        const whole = low === first && high === last;
        const at = clock.step();
        this.round === clock.round || this.startOver();
        const count = clock.look(low, high, this.since,
            whole && this.seen === null ? 0 : this.seenAt(at), first);
        if (whole)
        {
            this.since = at;
        }
        // Most looks find nothing written: those answer the one empty list. Never emptied,
        // the clock's list keeps its room.
        if (count === 0)
        {
            return NO_PAGES;
        }
        return listOf(clock.lists, clock.pages, count);
    }
}
