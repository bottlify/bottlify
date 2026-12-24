/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { memoryModule } from '../layers/memory/module.js';
import { cpuForMemory } from '../layers/memory/cpu.fixture.js';
import { testLog } from '../layers/log/testing.fixture.js';
import { settledBytes } from '../layers/graphics/opengl/allocation.fixture.js';
import { GuestSpan } from './byte-source.js';
import { GuestBlock } from './guest-block.js';

// Optimised, as a program's frames run, but nothing inlined: it is a call that makes a number.
setFlagsFromString('--no-turbo-inlining');
setFlagsFromString('--no-maglev-inlining');

test('reading a block that lies past 2 GiB by its offsets makes no number', async()=>{
    const BASE = 0x90000000;
    const ram = new Uint8Array(new SharedArrayBuffer(2 ** 20));
    const log = await testLog();
    const cpu = cpuForMemory({ ramView: ()=>ram, placed: (/** @type {number} */ at)=>at - BASE,
        readPhysical: (/** @type {number} */ at, /** @type {number} */ length)=>
            ram.subarray(at - BASE, at - BASE + length) });
    const memory = await memoryModule.create({}, /** @type {any} */ ({
        requireApi: (/** @type {string} */ name)=>(name === 'log' ? log : cpu),
        provide: ()=>{},
    }));
    const CALLS = 10_000;
    const guest = memory.port(4);
    const block = new GuestBlock(guest, BASE | 0, 2 ** 20);
    const span = new GuestSpan(guest, BASE, 0, block);
    const place = { words: new Int32Array(0), at: 0 };
    let sum = 0;
    const byBlock = ()=>{
        for (let k = 0; k < CALLS; k++)
        {
            // Across a frame's line now and then.
            span.offset = k * 100;
            sum = sum + (span.block?.placedWords(span.offset, 32, place) ? place.at : 0) & 0xffff;
        }
    };
    const byAddress = ()=>{
        for (let k = 0; k < CALLS; k++)
        {
            sum = sum + (guest.placedWords(BASE + k * 100, 32, place) ? place.at : 0) & 0xffff;
        }
    };
    for (let k = 0; k < 40; k++)
    {
        byBlock();
        byAddress();
    }
    // The same reads by their addresses do, or nothing would be seen here.
    assert.ok(await settledBytes(byAddress, CALLS) >= CALLS * 8);
    const bytes = await settledBytes(byBlock, CALLS);
    assert.equal(place.at, (CALLS - 1) * 25);
    assert.ok(bytes <= CALLS * 2, `${(bytes / CALLS).toFixed(1)} bytes a call`);
    span.address = BASE + 64;
    assert.deepEqual([span.block, span.offset, span.address], [null, 0, BASE + 64],
        'moved by its address it is of no block');
});
