/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * memory - what a context in Rust asks of the run's memory and of the program's, whether a device
 * draws it (`device.mjs`) or none does (`model.mjs`).
 */

import { FAR, farther, reach } from './far.mjs';

/**
 * @param {any} services @param {Uint32Array} s  the context's words
 * @param {object} room  what the run counts the bytes under
 */
export function createMemory({ guest, run, allocate, free, lists, divergence, unkept }, s, room){
    let heap = new Uint8Array(run.memory.buffer);
    /** The run's memory seen as far as there, where it has grown. @param {number} to */
    const seen = to=>{
        to > heap.byteLength && (heap = new Uint8Array(run.memory.buffer));
        return heap;
    };
    return {
        /**
         * @param {number} op @param {Uint32Array} w @param {number} i @param {number} length
         * @param {number} mode
         */
        issue(op, w, i, length, mode){
            switch (op)
            {
                case 38: {
                    const address = run.place(length, room);
                    if (mode)
                    {
                        try
                        {
                            guest.snapshot(farther(s[FAR], w[i+3]), length,
                                seen(address + length), address);
                        }
                        catch (e){
                            run.give(address);
                            throw e;
                        }
                    }
                    return address;
                }
                case 39: run.give(length); return 0;
                case 46: return reach(s, allocate?.(length) ?? 0);
                case 47: free?.(farther(mode, length)); return 0;
                case 48:
                    guest.setBytes(farther(w[i+1], w[i]), seen((mode >>> 0) + length), mode >>> 0,
                        length);
                    return 0;
                case 43:
                    guest.snapshot(farther(w[i+1], w[i]), length, seen((mode >>> 0) + length),
                        mode >>> 0);
                    return 0;
                // Of the lists of indices (kept_ranges.rs): the clock's word of one's last write,
                // whether the call was lent it, that it is lent, and that a draw lacks it.
                case 104: {
                    const tick = lists.wrote?.(w[i] + w[i+1] * 2 ** 32, length);
                    if (typeof tick !== 'number')
                    {
                        return 0;
                    }
                    w[i] = tick;
                    w[i+1] = tick / 2 ** 32;
                    return 1;
                }
                case 105: return +lists.lent(w[i] + w[i+1] * 2 ** 32, length);
                case 106: lists.lend(w[i] + w[i+1] * 2 ** 32, length); return 0;
                case 107:
                    unkept?.();
                    divergence?.('a draw\'s indices at 0x'
                        + (w[i] + w[i+1] * 2 ** 32).toString(16)
                        + ' were neither handed over nor kept', 'loss');
                    return 0;
                default: throw new Error('not of memory: ' + op);
            }
        },
    };
}

/** Whether a request is one of these. @param {number} op */
export const ofMemory = op=>op === 38 || op === 39 || op === 43 || (op >= 46 && op <= 48)
    || (op >= 104 && op <= 107);
