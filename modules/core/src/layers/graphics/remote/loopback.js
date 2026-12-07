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
 * @param {any} services  what the factory would be given: its backend draws for the played
 *     device; its `guest` is `shared`'s
 * @param {{ holdPages: import('./fence.js').PageHold['hold'],
 *     borrower: import('./lending.js').Borrower, raw: { setBytes: (address: number,
 *     bytes: Uint8Array) => void }, lent: Parameters<typeof playedAtOnce>[1] }} shared
 *     the program's memory both sides read, in a run's memory (`sharedGuest`,
 *     `spaceLending`): the hold of its pages, the lending's two sides, and where what the
 *     played side writes back goes
 * @param {(services: any) => any} [playedFactory]  the same, as the played device's
 *     thread has it: of a module graph of its own, as another thread's would be
 * @returns {any} the root the program is given
 */
export function loopbackDirect3D(factory, services, shared, playedFactory = factory){
    return recordedDirect3D(factory, { ...services, holdPages: shared.holdPages },
        playedAtOnce(playedDirect3D(playedFactory, { ...services, borrower: shared.borrower,
            writeBack: shared.raw.setBytes }), shared.lent));
}
