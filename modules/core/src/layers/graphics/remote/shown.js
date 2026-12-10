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

import { createDoorbell, doorbellBytes, openDoorbell } from '@bottlify/cellar';

/** The doorbell, then the serial and the time. */
export const SHOWN_BYTES = doorbellBytes() + 16;

/**
 * The block at `at` of `buffer` (a multiple of 64), zeroed when `fresh`: the
 * showing side places it, the sending side opens what it was told.
 *
 * @param {SharedArrayBuffer} buffer @param {number} at @param {boolean} [fresh]
 */
export function openShown(buffer, at, fresh = false){
    const bell = openDoorbell(fresh ? createDoorbell({ memory: buffer, at })
        : { buffer, index: at / 4 });
    const serial = new Int32Array(buffer, at + doorbellBytes(), 1);
    const time = new Float64Array(buffer, at + doorbellBytes() + 8, 1);
    if (fresh)
    {
        Atomics.store(serial, 0, 0);
        time[0] = 0;
    }
    return {
        buffer,
        at,
        bell,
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
