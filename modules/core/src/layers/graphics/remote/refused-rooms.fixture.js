/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Rooms of the run's cache of which one ask, by its number, is refused as a full cache refuses
 * it, for what draws with them: the rooms of a device and of its backend together, in the order
 * they are asked.
 */

import { createReserve, createScratches } from '../../cache/scratch.js';
import { testCache } from '../../cache/testing.fixture.js';

/**
 * @param {number} refuse  the ask refused, from 1; 0 for none
 * @param {boolean} [reserved]  whether a reserve is held beside them, as the graphics worker
 *     holds one: the room refused is there once that is given up, and else never
 */
export async function refusingRooms(refuse, reserved = false){
    const cache = await testCache({ budget: 128 << 20, segmentBytes: 32 << 20 });
    const { hold } = cache.space('scratch');
    /** What each ask was for, in their order: a room asked again at once is one ask. */
    const asked = /** @type {string[]} */ ([]);
    /** The bytes of each. @type {number[]} */
    const sizes = [];
    let given = 0;
    const reserve = reserved ? createReserve((key, length)=>{
        const got = hold(key, length);
        return got && { bytes: got.bytes, release: ()=>{
            given++;
            got.release();
        } };
    }) : null;
    reserve?.keep();
    /** @type {import('../../cache/scratch.js').Hold} */
    const refusing = (key, length, options)=>{
        if (key !== asked.at(-1))
        {
            asked.push(key);
            sizes.push(length);
        }
        if (asked.length === refuse && given === 0)
        {
            throw Object.assign(new RangeError(`no room for ${length} bytes of ${key}`),
                { name: 'NoRoom' });
        }
        return hold(key, length, options);
    };
    const rooms = createScratches(refusing, reserve);
    const backend = createScratches((key, ...rest)=>refusing(`backend/${key}`, ...rest), reserve);
    return { asked, sizes, reserve,
        services: { scratches: (/** @type {string} */ name)=>rooms.scratch(name),
            holds: (/** @type {string} */ name, /** @type {number} */ length,
                whole = false)=>rooms.hold(name, length, whole),
            texelCache: cache.api.owner('texels') },
        backendScratches: (/** @type {string} */ name)=>backend.scratch(name) };
}
