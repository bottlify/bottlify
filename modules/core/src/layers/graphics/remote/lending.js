/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Guest memory lent to the played side rather than copied into a batch: where
 * the guest's memory is shared, what an unlock let the program write is sent
 * as where it lies, and the played side copies it out of guest memory when it
 * plays the record.
 *
 * Until then the bytes must stay as they were at the record. The program
 * writes them again only after something on this side lets it -- a lock, a
 * copy the device makes, a block given back -- and each of those claims the
 * range first. A claim on a lend the played side has not begun copies the
 * bytes into a stash both sides see and points the lend there; one it is
 * reading waits the copy out; one it has read is done. So neither side waits
 * on the other for longer than a copy, and never for a record still unsent:
 * a lend's room in the stash is taken when it is lent -- in the order the
 * played side reads them, so the stash is a ring -- and a range with no room
 * left is copied into the batch as before.
 *
 * Each lend is a slot of two words: its state, and where in the stash its
 * bytes are when they are there. The state moves LENT -> READING -> DONE on
 * the played side, or LENT -> STASHED -> DONE when this side claims first; a
 * compare-exchange on each side decides which. A claim that waits for a read
 * sleeps on the slot's state (Cellar's bell), counted in the word after the
 * slots, and the played side notifies only when one sleeps.
 */

import { deadlineOf, wake, waitFor } from '@bottlify/cellar';
import { ownedBuffer } from '../../../system/buffers.js';
import { waitAnswering } from '../../../system/answering-waits.js';

export const LEND = Object.freeze({ FREE: 0, LENT: 1, READING: 2, DONE: 3, STASHED: 4 });

/** How many lends may be outstanding at once; one more is copied as before. */
export const LEND_SLOTS = 4096;

/** The word after the slots: the claims asleep on a read. */
const SLEEPS = LEND_SLOTS * 2;

/** The bytes the stash holds: the most the lends outstanding at once may cover. */
export const STASH_BYTES = 16 << 20;

/**
 * The smallest allocation whose bytes are lent; a smaller one's are copied
 * into the batch. A lent level's lock is the host's, since only the host's
 * lock claims the lend back before the program writes over it: Call of Duty
 * 4 locks every level of a 32x32 texture every frame, 151 thousand locks in
 * eight minutes on the process's executor, each a whole sync of the device's
 * ring and a wait of the thread that draws, to save copying 1.3 KB.
 */
export const LEND_LEAST = 64 << 10;

/** How long a claim waits on a read the played side began before it gives the bytes up. */
const WAIT_LIMIT_MS = 10000;

/**
 * The shared parts of a lending: the slots and the stash, made on the side
 * that lends and sent once to the side that reads.
 *
 * @param {number} [frames]  where the frame table lies in the RAM's buffer, -1 where
 *     there is none (`placeOf`)
 * @returns {{ slots: SharedArrayBuffer, stash: SharedArrayBuffer, frames: number }}
 */
export function createLendingBuffers(frames = -1){
    return { slots: new SharedArrayBuffer(LEND_SLOTS * 8 + 4),
        stash: /** @type {SharedArrayBuffer} */ (ownedBuffer({ layer: 'graphics',
            purpose: 'lend stash' }, STASH_BYTES, { shared: true })), frames };
}

/**
 * Where `length` bytes from guest `address` lie in `memory` - the RAM, byte 0 at
 * `base` - by the frame table at byte `frames` of its buffer (`roadmap/mmu.md`):
 * their frames one after another, or -1. Both sides ask it, so a lend's bytes
 * are found where the lender found them.
 *
 * @param {Uint8Array} memory @param {number} frames @param {number} base
 * @param {number} address @param {number} length
 */
export function placeOf(memory, frames, base, address, length){
    if (frames < 0)
    {
        return address - base;
    }
    const table = new Int32Array(memory.buffer, frames, 0x10000);
    const first = Atomics.load(table, address >>> 16);
    const delta = first & ~3;
    // CHECK (bit 0): not mapped, or a page in it closed - never an address to hand on.
    if ((first & 1) !== 0)
    {
        return -1;
    }
    for (let frame = (address >>> 16) + 1; frame <= (address + length - 1) >>> 16; frame++)
    {
        const entry = Atomics.load(table, frame);
        if ((entry & 1) !== 0 || (entry & ~3) !== delta)
        {
            return -1;
        }
    }
    return address + delta - base;
}

/**
 * @typedef {Object} Lender
 * @property {(address: number, length: number) => number} lend
 *     a slot for the range, or -1 when no slot or no room in the stash is
 *     free or the range is not in the memory the played side sees: then the
 *     bytes go as before
 * @property {() => boolean} unsent
 *     whether anything was lent since the last `sent`: the sooner the played
 *     side has it, the likelier it is read before a claim
 * @property {() => void} sent  what was lent went to the played side
 * @property {number} least  the smallest allocation lent (`LEND_LEAST`)
 * @property {(address: number, length: number) => void} claim
 *     before anything on this side lets the range be written: every lend it
 *     overlaps is made safe to write over
 * @property {() => { lent: number, lentBytes: number, stashed: number, stashedBytes: number,
 *     waited: number, waitedMs: number }} diagnostics
 */

/**
 * The lending side.
 *
 * @param {Object} options
 * @param {SharedArrayBuffer} options.slots
 * @param {SharedArrayBuffer} options.stash
 * @param {Uint8Array | (() => Uint8Array)} options.memory  the guest's memory as the played
 *     side sees it, or what answers it as it is now: a memory that grows is a longer view
 *     after it grew, which the played side is sent before what is lent there
 * @param {number} [options.base]       the guest address of `memory`'s first byte
 * @param {number} [options.frames]     the frame table's place in its buffer (`placeOf`)
 * @param {() => number} [options.now]
 * @param {number} [options.least]     the smallest allocation lent (`LEND_LEAST`)
 * @returns {Lender}
 */
export function createLender(options){
    const { slots, stash, memory, base = 0, now = ()=>performance.now(),
        least = LEND_LEAST, frames = -1 } = options;
    const view = typeof memory === 'function' ? memory : ()=>memory;
    const states = new Int32Array(slots);
    const stashBytes = new Uint8Array(stash);
    /** @type {number[]} */
    const free = [];
    for (let slot = LEND_SLOTS - 1; slot >= 0; slot--)
    {
        free.push(slot);
    }
    /**
     * Every slot in use, in the order lent: the range, its room in the stash,
     * and whether it was claimed (then it is no longer the range's).
     *
     * @type {{ slot: number, address: number, end: number, at: number, claimed: boolean,
     *     stash: { start: number, end: number, gone: boolean } }[]}
     */
    let out = [];
    /**
     * The stash's rooms, oldest first; a room is given back when its lend is
     * done, and the ring's tail moves on past what is given back.
     *
     * @type {{ start: number, end: number, gone: boolean }[]}
     */
    const parts = [];
    let head = 0;
    const counts = { lent: 0, lentBytes: 0, stashed: 0, stashedBytes: 0, waited: 0,
        waitedMs: 0 };
    let unsent = false;

    /** @param {number} length @returns {{ start: number, end: number, gone: boolean } | null} */
    const take = length=>{
        if (length > STASH_BYTES)
        {
            return null;
        }
        let start = -1;
        if (parts.length === 0)
        {
            start = 0;
        }
        else
        {
            const tail = parts[0].start;
            if (head > tail)
            {
                if (head + length <= STASH_BYTES)
                {
                    start = head;
                }
                else if (length <= tail)
                {
                    start = 0;
                }
            }
            else if (head + length <= tail)
            {
                start = head;
            }
        }
        if (start < 0)
        {
            return null;
        }
        const part = { start, end: start + length, gone: false };
        parts.push(part);
        head = part.end;
        return part;
    };

    /** The slots the played side is done with, freed; their stash given back. */
    const prune = ()=>{
        out = out.filter(entry=>{
            if (Atomics.load(states, entry.slot * 2) !== LEND.DONE)
            {
                return true;
            }
            entry.stash.gone = true;
            free.push(entry.slot);
            return false;
        });
        while (parts.length > 0 && parts[0].gone)
        {
            parts.shift();
        }
        if (parts.length === 0)
        {
            head = 0;
        }
    };

    /** @param {number} slot */
    const waitDone = slot=>{
        if (Atomics.load(states, slot * 2) === LEND.DONE)
        {
            return;
        }
        const started = now();
        counts.waited++;
        // What this thread answers is answered meanwhile: the played side may
        // be waiting on the keeper here before it finishes the read.
        waitAnswering(until=>{
            for (let state = Atomics.load(states, slot * 2); state !== LEND.DONE;
                state = Atomics.load(states, slot * 2))
            {
                if (waitFor(states, slot * 2, state, SLEEPS, until) === 'timed-out')
                {
                    return Atomics.load(states, slot * 2) === LEND.DONE;
                }
            }
            return true;
        }, deadlineOf(WAIT_LIMIT_MS));
        counts.waitedMs += now() - started;
    };

    return {
        least,
        lend(address, length){
            const seen = view();
            const at = length > 0 ? placeOf(seen, frames, base, address, length) : -1;
            if (length <= 0 || at < 0 || at + length > seen.length)
            {
                return -1;
            }
            let room = free.length > 0 ? take(length) : null;
            if (!room)
            {
                prune();
                room = free.length > 0 ? take(length) : null;
                if (!room)
                {
                    return -1;
                }
            }
            const slot = /** @type {number} */ (free.pop());
            Atomics.store(states, slot * 2, LEND.LENT);
            out.push({ slot, address, end: address + length, at, claimed: false, stash: room });
            unsent = true;
            counts.lent++;
            counts.lentBytes += length;
            return slot;
        },
        unsent: ()=>unsent,
        sent(){
            unsent = false;
        },
        claim(address, length){
            const end = address + length;
            let any = false;
            for (const entry of out)
            {
                if (entry.claimed || entry.end <= address || entry.address >= end)
                {
                    continue;
                }
                any = true;
                entry.claimed = true;
                const slot = entry.slot;
                if (Atomics.load(states, slot * 2) === LEND.DONE)
                {
                    continue;
                }
                if (Atomics.load(states, slot * 2) === LEND.LENT)
                {
                    stashBytes.set(view().subarray(entry.at, entry.at + entry.end - entry.address),
                        entry.stash.start);
                    Atomics.store(states, slot * 2 + 1, entry.stash.start);
                    if (Atomics.compareExchange(states, slot * 2, LEND.LENT, LEND.STASHED)
                        === LEND.LENT)
                    {
                        counts.stashed++;
                        counts.stashedBytes += entry.end - entry.address;
                        continue;
                    }
                }
                waitDone(slot);
            }
            if (any)
            {
                prune();
            }
        },
        diagnostics: ()=>({ ...counts }),
    };
}

/**
 * The reading side.
 *
 * @param {Object} options
 * @param {SharedArrayBuffer} options.slots
 * @param {SharedArrayBuffer} options.stash
 * @param {Uint8Array | (() => Uint8Array)} options.memory  the guest's memory, or what
 *     answers it as it is now: a memory that grows is a longer view after it grew
 * @param {number} [options.base]      the guest address of `memory`'s first byte
 * @param {number} [options.frames]    the frame table's place in its buffer (`placeOf`)
 * @returns {(slot: number, address: number, length: number,
 *     use: (address: number, bytes: Uint8Array) => void) => void}
 *     a lend's bytes, given to `use` with its address -- in place, so it copies what
 *     it keeps -- and the slot done after: one `use` takes every lend, made once
 */
export function createBorrower({ slots, stash, memory, base = 0, frames = -1 }){
    const view = typeof memory === 'function' ? memory : ()=>memory;
    const states = new Int32Array(slots);
    const stashBytes = new Uint8Array(stash);
    return (slot, address, length, use)=>{
        const was = Atomics.compareExchange(states, slot * 2, LEND.LENT, LEND.READING);
        try
        {
            if (was === LEND.LENT)
            {
                // Where the lender found it (`placeOf`): the table holds while it is lent.
                const at = placeOf(view(), frames, base, address, length);
                use(address, view().subarray(at, at + length));
            }
            else if (was === LEND.STASHED)
            {
                const start = Atomics.load(states, slot * 2 + 1);
                use(address, stashBytes.subarray(start, start + length));
            }
            else
            {
                throw new Error(`remote: a lend of ${length} bytes at 0x${address.toString(16)}`
                    + ` found in state ${was}`);
            }
        }
        finally
        {
            Atomics.store(states, slot * 2, LEND.DONE);
            wake(states, slot * 2, SLEEPS);
        }
    };
}
