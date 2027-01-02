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

/**
 * What of the process a root here reads: the run's memory, the program's in it and that one's
 * frame table, as a lending is told it (`connect.js`); the GPU's device; and what was asked to be
 * drawn in Rust.
 *
 * @typedef {{ run: any, device: any, ram: Uint8Array, pointerSize: 4 | 8,
 *     table: { frames: number, frameCount: number, base: number, entryBytes: number },
 *     holdPages: import('./fence.js').PageHold['hold'],
 *     rust: import('./apis.js').RustAsked | undefined }} Process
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
        length, entryBytes, frameCount), openMemory(run.memory), lost, base);
    /** @type {ReturnType<typeof playedAtOnce> | null} */
    let transport = null;
    // cold: once a root.
    return {
        borrower,
        /** What the player reads back, where the program has it. */
        writeBack: (/** @type {number} */ address, /** @type {Uint8Array} */ bytes)=>
            guest?.setBytes(address, bytes),
        /** @param {Parameters<typeof playedAtOnce>[0]} played @param {() => boolean} [held] */
        carrier(played, held){
            // cold: once a root.
            transport = playedAtOnce(played, { lent: { lending, identity: run.identity,
                ramAt: ram.byteOffset, base, frames, entryBytes, frameCount }, calls }, held);
            return transport;
        },
        close(){
            transport?.lender?.close();
            borrower.close();
            // cold: as a process ends.
            places.forEach((/** @type {number} */ at)=>run.give(at));
        },
    };
}
