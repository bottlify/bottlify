/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { after } from 'node:test';
import { createMemory } from '@bottlify/cellar';
import { processBytes } from './byte-range.js';

// A file's mock processes share a real Cellar run. Reclaim every range
// still owned by those processes before returning the memory.
const memory = await createMemory({ memory: { hot: 16 << 20 } });
export const testRun = processBytes(memory);
after(()=>{
    testRun.scope.close();
    memory.close();
});
