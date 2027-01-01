/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a slice makes on the heap: in a process of its own, as what the compiler makes of a
 * function depends on all that called it before, and beside cork-host.test.js a clock's number
 * was made at every slice or at none by the tests run ahead.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as engine from '../../../../../cork/src/index.js';
import { testAccount } from '../testing.fixture.js';
import { createCorkHost } from './cork-host.js';

for (const timed of [false, true])
{
    test(`a long run folds the counter across wraps without allocating per slice${
        timed ? ', each timed for who looks' : ''}`, ()=>slices(timed));
}

/** @param {boolean} timed  as after a stop: what a look at the pace turns on for a while */
async function slices(timed){
    const h = createCorkHost({ engine, memoryBudget: testAccount(), memorySize: 0x400000,
        trapPort: 0x1234, entryVector: 0x7000, initialStack: 0x300000, cork: { hotDecay: 0,
            sliceMs: Infinity } });
    h.writeReg32('eip', 0x11000);
    const block = h.block();
    const view = new DataView(block.buffer, block.byteOffset, block.byteLength);
    const at = h.blockLayout().counter;
    const step = 2 ** 30;
    const exit = { kind: 'budget', retired: step, vector: 0 };
    const runtime = h.cork();
    timed && assert.equal(h.paceOver(), null);
    runtime.entryOf = ()=>0;
    runtime.run = ()=>{
        view.setUint32(at, view.getUint32(at, true) + step, true);
        return exit;
    };
    const rounds = 100000;
    const run = ()=>{
        for (let i = 0; i < rounds; i++)
        {
            h.runSlice(step);
        }
    };
    run();
    const { Session } = await import('node:inspector/promises');
    const session = new Session();
    session.connect();
    try
    {
        await session.post('HeapProfiler.startSampling', { samplingInterval: 1024,
            includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
        run();
        const { profile } = await session.post('HeapProfiler.stopSampling');
        let bytes = 0;
        /** @param {any} node */
        const count = node=>{
            if (node.callFrame.url.endsWith('/cork-host.js'))
            {
                bytes += node.selfSize;
            }
            node.children.forEach(count);
        };
        count(profile.head);
        assert.equal(runtime.slicePaced(), timed);
        assert.equal(h.instructionCount(), 2 * rounds * step);
        assert.ok(bytes < 8 * rounds, `${bytes / rounds} bytes per slice`);
    }
    finally
    {
        session.disconnect();
    }
}
