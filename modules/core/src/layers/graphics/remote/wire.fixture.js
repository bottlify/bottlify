/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** A writer of the wire over a ring of its own, for tests of the wire. Tests only. */

import { KIND, openRingIn, openRingOut } from './ring.js';
import { ownRings } from './ring-fixtures.js';
import { OP, allocationAt, eachLend } from './wire.js';

/**
 * Materialize only the call's descriptors during playback. A batch can
 * start elsewhere and include unrelated calls on a different transport.
 * @param {import('./wire.js').ReadCall} call
 */
export function callFields(call){
    const { batch, allocAt, allocCount, lentAt, lentCount, refused, runAt, ...rest } = call;
    if (lentCount && (!batch || lentAt < 0 || runAt < 0))
    {
        throw new Error('call has no readable lend descriptors');
    }
    /** @type {{ address: number, length: number, slot: number }[]} */
    const ranges = [];
    eachLend(call, (slot, address, length)=>ranges.push({ address, length, slot }));
    const allocs = allocAt ? Array.from({ length: allocCount }, (_, i)=>allocationAt(call, i))
        : undefined;
    return { ...rest, refused: refused || undefined, allocs,
        lent: lentCount === 0 && call.op !== OP.LENT ? undefined : ranges };
}

/**
 * A batch writer over a ring of its own, for a test of the wire: `give` publishes what it
 * wrote and answers a copy of the record, the test's own, read as the played side reads it.
 *
 * @param {{ capacity?: number, strings?: number,
 *     run?: import('./ring.js').GatherRun }} [options]
 */
export function writerOverRing({ capacity = 1 << 20, strings, run } = {}){
    const memory = ownRings({ calls: capacity, replies: 64 }).calls;
    /** @type {{ buffer: ArrayBuffer, length: number }} */
    let taken = { buffer: new ArrayBuffer(0), length: 0 };
    const into = openRingIn(memory, (kind, buffer, start, length)=>{
        taken = { buffer: new Uint8Array(buffer, start, length).slice().buffer, length };
    }, run);
    const out = openRingOut(memory, { strings, whileFull: ()=>{
        into.drain();
    } });
    return {
        ...out.writer,
        /** What was written, published and read back. */
        give(){
            taken = { buffer: new ArrayBuffer(0), length: 0 };
            out.publish(KIND.BATCH, 0);
            into.drain();
            return taken;
        },
    };
}
