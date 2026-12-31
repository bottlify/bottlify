/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allocationPerCall } from '../../../../../../tools/fixtures/allocation.mjs';
import { createRefusedOpens } from './refused-opens.js';

test('the last opens refused are told oldest first, and one more makes nothing', async()=>{
    const opens = createRefusedOpens(3);
    const asked = { access: 0x80000000 | 0, share: 1, disposition: 3 };
    assert.deepEqual(opens.lines(), []);
    opens.refused('C:\\a', 2, asked);
    opens.refused('C:\\b', 3, asked);
    assert.deepEqual(opens.lines(), ['C:\\a: error 2, access 0x80000000, share 1, disposition 3',
        'C:\\b: error 3, access 0x80000000, share 1, disposition 3']);
    opens.refused('C:\\c', 2, asked);
    asked.share = 7;
    opens.refused('C:\\d', 5, asked);
    assert.deepEqual(opens.lines(), ['C:\\b: error 3, access 0x80000000, share 1, disposition 3',
        'C:\\c: error 2, access 0x80000000, share 1, disposition 3',
        'C:\\d: error 5, access 0x80000000, share 7, disposition 3']);
    const { heap, buffers } = await allocationPerCall(()=>opens.refused('C:\\e', 2, asked));
    assert.ok(heap + buffers < 8, `${heap} and ${buffers} bytes`);
});
