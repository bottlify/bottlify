/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** check-view-reach.mjs's reading of one file: which views are a site, which are not. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sites } from './check-view-reach.mjs';

test('a view at a place of a memory over its buffer as it is is a site, by its line', ()=>{
    assert.deepEqual(sites([
        'const a = new Uint8Array(run.memory.buffer, at, length);',
        '// new Uint8Array(memory.buffer, at, 1)',
        'const b = new Int32Array(memory.buffer,',
        '    at + 8, 4);',
        'const c = new DataView(/** @type {any} */ (runMemory).buffer, 16);',
        'const d = new BigUint64Array(workspace.memory.buffer, workspace.at, 1);',
        'const e = new Uint32Array(/** @type {Run} */ (run).memory.buffer, at, 1);',
    ].join('\n')), [1, 3, 5, 6, 7]);
});

test('a buffer named in the block it is used in is followed to the block\'s end', ()=>{
    assert.deepEqual(sites([
        'function a(){ const buffer = run.memory.buffer;',
        '    if (at){ return new Uint8Array(buffer, at, 1); } }',
        'function b(buffer){ return new Uint8Array(buffer, at, 1); }',
        'const reached = bufferReaching(memory, end);',
        'const c = new Uint8Array(reached, at, 1);',
    ].join('\n')), [2]);
});

test('the whole buffer, one asked for by its end and a view of a view are none', ()=>{
    assert.deepEqual(sites([
        'const a = new Uint8Array(memory.buffer);',
        'const b = new Uint8Array(memory.buffer, 0, count);',
        'const c = new Uint8Array(bufferReaching(memory, at + length), at, length);',
        'const d = new Int32Array(memory.buffer, memory.byteOffset, 4);',
        'const e = new Int32Array(bytes.buffer, at, 4);',
    ].join('\n')), []);
});
