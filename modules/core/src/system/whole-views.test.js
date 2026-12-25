/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../tools/fixtures/allocation.mjs';
import { wholeViews } from './whole-views.js';

test('a buffer has one view of a kind, whichever was asked of last, as far as it is read',
    async()=>{
        const [a, b] = [new ArrayBuffer(10), new SharedArrayBuffer(4096)];
        const words = wholeViews(Uint32Array);
        const first = words(a);
        assert.deepEqual([first.buffer, first.byteOffset, first.length], [a, 0, 2]);
        assert.notEqual(words(b), first);
        assert.equal(words(a), first);
        assert.equal(wholeViews(Uint32Array, 16)(b).length, 16);
        const made = await bytesPerCall(()=>{
            words(a);
            words(b);
        });
        assert.ok(made < 1, `${made} bytes for two buffers by turns`);
    });
