/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

/** The bytes of JavaScript heap `make` leaves held, by a collection before and after it.
 * @param {() => void} make */
export function heapGrownBy(make){
    setFlagsFromString('--expose-gc');
    const collect = runInNewContext('gc');
    collect();
    const before = process.memoryUsage().heapUsed;
    make();
    collect();
    return process.memoryUsage().heapUsed - before;
}
