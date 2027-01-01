/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { after } from 'node:test';
import { createMemory } from '@bottlify/cellar';
import { processBytes } from './byte-range.js';

// A file's mock processes share a real Cellar run, with room for the schedulers of hundreds of
// tests that close none. Reclaim every range still owned by those processes before returning it.
const memory = await createMemory({ memory: { hot: 64 << 20 } });
export const testRun = processBytes(memory);
after(()=>{
    testRun.scope.close();
    memory.close();
});
