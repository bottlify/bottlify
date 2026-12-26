/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dueAfter } from './guest-time.js';

test('an interval asked for is over so long after the last whole millisecond, at one', ()=>{
    for (const now of [100, 100.001, 100.5, 100.999])
    {
        for (const asked of [1, 5, 16, 50])
        {
            assert.equal(dueAfter(now, asked), 100 + asked, `${asked} from ${now}`);
        }
        // In a FILETIME's hundreds of nanoseconds: at the tick that finds it over.
        assert.equal(dueAfter(now, 0.25), 101);
        assert.equal(dueAfter(now, 15.6), 116);
    }
    assert.equal(dueAfter(100.5, 0), 100.5, 'nothing asked for is over now, not in half a ms');
});
