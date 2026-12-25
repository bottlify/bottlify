/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * scan-room - the memory a scan of an image works in: ranges lent it one by one, as how much
 * it needs is known only on the way. A scan with none left yields 'room' and goes on once it
 * was lent `wanted` bytes more; what it is done with on the way it takes again.
 */

/** @typedef {{ take: (bytes: number) => Uint8Array | null, wanted: number,
 *     lend: (range: Uint8Array) => void }} Room */

/** Lent ranges, each piece taken of the first with room for it. */
export function createScanRoom(){
    /** @type {Uint8Array[]} */
    const rests = [];
    return {
        /** What the last take that found no room asked for. */
        wanted: 0,
        /** A range more to take of: lent, or taken here and done with. @param {Uint8Array} range */
        lend(range){
            rests.push(range);
        },
        /** Zeroed, whatever lay there before. @param {number} bytes @returns {Uint8Array | null} */
        take(bytes){
            const whole = Math.ceil(bytes / 8) * 8;
            const at = rests.findIndex(rest=>rest.length >= whole);
            if (at < 0)
            {
                this.wanted = whole;
                return null;
            }
            const rest = rests[at];
            rests[at] = rest.subarray(whole);
            return rest.subarray(0, bytes).fill(0);
        },
    };
}

/** Arrays of the thread's own, for a tool or a test. @type {Room} */
export const OWN_ROOM = { wanted: 0, take: bytes=>new Uint8Array(bytes), lend(){} };

/**
 * @param {Room} room @param {number} bytes
 * @returns {Generator<'room', Uint8Array, void>}
 */
export function *taken(room, bytes){
    for (;;)
    {
        const got = room.take(bytes);
        if (got !== null)
        {
            return got;
        }
        yield 'room';
    }
}

/**
 * @param {Room} room @param {number} length
 * @returns {Generator<'room', Int32Array, void>}
 */
export function *takenWords(room, length){
    const { buffer, byteOffset } = yield* taken(room, length * 4);
    return new Int32Array(buffer, byteOffset, length);
}

/** Gives a table back to the room it was taken of, read no more.
 * @param {Room} room @param {Int32Array | Uint8Array} table */
export const doneWith = (room, { buffer, byteOffset, byteLength })=>
    room.lend(new Uint8Array(buffer, byteOffset, byteLength));
