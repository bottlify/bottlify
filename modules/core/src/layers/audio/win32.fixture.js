/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { createComRegistry } from '../win32/ole32/objects.js';

/**
 * What the sound layer takes of win32, for a test that builds it alone: a
 * real class registry, a codec manager that takes the codec, and a process
 * heap handing out page-aligned addresses from 0x40000, never touched.
 *
 * @param {Record<string, any>} [over]
 */
export const testWin32 = (over = {})=>{
    const com = createComRegistry();
    let next = 0x40000;
    const heap = {
        /** @param {number} bytes */
        allocate: bytes=>{
            const address = next;
            next += (bytes + 0xfff) & ~0xfff;
            return address;
        },
        free: ()=>{},
    };
    return { com: ()=>com, installAcmCodec: ()=>{}, heap: ()=>heap, ...over };
};
