/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { getHeapSpaceStatistics, setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

/** Where V8 keeps what it makes of functions as they run: bytecode and machine code, no data. */
const CODE = new Set(['code_space', 'code_large_object_space', 'trusted_space',
    'trusted_large_object_space', 'read_only_space']);

/** The bytes of data in the heap now. */
const dataHeld = ()=>getHeapSpaceStatistics().reduce((sum, space)=>
    sum + (CODE.has(space.space_name) ? 0 : space.space_used_size), 0);

/**
 * The least the heap holds, collected until two collections more take nothing: one that ends a
 * marking V8 had begun by itself leaves what was made since as live, 126 KB once in a hundred runs.
 *
 * @param {() => void} collect
 */
const settled = collect=>{
    let least = Infinity;
    for (let same = 0; same < 2;)
    {
        collect();
        const held = dataHeld();
        same = held < least ? 0 : same + 1;
        least = Math.min(least, held);
    }
    return least;
};

/** The bytes of data `make` leaves held on the JavaScript heap. @param {() => void} make */
export function heapGrownBy(make){
    setFlagsFromString('--expose-gc');
    const collect = runInNewContext('gc');
    const before = settled(collect);
    make();
    return settled(collect) - before;
}
