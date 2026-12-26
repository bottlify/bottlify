/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { transferOf } from './batch-record.js';
import { RECORD_ROOM, packRegion } from './cache.js';
import { ModuleBuilder } from '../wasm/encoder.js';

test('an answer whose record lies in its module\'s buffer hands that buffer over once', ()=>{
    const module = new ModuleBuilder().toBytes(RECORD_ROOM);
    const packed = packRegion({ module, labels: [], cut: [], entryTop: 0, instructions: 0 },
        undefined, true);
    const transfer = transferOf({ module, packed });
    assert.deepEqual(transfer, [module.buffer]);
    const { port1, port2 } = new MessageChannel();
    try
    {
        port1.postMessage({ module, packed }, transfer);
    }
    finally
    {
        port1.close();
        port2.close();
    }
});
