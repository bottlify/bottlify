/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** A thread of `stall-watch.itest.js`: they hand a turn round by a word each, as the engine's
 * threads do, and the last counts a frame. Told to, one moves the next's word and rings nobody. */

import { workerData as given } from 'node:worker_threads';
import { watchSleeps } from '../system/sleeps.js';

const { memory, at, role, n, of, bell, shown, over, lose } = given;
watchSleeps({ memory }, at, role, role === 'executor' ? 1 : 0);
const ints = new Int32Array(memory.buffer);
const [mine, next] = [bell + n * 16, bell + (n + 1) % of * 16];
const nap = new Int32Array(new SharedArrayBuffer(4));
const goesOn = ()=>Atomics.load(ints, over) === 0;
for (let turn = 1; goesOn(); turn++)
{
    while (Atomics.load(ints, mine) < turn && goesOn())
    {
        Atomics.wait(ints, mine, turn - 1, 1000);
    }
    if (n === of - 1)
    {
        Atomics.add(ints, shown, 1);
    }
    Atomics.wait(nap, 0, 0, 2);
    Atomics.add(ints, next, 1);
    if (Atomics.load(ints, lose) === n + 1)
    {
        Atomics.store(ints, lose, 0);
        continue;
    }
    Atomics.notify(ints, next);
}
