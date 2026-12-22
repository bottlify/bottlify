/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Another executor of a process, on a thread of its own, that makes frames of the
 * process's views its own as fast as it can while the process maps and unmaps them.
 */

import { joined } from '@bottlify/cellar';
import { RAM, host } from './image-frames.fixture.js';
import { loadHostEngine } from './layers/cpu/internal/cork-host.js';

const run = await joined();
const { config, engineUrl, memory, views, frames, said } = run.extra;
const words = new Int32Array(said);
const engine = await import(engineUrl);
await loadHostEngine({ memorySize: RAM, space: 2 ** 31, ...config, engine, run });
const executor = host(engine, { ...config, memory, run,
    cacheSpace: ()=>({ with: ()=>undefined }) });
Atomics.store(words, 0, 1);
Atomics.notify(words, 0);
let state = 7;
while (Atomics.load(words, 0) === 1)
{
    state = Math.imul(state, 0x41c64e6d) + 12345 & 0x7fffffff;
    const at = views[(state >>> 8) % views.length] + (state >>> 12) % frames * 0x10000;
    executor.own(at, at + 1 + (state >>> 16) % 0x30000);
    Atomics.add(words, 1, 1);
}
Atomics.store(words, 0, 3);
Atomics.notify(words, 0);
