/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The client ranges a GL draw reads - its indices, its vertex arrays - kept by the
 * renderer in buffers of its own, taken again only where the engine's write watch
 * finds them written: a static mesh drawn from client memory thousands of times a
 * frame. A remote context's two sides walk one list of keys in the order the draws
 * read them (`gpu-model.js` mirrors `gpu.js`), so both keep the same ranges; the
 * recording lends a range new or written, the played side takes again what the call
 * was lent whole and binds its copy otherwise. A lend is held until its call is
 * played, so a write after a draw never reaches the bytes that draw was given.
 *
 * A copy of a range made earlier - the indices a command ring's record carries - is
 * the bytes where the range lies while the side's write watch finds the range
 * unwritten since before the copy was made (`stillAt`). Then the draw names the range
 * by its address (`RingIndices`): with no bytes where both sides keep it, or with the
 * copy where the drawing side is to take it - never the program's memory, which may
 * have been written since the look. A range no draw keeps yet is watched apart from
 * the list both sides walk, by the side that asks, until a draw keeps it.
 */

import { GuestSpan } from '../internal/guest-span.js';

/** @typedef {import('../internal/guest-span.js').ByteSource} ByteSource */

/**
 * Client indices a command ring's draw names by the program's address: `copy`, the
 * record's copy for the drawing side to take; without it, the copy that side keeps.
 *
 * @typedef {{ at: number, copy?: ByteSource }} RingIndices
 */

/** The bytes of client ranges each side keeps, past which the least recently drawn go. */
export const KEPT_BYTES = 32 << 20;

/**
 * What the eviction walks while the ranges fit their bytes: none. A map's walk first
 * steps over every entry deleted from its front, and each draw deletes and sets its
 * range again, so a walk begun at every draw was most of the draw's cost.
 */
const NO_RANGES = new Map();

/** The looks at ranges a write watch made, counted: the order `stillAt` compares. */
let looks = 0;

/** The count of looks so far: a range written after this is found by a later look. */
export const keptLooks = ()=>looks;

/**
 * @typedef {{ take: (address: number, length: number) => number[] }} RangeWatch
 * @typedef {((address: number, length: number) => RangeWatch | null) | null | undefined}
 *     WatchWrites  the engine's write watch (`watchWrites`)
 */

/**
 * @typedef {{ length: number, drop: (() => void) | null, watch?: RangeWatch | null,
 *     from?: number, stale?: boolean, [field: string]: any }} KeptRange
 *     a kept range: what its side keeps of it, `drop` run when it is let go; `from`,
 *     the look since which its watch has found it unwritten; `stale`, taken again at its
 *     next draw whatever its watch finds
 */

/**
 * @typedef {{ (kind: string, address: number, length: number, ring?: RingIndices | null):
 *     { bytes: ByteSource | null, entry: KeptRange },
 *     stillAt: (kind: string, address: number, length: number, since: number)
 *         => 'kept' | 'handed' | 'written' | null }} Keep
 *     a range a draw reads as `kind`: its bytes where the drawing side is to take them
 *     (always, on the recording), null where it binds its own copy; a ring's draw gives
 *     `ring`, is not looked at, and is answered the copy it hands, if any. `stillAt`:
 *     whether a copy of the range made after `since` (`keptLooks`) is still its bytes -
 *     `kept` where both sides keep them, `handed` where the copy is to be handed over -
 *     or `written` where it may not be; null where the side has no write watch, and for
 *     a range it begins to watch here. It moves nothing both sides keep.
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
    /** Each kind's number in a range's key, by first use. @type {Map<string, number>} */
    const kinds = new Map();
    /**
     * A range's key: a number where its kind's and length's bits fit beside the address,
     * which makes no string at every draw; a string past them.
     *
     * @param {string} kind @param {number} address @param {number} length
     * @returns {number | string}
     */
    const keyOf = (kind, address, length)=>{
        let code = kinds.get(kind);
        if (code === undefined)
        {
            code = kinds.size;
            kinds.set(kind, code);
        }
        return code < 16 && length >= 0 && length < 1 << 17
            ? ((code << 17) + length) * 2 ** 32 + (address >>> 0)
            : `${kind}:${address}:${length}`;
    };
    /** @type {Map<number | string, KeptRange>} */
    const kept = new Map();
    let bytes = 0;
    /**
     * Ranges `stillAt` watches that no draw keeps yet, least recently asked first.
     *
     * @type {Map<number | string, { watch: RangeWatch, from: number, length: number }>}
     */
    const watched = new Map();
    let watchedBytes = 0;
    /** @type {Keep['stillAt']} */
    const stillAt = (kind, address, length, since)=>{
        const key = keyOf(kind, address, length);
        const entry = kept.get(key);
        const range = entry ?? watched.get(key);
        if (range === undefined)
        {
            const watch = watchWrites?.(address, length) ?? null;
            if (watch)
            {
                // Looked at from now: what is taken now is what it compares against.
                watch.take(address, length);
                watched.set(key, { watch, from: ++looks, length });
                watchedBytes += length;
                for (const [oldest, old] of watchedBytes > KEPT_BYTES ? watched : NO_RANGES)
                {
                    if (watchedBytes <= KEPT_BYTES)
                    {
                        break;
                    }
                    watched.delete(oldest);
                    watchedBytes -= old.length;
                }
            }
            return null;
        }
        if (!range.watch)
        {
            return null;
        }
        if (range.watch.take(address, length).length > 0)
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
     */
    const keep = (kind, address, length, ring)=>{
        const key = keyOf(kind, address, length);
        let entry = kept.get(key);
        if (entry === undefined)
        {
            entry = { length, drop: null };
            bytes += length;
        }
        else
        {
            kept.delete(key);
        }
        kept.set(key, entry);
        for (const [oldest, old] of bytes > KEPT_BYTES ? kept : NO_RANGES)
        {
            if (bytes <= KEPT_BYTES || old === entry)
            {
                break;
            }
            kept.delete(oldest);
            bytes -= old.length;
            old.drop?.();
        }
        if (!ring)
        {
            return { bytes: take(entry, address, length), entry };
        }
        if (ring.copy)
        {
            // The copy is the range's bytes since the watch's `from`: kept from here on.
            const range = watched.get(key);
            if (range)
            {
                watched.delete(key);
                watchedBytes -= range.length;
                entry.watch = range.watch;
                entry.from = range.from;
            }
            entry.stale = false;
        }
        // A record copies whole dwords: the range is the copy's first `length` bytes.
        return { bytes: ring.copy?.subarray(0, length) ?? null, entry };
    };
    return Object.assign(keep, { stillAt });
}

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
        entry.watch?.take(address, length);
        entry.from = looks;
        return true;
    }
    if (entry.watch === null || entry.watch.take(address, length).length > 0 || entry.stale)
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
        return new GuestSpan(guest, address, length);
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
    return createKeptRanges((_, address, length)=>(lent(address, length)
        ? new GuestSpan(guest, address, length) : null));
}
