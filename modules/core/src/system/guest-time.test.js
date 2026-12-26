/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dueAfter } from './guest-time.js';

test('an interval asked for is over at a whole millisecond, never sooner than asked', ()=>{
    for (const now of [100, 100.001, 100.5, 100.999])
    {
        for (const asked of [1, 16, 0.25, 15.6])
        {
            const due = dueAfter(now, asked);
            assert.equal(due, Math.floor(due), `${asked} from ${now}`);
            assert.ok(due >= now + asked && due < now + asked + 1, `${asked} from ${now}: ${due}`);
        }
    }
    assert.equal(dueAfter(100.5, 0), 100.5, 'nothing asked for is over now, not in half a ms');
});
