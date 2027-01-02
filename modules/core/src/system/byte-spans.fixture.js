/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** What a write watch of a test's own hands on beside `take`: sets in a memory of their own. */

import { createMemory } from '@bottlify/cellar';
import { createSpanSets } from './byte-spans.js';

const run = await createMemory({ memory: { hot: 16 << 20 } });
export const testSpanSets = createSpanSets(run);
