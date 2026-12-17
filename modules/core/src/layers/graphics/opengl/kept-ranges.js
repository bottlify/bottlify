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
 */

import { GuestSpan } from '../internal/guest-span.js';

/** @typedef {import('../internal/guest-span.js').ByteSource} ByteSource */

/** The bytes of client ranges each side keeps, past which the least recently drawn go. */
export const KEPT_BYTES = 32 << 20;

/**
 * @typedef {{ length: number, drop: (() => void) | null, watch?: { take: (address: number,
 *     length: number) => number[] } | null, [field: string]: any }} KeptRange
 *     a kept range: what its side keeps of it, `drop` run when it is let go
 */

/**
 * @typedef {(kind: string, address: number, length: number)
 *     => { bytes: ByteSource | null, entry: KeptRange }} Keep
 *     a range a draw reads as `kind`: its bytes where the played side is to take them
 *     (always, on the recording), null where it binds its own copy
 */

/**
 * The list of kept ranges, the same on both sides.
 *
 * @param {(entry: KeptRange, address: number, length: number) => ByteSource | null} take
 *     the side's own look at a range it reads
 * @returns {Keep}
 */
export function createKeptRanges(take){
    /** @type {Map<string, KeptRange>} */
    const kept = new Map();
    let bytes = 0;
    return (kind, address, length)=>{
        const key = `${kind}:${address}:${length}`;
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
        for (const [oldest, old] of kept)
        {
            if (bytes <= KEPT_BYTES || old === entry)
            {
                break;
            }
            kept.delete(oldest);
            bytes -= old.length;
            old.drop?.();
        }
        return { bytes: take(entry, address, length), entry };
    };
}

/**
 * Whether a range is new or written since its side last took it, by the engine's
 * write watch (`watchWrites`); always, without one.
 *
 * @param {KeptRange} entry @param {number} address @param {number} length
 * @param {((address: number, length: number) => ({ take: (address: number,
 *     length: number) => number[] } | null)) | null | undefined} watchWrites
 */
const written = (entry, address, length, watchWrites)=>{
    if (entry.watch === undefined)
    {
        entry.watch = watchWrites?.(address, length) ?? null;
        // Looked at from now: what is taken now is what it compares against.
        entry.watch?.take(address, length);
        return true;
    }
    return entry.watch === null || entry.watch.take(address, length).length > 0;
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
            ? new GuestSpan(guest, address, length) : null));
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
    });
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
