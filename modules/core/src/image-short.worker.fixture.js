/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Another executor of a process, on a thread of its own, that runs the program's code at 0x20000
 * till it ends: said 1 as it begins, then 2 where it halted, or 3 where it faulted, with EAX.
 */

import { joined } from '@bottlify/cellar';
import { RAM, blocksOf, host } from './image-frames.fixture.js';
import { loadHostEngine } from './layers/cpu/internal/cork-host.js';

const run = await joined();
const { config, engineUrl, file, memory, said } = run.extra;
const words = new Int32Array(said);
const engine = await import(engineUrl);
await loadHostEngine({ memorySize: RAM, space: 2 ** 34, ...config, engine, run });
const executor = host(engine, { ...config, memory, run,
    cacheSpace: blocksOf(new Uint8Array(file)).cacheSpace });
executor.writeReg64('rip', 0x20000n);
Atomics.store(words, 0, 1);
Atomics.notify(words, 0);
while (!executor.halted() && executor.fault() === null)
{
    executor.runSlice(1000);
}
Atomics.store(words, 1, executor.readReg32('eax'));
Atomics.store(words, 0, executor.fault() === null ? 2 : 3);
Atomics.notify(words, 0);
