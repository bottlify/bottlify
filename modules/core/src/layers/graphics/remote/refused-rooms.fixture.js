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

import { createScratches } from '../../cache/scratch.js';
import { testCache } from '../../cache/testing.fixture.js';

/** @param {number} refuse  the ask refused, from 1; 0 for none */
export async function refusingRooms(refuse){
    const cache = await testCache({ budget: 128 << 20, segmentBytes: 32 << 20 });
    const { hold } = cache.space('scratch');
    /** What each ask was for, in their order. @type {string[]} */
    const asked = [];
    /** @type {import('../../cache/scratch.js').Hold} */
    const refusing = (key, length, options)=>{
        asked.push(key);
        // Asked again at once it is refused again: what is given back meanwhile is not enough.
        const again = asked.length - refuse;
        if (refuse > 0 && again >= 0 && again < 4 && key === asked[refuse - 1])
        {
            throw Object.assign(new RangeError(`no room for ${length} bytes of ${key}`),
                { name: 'NoRoom' });
        }
        return hold(key, length, options);
    };
    const rooms = createScratches(refusing);
    const backend = createScratches((key, ...rest)=>refusing(`backend/${key}`, ...rest));
    return { asked, services: { scratches: (/** @type {string} */ name)=>rooms.scratch(name),
        holds: (/** @type {string} */ name, /** @type {number} */ length,
            whole = false)=>rooms.hold(name, length, whole),
        texelCache: cache.api.owner('texels') },
    backendScratches: (/** @type {string} */ name)=>backend.scratch(name) };
}
