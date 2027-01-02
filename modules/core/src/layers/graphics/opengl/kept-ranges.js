/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The client ranges a GL draw reads (indices, vertex arrays) kept in the renderer's own
 * buffers, taken again only where the write watch finds them written: a static mesh drawn
 * from client memory thousands of times a frame. Both sides of a remote context walk one
 * key list in draw order (`gpu-model.js` mirrors `gpu.js`), so both keep the same ranges:
 * the recording lends a range new or written, the played side takes what was lent whole,
 * else binds its copy; a lend is held until its call plays, so a later write never reaches it.
 * A ring record's copy stands for the range while unwritten since the copy (`stillAt`); a
 * range no draw keeps yet is watched apart from the list, by the side that asks.
 */

import { GuestSpan } from '../internal/guest-span.js';
import { GL } from './constants.js';

/** @typedef {import('../internal/guest-span.js').ByteSource} ByteSource */

/**
 * Client indices a command ring's draw names by the program's address: `copy`, the
 * records holding the record's copy from `from`, for the drawing side to take; without
 * it, the copy that side keeps. Never the program's memory itself, which may have been
 * written since the look. `taken`: the range, once the record's turn came.
 *
 * @typedef {{ at: number, copy?: ByteSource, from: number, taken?: KeptRange | null }} RingIndices
 */

/** The bytes of client ranges each side keeps, past which the least recently drawn go. */
export const KEPT_BYTES = 32 << 20;
/**
 * The frames a range is kept for with no draw of it: what a program draws again after so long is
 * sent again, and what it left behind with its last room or level is not held.
 */
export const KEPT_FRAMES = 60;

/**
 * The ranges watched apart from the list at most: each costs a record and a watch, not its
 * bytes, and a range asked once and never again (indices made anew each frame) waits here.
 */
export const WATCHED_RANGES = 8192;

/**
 * The records let go that wait before the first is filled again: more than the ranges one draw
 * keeps, as a draw reads its indices' bounds after its vertices have pushed others out.
 */
const RESTING_RECORDS = 64;

/** @type {Map<number, string>} the kinds the three index types are kept under, named once */
const INDEX_KINDS = new Map([GL.UNSIGNED_BYTE, GL.UNSIGNED_SHORT, GL.UNSIGNED_INT]
    .map(type=>[type, `i${type}`]));

/** @param {number} type  an index type @returns {string} the kind its ranges are kept under */
export const indexKind = type=>INDEX_KINDS.get(type) ?? `i${type}`;

/** How a draw of a ring's run names its indices by the program's address (`RunMarks`): both sides
 * keep them, or the record's copy is to be taken. */
export const RING_KEPT = 1;
export const RING_HANDED = 2;

/** The looks at ranges a write watch made, counted: the order `stillAt` compares. */
let looks = 0;

/** The count of looks so far: a range written after this is found by a later look. */
export const keptLooks = ()=>looks;

/**
 * @typedef {{ take: (address: number, length: number) => number[],
 *     changed?: (address: number, length: number) => number }} RangeWatch
 *     `changed` where the watch can answer how many pages without a list of them
 * @typedef {((address: number, length: number) => RangeWatch | number | null) | null | undefined}
 *     WatchWrites  the latest write tick for a whole range, or a page watch
 */

/**
 * @typedef {{ length: number, drop: ((range: KeptRange) => void) | null,
 *     watch?: RangeWatch | number | null,
 *     from?: number, stale?: boolean, bytes: ByteSource | null, at: number,
 *     [field: string]: any }} KeptRange
 *     a kept range: what its side keeps of it, `drop` run when it is let go; `from`,
 *     the look since which its watch has found it unwritten; `stale`, taken again at its
 *     next draw whatever its watch finds; `bytes`, what the last `keep` of it answered,
 *     its `length` bytes from `at`
 */

/** @typedef {{ count: number, bytes: number }} RangeSum */
/**
 * What is kept now, by the frames since its last draw, and what went by its age (`KEPT_FRAMES`).
 *
 * @typedef {{ ranges: number, bytes: number, aged: number, agedBytes: number,
 *     drawnLast: RangeSum, older: RangeSum }} KeptFigures
 */

/**
 * @typedef {{ (kind: string, address: number, length: number, ring?: RingIndices | null):
 *     KeptRange,
 *     stillAt: (kind: string, address: number, length: number, since: number)
 *         => 'kept' | 'handed' | 'written' | null,
 *     asks: (since: number,
 *         named: { kept: number, handed: number, written: number }) => void,
 *     still: (kind: string, address: number, length: number) => number,
 *     frame: () => void, doubt: () => void,
 *     figures: () => KeptFigures }} Keep
 *     a range a draw reads as `kind`, its `bytes` where the drawing side is to take them
 *     (always, on the recording), null where it binds its copy; a ring's draw gives `ring`, and
 *     is answered its copy. `frame`: a swap; `doubt`: the other side lacks a range, so all go anew
 */

/**
 * A kept range's record, with all either side keeps of it from the start: filled again for
 * another range once it is let go (`RESTING_RECORDS`), as a program whose lists move every
 * frame keeps a new range at each draw.
 */
class KeptRecord extends GuestSpan {
    /** @param {import('../../../system/port.js').Port} guest */
    constructor(guest){
        super(guest, 0, 0);
        this.forget();
        /** @type {KeptRecord | null} */
        this.older = null;
        /** @type {KeptRecord | null} */
        this.newer = null;
        /** @type {KeptRecord | null} */
        this.sibling = null;
    }

    /** Nothing a range of before left is the next one's. */
    forget(){
        this.code = 0;
        /** @type {((range: any) => void) | null} */
        this.drop = null;
        /** Its place among those the played side holds (`retainIndices`). */
        this.spot = 0;
        /** Undefined until the first look, null where the side has none. */
        /** @type {RangeWatch | number | null | undefined} */
        this.watch = undefined;
        this.from = 0;
        /** The frame of its last draw, by the swaps both sides count (`frame`). */
        this.drawnIn = 0;
        this.stale = false;
        /** @type {ByteSource | null} */
        this.bytes = null;
        this.at = 0;
        /** The device's copy, where the side draws. @type {any} */
        this.buffer = null;
        this.min = 0;
        this.max = 0;
        /** @type {'uint16' | 'uint32'} */
        this.format = 'uint16';
    }
}

/**
 * The list of kept ranges, the same on both sides.
 *
 * @param {import('../../../system/port.js').Port} guest
 * @param {(entry: KeptRange, address: number, length: number) => boolean} take
 *     whether this draw reads the range from guest memory
 * @param {WatchWrites} [watchWrites]  where the side asks `stillAt`
 * @returns {Keep}
 */
export function createKeptRanges(guest, take, watchWrites = null){
    /** Each kind's number, by first use. @type {Map<string, number>} */
    const kinds = new Map();
    /** @param {string} kind */
    const codeOf = kind=>{
        let code = kinds.get(kind);
        if (code === undefined)
        {
            code = kinds.size;
            kinds.set(kind, code);
        }
        return code;
    };
    /** The ranges kept, by address, least recently drawn first. */
    const kept = createRanges();
    let bytes = 0;
    let frames = 0;
    let aged = 0;
    let agedBytes = 0;
    /** Records let go, the one resting longest first. */
    const resting = createChain();
    /**
     * @param {number} code @param {number} address @param {number} length
     * @returns {KeptRecord}
     */
    const recordFor = (code, address, length)=>{
        const record = resting.count > RESTING_RECORDS
            ? /** @type {KeptRecord} */ (resting.shift()) : new KeptRecord(guest);
        record.forget();
        record.code = code;
        record.address = address;
        record.length = length;
        return record;
    };
    /** Ranges `stillAt` watches that no draw keeps yet, least recently asked first. */
    const watched = createRanges();
    let watchedBytes = 0;
    let watchedCount = 0;
    /**
     * The records of watched ranges let go, each filled again by the next range watched:
     * a frame's draws watch hundreds of ranges new to it, a record each.
     * @type {KeptRange[]}
     */
    const spareWatched = [];
    /**
     * Whether a copy of the range made after `since` (`keptLooks`) is still its bytes:
     * `kept` where both sides keep them, `handed` where the copy is to be handed over,
     * `written` where it may not be; null where the side has no write watch, and for a
     * range it begins to watch here. It moves nothing both sides keep.
     *
     * @type {Keep['stillAt']}
     */
    const stillAt = (kind, address, length, since)=>{
        const code = codeOf(kind);
        const entry = kept.find(code, address, length);
        const range = entry ?? watched.find(code, address, length);
        if (range === undefined)
        {
            const watch = watchWrites?.(address, length) ?? null;
            if (watch !== null)
            {
                // Looked at from now: what is taken now is what it compares against.
                if (typeof watch !== 'number')
                {
                    wroteSince(watch, address, length);
                }
                const added = spareWatched.pop() ?? /** @type {KeptRange} */ ({ code: 0,
                    address: 0, length: 0, watch: null, from: 0, drop: null, bytes: null,
                    at: 0, spot: 0 });
                added.code = code;
                added.address = address;
                added.length = length;
                added.watch = watch;
                added.from = ++looks;
                watched.add(added);
                watchedBytes += length;
                watchedCount++;
                while (watchedBytes > KEPT_BYTES || watchedCount > WATCHED_RANGES)
                {
                    const old = /** @type {KeptRange} */ (watched.dropOldest());
                    watchedBytes -= old.length;
                    watchedCount--;
                    old.watch = null;
                    spareWatched.push(old);
                }
            }
            return null;
        }
        if (range.watch === null || range.watch === undefined)
        {
            return null;
        }
        if (!entry)
        {
            watched.touch(range);
        }
        if (changed(range, address, length, watchWrites))
        {
            // Taken here, the write is the next draw's: it takes the range again.
            range.from = ++looks;
            if (entry)
            {
                entry.stale = true;
            }
            return 'written';
        }
        if ((range.from ?? Infinity) > since)
        {
            return 'written';
        }
        return entry !== undefined && !entry.stale ? 'kept' : 'handed';
    };
    /** @param {KeptRecord} old  the least recently drawn @returns {number} its bytes */
    const letGo = old=>{
        kept.remove(old);
        old.drop?.(old);
        old.watch = undefined;
        old.buffer = null;
        resting.append(old);
        return old.length;
    };
    const frame = ()=>{
        frames++;
        for (let old = kept.oldest(); old && frames - old.drawnIn >= KEPT_FRAMES;
            old = kept.oldest())
        {
            const length = letGo(old);
            bytes -= length;
            aged++;
            agedBytes += length;
        }
    };
    /**
     * @param {string} kind @param {number} address @param {number} length
     * @param {RingIndices | null} [ring]
     * @returns {KeptRange}
     */
    const keep = (kind, address, length, ring)=>{
        const code = codeOf(kind);
        let entry = kept.find(code, address, length);
        if (entry === undefined)
        {
            // The range names guest bytes even while a draw is using a
            // device copy. Its next upload can read the same address.
            entry = recordFor(code, address, length);
            bytes += length;
            kept.add(entry);
        }
        else
        {
            kept.touch(entry);
        }
        entry.drawnIn = frames;
        for (let old = kept.oldest(); bytes > KEPT_BYTES && old !== entry; old = kept.oldest())
        {
            bytes -= letGo(old);
        }
        if (!ring)
        {
            entry.bytes = take(entry, address, length) ? entry : null;
            entry.at = 0;
            return entry;
        }
        if (ring.copy)
        {
            // The copy is the range's bytes since the watch's `from`: kept from here on.
            const range = watched.find(code, address, length);
            if (range)
            {
                watched.remove(range);
                watchedBytes -= range.length;
                watchedCount--;
                entry.watch = range.watch;
                entry.from = range.from;
                range.watch = null;
                spareWatched.push(range);
            }
            entry.stale = false;
        }
        // A record copies whole dwords: the range is the copy's first `length` bytes.
        entry.bytes = ring.copy ?? null;
        entry.at = ring.from;
        return entry;
    };
    const doubt = ()=>{
        for (let range = kept.oldest(); range; range = range.newer)
        {
            range.stale = true;
        }
    };
    const figures = ()=>{
        const drawnLast = { count: 0, bytes: 0 };
        const older = { count: 0, bytes: 0 };
        for (let range = kept.oldest(); range; range = range.newer)
        {
            const age = frames - range.drawnIn <= 1 ? drawnLast : older;
            age.count++;
            age.bytes += range.length;
        }
        return { ranges: kept.count(), bytes, aged, agedBytes, drawnLast, older };
    };
    /** How the lists of the run being played are looked at, and counted. */
    let since = 0;
    let named = { kept: 0, handed: 0, written: 0 };
    /** @type {Keep['asks']} */
    const asks = (from, counted)=>{
        since = from;
        named = counted;
    };
    /** @type {Keep['still']} */
    const still = (kind, address, length)=>{
        const how = stillAt(kind, address, length, since);
        if (how === null)
        {
            return 0;
        }
        named[how]++;
        return how === 'kept' ? RING_KEPT : how === 'handed' ? RING_HANDED : 0;
    };
    return Object.assign(keep, { stillAt, asks, still, frame, doubt, figures });
}

/** Records in the order they were appended, chained through themselves. */
function createChain(){
    /** The one appended longest ago, and the last. @type {any} */
    let first = null;
    /** @type {any} */
    let last = null;
    const chain = {
        count: 0,
        first: ()=>first,
        last: ()=>last,
        /** @param {any} record */
        append(record){
            record.older = last;
            record.newer = null;
            if (last)
            {
                last.newer = record;
            }
            else
            {
                first = record;
            }
            last = record;
            chain.count++;
        },
        /** @param {any} record */
        unlink(record){
            if (record.older)
            {
                record.older.newer = record.newer;
            }
            else
            {
                first = record.newer;
            }
            if (record.newer)
            {
                record.newer.older = record.older;
            }
            else
            {
                last = record.older;
            }
            record.older = null;
            record.newer = null;
            chain.count--;
        },
        /** Takes the one appended longest ago off, and answers it. */
        shift(){
            const record = first;
            chain.unlink(record);
            return record;
        },
    };
    return chain;
}

/** The heads of a list's chains at first: a power of two, doubled as the ranges pass it. */
const FIRST_HEADS = 256;
/** And at most: the bits `headOf` has. */
const MOST_HEADS = 0x10000;

/**
 * Ranges found by kind, address and length, in the order they were last drawn: each a
 * record of its own, chained to the others under its address's head and to the ones drawn
 * before and after it, so that finding, moving, adding or removing one makes nothing (a key
 * of all three was a number past a small integer, made at every look, and a map made its
 * table anew as addresses came and went).
 */
function createRanges(){
    /** @type {any[]} */
    let heads = new Array(FIRST_HEADS).fill(null);
    const drawn = createChain();
    /** @param {number} address  lists lie at dwords, often a power of two apart */
    const headOf = address=>
        (Math.imul(address >>> 2, 0x9e3779b1) >>> 16) & (heads.length - 1);
    /** @param {any} range */
    const chainUp = range=>{
        const head = headOf(range.address);
        range.sibling = heads[head];
        heads[head] = range;
    };
    const widen = ()=>{
        heads = new Array(heads.length * 2).fill(null);
        for (let range = drawn.first(); range; range = range.newer)
        {
            chainUp(range);
        }
    };
    /** @param {any} range */
    const remove = range=>{
        drawn.unlink(range);
        const head = headOf(range.address);
        if (heads[head] === range)
        {
            heads[head] = range.sibling;
        }
        else
        {
            let at = heads[head];
            while (at.sibling !== range)
            {
                at = at.sibling;
            }
            at.sibling = range.sibling;
        }
        range.sibling = null;
    };
    return {
        /** @param {number} code @param {number} address @param {number} length */
        find(code, address, length){
            for (let at = heads[headOf(address)]; at; at = at.sibling)
            {
                if (at.address === address && at.length === length && at.code === code)
                {
                    return at;
                }
            }
            return undefined;
        },
        /** A range new to the list, the most recently drawn. @param {any} range */
        add(range){
            drawn.append(range);
            chainUp(range);
            if (drawn.count > heads.length && heads.length < MOST_HEADS)
            {
                widen();
            }
        },
        /** @param {any} range */
        touch(range){
            if (range !== drawn.last())
            {
                drawn.unlink(range);
                drawn.append(range);
            }
        },
        oldest: drawn.first,
        count: ()=>drawn.count,
        remove,
        /** Lets the least recently drawn go, and answers it. */
        dropOldest(){
            const oldest = drawn.first();
            remove(oldest);
            return oldest;
        },
    };
}

/**
 * Whether the watch found the range written since its last look, the look taken: by its
 * count where it has one, which makes nothing.
 *
 * @param {RangeWatch} watch @param {number} address @param {number} length
 */
export const wroteSince = (watch, address, length)=>
    (watch.changed ? watch.changed(address, length) : watch.take(address, length).length) > 0;

/**
 * The latest write stays in the range itself. A page watch, where the source
 * supplies one instead, must also be read on the first look to arm it.
 * @param {KeptRange} entry @param {number} address @param {number} length
 * @param {WatchWrites} watchWrites
 */
function changed(entry, address, length, watchWrites){
    const was = entry.watch;
    if (was === null)
    {
        return true;
    }
    if (typeof was === 'object')
    {
        return wroteSince(was, address, length);
    }
    const watch = watchWrites?.(address, length) ?? null;
    entry.watch = watch;
    if (typeof watch === 'number')
    {
        return watch !== was;
    }
    if (watch)
    {
        wroteSince(watch, address, length);
    }
    return true;
}

/**
 * @param {KeptRange} entry @param {number} address @param {number} length
 * @param {WatchWrites} watchWrites
 */
const written = (entry, address, length, watchWrites)=>{
    looks++;
    if (changed(entry, address, length, watchWrites) || entry.stale)
    {
        entry.stale = false;
        entry.from = looks;
        return true;
    }
    return false;
};

/**
 * A context that draws here: a range is taken where it is new or written since.
 *
 * @param {import('../../../system/port.js').Port} guest
 * @param {Parameters<typeof written>[3]} watchWrites
 * @returns {Keep}
 */
export function localKeep(guest, watchWrites){
    return createKeptRanges(guest, (entry, address, length)=>
        written(entry, address, length, watchWrites), watchWrites);
}

/**
 * The recording's side: a range is lent (`lend`, the recording's `read`) where it is
 * new or written since; its bytes are always answered, for the model to read.
 *
 * @param {import('../../../system/port.js').Port} guest  the program's memory, unobserved
 * @param {Parameters<typeof written>[3]} watchWrites  without it every range is lent at
 *     every draw
 * @param {(address: number, length: number) => void} lend
 * @returns {Keep}
 */
export function recordedKeep(guest, watchWrites, lend){
    return createKeptRanges(guest, (entry, address, length)=>{
        if (written(entry, address, length, watchWrites))
        {
            lend(address, length);
        }
        return true;
    }, watchWrites);
}

/**
 * The played side's: a range the call was lent whole (`lent`) is taken again; any
 * other is bound from the copy kept.
 *
 * @param {import('../../../system/port.js').Port} guest  the program's memory as read here
 * @param {(address: number, length: number) => boolean} lent
 * @returns {Keep}
 */
export function playedKeep(guest, lent){
    return createKeptRanges(guest, (entry, address, length)=>lent(address, length));
}
