/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A recorded device and its played twin in one thread, call for call: the
 * program talks to a device with no renderer behind it, and every call is
 * played at once on a device made with the caller's renderer, over the
 * program's memory read where it lies. What a renderer draws through
 * it is what the replay carries, so a scene that draws the same through this
 * as through a device of its own is one the replay misses nothing of -- the
 * test of the replay without a ring between the two.
 */

import { playedAtOnce, playedDirect3D, recordedDirect3D } from './direct3d.js';

/**
 * @param {(services: any) => any} factory  `createDirect3D9` or `createDirect3D8`
 * @param {any} services  the factory's; its backend draws for the played device
 * @param {{ holdPages: import('./fence.js').PageHold['hold'],
 *     borrower: import('./lending.js').Borrower, raw: { setBytes: (address: number,
 *     bytes: Uint8Array) => void }, lent: Parameters<typeof playedAtOnce>[1] }} shared
 *     the program's memory both sides read: its pages' hold, the lending, the write-back
 * @param {(services: any) => any} [playedFactory]  the played thread's own factory
 * @returns {any} the root the program is given
 */
export function loopbackDirect3D(factory, services, shared, playedFactory = factory){
    return recordedDirect3D(factory, { ...services, holdPages: shared.holdPages },
        playedAtOnce(playedDirect3D(playedFactory, { ...services, borrower: shared.borrower,
            writeBack: shared.raw.setBytes }), shared.lent));
}
