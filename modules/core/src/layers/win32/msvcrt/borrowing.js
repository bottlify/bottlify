/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { wholeAddress } from '../common/pointers.js';

/**
 * Memory of the program's for the length of a call: `use`'s answer, or `noRoom` where the C
 * runtime has none to give.
 *
 * @param {Record<string, any>} crt
 * @returns {<R>(bytes: number, use: (at: number) => R, noRoom: R) => R}
 */
export const borrowingFrom = crt=>(bytes, use, noRoom)=>{
    const at = wholeAddress(crt.calloc.handler([1, bytes]));
    if (at === 0)
    {
        return noRoom;
    }
    try
    {
        return use(at);
    }
    finally
    {
        crt.free.handler([at]);
    }
};
