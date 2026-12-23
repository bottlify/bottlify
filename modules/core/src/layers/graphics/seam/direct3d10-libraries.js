/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The libraries of Direct3D 10 and 11, DXGI and the shader compiler: one part of the
 * drawing APIs' code (`api-code.js`), one seam over one device.
 */

import { createDirect3D10Seam } from './d3d10.js';

/** @param {import('./library-services.js').LibraryServices} services */
export function createDirect3D10Libraries(services){
    const { graphics, memory, publisher, allocate, allocateCode, free, screen, resolution, gdi,
        callGuest, currentThread, guestTraps, ringBytes, floatResult, pointerSize, events,
        sharedHandles, shownIn, divergence, windowClientSize, guestCode9 } = services;
    const seam = createDirect3D10Seam({
        publisher, memory, allocate, free, screen, resolution, gdi, callGuest, currentThread,
        // The device's command ring, with guest code of the process's width.
        ringAllocate: guestCode9 ? allocate : undefined,
        allocateCode: guestCode9 ? allocateCode : undefined, traps: new Set(guestTraps), ringBytes,
        floatResult,
        pointerSize,
        identity: ()=>graphics.adapter(),
        videoMemory: ()=>graphics.videoMemory(),
        events,
        sharedHandles,
        shownIn,
        root: (/** @type {any} */ factoryOptions)=>graphics.create('d3d10', { factoryOptions }),
        divergence,
        // A back buffer asked for at zero takes the window's client area; the
        // display stands in only for a window this layer cannot measure.
        factoryOptions: { windowClientSize: window=>windowClientSize?.(window) ?? screen() },
    });
    return {
        /** @type {Record<string, () => Record<string, any>>} */
        libraries: Object.fromEntries(Object.entries(seam.libraries)
            .map(([name, table])=>[name, ()=>table])),
        diagnostics: seam.diagnostics,
    };
}
