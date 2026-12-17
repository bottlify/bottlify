/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ByteRange, processBytes } from './byte-range.js';
import { trackedRun } from './byte-range.fixture.js';

test('two processes sharing one run release only their own live ranges', async()=>{
    const run = await trackedRun();
    const first = processBytes(run);
    const second = processBytes(run);
    const a = new ByteRange(first);
    const b = new ByteRange(first);
    const c = new ByteRange(first);
    const d = new ByteRange(second);
    for (const range of [a, b, c, d])
    {
        range.reserve(1024);
    }
    b.dispose();
    c.reserve(16000);
    first.scope.close();
    assert.equal(run.count(), 1);
    assert.throws(()=>a.reserve(4), /ended process/);
    c.dispose();
    first.scope.close();
    assert.equal(run.count(), 1);
    second.scope.close();
    run.close();
});

test('a range cannot allocate or retain bytes without a run', ()=>{
    const range = new ByteRange();
    range.reserve(0);
    assert.throws(()=>range.reserve(1), /guest bytes/);
    assert.throws(()=>range.store(Uint8Array.of(7)), /guest bytes/);
    assert.equal(range.at, -1);
    assert.equal(range.result().length, 0);
});
