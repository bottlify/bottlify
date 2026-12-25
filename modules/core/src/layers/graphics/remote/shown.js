/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Where the thread that shows frames says which one it took last, for the
 * thread that sends them (the graphics worker, a process worker's surfaces):
 * the frame's serial and when, on the clock both read (`sharedNow`), then a
 * Cellar doorbell rung, all in the run's memory. The sender reads the serial
 * at its next frame and waits on the bell only while a frame is in flight.
 */

import { bufferReaching, createDoorbell, doorbellBytes, openDoorbell } from '@bottlify/cellar';

// The serial taken and the serial sent, then the time taken and the
// sender's six timing fields. Only one picture can be in flight.
export const SHOWN_BYTES = doorbellBytes() + 64;

/**
 * The block at `at` of `memory` (a multiple of 64), zeroed when `fresh`: the
 * showing side places it, the sending side opens what it was told.
 *
 * @param {WebAssembly.Memory | SharedArrayBuffer} memory @param {number} at
 * @param {boolean} [fresh]
 */
export function openShown(memory, at, fresh = false){
    // Told by another thread, which may have grown the memory for it.
    const buffer = memory instanceof WebAssembly.Memory ? /** @type {SharedArrayBuffer} */ (
        /** @type {unknown} */ (bufferReaching(memory, at + SHOWN_BYTES))) : memory;
    const bell = openDoorbell(fresh ? createDoorbell({ memory: buffer, at })
        : { buffer, index: at / 4 });
    const serial = new Int32Array(buffer, at + doorbellBytes(), 2);
    const time = new Float64Array(buffer, at + doorbellBytes() + 8, 7);
    const timing = {
        get sentAt(){ return time[1]; },
        get waitedMs(){ return time[2]; },
        back: {
            get count(){ return time[3]; },
            get ms(){ return time[4]; },
            get maxMs(){ return time[5]; },
            get early(){ return time[6]; },
        },
    };
    if (fresh)
    {
        Atomics.store(serial, 0, 0);
        Atomics.store(serial, 1, 0);
        time.fill(0);
    }
    return {
        buffer,
        at,
        bell,
        /**
         * Publish the timing before posting the picture. The sender may
         * write again only after the receiver acknowledges this serial.
         * @param {number} number @param {number} now @param {number} presented
         * @param {{ count: number, ms: number, maxMs: number, early: number }} back
         */
        sent(number, now, presented, back){
            time[1] = now;
            time[2] = Math.max(0, now - presented);
            time[3] = back.count;
            time[4] = Math.round(back.ms * 100) / 100;
            time[5] = Math.round(back.maxMs * 100) / 100;
            time[6] = back.early;
            Atomics.store(serial, 1, number);
        },
        /** Read before acknowledging the picture. @param {number} number */
        timing: number=>Atomics.load(serial, 1) === number ? timing : null,
        /** The serial of the frame taken last. */
        serial: ()=>Atomics.load(serial, 0),
        /** When it was taken. */
        time: ()=>time[0],
        /**
         * Says frame `number` taken at `now`: the time before the serial, which publishes it.
         *
         * @param {number} number @param {number} now
         */
        show(number, now){
            time[0] = now;
            Atomics.store(serial, 0, number);
            bell.ring();
        },
    };
}

/** @typedef {ReturnType<typeof openShown>} Shown */
