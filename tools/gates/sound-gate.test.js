/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { silence } from './sound-gate.mjs';

test('a tone is heard only where the device takes its blocks and they are no silence', ()=>{
    const heard = { blocks: 700, ms: 2000, peak: 0.49, state: 'running' };
    assert.equal(silence(heard), null);
    assert.match(silence({ ...heard, blocks: 0 }) ?? '', /took 0 blocks in 2\.0 s, where some 680/);
    assert.match(silence({ ...heard, blocks: 300 }) ?? '', /took 300 blocks/);
    assert.match(silence({ ...heard, peak: 0 }) ?? '', /is silence/);
    assert.match(silence({ ...heard, state: 'suspended' }) ?? '', /context is suspended/);
    assert.match(silence({ blocks: 0, ms: 2000, peak: 0, state: 'none opened' }) ?? '',
        /none opened/);
});
