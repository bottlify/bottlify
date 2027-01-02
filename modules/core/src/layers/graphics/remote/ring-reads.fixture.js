/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A command ring in a run's memory as a test's program writes it, its runs handed to a device that
 * records and played where they lie by the thread that draws (`ring-reads.js`, `place`).
 */

import { openTape } from '@bottlify/cellar/advanced';
import { GuestSpan } from '../internal/guest-span.js';
import { createRingHand, ringReads } from './ring-reads.js';

const BYTES = 16 << 10;
const SLACK = 4 << 10;

/**
 * @param {import('@bottlify/cellar').MemoryHandle} run
 * @param {() => void} played  has the other side play what it was sent
 * @param {boolean} [draws]  what its draws read of dynamic buffers is read where it lies too
 */
export function ringInPlace(run, played, draws = false){
    const at = run.place(BYTES + 24);
    const words = new Int32Array(run.memory.buffer, at, BYTES / 4 + 6);
    const within = new Uint8Array(run.memory.buffer, at, BYTES);
    words.fill(0);
    /** After the ring: its head, the limit, and its reader's words. */
    const HEAD = BYTES / 4;
    const LIMIT = HEAD + 1;
    words[LIMIT] = BYTES;
    const marks = at + BYTES + 8;
    const tape = openTape({ memory: run.memory, at, bytes: BYTES, slack: SLACK,
        head: at + BYTES, limit: at + BYTES + 4, marks });
    if (tape === null)
    {
        throw new Error('no crate over the run\'s memory');
    }
    const hand = createRingHand(run.memory, tape, at, marks);
    hand.waitsBy(wait=>{
        played();
        return wait();
    });
    let from = 0;
    return {
        /**
         * @param {any} device @param {Uint8Array} records @param {any[]} [objects]
         * @returns {number} what the device answers
         */
        commands(device, records, objects = []){
            while (words[HEAD] + records.length > words[LIMIT] || words[HEAD] > BYTES - SLACK)
            {
                played();
                from = tape.turn(from) & ~1;
            }
            within.set(records, from);
            words[HEAD] = from + records.length;
            const end = tape.whole(from);
            if (end !== from + records.length)
            {
                throw new Error(`records of ${records.length} bytes, whole up to ${end - from}`);
            }
            hand.begins(from, end);
            const span = new GuestSpan(/** @type {any} */ (null), at + from, records.length, within,
                from);
            span.hand = hand;
            const was = ringReads.place;
            ringReads.place = true;
            ringReads.draws = draws;
            try
            {
                return device.commands(span, objects);
            }
            finally
            {
                ringReads.place = was;
                ringReads.draws = false;
                hand.ends();
                from = tape.turn(end) & ~1;
                hand.look();
            }
        },
        /** @param {number} base @param {() => void} then */
        whenRead: (base, then)=>hand.whenRead(base, then),
        playAll(){
            played();
            hand.look();
        },
        /** The runs read through so far, in bytes, and that the ring is clean behind them. */
        read: ()=>tape.seen(),
        clean: ()=>words.subarray(0, from / 4).every(one=>one === 0) || tape.seen() === 0,
    };
}
