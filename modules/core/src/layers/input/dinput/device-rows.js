/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { placeCompiled } from '../../../system/guest-code.js';
import { struct } from '../../../system/layout.js';
import { COMPILED } from './inguest.calls.js';

/**
 * The row an input device has in the program's memory, for its interface's own guest code to
 * answer from (`inguest.js`): EMPTY, 1 while a read of its buffer would find nothing and say so,
 * and how many such reads the guest answered. EMPTY goes to 0 before anything else is told of what
 * changed, the event a program waits for included: one that wakes for it asks the host.
 */
export const ROW = struct([['EMPTY', 'u32'], ['ASKED', 'u32']]).at(4);

/**
 * @typedef {{ allocate: (bytes: number) => number, allocateCode: (bytes: number) => number,
 *     free?: (at: number) => void }} RowsHost
 */

/**
 * @param {{ guest: import('../../../system/port.js').Port, bits: 32 | 64 }} process
 * @param {RowsHost} [host]  none leaves every read to the host
 */
export function createDeviceRows({ guest, bits }, host){
    /** @type {Map<any, { at: number, empty: boolean }>} */
    const rows = new Map();
    /** The reads answered by rows since given back. */
    let answered = 0;
    return {
        /** A device's row, made as its interface is published; 0 for none. @param {any} device */
        rowOf(device){
            const had = rows.get(device);
            if (had || !host)
            {
                return had?.at ?? 0;
            }
            const at = host.allocate(ROW.SIZE);
            if (at !== 0)
            {
                guest.fill(at, 0, ROW.SIZE);
                rows.set(device, { at, empty: false });
            }
            return at;
        },

        /** @param {any} device @param {boolean} empty  whether a read would find nothing, no more to say */
        tell(device, empty){
            const row = rows.get(device);
            if (row && row.empty !== empty)
            {
                row.empty = empty;
                guest.set32(row.at + ROW.EMPTY, empty ? 1 : 0);
            }
        },

        /** The device is gone, and its row with it. @param {any} device */
        drop(device){
            const row = rows.get(device);
            if (row)
            {
                answered += guest.u32(row.at + ROW.ASKED);
                rows.delete(device);
                host?.free?.(row.at);
            }
        },

        /** How many reads the guest answered. */
        answered: ()=>[...rows.values()].reduce((sum, { at })=>sum + guest.u32(at + ROW.ASKED),
            answered),

        /**
         * A method with its guest code, the trap answering what the row does not say.
         *
         * @template {{ name: string }} T
         * @param {T} method @returns {T}
         */
        inGuest(method){
            const compiled = method.name === 'GetDeviceData' ? COMPILED.GetDeviceData : undefined;
            return !host || !compiled ? method : { ...method, guest: Object.assign((
                /** @type {{ trap: number }} */ { trap })=>placeCompiled(compiled.at(bits), trap,
                { allocateCode: host.allocateCode, guest }), { wide: true }) };
        },
    };
}
