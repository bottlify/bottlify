/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { staleViews } from './check-stale-views.mjs';

test('a view of a memory as this thread happens to see it is refused, however it is written', ()=>{
    for (const line of ['new Uint8Array(run.memory.buffer, at, 4);',
        'new Int32Array(/** @type {WebAssembly.Memory} */ (runMemory).buffer);',
        'const { buffer } = lending.memory;', 'const { buffer: whole } = memory;',
        'const seen = { buffer: here.memory.buffer };',
        'const b = memory instanceof WebAssembly.Memory ? memory.buffer : memory;'])
    {
        assert.deepEqual(staleViews(`const a = 1;\n${line}`), [2], line);
    }
});

test('what makes no view of it, or is no shared memory, is left', ()=>{
    for (const line of ['new Uint8Array(bufferReaching(run.memory, at + 4), at, 4);',
        'view.buffer === memory.buffer;', 'memory.buffer instanceof SharedArrayBuffer;',
        'memory.buffer.byteLength - from;', 'new Uint8Array(bytes.buffer, bytes.byteOffset);',
        'new Float64Array(table.memory.buffer, at, 4);', '// memory.buffer'])
    {
        assert.deepEqual(staleViews(line), [], line);
    }
});
