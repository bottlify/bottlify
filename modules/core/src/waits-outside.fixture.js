/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the two threads of `waits-outside.itest.js` share: where the program's memory lies, the
 * engine they each open over it, and a disk both put its frames out to.
 */

export const RAM = 64 << 20;
export const FRAME = 0x10000;
export const CODE = 0x50000;
/** What the graphics thread is to read, and a frame it has put out for room. */
export const DATA = 0x1000000;
export const DATA_BYTES = 3 * FRAME;
export const OTHER = 0x2000000;
export const TRAP_PORT = 0x1234;

/** The words of `shared`: how far the two are. */
export const WORD = Object.freeze({ STEP: 0, PAUSE: 1, HELD: 2 });
export const STEP = Object.freeze({ READY: 1, ABOUT: 2 });

/** @param {32 | 64} bits */
export const configOf = bits=>({ memorySize: RAM, trapPort: TRAP_PORT, entryVector: 0x7000,
    ...bits === 64 ? { bits, space: 2 ** 33 } : { space: 2 ** 31 },
    initialStack: 0x300000, executors: 2, cork: { hashSlots: 1 << 16, sliceMs: Infinity,
        wasmInterpreterAfter: 0 } });

const SLOTS = 64;
const HEADER = SLOTS * 4;
export const DISK_BYTES = HEADER + SLOTS * FRAME;

/**
 * A page file in shared bytes: each frame put out in the slot of its name's number.
 *
 * @param {SharedArrayBuffer} buffer
 */
export function sharedDisk(buffer){
    const names = new Int32Array(buffer, 0, SLOTS);
    /** @param {string} name  never 0 */
    const numberOf = name=>[...name].reduce((sum, letter)=>
        Math.imul(sum, 31) + letter.charCodeAt(0) | 0, 7) | 1;
    /** @param {number} slot */
    const bytesOf = slot=>new Uint8Array(buffer, HEADER + slot * FRAME, FRAME);
    return {
        out: ()=>names.filter(name=>name !== 0).length,
        /** @param {string} name @param {Uint8Array} view */
        evict(name, view){
            const number = numberOf(name);
            const known = names.indexOf(number);
            const slot = known < 0 ? names.indexOf(0) : known;
            if (slot < 0)
            {
                return false;
            }
            bytesOf(slot).set(view);
            Atomics.store(names, slot, number);
            return true;
        },
        /** @param {string} name @param {Uint8Array} view */
        restore(name, view){
            const slot = names.indexOf(numberOf(name));
            slot >= 0 && view.set(bytesOf(slot));
            return slot >= 0;
        },
        /** @param {string} name */
        drop(name){
            const slot = names.indexOf(numberOf(name));
            slot >= 0 && Atomics.store(names, slot, 0);
            return true;
        },
    };
}
