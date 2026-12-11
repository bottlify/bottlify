/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Guest memory lent to the played side rather than copied into a batch: what
 * a call reads is sent as where it lies, and the played side reads it there
 * when it plays the record. Cellar's lending does the work (`lend`, `claim`,
 * `settled`, `begin`, `done`): everything on this side that lets the program
 * write the range again claims it first, which stashes a lend not yet read,
 * waits out one being read, and costs nothing for one read. The lending is
 * placed in the run's memory (`run.place`), where the RAM it lends from lies.
 *
 * What is ours is where a guest address lies: through the frame table
 * (`placeOf`), made once at this boundary into a place of the memory, which is
 * what the lending is told.
 */

import { FRAME_CHECK, IN_PLACE, LendTimedOut, createLendingMemory, frameBits, frameDelta,
    lendingBytes, openBorrower, openLender, placeOf as placeInTable, viewReaching }
    from '@bottlify/cellar';

/** How many lends may be outstanding at once; one more is copied as before. */
export const LEND_SLOTS = 4096;

/** The bytes the stash holds: the most the lends outstanding at once may cover. */
export const STASH_BYTES = 16 << 20;

/**
 * Where `length` bytes from guest `address` lie in `memory` - the RAM, byte 0 at
 * `base` - by the frame table at byte `frames` of its buffer (Cellar's format,
 * `roadmap/mmu.md`): their frames one after another, or -1. A frame with
 * FRAME_CHECK - not mapped, closed, out, trimmed - is never an address to hand on.
 *
 * @param {Uint8Array} memory @param {number} frames @param {number} base
 * @param {number} address @param {number} length @param {number} [entryBytes]  the table's
 *     entries, a memory64's 8 (Cellar's `entryBytes`)
 */
export function placeOf(memory, frames, base, address, length, entryBytes = 4){
    return frames < 0 ? address - base
        : placeIn(tableAt(memory.buffer, frames, entryBytes), base, address, length);
}

/**
 * A 4 GiB space's frame table at `frames` of `buffer`, its entries `entryBytes` each.
 *
 * @param {ArrayBufferLike} buffer @param {number} frames @param {number} entryBytes
 * @returns {Int32Array | BigInt64Array}
 */
const tableAt = (buffer, frames, entryBytes)=>(entryBytes === 8
    ? new BigInt64Array(buffer, frames, 0x10000) : new Int32Array(buffer, frames, 0x10000));

/**
 * `placeOf` by the frame table itself.
 *
 * @param {Int32Array | BigInt64Array} table @param {number} base @param {number} address
 * @param {number} length
 */
function placeIn(table, base, address, length){
    const delta = frameDelta(table, address >>> 16);
    for (let frame = (address >>> 16) + 1; frame <= (address + length - 1) >>> 16; frame++)
    {
        if ((frameBits(table, frame) & FRAME_CHECK) !== 0 || frameDelta(table, frame) !== delta)
        {
            return -1;
        }
    }
    const at = placeInTable(table, address);
    return at < 0 ? -1 : at - base;
}

/**
 * A lending placed in the run's memory; the played side gives it back at its close.
 *
 * @param {{ memory: WebAssembly.Memory, place: (bytes: number) => number }} run
 * @returns {import('@bottlify/cellar').LendingMemory}
 */
export const placeLending = run=>createLendingMemory({ memory: run.memory,
    at: run.place(lendingBytes({ slots: LEND_SLOTS, stash: STASH_BYTES })),
    slots: LEND_SLOTS, stash: STASH_BYTES });

/**
 * @typedef {Object} Lender
 * @property {(address: number, length: number) => number} lend
 *     a slot for the range, or -1 when no slot or no room in the stash is
 *     free or the range is not whole in the memory: then the bytes go as before
 * @property {(address: number, length: number) => number[]} pieces  the range as runs
 *     of frames that lie together in the memory, an address and a length each: what
 *     `lend` takes whole
 * @property {(slot: number) => boolean} settled  whether the played side is done
 *     with a lend: one load, nothing claimed
 * @property {() => boolean} unsent
 *     whether anything was lent since the last `sent`: the sooner the played
 *     side has it, the likelier it is read before a claim
 * @property {() => void} sent  what was lent went to the played side
 * @property {(address: number, length: number) => boolean} claim
 *     before anything on this side lets the range be written: every lend it
 *     overlaps made safe to write over; false where a read under way did not end
 *     in time (`lost` said)
 * @property {() => void} close  lends not begun withdrawn, those being read waited out; once
 * @property {() => Record<string, number>} diagnostics  the lending's figures (the bytes
 *     lent are the transport's, `lent`)
 */

/**
 * The lending side, on the program's thread. Each call of it is a few loads and
 * Cellar's own: the RAM's place and the frame table are known once.
 *
 * @param {Object} options
 * @param {import('@bottlify/cellar').LendingMemory} options.lending
 * @param {import('@bottlify/cellar').Identity} options.identity  this thread's in the run
 * @param {number} [options.ramAt]   where in the lending's memory guest address `base` lies
 * @param {number} [options.ramBytes]  the RAM's length, which bounds a lend where there is
 *     no frame table; with one, the table says where a range lies
 * @param {number} [options.base]    the guest address of the RAM's first byte
 * @param {number} [options.frames]  the frame table's place in the memory (`placeOf`)
 * @param {number} [options.entryBytes]  its entries' bytes, a memory64's 8
 * @param {(detail: string) => void} options.lost  a read that did not end in time:
 *     the program writes over bytes the played side has not read
 * @returns {Lender}
 */
export function createLender({ lending, identity, ramAt = 0, ramBytes = 0, base = 0, frames = -1,
    entryBytes = 4, lost })
{
    const lender = openLender(lending, { base: 0 }, { identity });
    // The table lies below anything the memory grows by: a view made once reaches it.
    const table = frames < 0 ? null : tableAt(lending.memory.buffer, frames, entryBytes);
    let unsent = false;
    let closed = false;
    /**
     * Lends refused, by why: past the stash (`tooLarge`), not whole in the memory
     * (`unplaced`), every slot out (`noSlot`), the stash's free room short of the
     * length (`noRoom`), room enough but none in one piece or a frame that would not
     * pin (`scattered`); and, summed over the lender's refusals, the lends out and the
     * stash bytes they keep (`outAtRefusal`, `keptAtRefusal`), the lends hidden in
     * the stash so far (`stashedAtRefusal`) and the lengths refused (`refusedBytes`).
     */
    const refusals = { tooLarge: 0, unplaced: 0, noSlot: 0, noRoom: 0, scattered: 0,
        outAtRefusal: 0, keptAtRefusal: 0, stashedAtRefusal: 0, refusedBytes: 0 };
    /** The lender's refusal of `length` bytes, told by its figures then. @param {number} length */
    const refusedBy = length=>{
        const figures = lender.figures();
        refusals.outAtRefusal += figures.outstanding;
        refusals.keptAtRefusal += STASH_BYTES - figures.stashFree;
        refusals.stashedAtRefusal += figures.stashed;
        refusals.refusedBytes += length;
        if (figures.outstanding >= LEND_SLOTS)
        {
            refusals.noSlot++;
        }
        else if (figures.stashFree < length)
        {
            refusals.noRoom++;
        }
        else
        {
            refusals.scattered++;
        }
    };
    /** A claim's wait past its limit said as a loss; anything else thrown on. @param {unknown} e */
    const timedOut = e=>{
        if (!(e instanceof LendTimedOut))
        {
            throw e;
        }
        lost(e.message);
        return false;
    };
    /** @param {number} place @param {number} length */
    const claimPlace = (place, length)=>{
        try
        {
            lender.claim(place, length);
            return true;
        }
        catch (e){
            return timedOut(e);
        }
    };
    return {
        lend(address, length){
            if (length <= 0 || length > STASH_BYTES)
            {
                refusals.tooLarge++;
                return -1;
            }
            const at = table === null ? (address - base + length <= ramBytes ? address - base : -1)
                : placeIn(table, base, address, length);
            if (at < 0)
            {
                refusals.unplaced++;
                return -1;
            }
            const slot = lender.lend(ramAt + at, length);
            if (slot < 0)
            {
                refusedBy(length);
            }
            unsent = true;
            return slot;
        },
        pieces(address, length){
            if (table === null)
            {
                return [address, length];
            }
            const pieces = [];
            const end = address + length;
            let from = address;
            const last = Math.floor((end - 1) / 0x10000);
            for (let frame = Math.floor(address / 0x10000) + 1; frame <= last; frame++)
            {
                if (frameDelta(table, frame) !== frameDelta(table, frame - 1))
                {
                    pieces.push(from, frame * 0x10000 - from);
                    from = frame * 0x10000;
                }
            }
            pieces.push(from, end - from);
            return pieces;
        },
        settled: slot=>lender.settled(slot),
        unsent: ()=>unsent,
        sent(){
            unsent = false;
        },
        claim(address, length){
            if (table === null)
            {
                return claimPlace(ramAt + address - base, length);
            }
            // Each run of frames that follow one another in the memory, one claim. A
            // frame closed since the lend is claimed by its delta all the same.
            const end = address + length;
            let safe = true;
            for (let at = address; at < end;)
            {
                const delta = frameDelta(table, at >>> 16);
                let next = Math.min(end, ((at >>> 16) + 1) * 65536);
                while (next < end && frameDelta(table, next >>> 16) === delta)
                {
                    next = Math.min(end, next + 65536);
                }
                // A 4-byte entry's delta is mod 2^32, an 8-byte one's whole.
                const place = entryBytes === 8 ? at + delta : (at + delta) % 2 ** 32;
                safe = claimPlace(ramAt + place - base, next - at) && safe;
                at = next;
            }
            return safe;
        },
        close(){
            // Once: a sender ended twice (its root and then its process) ends its side once.
            if (!closed)
            {
                closed = true;
                lender.close();
            }
        },
        diagnostics: ()=>({ ...lender.figures(), ...refusals }),
    };
}

/**
 * @typedef {Object} Borrower
 * @property {(slot: number, address: number, use: (address: number, bytes: Uint8Array,
 *     offset: number, length: number) => void) => void} borrow
 *     a lend's bytes handed to `use` with the guest address they were lent from, as
 *     `length` bytes at `offset` of `bytes` - in place or from the stash, so `use`
 *     copies what it keeps - and the lend done after
 * @property {(slot: number, address: number, length: number) => Uint8Array} begin
 *     a lend's bytes where they lie, for as long as the call that reads them plays
 * @property {(slot: number) => void} done  a lend `begin` handed out, read
 * @property {(address: number, length: number) => Uint8Array | null} at  guest memory where
 *     it lies whole in the run's memory, lent or not, or null
 * @property {() => void} close  the side ended and the lending given back to the run
 */

/**
 * The played side's thread in the run's memory (Cellar's `joined`, `openMemory`).
 *
 * @typedef {{ identity: import('@bottlify/cellar').Identity, give: (at: number) => void }}
 *     BorrowerRun
 */

/**
 * The reading side, on the played side's thread.
 *
 * @param {import('@bottlify/cellar').LendingMemory} lending
 * @param {(address: number, length: number) => number} placed  where a span lies whole
 *     in the lending's memory, as the lender found it (`placeOf`): the frame table holds
 *     while it is lent
 * @param {BorrowerRun} run  this thread's part of the run, which takes the lending back
 * @returns {Borrower}
 */
export function createBorrower(lending, placed, run){
    const borrower = openBorrower(lending, { base: 0 }, { identity: run.identity });
    // The memory as far as a lend reaches, taken again where another thread grew it.
    let view = new Uint8Array(0);
    let from = 0;
    /** @type {(address: number, bytes: Uint8Array, offset: number, length: number) => void} */
    let given = ()=>{};
    /** @param {Uint8Array} bytes @param {number} offset @param {number} length @param {number} at */
    const piece = (bytes, offset, length, at)=>given(from + at, bytes, offset, length);
    return {
        borrow(slot, address, use){
            from = address;
            given = use;
            if (!borrower.borrow(slot, piece))
            {
                throw new Error(`remote: a lend at 0x${address.toString(16)} not lent`
                    + ` (slot ${slot})`);
            }
        },
        begin(slot, address, length){
            const begun = borrower.begin(slot);
            const where = begun === IN_PLACE ? placed(address, length) : begun;
            if (where < 0)
            {
                if (begun === IN_PLACE)
                {
                    borrower.done(slot);
                }
                throw new Error(`remote: a lend of ${length} bytes at 0x${address.toString(16)}`
                    + ` not lent (slot ${slot})`);
            }
            view = viewReaching(view, lending.memory, where + length);
            return view.subarray(where, where + length);
        },
        done: slot=>borrower.done(slot),
        at(address, length){
            const where = placed(address, length);
            if (where < 0)
            {
                return null;
            }
            view = viewReaching(view, lending.memory, where + length);
            return view.subarray(where, where + length);
        },
        close(){
            borrower.close();
            // The lender closed first (its rings closed after it), so nothing writes here.
            run.give(lending.at);
        },
    };
}
