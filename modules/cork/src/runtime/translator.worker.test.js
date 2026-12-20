/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { transferOf } from './batch-record.js';
import { compileHere } from './translator.worker.js';
import { RECORD_ROOM, packRegion } from './cache.js';
import { ModuleBuilder } from '../wasm/encoder.js';

test('a module the worker cannot compile is answered with the engine\'s reason', ()=>{
    const answer = compileHere(new Uint8Array([0, 0x61, 0x73, 0x6d, 9, 0, 0, 0]));
    assert.equal(answer.compiled, null);
    assert.match(String(answer.compileError), /CompileError/);
});

test('a module the worker compiles travels with no reason', ()=>{
    const answer = compileHere(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
    assert.ok(answer.compiled instanceof WebAssembly.Module);
    assert.equal(answer.compileError, undefined);
});

test('an answer whose record lies in its module\'s buffer hands that buffer over once', ()=>{
    const module = new ModuleBuilder().toBytes(RECORD_ROOM);
    const packed = packRegion({ module, labels: [], cut: [], entryTop: 0, instructions: 0 },
        undefined, true);
    const kept = new Uint8Array(16);
    const transfer = transferOf({ module, packed }, [{ bytes: kept }]);
    assert.deepEqual(transfer, [module.buffer, kept.buffer]);
    const { port1, port2 } = new MessageChannel();
    try
    {
        port1.postMessage({ module, packed, kept }, transfer);
    }
    finally
    {
        port1.close();
        port2.close();
    }
});
