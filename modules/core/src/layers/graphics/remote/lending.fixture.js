/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A run's memory for a test of lending (Cellar's `createMemory`): a RAM of
 * `ramBytes` placed in it, and a lending placed beside it, as a process in a
 * space has both (`lending.js`); room for `more` lendings more. `borrowing` is a second
 * thread's opening of it, the borrower's.
 */

import { createMemory, openMemory } from '@bottlify/cellar';
import { STASH_BYTES, placeLending, placeOf } from './lending.js';

/**
 * @param {number} [ramBytes]
 * @param {number} [tableAt]  where in the RAM a frame table lies, -1 for none
 * @param {number} [more]  the lendings it has room for beside its own
 */
export async function lendingOver(ramBytes = 1 << 16, tableAt = -1, more = 1){
    const run = await createMemory({ memory: { hot: ramBytes + (1 + more) * STASH_BYTES
        + (8 << 20) } });
    const at = run.place(ramBytes);
    const lending = placeLending(run);
    const ram = new Uint8Array(run.memory.buffer, at, ramBytes);
    const frames = tableAt < 0 ? -1 : at + tableAt;
    /** Where the lender put a span, for the borrower. @param {number} address @param {number} length */
    const placed = (address, length)=>{
        const where = placeOf(ram, frames, 0, address, length);
        return where < 0 ? -1 : at + where;
    };
    // The played side's own part of the run, as a graphics thread joined to it has.
    return { run, ram, lending, frames, placed, borrowing: openMemory(run.memory) };
}
