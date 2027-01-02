/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * at-once - what an API's root needs to be played by the graphics thread's own player on the
 * thread that runs the program, where there is no graphics thread: the lending both sides read by,
 * a ring of its calls, and a carrier that plays each call as it is made (`playedAtOnce`).
 */

import { openMemory } from '@bottlify/cellar';
import { playedAtOnce } from './direct3d.js';
import { createBorrower, placeLending, placeOf } from './lending.js';
import { placeRings } from './ring.js';

/** Of copies of what the program writes before it is read: here it is read at once. */
const STASH_BYTES = 64 << 10;

/** This thread's second part in each run, which its players borrow by: one for all the roots played
 * here, as a run has places for some threads and a program makes a root as often as it likes.
 * @type {WeakMap<any, { part: ReturnType<typeof openMemory>, roots: number }>} */
const borrowing = new WeakMap();

/** @param {any} run */
const partOf = run=>{
    let one = borrowing.get(run);
    if (one === undefined)
    {
        one = { part: openMemory(run.memory), roots: 0 };
        borrowing.set(run, one);
    }
    one.roots++;
    return one.part;
};

/** A root is done with it: the last one gives the place back. @param {any} run */
const letGoOf = run=>{
    const one = borrowing.get(run);
    if (one !== undefined && --one.roots === 0)
    {
        borrowing.delete(run);
        one.part.close();
    }
};

/**
 * What of the process a root here reads: the run's memory, the program's in it and that one's
 * frame table, as a lending is told it (`connect.js`); and the GPU's device.
 *
 * @typedef {{ run: any, device: any, ram: Uint8Array, pointerSize: 4 | 8,
 *     table: { frames: number, frameCount: number, base: number, entryBytes: number },
 *     holdPages: import('./fence.js').PageHold['hold'] }} Process
 */

/**
 * @param {Process} process
 * @param {(detail: string) => unknown} lost  told of bytes that could not be lent or read
 * @param {import('../../../system/port.js').Port | undefined} guest  the program's memory
 */
export function placedHere({ run, ram, table: { frames, frameCount, base, entryBytes } }, lost,
    guest)
{
    const lending = placeLending(run, STASH_BYTES);
    const { places, calls } = placeRings(run, {});
    // cold: once a root.
    const borrower = createBorrower(lending, (address, length)=>placeOf(ram, frames, 0, address,
        length, entryBytes, frameCount), partOf(run), lost, base);
    /** @type {ReturnType<typeof playedAtOnce> | null} */
    let transport = null;
    // cold: once a root.
    return {
        borrower,
        /** What the player reads back, where the program has it. */
        writeBack: (/** @type {number} */ address, /** @type {Uint8Array} */ bytes)=>
            guest?.setBytes(address, bytes),
        /** @param {Parameters<typeof playedAtOnce>[0]} played */
        carrier(played){
            // cold: once a root.
            transport = playedAtOnce(played, { lent: { lending, identity: run.identity,
                ramAt: ram.byteOffset, base, frames, entryBytes, frameCount }, calls, run });
            return transport;
        },
        close(){
            transport?.lender?.close();
            borrower.close();
            letGoOf(run);
            // cold: as a process ends.
            places.forEach((/** @type {number} */ at)=>run.give(at));
        },
    };
}
