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
 * written since the look.
 *
 * @typedef {{ at: number, copy?: ByteSource, from: number }} RingIndices
 */

/** The bytes of client ranges each side keeps, past which the least recently drawn go. */
export const KEPT_BYTES = 32 << 20;

/**
 * The ranges watched apart from the list at most: each costs a record and a watch, not its
 * bytes, and a range asked once and never again (indices made anew each frame) waits here.
 */
export const WATCHED_RANGES = 8192;

/** @type {Map<number, string>} the kinds the three index types are kept under, named once */
const INDEX_KINDS = new Map([GL.UNSIGNED_BYTE, GL.UNSIGNED_SHORT, GL.UNSIGNED_INT]
    .map(type=>[type, `i${type}`]));

/** @param {number} type  an index type @returns {string} the kind its ranges are kept under */
export const indexKind = type=>INDEX_KINDS.get(type) ?? `i${type}`;

/**
 * What the eviction walks while the ranges fit their bytes: none. A map's walk first
 * steps over every entry deleted from its front, and each draw deletes and sets its
 * range again, so a walk begun at every draw was most of the draw's cost.
 */

/** The looks at ranges a write watch made, counted: the order `stillAt` compares. */
let looks = 0;

/** The count of looks so far: a range written after this is found by a later look. */
export const keptLooks = ()=>looks;

/**
 * @typedef {{ take: (address: number, length: number) => number[],
 *     changed?: (address: number, length: number) => number }} RangeWatch
 *     `changed` where the watch can answer how many pages without a list of them
 * @typedef {((address: number, length: number) => RangeWatch | null) | null | undefined}
 *     WatchWrites  the engine's write watch (`watchWrites`)
 */

/**
 * @typedef {{ length: number, drop: (() => void) | null, watch?: RangeWatch | null,
 *     from?: number, stale?: boolean, bytes: ByteSource | null, at: number,
 *     [field: string]: any }} KeptRange
 *     a kept range: what its side keeps of it, `drop` run when it is let go; `from`,
 *     the look since which its watch has found it unwritten; `stale`, taken again at its
 *     next draw whatever its watch finds; `bytes`, what the last `keep` of it answered,
 *     its `length` bytes from `at`
 */

/**
 * @typedef {{ (kind: string, address: number, length: number, ring?: RingIndices | null):
 *     KeptRange,
 *     stillAt: (kind: string, address: number, length: number, since: number)
 *         => 'kept' | 'handed' | 'written' | null }} Keep
 *     a range a draw reads as `kind`, with its `bytes` where the drawing side is to take
 *     them (always, on the recording), null where it binds its own copy; a ring's draw gives
 *     `ring`, is not looked at, and is answered the copy it hands, if any.
 */

/**
 * The list of kept ranges, the same on both sides.
 *
 * @param {(entry: KeptRange, address: number, length: number) => ByteSource | null} take
 *     the side's own look at a range it reads
 * @param {WatchWrites} [watchWrites]  where the side asks `stillAt`
 * @returns {Keep}
 */
export function createKeptRanges(take, watchWrites = null){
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
            if (watch)
            {
                // Looked at from now: what is taken now is what it compares against.
                wroteSince(watch, address, length);
                const added = spareWatched.pop() ?? /** @type {KeptRange} */ ({ code: 0,
                    address: 0, length: 0, watch: null, from: 0, drop: null, bytes: null,
                    at: 0 });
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
        if (!range.watch)
        {
            return null;
        }
        if (!entry)
        {
            watched.touch(range);
        }
        if (wroteSince(range.watch, address, length))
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
            entry = /** @type {KeptRange} */ ({ code, address, length, drop: null, bytes: null,
                at: 0 });
            bytes += length;
            kept.add(entry);
        }
        else
        {
            kept.touch(entry);
        }
        while (bytes > KEPT_BYTES && kept.oldest() !== entry)
        {
            const old = /** @type {KeptRange} */ (kept.dropOldest());
            bytes -= old.length;
            old.drop?.();
        }
        if (!ring)
        {
            entry.bytes = take(entry, address, length);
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
    return Object.assign(keep, { stillAt });
}

/**
 * Ranges found by kind, address and length, in the order they were last drawn: each a
 * record of its own, chained to the others at its address's dword and to the ones drawn
 * before and after it, so that finding or moving one makes nothing (a key of all three was
 * a number past a small integer, made at every look).
 */
function createRanges(){
    /** @type {Map<number, any>} */
    const byDword = new Map();
    /** The least recently drawn, and the most. @type {any} */
    let first = null;
    /** @type {any} */
    let last = null;
    /** @param {any} range */
    const unlink = range=>{
        if (range.older)
        {
            range.older.newer = range.newer;
        }
        else
        {
            first = range.newer;
        }
        if (range.newer)
        {
            range.newer.older = range.older;
        }
        else
        {
            last = range.older;
        }
        range.older = null;
        range.newer = null;
    };
    /** @param {any} range */
    const append = range=>{
        range.older = last;
        range.newer = null;
        if (last)
        {
            last.newer = range;
        }
        else
        {
            first = range;
        }
        last = range;
    };
    /** @param {any} range */
    const remove = range=>{
        unlink(range);
        const dword = range.address >>> 2;
        const head = byDword.get(dword);
        if (head === range)
        {
            if (range.sibling)
            {
                byDword.set(dword, range.sibling);
            }
            else
            {
                byDword.delete(dword);
            }
        }
        else
        {
            for (let at = head; at; at = at.sibling)
            {
                if (at.sibling === range)
                {
                    at.sibling = range.sibling;
                    break;
                }
            }
        }
        range.sibling = null;
    };
    return {
        /** @param {number} code @param {number} address @param {number} length */
        find(code, address, length){
            for (let at = byDword.get(address >>> 2); at; at = at.sibling)
            {
                if (at.code === code && at.address === address && at.length === length)
                {
                    return at;
                }
            }
            return undefined;
        },
        /** A range new to the list, the most recently drawn. @param {any} range */
        add(range){
            const dword = range.address >>> 2;
            range.sibling = byDword.get(dword) ?? null;
            byDword.set(dword, range);
            append(range);
        },
        /** @param {any} range */
        touch(range){
            if (range !== last)
            {
                unlink(range);
                append(range);
            }
        },
        oldest: ()=>first,
        remove,
        /** Lets the least recently drawn go, and answers it. */
        dropOldest(){
            const oldest = first;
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
 * Whether a range is new or written since its side last took it, by the engine's
 * write watch (`watchWrites`); always, without one.
 *
 * @param {KeptRange} entry @param {number} address @param {number} length
 * @param {WatchWrites} watchWrites
 */
const written = (entry, address, length, watchWrites)=>{
    looks++;
    if (entry.watch === undefined)
    {
        entry.watch = watchWrites?.(address, length) ?? null;
        // Looked at from now: what is taken now is what it compares against.
        if (entry.watch)
        {
            wroteSince(entry.watch, address, length);
        }
        entry.from = looks;
        return true;
    }
    if (entry.watch === null || wroteSince(entry.watch, address, length) || entry.stale)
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
    return createKeptRanges((entry, address, length)=>(
        written(entry, address, length, watchWrites)
            ? new GuestSpan(guest, address, length) : null), watchWrites);
}

/**
 * A kept range's bytes in the program's memory: the span it was handed last where that is
 * one, as its address and length never change; one made at every draw was a draw's garbage.
 *
 * @param {KeptRange} entry @param {import('../../../system/port.js').Port} guest
 */
const spanOf = (entry, guest)=>(entry.bytes instanceof GuestSpan && entry.bytes.guest === guest
    ? entry.bytes : new GuestSpan(guest, entry.address, entry.length));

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
    return createKeptRanges((entry, address, length)=>{
        if (written(entry, address, length, watchWrites))
        {
            lend(address, length);
        }
        return spanOf(entry, guest);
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
    return createKeptRanges((entry, address, length)=>(lent(address, length)
        ? spanOf(entry, guest) : null));
}
