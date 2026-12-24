/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cutsIn } from './check-buffer-words.mjs';

test('a buffer\'s length cut to 32 bits is found with its line, a view\'s is let by', ()=>{
    assert.deepEqual(cutsIn(['new Uint32Array(row.buffer, 0, row.buffer.byteLength >>> 2);',
        'new Uint32Array(batch, 0, batch.byteLength >>> 2);', 'const n = memory.byteLength | 0;',
        'new Uint32Array(data.buffer, data.byteOffset, data.byteLength >>> 2);',
        'Math.floor(row.buffer.byteLength / 4)'].join('\n')), [1, 2, 3]);
});
