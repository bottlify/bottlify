/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The first touch of a range whose bytes are elsewhere yet, a render target's the program locked:
 * the program's access meets its pages held (`page-holds.js`), the host's the region table
 * (`regions.js` `await`). Either ends the wait, then has the bytes brought, then goes on.
 */

const PAGE = 4096;

/**
 * @param {{ holds: ReturnType<typeof import('./page-holds.js').createPageHolds>,
 *     regions: ReturnType<typeof import('./regions.js').createRegionMap> }} memory
 * @param {number} address @param {number} length @param {() => void} come
 * @returns {{ end: () => void } | null}
 */
export function untilTouched({ holds, regions }, address, length, come){
    const from = Math.floor(address / PAGE) * PAGE;
    const to = Math.ceil((address + length) / PAGE) * PAGE;
    let over = false;
    /** @type {ReturnType<typeof regions.await> | null} */
    let awaited = null;
    const end = ()=>{
        if (!over)
        {
            over = true;
            awaited && regions.forgo(awaited);
            reader.look?.();
        }
    };
    const touched = ()=>{
        if (!over)
        {
            end();
            come();
        }
    };
    /** @type {import('./page-holds.js').PageReader} */
    const reader = {
        reads: (at, bytes)=>(!over && at < to && at + bytes > from ? 1 : -1),
        kindOf: ()=>'a locked target not brought yet',
        readsInPlace: ()=>!over,
        closed: ()=>over,
        claim: ()=>{
            touched();
            return true;
        },
    };
    const hold = length > 0 ? holds.hold(from, to - from, reader, true) : null;
    if (!hold || !('address' in hold) || hold.untested)
    {
        over = true;
        return null;
    }
    hold.lend = 1;
    awaited = regions.await(from, to, touched);
    return { end }; // cold: a lock of a target, once a frame.
}
